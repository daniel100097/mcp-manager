import { and, eq, inArray } from "drizzle-orm";
import { failureKind } from "../audit";
import { executeCustomTool, JsToolError } from "../custom-tools/runtime";
import type { ActivityStatus, CustomTool, ErrorKind, TargetKind } from "../db";
import { db, mcpServers } from "../db";
import {
    authorizeToolCall,
    denialMessage,
    type EffectiveTool,
    isLocalServer,
    resolveEffectiveTools,
    toolInputSchema,
} from "../domain/policy";
import { truncate } from "../domain/text";
import { createStagedUploadForGateway, StagedUploadError } from "../uploads/service";
import { callWithSummary, UpstreamMcpError } from "../upstream/client";
import { elapsedMs, type GatewayContext, killSwitchReason, logActivity, policyInput } from "./context";
import { callManagementTool, isManagementTool, managementToolDefinitions } from "./management";
import { internalError, type ToolDefinition, type ToolResult } from "./protocol";

export const CREATE_UPLOAD_TOOL_NAME = "mcp_manager__create_upload";
/** `tools/list` metadata telling the bridge which local server runs a tool. */
export const LOCAL_TOOL_META_KEY = "io.mcp-manager/local";

const INTERNAL_ERROR_TEXT = "Internal gateway error";

const CREATE_UPLOAD_TOOL: ToolDefinition = {
    name: CREATE_UPLOAD_TOOL_NAME,
    description:
        "Stage a local file upload and receive a one-time upload URL and Bearer ticket. Use this before calling any custom tool that expects an upload_id.",
    inputSchema: {
        type: "object",
        properties: {
            filename: { type: "string", description: "Original file name (e.g. screenshot.png)" },
            mime_type: { type: "string", description: "Optional MIME type (e.g. image/png)" },
            size_bytes: {
                type: "integer",
                minimum: 1,
                maximum: 52428800,
                description: "Optional exact byte size of the file (max 50 MB)",
            },
        },
        required: ["filename"],
    },
};

export function isValidExposedToolName(name: string): boolean {
    return /^[a-z0-9_]{1,40}$/.test(name);
}

const textResult = (text: string, isError: boolean): ToolResult => ({ content: [{ type: "text", text }], isError });

const pretty = (value: unknown) => JSON.stringify(value, null, 2) ?? "null";

/** The parts of a stored tool definition that agents are sent, in the order they are sent. */
const WIRE_TOOL_FIELDS = ["title", "description", "inputSchema", "outputSchema", "annotations", "icons", "_meta"] as const;

function wireTool(tool: EffectiveTool): ToolDefinition {
    const stored: Record<string, unknown> = { ...tool.rawDefinition, inputSchema: toolInputSchema(tool.rawDefinition) };
    const definition: ToolDefinition = { name: tool.exposedName };
    for (const field of WIRE_TOOL_FIELDS) {
        if (stored[field] !== undefined && stored[field] !== null) definition[field] = stored[field];
    }

    if (tool.isLocal) {
        definition._meta = {
            ...(definition._meta as Record<string, unknown> | undefined),
            [LOCAL_TOOL_META_KEY]: { server_id: tool.mcpServerId, upstream_name: tool.upstreamName },
        };
    }
    return definition;
}

/** `tools/list`: what the policy gives this machine, project and client, plus the built-in tools that apply. */
export function offeredTools(gateway: GatewayContext): ToolDefinition[] {
    const tools: ToolDefinition[] = [];

    // A token locked to a project that is gone must not widen to everything on the machine.
    if (!(gateway.projectConflict && gateway.projectId === null)) {
        let effective: EffectiveTool[];
        try {
            effective = resolveEffectiveTools(policyInput(gateway));
        } catch (error) {
            throw internalError("Failed to resolve tools", error);
        }

        const offered = effective.filter((tool) => !tool.isLocal || gateway.viaBridge);
        tools.push(...offered.map(wireTool));
        if (offered.some((tool) => tool.uploadFields.length > 0)) tools.push(CREATE_UPLOAD_TOOL);
        if (gateway.managementEnabled) tools.push(...managementToolDefinitions());
    }

    return tools;
}

