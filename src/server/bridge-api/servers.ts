import { createHmac } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { credentials, db, type McpServer, mcpServers, type RawToolDefinition } from "../db";
import { staticSecretValue } from "../domain/credentials";
import { isAssigned, isLocalOnlyServer, isLocalServer, nextAccessEnd, resolveLocalServers } from "../domain/policy";
import { truncate } from "../domain/text";
import { env } from "../env";
import { killSwitchReason, policyInput, resolveGatewayContext } from "../gateway/context";
import { offeredTools } from "../gateway/tools";
import { json, type RequestInfo } from "../request";
import { recordSyncError, saveListedTools } from "../upstream/sync";
import { notFound, readJson, unprocessable } from "./responses";

const MAX_REPORTED_TOOLS = 500;
const MAX_ERROR_CHARS = 2_000;

/** How the bridge starts one local server, with the attached credential's secret in its environment. */
function launchSettings(server: McpServer) {
    const config = server.localConfig;
    if (!config) return null;

    const env = { ...config.env };
    if (config.secretEnv && server.credentialId !== null) {
        const credential = db
            .select()
            .from(credentials)
            .where(and(eq(credentials.id, server.credentialId), eq(credentials.userId, server.userId)))
            .get();
        const secret = credential && staticSecretValue(credential);
        if (secret) env[config.secretEnv] = secret;
    }

    return {
        id: server.id,
        slug: server.slug,
        tool_prefix: server.toolPrefix,
        name: server.name,
        command: config.command,
        args: config.args ?? [],
        env,
        cwd: config.cwd ?? null,
        timeout_ms: server.timeoutMs,
        local_only: config.localOnly ?? false,
        ...(server.agentHint && { agent_hint: server.agentHint }),
        ...(server.offerPrompts && { offer_prompts: true }),
        ...(server.offerResources && { offer_resources: true }),
    };
}

/** `GET /bridge/servers`: the local servers the bridge on this machine should be running right now. */
export async function listLocalServers(request: Request, info: RequestInfo): Promise<Response> {
    const gateway = await resolveGatewayContext(request, info);
    if (gateway instanceof Response) return gateway;

    const servers = killSwitchReason(gateway)
        ? []
        : resolveLocalServers(policyInput(gateway))
              .map(launchSettings)
              .filter((launch) => launch !== null);

    return json({ servers }, { headers: { "cache-control": "no-store" } });
}

/**
 * `GET /bridge/revision`: a digest that changes with what this machine gets, and how long until temporary
 * access changes it by itself. That is relative because the clocks of the machine and this server may differ.
 */
export async function revision(request: Request, info: RequestInfo) {
    const gateway = await resolveGatewayContext(request, info);
    if (gateway instanceof Response) return gateway;
    // Read before the state, so that access ending in between makes the bridge ask again.
    const accessEnd = nextAccessEnd(policyInput(gateway));
    // Launch settings may contain low-entropy secrets. A keyed digest prevents offline guesses.
    const state = killSwitchReason(gateway) ?? [
        offeredTools({ ...gateway, viaBridge: true }),
        resolveLocalServers(policyInput(gateway)).map(launchSettings),
    ];
    const revision = createHmac("sha256", env().appKey).update(JSON.stringify(state)).digest("hex");
    return json(
        { revision, access_ends_in_ms: accessEnd && Math.max(0, accessEnd.getTime() - Date.now()) },
        { headers: { "cache-control": "no-store" } },
    );
}

export async function whoAmI(request: Request, info: RequestInfo) {
    const gateway = await resolveGatewayContext(request, info);
    if (gateway instanceof Response) return gateway;
    const stopped = killSwitchReason(gateway);
    if (stopped) return json({ error: stopped }, { status: 403 });
    return json(
        { machine: gateway.machineName, agent: gateway.agentSlug, project: gateway.projectKey },
        { headers: { "cache-control": "no-store" } },
    );
}

/** What the bridge found after launching a local server: its tools, or why it failed to start. */
const toolReport = z.object({
    tools: z.array(z.looseObject({ name: z.string(), inputSchema: z.record(z.string(), z.unknown()) })).default([]),
    protocol_version: z.string().nullish(),
    error: z.string().nullish(),
});

/** `PUT /bridge/servers/{id}/tools`: stores the tools a local server lists, or the reason it did not start. */
export async function reportServerTools(request: Request, info: RequestInfo, serverId: number): Promise<Response> {
    const gateway = await resolveGatewayContext(request, info);
    if (gateway instanceof Response) return gateway;

    const server = db
        .select()
        .from(mcpServers)
        .where(and(eq(mcpServers.id, serverId), eq(mcpServers.userId, gateway.userId)))
        .get();
    const runsHere =
        server &&
        isLocalServer(server) &&
        !isLocalOnlyServer(server) &&
        server.isEnabled &&
        killSwitchReason(gateway) === null &&
        isAssigned(policyInput(gateway), { mcpServerId: server.id });
    if (!runsHere) return notFound();

    const body = await readJson(request, "tool report");
    if (body instanceof Response) return body;
    const report = toolReport.safeParse(body);
    if (!report.success) return unprocessable(`Invalid tool report: ${z.prettifyError(report.error)}`);

    const { tools, protocol_version: protocolVersion, error } = report.data;
    if (typeof error === "string") {
        saveListedTools(server, [], null, gateway.machineId);
        recordSyncError(server.id, `${gateway.machineName}: ${truncate(error, MAX_ERROR_CHARS)}`);
        return json({ tool_count: 0 });
    }
    if (tools.length > MAX_REPORTED_TOOLS) return unprocessable(`A server may report at most ${MAX_REPORTED_TOOLS} tools.`);

    return json({ tool_count: saveListedTools(server, tools as RawToolDefinition[], protocolVersion ?? null, gateway.machineId) });
}
