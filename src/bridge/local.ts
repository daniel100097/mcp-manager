import { type CallToolResult, Client, SdkError, SdkErrorCode } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { exposedToolNames } from "../server/domain/naming";
import { BRIDGE_NAME, BRIDGE_VERSION, describeError, type ToolDefinition } from "./mcp";
import type { LocalServerLaunch, Remote } from "./remote";

// First launches through `npx` or `uvx` download the package before the server can answer.
const STARTUP_TIMEOUT_MS = 90_000;

/** A tool of a local-only server, under the name the agent calls it by. */
export interface PrivateTool {
    serverId: number;
    upstreamName: string;
    timeoutMs: number;
    tool: ToolDefinition;
}

export class LocalCallError extends Error {
    constructor(
        message: string,
        readonly timedOut = false,
    ) {
        super(message);
    }
}

interface RunningServer {
    launch: LocalServerLaunch;
    client: Client;
    tools: ToolDefinition[];
    isClosed: () => boolean;
}

/** The child MCP servers this bridge runs, keyed by their remote server id. */
export class LocalServers {
    private readonly running = new Map<number, RunningServer>();
    private readonly stopping = new Set<Promise<void>>();
    private syncing: Promise<void> = Promise.resolve();
    private lastSynced: number | null = null;
    private starting: Client | null = null;
    private stopped = false;

    constructor(private readonly onToolsChanged: () => void) {}

    /** Starts, restarts and stops child servers until they match what the remote assigns to this machine. */
    sync(remote: Remote, assigned?: LocalServerLaunch[]): Promise<void> {
        return this.oneSyncAtATime(() => this.reconcile(remote, assigned));
    }

    /**
     * Syncs unless that happened within `maxAgeMs`. Calls to local-only tools use this instead of asking
     * the remote about each call, so pausing or unassigning a server still stops them shortly after.
     */
    syncIfOlderThan(maxAgeMs: number, remote: Remote): Promise<void> {
        return this.oneSyncAtATime(async () => {
            if (this.lastSynced === null || performance.now() - this.lastSynced > maxAgeMs) await this.reconcile(remote);
        });
    }

    /** Stops every child process and waits until they are gone. */
    async stopAll(): Promise<void> {
        this.stopped = true;
        for (const id of [...this.running.keys()]) this.stop(id);
        await Promise.all([...this.stopping, this.starting?.close().catch(() => {})]);
    }

    catalogSources() {
        return [...this.running.values()]
            .filter(({ launch, isClosed }) => (launch.offerPrompts || launch.offerResources) && !isClosed())
            .map(({ launch, client }) => ({ launch, client, timeout: launch.timeoutMs }));
    }

    /**
     * The tools of running local-only servers under the names the agent calls them by, built from each
     * server's tool prefix like on the gateway and kept clear of the `taken` names.
     */
    privateTools(taken: ReadonlySet<string>): PrivateTool[] {
        const tools = [...this.running.values()]
            .filter((server) => server.launch.localOnly && !server.isClosed())
            .sort((a, b) => (a.launch.slug < b.launch.slug ? -1 : a.launch.slug > b.launch.slug ? 1 : 0))
            .flatMap((server) => server.tools.map((tool) => ({ launch: server.launch, tool })));

        const names = exposedToolNames(
            tools.map(({ launch, tool }) => ({ serverSlug: launch.slug, toolPrefix: launch.toolPrefix, upstreamName: tool.name })),
            taken,
        );

        return tools.map(({ launch, tool }, i) => ({
            serverId: launch.id,
            upstreamName: tool.name,
            timeoutMs: launch.timeoutMs,
            tool: { ...tool, name: names[i]! },
        }));
    }

    isRunning(serverId: number): boolean {
        const server = this.running.get(serverId);
        return server !== undefined && !server.isClosed();
    }

    async call(
        serverId: number,
        tool: string,
        args: Record<string, unknown> | undefined,
        timeoutMs: number,
        localOnly: boolean,
        signal?: AbortSignal,
    ): Promise<CallToolResult> {
        const server = this.running.get(serverId);
        if (!server || server.isClosed() || server.launch.localOnly !== localOnly || !server.tools.some((item) => item.name === tool)) {
            throw new LocalCallError("The local MCP server for this tool is not running on this machine.");
        }

        try {
            return await server.client.callTool(
                { name: tool, arguments: args },
                {
                    timeout: timeoutMs,
                    signal,
                },
            );
        } catch (error) {
            if (error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout) {
                throw new LocalCallError(`The local tool did not answer within ${timeoutMs} ms.`, true);
            }
            throw new LocalCallError(`The local MCP server failed: ${describeError(error)}`);
        }
    }

    private oneSyncAtATime(sync: () => Promise<void>): Promise<void> {
        this.syncing = this.syncing.then(sync, sync);
        return this.syncing;
    }

