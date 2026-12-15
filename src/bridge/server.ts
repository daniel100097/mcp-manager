import {
    type CallToolRequest,
    type CallToolResult,
    CLIENT_CAPABILITIES_META_KEY,
    CLIENT_INFO_META_KEY,
    PROTOCOL_VERSION_META_KEY,
    Server,
} from "@modelcontextprotocol/server";
import { forwardToolResult } from "../server/domain/mcp";
import { LocalCallError, LocalServers } from "./local";
import { BRIDGE_NAME, BRIDGE_VERSION, describeError, isRecord, type ToolDefinition } from "./mcp";
import type { Outcome, Remote } from "./remote";

/** Marks a tool in the remote's list as running on a developer machine: `{ server_id, upstream_name }`. */
const LOCAL_TOOL_META_KEY = "io.mcp-manager/local";

// How long a local-only call may rely on the last look at which servers the remote assigns to this machine.
const PRIVATE_ASSIGNMENT_MAX_AGE_MS = 30_000;

// How long shutdown waits for call outcomes that are still on their way to the remote.
const PENDING_REPORTS_GRACE_MS = 2_000;

/** How the bridge runs a tool that lives on this machine. */
type LocalRoute =
    /** The remote knows the tool: it authorizes every call and records the outcome. */
    | { kind: "supervised" }
    /** The tool belongs to a local-only server: nothing about the call leaves this machine. */
    | { kind: "private"; serverId: number; upstreamName: string; timeoutMs: number };

type CallParams = CallToolRequest["params"];

/** The MCP server an agent talks to over stdio: remote tools are proxied, local tools run here. */
export class Bridge {
    private readonly local = new LocalServers();
    /** The tools the last `tools/list` found running on this machine, by name; null until then. */
    private localRoutes: Map<string, LocalRoute> | null = null;
    private readonly pendingReports = new Set<Promise<void>>();

    constructor(private readonly remote: Remote) {}

    syncLocalServers(): Promise<void> {
        return this.local.sync(this.remote);
    }

    /**
     * The remote's policy-filtered tool list without local tools whose server is not running here,
     * followed by the tools of local-only servers, which the remote never hears about.
     */
    async tools(): Promise<ToolDefinition[]> {
        await this.syncLocalServers();
        const listed = await this.remote.listTools();

        const routes = new Map<string, LocalRoute>();
        const tools: ToolDefinition[] = [];
        for (const listedTool of listed) {
            const { tool, serverId } = withoutLocalMarker(listedTool);
            if (serverId === undefined) {
                tools.push(tool);
            } else if (serverId !== null && this.local.isRunning(serverId)) {
                routes.set(tool.name, { kind: "supervised" });
                tools.push(tool);
            }
        }

        const takenNames = new Set(tools.map((tool) => tool.name));
        for (const { tool, serverId, upstreamName, timeoutMs } of this.local.privateTools(takenNames)) {
            routes.set(tool.name, { kind: "private", serverId, upstreamName, timeoutMs });
            tools.push(tool);
        }

        this.localRoutes = routes;
        return tools;
    }

    async call(params: CallParams): Promise<CallToolResult> {
        // An agent may call a tool it remembers from an earlier session before listing tools in this one.
        if (!this.localRoutes) await this.tools();

        const route = this.localRoutes?.get(params.name);
        if (route?.kind === "supervised") return this.callSupervised(params);
        if (route?.kind === "private") return this.callPrivate(route.serverId, route.upstreamName, params, route.timeoutMs);
        return this.remote.callTool(forwarded(params));
    }

    /** Stops the local servers and lets outcomes that are still being reported reach the remote. */
    async shutdown(): Promise<void> {
        const grace = new Promise((resolve) => setTimeout(resolve, PENDING_REPORTS_GRACE_MS));
        await Promise.all([this.local.stopAll(), Promise.race([Promise.all(this.pendingReports), grace])]);
        await this.remote.close().catch(() => {});
    }