export function gatewayInstructions(gateway: GatewayContext): string {
    const intro = "Unified remote MCP gateway managed by mcp-manager. Tools are dynamically scoped by machine and project.";
    if (killSwitchReason(gateway)) return intro;
    const groups = new Map<number, string[]>();
    for (const tool of resolveEffectiveTools(policyInput(gateway))) {
        if (tool.mcpServerId === null || (tool.isLocal && !gateway.viaBridge)) continue;
        const names = groups.get(tool.mcpServerId) ?? [];
        if (names.length < 2) names.push(tool.exposedName);
        groups.set(tool.mcpServerId, names);
    }
    const lines = [intro];
    if (groups.size) {
        const servers = db
            .select({ id: mcpServers.id, name: mcpServers.name, hint: mcpServers.agentHint })
            .from(mcpServers)
            .where(and(eq(mcpServers.userId, gateway.userId), inArray(mcpServers.id, [...groups.keys()])))
            .orderBy(mcpServers.id)
            .all();
        for (const server of servers) {
            lines.push(`${server.name} (${groups.get(server.id)!.join(", ")})${server.hint ? ` — ${server.hint}` : ""}`);
        }
    }
    return truncate(lines.join("\n"), 2048);
}

export function listTools(gateway: GatewayContext): ToolDefinition[] {
    const startedAt = performance.now();
    const tools = offeredTools(gateway);
    logActivity(gateway, {
        mcpMethod: "tools/list",
        targetKind: "builtin",
        status: "ok",
        requestSummary: gateway.projectConflict
            ? { project_conflict: true, requested_key: gateway.requestedProjectKey }
            : gateway.projectKeyIgnored
              ? { project_key_ignored: true }
              : undefined,
        responseSummary: { tool_count: tools.length },
        durationMs: elapsedMs(startedAt),
    });

    return tools;
}

/** One `tools/call` being answered: what is known about it for the activity log. */
interface Call {
    gateway: GatewayContext;
    startedAt: number;
    signal?: AbortSignal;
    errorKind?: ErrorKind;
    toolName: string;
    args: Record<string, unknown> | undefined;
}

interface CallTarget {
    targetKind: TargetKind;
    mcpServerId?: number;
    serverSlug?: string;
    customToolId?: number;
}

const BUILTIN: CallTarget = { targetKind: "builtin" };

function finish(
    call: Call,
    target: CallTarget,
    status: ActivityStatus,
    responseSummary: unknown,
    result: ToolResult,
    consoleOutput?: string | null,
): ToolResult {
    logActivity(call.gateway, {
        mcpMethod: "tools/call",
        ...target,
        toolName: call.toolName,
        errorKind: call.errorKind,
        status,
        requestSummary: call.args,
        responseSummary,
        consoleOutput,
        durationMs: elapsedMs(call.startedAt),
    });
    return result;
}

const refuse = (call: Call, target: CallTarget, status: ActivityStatus, reason: string) =>
    finish(call, target, status, { error: reason }, textResult(reason, true));

/** `tools/call`: checks the kill switches and the policy again, runs the tool, and records what happened. */
export async function callTool(
    gateway: GatewayContext,
    name: string,
    args: Record<string, unknown> | undefined,
    signal?: AbortSignal,
): Promise<ToolResult> {
    const call: Call = { gateway, signal, startedAt: performance.now(), toolName: truncate(name, 255), args };

    const stopped = killSwitchReason(gateway);
    if (stopped) return refuse(call, BUILTIN, "denied", stopped);
    if (!isValidExposedToolName(name)) return refuse(call, BUILTIN, "denied", "Tool not found or invalid tool name.");

    if (name === CREATE_UPLOAD_TOOL_NAME) return createUpload(call);
    if (isManagementTool(name)) return manage(call);

    let authorization: ReturnType<typeof authorizeToolCall>;
    try {
        authorization = authorizeToolCall(policyInput(gateway), name);
    } catch (error) {
        throw internalError("Policy evaluation error", error);
    }
    if (!authorization.ok) return refuse(call, BUILTIN, "denied", denialMessage(authorization.denial));

    const resolved = authorization.call;
    if (resolved.kind === "custom") return runCustomTool(call, resolved.tool);

    const target: CallTarget = { targetKind: "mcp_server", mcpServerId: resolved.server.id, serverSlug: resolved.server.slug };
    if (isLocalServer(resolved.server)) {
        const reason = `\`${name}\` runs on the developer machine. Connect this agent through \`mcp-manager-bridge\` to use it.`;
        return refuse(call, target, "denied", reason);
    }

    try {
        const { result, summary } = await callWithSummary(resolved.connection, gateway.userId, resolved.tool.upstreamName, args, signal);
        const isError = result.isError ?? false;
        return finish(call, target, isError ? "error" : "ok", summary, result);
    } catch (error) {
        call.errorKind = failureKind(error);
        return refuse(call, target, "error", failureText(error, UpstreamMcpError, "upstream tool call"));
    }
}