    private clientFor(launch: LocalServerLaunch, remote: Remote): Client {
        const onChanged = (error: Error | null, tools: ToolDefinition[] | null) => {
            if (error || !tools) {
                log(`could not refresh tools of \`${launch.slug}\``);
                return;
            }
            void this.oneSyncAtATime(async () => {
                // A notification from a replaced process cannot change its successor's tools.
                const current = this.running.get(launch.id);
                if (current?.client !== client || current.isClosed()) return;
                current.tools = tools;
                await reportTools(remote, current);
                this.onToolsChanged();
            });
        };
        const client = new Client(
            { name: BRIDGE_NAME, version: BRIDGE_VERSION },
            { versionNegotiation: { mode: "auto", probe: { timeoutMs: 2000 } }, listChanged: { tools: { onChanged } } },
        );
        return client;
    }

    private async reconcile(remote: Remote, assigned?: LocalServerLaunch[]): Promise<void> {
        let launches: LocalServerLaunch[];
        try {
            launches = assigned ?? (await remote.localServers());
        } catch (error) {
            log(`could not load local servers: ${describeError(error)}`);
            // A revoked token or a failed refresh must not leave a cached assignment usable.
            launches = [];
        }
        this.lastSynced = performance.now();

        for (const [id, server] of this.running) {
            const unchanged = launches.some((launch) => launch.id === id && sameLaunch(launch, server.launch));
            if (server.isClosed() || !unchanged) this.stop(id);
        }

        for (const launch of launches) {
            if (this.stopped) return;
            if (this.running.has(launch.id)) continue;

            const client = this.clientFor(launch, remote);
            this.starting = client;
            try {
                const server = await start(launch, client);
                if (this.stopped) return;
                await reportTools(remote, server);
                if (this.stopped) return;
                log(`started \`${launch.slug}\` with ${server.tools.length} tool(s)${launch.localOnly ? ", kept local" : ""}`);
                this.running.set(launch.id, server);
            } catch (error) {
                if (this.stopped) return;
                const reason = describeError(error);
                log(`\`${launch.slug}\` did not start: ${reason}`);
                // A local-only server reports nothing, not even why it failed to start.
                if (!launch.localOnly) {
                    await remote
                        .reportStartFailure(launch.id, reason)
                        .catch((error) => log(`could not report the failure of \`${launch.slug}\`: ${describeError(error)}`));
                }
            } finally {
                this.starting = null;
            }
        }
    }

    /** Closing the session closes the child's pipes and, if it lingers, kills it. */
    private stop(id: number): void {
        const server = this.running.get(id);
        if (!server) return;
        this.running.delete(id);

        const stopped = server.client
            .close()
            .catch(() => {})
            .finally(() => this.stopping.delete(stopped));
        this.stopping.add(stopped);
    }
}

function log(message: string): void {
    console.error(`mcp-manager-bridge: ${message}`);
}

async function reportTools(remote: Remote, { launch, client, tools }: RunningServer): Promise<void> {
    if (launch.localOnly) return;
    await remote
        .reportTools(launch.id, tools, client.getNegotiatedProtocolVersion() ?? null)
        .catch((error) => log(`could not report tools of \`${launch.slug}\`: ${describeError(error)}`));
}

function sameLaunch(a: LocalServerLaunch, b: LocalServerLaunch): boolean {
    const comparable = (launch: LocalServerLaunch) =>
        JSON.stringify({ ...launch, env: Object.entries(launch.env).sort(([a], [b]) => (a < b ? -1 : 1)) });
    return comparable(a) === comparable(b);
}

async function start(launch: LocalServerLaunch, client: Client): Promise<RunningServer> {
    const inherited = Object.fromEntries(
        Object.entries(process.env).filter(
            (entry): entry is [string, string] => entry[1] !== undefined && !entry[0].toUpperCase().startsWith("MCP_MANAGER_"),
        ),
    );
    const transport = new StdioClientTransport({
        command: launch.command,
        args: launch.args,
        env: { ...inherited, ...launch.env },
        cwd: launch.cwd ?? undefined,
        stderr: "inherit",
    });
    let closed = false;
    client.onclose = () => {
        closed = true;
    };

    const deadline = AbortSignal.timeout(STARTUP_TIMEOUT_MS);
    const handshake = async () => {
        try {
            await client.connect(transport, { signal: deadline, timeout: STARTUP_TIMEOUT_MS });
        } catch (error) {
            const couldNotSpawn = typeof error === "object" && error !== null && "syscall" in error;
            throw new Error(
                couldNotSpawn
                    ? `could not run \`${launch.command}\`: ${describeError(error)}`
                    : `MCP handshake failed: ${describeError(error)}`,
            );
        }
        try {
            if (!client.getServerCapabilities()?.tools) return [];
            return (await client.listTools({}, { timeout: STARTUP_TIMEOUT_MS, signal: deadline })).tools;
        } catch (error) {
            throw new Error(`could not list tools: ${describeError(error)}`);
        }
    };

    try {
        const tools = await handshake();
        return { launch, client, tools, isClosed: () => closed };
    } catch (error) {
        await client.close().catch(() => {});
        throw deadline.aborted ? new Error(`no MCP handshake within ${STARTUP_TIMEOUT_MS / 1000} seconds`) : error;
    }
}
