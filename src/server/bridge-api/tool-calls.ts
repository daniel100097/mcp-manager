import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { finishActivity, recordActivity } from "../audit";
import { activityLogs, db } from "../db";
import { authorizeToolCall, denialMessage, isLocalServer } from "../domain/policy";
import { truncate } from "../domain/text";
import {
    activityEntry,
    authenticateMachineToken,
    elapsedMs,
    type GatewayContext,
    killSwitchReason,
    logActivity,
    policyInput,
    resolveGatewayContext,
} from "../gateway/context";
import { isValidExposedToolName } from "../gateway/tools";
import { json, type RequestInfo } from "../request";
import { notFound, readJson, unprocessable } from "./responses";

const MAX_ERROR_CHARS = 2_000;

const toolCall = z.object({
    tool: z.string(),
    arguments: z.record(z.string(), z.unknown()).nullish(),
});

const toolCallOutcome = z.object({
    status: z.string(),
    duration_ms: z.number().int().nonnegative().default(0),
    response_bytes: z.number().int().nonnegative().default(0),
    is_error: z.boolean().default(false),
    error: z.string().nullish(),
});

function deny(
    gateway: GatewayContext,
    tool: string,
    args: Record<string, unknown> | undefined,
    reason: string,
    startedAt: number,
): Response {
    logActivity(gateway, {
        source: "bridge",
        mcpMethod: "tools/call",
        targetKind: "builtin",
        toolName: truncate(tool, 255),
        status: "denied",
        requestSummary: args,
        responseSummary: { error: reason },
        durationMs: elapsedMs(startedAt),
    });
    return json({ allowed: false, reason });
}

/** `POST /bridge/tool-calls`: authorizes one call to a local tool and opens its activity log entry before the bridge runs it. */
export async function openToolCall(request: Request, info: RequestInfo): Promise<Response> {
    const startedAt = performance.now();
    const gateway = await resolveGatewayContext(request, info);
    if (gateway instanceof Response) return gateway;

    const body = await readJson(request, "tool call");
    if (body instanceof Response) return body;
    const call = toolCall.safeParse(body);
    if (!call.success) return unprocessable(`Invalid tool call: ${z.prettifyError(call.error)}`);
    const { tool: name } = call.data;
    const args = call.data.arguments ?? undefined;

    const stopped = killSwitchReason(gateway);
    if (stopped) return deny(gateway, name, args, stopped, startedAt);
    if (!isValidExposedToolName(name)) return deny(gateway, name, args, "Tool not found or invalid tool name.", startedAt);

    const authorization = authorizeToolCall(policyInput(gateway), name);
    if (!authorization.ok) return deny(gateway, name, args, denialMessage(authorization.denial), startedAt);
    const resolved = authorization.call;
    if (resolved.kind !== "upstream" || !isLocalServer(resolved.server)) {
        return unprocessable(`\`${name}\` does not run locally; call it through the MCP gateway.`);
    }
    const { server, tool } = resolved;

    // The call runs on the machine. Until the bridge reports how it went, the entry says that it has not.
    const log = recordActivity(
        activityEntry(gateway, {
            source: "bridge",
            mcpMethod: "tools/call",
            targetKind: "mcp_server",
            mcpServerId: server.id,
            serverSlug: server.slug,
            toolName: tool.exposedName,
            status: "pending",
            requestSummary: args,
            responseSummary: { pending: true, error: "The bridge has not reported a result for this call." },
            durationMs: 0,
        }),
    );

    return json({
        allowed: true,
        call_id: log.id,
        server_id: server.id,
        upstream_name: tool.upstreamName,
        timeout_ms: server.timeoutMs,
    });
}

/** `PATCH /bridge/tool-calls/{id}`: closes the activity log entry of an authorized call with what happened on the machine. */
export async function closeToolCall(request: Request, _info: RequestInfo, callId: number): Promise<Response> {
    const authenticated = authenticateMachineToken(request);
    if (authenticated instanceof Response) return authenticated;

    const log = db
        .select()
        .from(activityLogs)
        .where(and(eq(activityLogs.id, callId), eq(activityLogs.userId, authenticated.user.id)))
        .get();
    const awaitsOutcome = log && log.source === "bridge" && log.machineTokenId === authenticated.token.id && log.status === "pending";
    if (!awaitsOutcome) return notFound();

    const body = await readJson(request, "tool call outcome");
    if (body instanceof Response) return body;
    const outcome = toolCallOutcome.safeParse(body);
    if (!outcome.success) return unprocessable(`Invalid tool call outcome: ${z.prettifyError(outcome.error)}`);
    const { status, error } = outcome.data;

    if (!["ok", "error", "timeout"].includes(status)) return unprocessable(`Unknown status \`${status}\`.`);

    finishActivity(log.id, {
        status: status === "ok" ? "ok" : "error",
        errorKind: status === "timeout" ? "timeout" : status === "error" ? "tool_error" : null,
        responseSummary:
            typeof error === "string"
                ? { error: truncate(error, MAX_ERROR_CHARS) }
                : { is_error: outcome.data.is_error, bytes: outcome.data.response_bytes },
        durationMs: outcome.data.duration_ms,
    });

    return new Response(null, { status: 204 });
}