/** What to tell the agent about a failed call. Unexpected failures are logged here and kept from the agent. */
function failureText(
    error: unknown,
    expected: typeof UpstreamMcpError | typeof JsToolError | typeof StagedUploadError,
    what: string,
): string {
    if (error instanceof expected && error.kind !== "internal") return error.message;
    console.error(`Internal error during ${what}:`, error);
    return INTERNAL_ERROR_TEXT;
}

async function runCustomTool(call: Call, tool: CustomTool): Promise<ToolResult> {
    const target: CallTarget = { targetKind: "custom_tool", serverSlug: "custom", customToolId: tool.id };
    try {
        const execution = await executeCustomTool(tool, call.args ?? {}, call.signal);
        const text = execution.text;
        return finish(call, target, "ok", { bytes: Buffer.byteLength(text) }, textResult(text, false), execution.consoleOutput);
    } catch (error) {
        call.errorKind = failureKind(error);
        return refuse(call, target, "error", failureText(error, JsToolError, "custom tool call"));
    }
}

/** The built-in tool that reserves a staged upload for a tool with a file parameter. */
function createUpload(call: Call): ToolResult {
    const { gateway, args = {} } = call;

    let uploadsApply: boolean;
    try {
        uploadsApply = resolveEffectiveTools(policyInput(gateway)).some((tool) => tool.uploadFields.length > 0);
    } catch (error) {
        throw internalError("Policy evaluation error", error);
    }
    if (!uploadsApply) {
        return refuse(
            call,
            BUILTIN,
            "denied",
            "Staged uploads are not enabled because no upload-capable tool is assigned to this context.",
        );
    }

    const filename = typeof args.filename === "string" ? args.filename.trim() : "";
    if (!filename) return refuse(call, BUILTIN, "error", "Argument `filename` is required and must be a non-empty string.");

    const size = args.size_bytes ?? null;
    if (size !== null && !(Number.isInteger(size) && (size as number) >= 1)) {
        return refuse(call, BUILTIN, "error", "Argument `size_bytes` must be a positive integer.");
    }
    const mimeType = typeof args.mime_type === "string" ? args.mime_type : null;

    try {
        const created = createStagedUploadForGateway(gateway.userId, gateway.machineId, filename, mimeType, size as number | null);
        const answer = {
            upload_id: created.uploadId,
            upload_url: created.uploadUrl,
            upload_ticket: created.uploadTicket,
            curl_command: created.curlCommand,
            expires_in_seconds: created.expiresInSeconds,
            note: created.note,
        };
        // The ticket and the curl command that contains it stay out of the activity log.
        const summary = { upload_id: created.uploadId, expires_in_seconds: created.expiresInSeconds };
        return finish(call, BUILTIN, "ok", summary, textResult(pretty(answer), false));
    } catch (error) {
        return refuse(call, BUILTIN, "error", failureText(error, StagedUploadError, "staged upload creation"));
    }
}

/** Runs one of the built-in tools that change the owner's setup, if the owner has switched them on. */
async function manage(call: Call): Promise<ToolResult> {
    const { gateway } = call;
    if (!gateway.managementEnabled) {
        return refuse(
            call,
            BUILTIN,
            "denied",
            "Agent management is switched off for this account. Its owner can switch it on in the mcp-manager settings.",
        );
    }

    let outcome: Awaited<ReturnType<typeof callManagementTool>>;
    try {
        outcome = await callManagementTool(gateway, call.toolName, call.args ?? {});
    } catch (error) {
        throw internalError(INTERNAL_ERROR_TEXT, error);
    }
    if (!outcome.ok) return refuse(call, BUILTIN, "error", outcome.message);

    const text = pretty(outcome.value);
    return finish(call, BUILTIN, "ok", { bytes: Buffer.byteLength(text) }, textResult(text, false));
}
