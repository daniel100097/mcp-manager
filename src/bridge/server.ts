import {
    type CallToolRequest,
    type CallToolResult,
    CLIENT_CAPABILITIES_META_KEY,
    CLIENT_INFO_META_KEY,
    PROTOCOL_VERSION_META_KEY,
    Server,
} from "@modelcontextprotocol/server";
import { forwardToolResult } from "../server/domain/mcp";
import { truncate } from "../server/domain/text";
import { Catalog } from "./catalog";
import { REQUEST_TIMEOUT_MS } from "./gateway";
import { LocalCallError, LocalServers } from "./local";
import { BRIDGE_NAME, BRIDGE_VERSION, describeError, isRecord, type ToolDefinition } from "./mcp";
import { type LocalServerLaunch, type Outcome, type Remote, RemoteError } from "./remote";

/** Marks a tool in the remote's list as running on a developer machine: `{ server_id, upstream_name }`. */
const LOCAL_TOOL_META_KEY = "io.mcp-manager/local";

// How often to ask the remote for changes that nothing announces, such as an owner removing a server.
const POLL_INTERVAL_MS = 30_000;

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
    private readonly local = new LocalServers(() => this.toolsChanged());
    /** The tools the last `tools/list` found running on this machine, by name; null until then. */
    private localRoutes: Map<string, LocalRoute> | null = null;
    private readonly pendingReports = new Set<Promise<void>>();
    /** What the remote last said this machine gets. Null for an older gateway that cannot tell. */
    private revision?: string | null;
    /** When temporary access ends next, on this machine's clock. */
    private accessEndsAt = Number.POSITIVE_INFINITY;
    private refresh = Promise.resolve();
    private timer?: ReturnType<typeof setTimeout>;
    private agent?: Server;

    constructor(private readonly remote: Remote) {}

    async check(): Promise<boolean> {
        const identity = await this.remote.identity();
        if (identity) console.error(`Machine ${identity.machine} · agent ${identity.agent} · project ${identity.project ?? "(none)"}`);
        const launches = await this.remote.localServers();
        await this.local.sync(this.remote, launches);
        const tools = await this.remote.listTools();
        const privateTools = this.local.privateTools(new Set(tools.map((tool) => tool.name)));
        console.error(`Gateway returned ${tools.length} tool(s). Found ${privateTools.length} local-only tool(s).`);
        return launches.every((launch) => this.local.isRunning(launch.id));
    }

    /** Give initial supervised reports a short window without blocking the agent on child downloads. */
    async start(): Promise<LocalServerLaunch[]> {
        const launches = await this.remote.localServers().catch((error) => {
            console.error(`mcp-manager-bridge: could not load local servers: ${describeError(error)}`);
            return [];
        });
        const sync = this.local.sync(this.remote, launches);
        const gateway = this.remote.gateway;
        if (gateway.getProtocolEra() === "modern" && launches.some((launch) => !launch.localOnly && launch.agentHint)) {
            // Only the gateway knows which reported tools are enabled on this machine. Refresh its
            // scoped instructions as a whole instead of appending unfiltered launch hints.
            const deadline = AbortSignal.timeout(2500);
            await Promise.race([sync, new Promise((resolve) => deadline.addEventListener("abort", resolve, { once: true }))]);
            if (!deadline.aborted) {
                await gateway.discover({ signal: deadline }).catch(() => {
                    console.error("mcp-manager-bridge: could not refresh gateway instructions");
                });
            }
        }
        return launches;
    }

    instructions(launches: LocalServerLaunch[]) {
        const lines = [
            this.remote.gateway.getDiscoverResult()?.instructions ||
                this.remote.gateway.getInstructions() ||
                "Local bridge to an mcp-manager gateway. Tools are scoped by machine and project; some run on this machine.",
        ];
        for (const launch of launches) {
            if (!launch.localOnly) continue;
            lines.push(
                `Local only — ${launch.name} (${launch.toolPrefix || launch.slug})${launch.agentHint ? `: ${launch.agentHint}` : ""}`,
            );
        }
        return truncate(lines.join("\n"), 4096);
    }

    watch(agent: Server): void {
        const watching = this.agent !== undefined;
        this.agent = agent;
        if (!watching) this.poll();
    }

    /** Looks for changes now, then again after the usual interval or as soon as temporary access ends. */
    private poll(): void {
        this.refresh = this.refresh.then(async () => {
            if (!this.agent || this.revision === null) return;
            clearTimeout(this.timer);

            let delay = POLL_INTERVAL_MS;
            try {
                await this.checkForChanges();
                delay = Math.min(delay, Math.max(0, this.accessEndsAt - Date.now()));
            } catch (error) {
                if (error instanceof RemoteError && error.status === 401) {
                    await this.local.sync(this.remote, []);
                    this.toolsChanged();
                }
                console.error(`mcp-manager-bridge: could not check for tool changes: ${describeError(error)}`);
            }

            if (this.agent && this.revision !== null) this.timer = setTimeout(() => this.poll(), delay);
        });
    }

    private async checkForChanges(): Promise<void> {
        const answer = await this.remote.revision();
        const previous = this.revision;
        if (!answer) {
            // Only an older gateway never had an answer. One that did is restarting behind its proxy.
            if (previous !== undefined) throw new RemoteError("the gateway is not available");
            this.revision = null;
            return;
        }

        this.revision = answer.revision;
        this.accessEndsAt = answer.accessEndsInMs === null ? Number.POSITIVE_INFINITY : Date.now() + answer.accessEndsInMs;
        if (previous !== undefined && answer.revision !== previous) {
            await this.local.sync(this.remote);
            this.toolsChanged();
        }
    }

    private toolsChanged(): void {
        this.localRoutes = null;
        void this.agent?.sendToolListChanged().catch(() => {});
    }

    async catalog(signal: AbortSignal): Promise<Catalog> {
        await this.local.sync(this.remote);
        return new Catalog([{ client: this.remote.gateway, timeout: REQUEST_TIMEOUT_MS }, ...this.local.catalogSources()], signal);
    }

    /**
     * The remote's policy-filtered tool list without local tools whose server is not running here,
     * followed by the tools of local-only servers, which the remote never hears about.
     */
    async tools(): Promise<ToolDefinition[]> {
        await this.local.sync(this.remote);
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

    async call(params: CallParams, signal?: AbortSignal): Promise<CallToolResult> {
        // An agent may call a tool it remembers from an earlier session before listing tools in this one.
        if (!this.localRoutes) await this.tools();

        const route = this.localRoutes?.get(params.name);
        if (route?.kind === "supervised") return this.callSupervised(params, signal);
        if (route?.kind === "private") return this.callPrivate(route.serverId, route.upstreamName, params, route.timeoutMs, signal);
        const result = await this.remote.callTool(forwarded(params), signal);
        if (params.name.startsWith("mcp_manager__")) this.poll();
        return result;
    }

    /** Stops the local servers and lets outcomes that are still being reported reach the remote. */
    async shutdown(): Promise<void> {
        this.agent = undefined;
        clearTimeout(this.timer);
        const grace = new Promise((resolve) => setTimeout(resolve, PENDING_REPORTS_GRACE_MS));
        await Promise.all([this.local.stopAll(), Promise.race([Promise.all(this.pendingReports), grace])]);
        await this.remote.close().catch(() => {});
    }

    /** Runs a tool of a local-only server without telling the remote anything about the call. */
    private async callPrivate(
        serverId: number,
        upstreamName: string,
        params: CallParams,
        timeoutMs: number,
        signal?: AbortSignal,
    ): Promise<CallToolResult> {
        // Once temporary access has ended, the remote has to confirm that this server is still assigned.
        const maxAge = Date.now() < this.accessEndsAt ? PRIVATE_ASSIGNMENT_MAX_AGE_MS : 0;
        await this.local.syncIfOlderThan(maxAge, this.remote);

        try {
            return await this.local.call(serverId, upstreamName, params.arguments, timeoutMs, true, signal);
        } catch (error) {
            return toolError(describeError(error));
        }
    }

    /** Asks the remote for permission, runs the tool on this machine, and reports how it went. */
    private async callSupervised(params: CallParams, signal?: AbortSignal): Promise<CallToolResult> {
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
            result = await this.local.call(
                authorization.serverId,
                authorization.upstreamName,
                params.arguments,
                authorization.timeoutMs,
                false,
                signal,
            );
            const isError = result.isError ?? false;
            outcome = {
                status: isError ? "error" : "ok",
                durationMs: elapsed(),
                responseBytes: Buffer.byteLength(JSON.stringify(result.content)),
                isError,
                error: null,
            };
        } catch (error) {
            const message = signal?.aborted ? "Tool call cancelled." : describeError(error);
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
export function mcpServer(bridge: Bridge, launches: LocalServerLaunch[] = []): Server {
    const server = new Server(
        { name: BRIDGE_NAME, version: BRIDGE_VERSION },
        {
            capabilities: { tools: { listChanged: true }, prompts: {}, resources: {} },
            instructions: bridge.instructions(launches),
        },
    );

    server.setRequestHandler("tools/list", async () => ({ tools: await bridge.tools() }));
    server.setRequestHandler("tools/call", async (request, ctx) =>
        forwardToolResult(server, await bridge.call(request.params, ctx.mcpReq.signal)),
    );
    server.setRequestHandler("prompts/list", async (_, ctx) => (await bridge.catalog(ctx.mcpReq.signal)).listPrompts());
    server.setRequestHandler("prompts/get", async ({ params }, ctx) => (await bridge.catalog(ctx.mcpReq.signal)).getPrompt(params));
    server.setRequestHandler("resources/list", async (_, ctx) => (await bridge.catalog(ctx.mcpReq.signal)).listResources());
    server.setRequestHandler("resources/templates/list", async (_, ctx) => (await bridge.catalog(ctx.mcpReq.signal)).listTemplates());
    server.setRequestHandler("resources/read", async ({ params }, ctx) =>
        (await bridge.catalog(ctx.mcpReq.signal)).readResource(params.uri),
    );
    bridge.watch(server);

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