    /** Runs a tool of a local-only server without telling the remote anything about the call. */
    private async callPrivate(serverId: number, upstreamName: string, params: CallParams, timeoutMs: number): Promise<CallToolResult> {
        await this.local.syncIfOlderThan(PRIVATE_ASSIGNMENT_MAX_AGE_MS, this.remote);

        try {
            return await this.local.call(serverId, upstreamName, params.arguments, timeoutMs);
        } catch (error) {
            return toolError(describeError(error));
        }
    }

    /** Asks the remote for permission, runs the tool on this machine, and reports how it went. */
    private async callSupervised(params: CallParams): Promise<CallToolResult> {
        let authorization: Awaited<ReturnType<Remote["authorize"]>>;
        try {
            authorization = await this.remote.authorize(params.name, params.arguments);
        } catch (error) {
            return toolError(`Could not authorize this call: ${describeError(error)}`);
        }
        if (!authorization.allowed) return toolError(authorization.reason);

        const started = performance.now();
        const elapsed = () => Math.round(performance.now() - started);

        let result: CallToolResult;
        let outcome: Outcome;
        try {
            result = await this.local.call(authorization.serverId, authorization.upstreamName, params.arguments, authorization.timeoutMs);
            const isError = result.isError ?? false;
            outcome = {
                status: isError ? "error" : "ok",
                durationMs: elapsed(),
                responseBytes: Buffer.byteLength(JSON.stringify(result.content)),
                isError,
                error: null,
            };
        } catch (error) {
            const message = describeError(error);
            result = toolError(message);
            outcome = {
                status: error instanceof LocalCallError && error.timedOut ? "timeout" : "error",
                durationMs: elapsed(),
                responseBytes: 0,
                isError: true,
                error: message,
            };
        }

        // The agent should not wait on bookkeeping, so the outcome is reported after the result is on its way.
        const report = this.remote
            .complete(authorization.callId, outcome)
            .catch((error) => console.error(`mcp-manager-bridge: could not report the outcome of a tool call: ${describeError(error)}`))
            .finally(() => this.pendingReports.delete(report));
        this.pendingReports.add(report);

        return result;
    }
}

/** Serves `bridge` as an MCP server; connect the result to a transport. */
export function mcpServer(bridge: Bridge): Server {
    const server = new Server(
        { name: BRIDGE_NAME, version: BRIDGE_VERSION },
        {
            capabilities: { tools: {} },
            instructions: "Local bridge to an mcp-manager gateway. Tools are scoped by machine and project; some run on this machine.",
        },
    );

    server.setRequestHandler("tools/list", async () => ({ tools: await bridge.tools() }));
    server.setRequestHandler("tools/call", async (request) => forwardToolResult(server, await bridge.call(request.params)));

    return server;
}

/** Takes the remote's marker off a tool. `serverId` is set (possibly to null) only for a marked, local tool. */
function withoutLocalMarker(listed: ToolDefinition): { tool: ToolDefinition; serverId?: number | null } {
    const meta = listed._meta;
    if (!isRecord(meta) || !(LOCAL_TOOL_META_KEY in meta)) return { tool: listed };

    const { [LOCAL_TOOL_META_KEY]: marker, ...otherMeta } = meta;
    const { _meta, ...tool } = listed;
    const serverId = isRecord(marker) && Number.isSafeInteger(marker.server_id) ? (marker.server_id as number) : null;

    return { tool: Object.keys(otherMeta).length > 0 ? { ...tool, _meta: otherMeta } : tool, serverId };
}

/** Progress and client identity belong to this hop. The SDK supplies a fresh envelope for the gateway. */
function forwarded(params: CallParams): CallParams {
    const {
        progressToken,
        [PROTOCOL_VERSION_META_KEY]: _version,
        [CLIENT_INFO_META_KEY]: _client,
        [CLIENT_CAPABILITIES_META_KEY]: _capabilities,
        ...meta
    } = params._meta ?? {};
    return { name: params.name, arguments: params.arguments, ...(Object.keys(meta).length > 0 && { _meta: meta }) };
}

function toolError(message: string): CallToolResult {
    return { content: [{ type: "text", text: message }], isError: true };
}
