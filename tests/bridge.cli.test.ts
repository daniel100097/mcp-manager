import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { Client, SERVER_INFO_META_KEY } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { version as appVersion } from "../package.json";
import { USAGE } from "../src/bridge/options";
import { BRIDGE_COMMAND, echoLaunch, eventually, FakeRemote, isAlive, TOKEN, textOf } from "./helpers.bridge";

let remote: FakeRemote;
let scratch: string;

beforeEach(() => {
    remote = new FakeRemote();
    scratch = mkdtempSync(join(realpathSync(tmpdir()), "mcpm-bridge-cli-"));
});

afterEach(async () => {
    await remote.stop();
    rmSync(scratch, { recursive: true, force: true });
});

/** The environment of a shell that knows nothing about mcp-manager. */
function shellEnv(extra: Record<string, string> = {}): Record<string, string> {
    const inherited = Object.entries(process.env).filter(
        (entry): entry is [string, string] => entry[1] !== undefined && !entry[0].startsWith("MCP_MANAGER_"),
    );
    return { ...Object.fromEntries(inherited), ...extra };
}

/** Runs `mcp-manager-bridge` to its end. */
async function runBridge(args: string[], env: Record<string, string> = {}) {
    const child = Bun.spawn([...BRIDGE_COMMAND, ...args], {
        cwd: scratch,
        env: shellEnv(env),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
    ]);
    return { exitCode, stdout, stderr };
}

test("bridge prints its help", async () => {
    expect(await runBridge(["--help"])).toEqual({ exitCode: 0, stdout: `${USAGE}\n`, stderr: "" });
    // Help wins over everything else on the command line.
    expect((await runBridge(["--url", "https://mcp.example.com", "-h"])).stdout).toBe(`${USAGE}\n`);
});

test("the bridge accepts legacy invocations and has no server commands", async () => {
    expect((await runBridge(["bridge", "--help"])).stdout).toBe(`${USAGE}\n`);
    for (const command of ["serve", "key:generate", "user:create"]) {
        const result = await runBridge([command]);
        expect(result.exitCode).toBe(2);
        expect(result.stdout).toBe("");
        expect(result.stderr).toContain("Unknown option");
    }
});

test("bridge exits with a usage error when it is not told where to connect", async () => {
    const missing = await runBridge([]);
    expect(missing).toEqual({ exitCode: 2, stdout: "", stderr: `Set --url or MCP_MANAGER_URL to your mcp-manager URL.\n\n${USAGE}\n` });

    const unknown = await runBridge(["--verbose"]);
    expect(unknown.exitCode).toBe(2);
    expect(unknown.stderr).toStartWith("Unknown option `--verbose`.");
});

// Running from source, Bun itself reads these files before the bridge gets a say, so this needs a build.
test.skipIf(!process.env.MCPM_BRIDGE_BINARY)(
    "a compiled bridge leaves the .env and bunfig.toml of the repository it runs in alone",
    async () => {
        writeFileSync(join(scratch, ".env"), "MCP_MANAGER_URL=https://from-dotenv.example\nMCP_MANAGER_TOKEN=mcpm_mt_dotenv\n");
        writeFileSync(join(scratch, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
        writeFileSync(join(scratch, "preload.ts"), 'console.log("preloaded");\n');

        const started = await runBridge(["--agent", "codex"]);
        expect(started).toEqual({ exitCode: 2, stdout: "", stderr: `Set --url or MCP_MANAGER_URL to your mcp-manager URL.\n\n${USAGE}\n` });
    },
);

test("bridge exits with the gateway's answer when its token is refused", async () => {
    const refused = await runBridge(["--url", remote.url, "--agent", "codex"], { MCP_MANAGER_TOKEN: "mcpm_mt_wrong" });

    expect(refused.exitCode).toBe(1);
    expect(refused.stdout).toBe("");
    expect(refused.stderr).toStartWith(`mcp-manager-bridge: could not connect to the gateway at ${remote.url}: `);
    expect(refused.stderr).toContain("Invalid machine token.");
});

test("bridge serves an agent over stdio: gateway tools, local tools and the project of its repository", async () => {
    const repository = join(scratch, "My App");
    mkdirSync(join(repository, ".git"), { recursive: true });
    mkdirSync(join(repository, "src"));
    const pidFile = join(scratch, "echo.pid");
    remote.servers = [
        echoLaunch(1, "echo", { env: { ECHO_GREETING: "hello from the vault", ECHO_PID_FILE: pidFile } }),
        echoLaunch(2, "vault", { local_only: true, env: { ECHO_GREETING: "kept on this machine" } }),
    ];

    // The agent's side: it starts the bridge as a stdio MCP server, here from a subdirectory of the repository.
    const transport = new StdioClientTransport({
        command: BRIDGE_COMMAND[0]!,
        args: [...BRIDGE_COMMAND.slice(1), "--url", `${remote.url}/mcp`, "--agent", "Codex"],
        env: shellEnv({ MCP_MANAGER_TOKEN: TOKEN }),
        cwd: join(repository, "src"),
        stderr: "pipe",
    });
    let stderr = "";
    transport.stderr?.on("data", (chunk) => {
        stderr += chunk;
    });
    const agent = new Client({ name: "test-agent", version: "1.0.0" });
    let bridgePid = 0;

    try {
        await agent.connect(transport);
        bridgePid = transport.pid ?? 0;
        expect(agent.getServerVersion()).toMatchObject({ name: "mcp-manager-bridge", version: appVersion });
        expect(agent.getServerCapabilities()).toEqual({ tools: { listChanged: true }, prompts: {}, resources: {} });
        expect(agent.getInstructions()).toBe(
            "Local bridge to an mcp-manager gateway. Tools are scoped by machine and project; some run on this machine.\nLocal only — Echo (vault)",
        );

        const { tools } = await agent.listTools();
        expect(tools.map((tool) => tool.name)).toEqual(["remote_ping", "echo", "vault__echo"]);
        expect(tools.every((tool) => tool._meta === undefined)).toBe(true);

        const local = (await agent.callTool({ name: "echo", arguments: {} })) as CallToolResult;
        expect(textOf(local)).toBe("hello from the vault");
        const localOnly = (await agent.callTool({ name: "vault__echo" })) as CallToolResult;
        expect(textOf(localOnly)).toBe("kept on this machine");
        const proxied = (await agent.callTool({ name: "remote_ping", arguments: { text: "hi" } })) as CallToolResult;
        expect(textOf(proxied)).toBe('pong from the gateway: {"text":"hi"}');

        // Only the supervised local call was authorized and reported; the gateway ran only its own tool.
        expect(remote.authorizations).toEqual([{ call_id: 1, body: { tool: "echo", arguments: {} } }]);
        expect(await eventually(() => remote.outcomes.get(1))).toMatchObject({ status: "ok", is_error: false, error: null });
        expect(remote.gatewayCalls).toEqual([{ name: "remote_ping", arguments: { text: "hi" } }]);
        expect([...remote.toolReports.keys()]).toEqual([1]);

        // Every request names the machine token, the agent and the repository the bridge was started in.
        for (const path of ["/mcp", "/bridge/servers", "/bridge/servers/1/tools", "/bridge/tool-calls", "/bridge/tool-calls/1"]) {
            const request = remote.requestsTo(path).find((request) => request.method !== "GET" || path !== "/mcp");
            expect(request?.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
            expect(request?.headers.get("x-mcp-agent")).toBe("Codex");
            expect(request?.headers.get("x-mcp-project")).toBe("my-app");
            expect(request?.headers.get("x-mcp-project-path")).toBe(repository);
            expect(request?.headers.get("x-mcp-bridge")).toMatch(/^\d+\.\d+\.\d+$/);
        }
        expect(remote.requestsTo("/bridge/servers/1/tools")[0]?.method).toBe("PUT");
        expect(remote.requestsTo("/bridge/tool-calls")[0]?.method).toBe("POST");
        expect(remote.requestsTo("/bridge/tool-calls/1")[0]?.method).toBe("PATCH");
    } finally {
        // Closing the agent's end stops the bridge; the transport kills it by PID should it linger.
        await agent.close();
    }

    // The bridge is gone, took its local servers down with it and kept its log off the MCP channel.
    expect(bridgePid).toBeGreaterThan(0);
    expect(isAlive(bridgePid)).toBe(false);
    const echoPid = Number(readFileSync(pidFile, "utf8"));
    await eventually(() => !isAlive(echoPid));
    expect(stderr).toContain("mcp-manager-bridge: project `my-app`");
    expect(stderr).toContain("mcp-manager-bridge: started `echo` with 1 tool(s)");
    expect(stderr).toContain("mcp-manager-bridge: started `vault` with 1 tool(s), kept local");
}, 30_000);

for (const version of ["2025-11-25", "2026-07-28"]) {
    test(`bridge serves structured results to a ${version} agent through a modern-only gateway`, async () => {
        remote.require2026 = true;
        remote.remoteTools = [{ name: "count", inputSchema: { type: "object" }, outputSchema: { type: "integer" } }];
        const modern = version === "2026-07-28";
        const agent = new Client(
            { name: "test-agent", version: "1.0.0" },
            { versionNegotiation: { mode: modern ? { pin: version } : "legacy" } },
        );
        const transport = new StdioClientTransport({
            command: BRIDGE_COMMAND[0]!,
            args: [...BRIDGE_COMMAND.slice(1), "--url", remote.url, "--agent", "codex"],
            env: shellEnv({ MCP_MANAGER_TOKEN: TOKEN }),
            cwd: scratch,
            stderr: "pipe",
        });
        try {
            await agent.connect(transport);
            expect(agent.getNegotiatedProtocolVersion()).toBe(version);
            const { tools } = await agent.listTools();
            expect(tools[0]?.outputSchema?.type).toBe(modern ? "integer" : "object");
            const result = await agent.callTool({ name: "count" });
            expect(result.structuredContent).toEqual(modern ? 3 : { result: 3 });
            expect(textOf(result)).toBe("3");
            if (modern) expect(result._meta?.[SERVER_INFO_META_KEY]).toMatchObject({ name: "mcp-manager-bridge", version: appVersion });
            else expect(result._meta?.[SERVER_INFO_META_KEY]).toBeUndefined();
            const methods = remote.requestsTo("/mcp").map((request) => request.headers.get("mcp-method"));
            // Stdio negotiation can start a disposable discovery process before the session.
            expect(methods[0]).toBe("server/discover");
            expect(methods.filter((method) => method !== "server/discover")).toEqual(["tools/list", "tools/call"]);
        } finally {
            await agent.close();
        }
    }, 15000);
}

test("bridge stops its local servers when it is told to terminate", async () => {
    const pidFile = join(scratch, "echo.pid");
    remote.servers = [echoLaunch(1, "echo", { env: { ECHO_PID_FILE: pidFile } })];

    const bridge = Bun.spawn([...BRIDGE_COMMAND, "--url", remote.url, "--token", TOKEN, "--agent", "codex"], {
        cwd: scratch,
        env: shellEnv(),
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
    });

    try {
        // Local servers start right away, before the agent asks for anything.
        await eventually(() => remote.toolReports.has(1), 20_000);
        const echoPid = Number(readFileSync(pidFile, "utf8"));
        expect(isAlive(echoPid)).toBe(true);

        bridge.kill("SIGTERM");
        expect(await bridge.exited).toBe(0);
        expect(isAlive(echoPid)).toBe(false);
        expect(await new Response(bridge.stdout).text()).toBe("");
    } finally {
        bridge.kill("SIGKILL");
    }
}, 30_000);

test("the bridge can print its version and check assigned servers without starting a stdio session", async () => {
    expect(await runBridge(["--version"])).toEqual({ exitCode: 0, stdout: `mcp-manager-bridge ${appVersion}\n`, stderr: "" });
    const flags = ["--check", "--url", remote.url, "--agent", "codex"];
    const env = { MCP_MANAGER_TOKEN: TOKEN };
    const pidFile = join(scratch, "checked.pid");
    remote.servers = [echoLaunch(1, "checked", { env: { ECHO_PID_FILE: pidFile } })];
    const good = await runBridge(flags, env);
    expect(good.exitCode).toBe(0);
    expect(good.stdout).toBe("");
    expect(good.stderr).toContain("Machine Laptop · agent codex · project editor");
    expect(good.stderr).toContain("Gateway returned 2 tool(s)");
    expect(good.stderr).not.toContain(TOKEN);
    expect(isAlive(Number(readFileSync(pidFile, "utf8")))).toBe(false);

    remote.servers = [echoLaunch(2, "broken", { command: "/nonexistent/mcp-server", args: [] })];
    const bad = await runBridge(flags, env);
    expect(bad.exitCode).toBe(1);
    expect(bad.stderr).toContain("did not start");
});

function startAgent(agent: Client) {
    return agent.connect(
        new StdioClientTransport({
            command: BRIDGE_COMMAND[0]!,
            args: BRIDGE_COMMAND.slice(1),
            env: shellEnv({
                MCP_MANAGER_URL: remote.url,
                MCP_MANAGER_AGENT: "codex",
                MCP_MANAGER_TOKEN: TOKEN,
                MCP_MANAGER_PROJECT: "project",
            }),
            cwd: scratch,
            stderr: "pipe",
        }),
    );
}

test("a local process gets explicit settings without the bridge's own connection details", async () => {
    remote.servers = [echoLaunch(1, "echo", { env: { MCP_MANAGER_AGENT: "child" } })];
    const agent = new Client({ name: "test-agent", version: "1.0.0" });
    try {
        await startAgent(agent);
        const result = await agent.callTool({ name: "echo" });
        expect(JSON.parse(textOf(result)).managerEnv).toEqual({ MCP_MANAGER_AGENT: "child" });
        expect(remote.requestsTo("/bridge/revision")).toHaveLength(1);
        await agent.callTool({ name: "mcp_manager__unknown" });
        await Bun.sleep(50);
        expect(remote.requestsTo("/bridge/revision")).toHaveLength(1);
    } finally {
        await agent.close();
    }
});

for (const mode of ["legacy", "auto"] as const) {
    test(`a client in ${mode} mode gets tool changes from a child and the gateway after management calls`, async () => {
        remote.revision = "original";
        remote.remoteTools.push({ name: "mcp_manager__sync_server", inputSchema: { type: "object" } });
        remote.servers = [echoLaunch(4, "echo", { env: { ECHO_NEXT_TOOL: "updated", ECHO_INSTRUCTIONS: "Use for testing." } })];
        const updates: string[][] = [];
        const agent = new Client(
            { name: "test-agent", version: "1.0.0" },
            {
                versionNegotiation: { mode },
                listChanged: { tools: { debounceMs: 1, onChanged: (_, tools) => updates.push((tools ?? []).map(({ name }) => name)) } },
            },
        );
        try {
            await startAgent(agent);
            expect((await agent.listTools()).tools.map(({ name }) => name)).toContain("echo");
            expect(remote.toolReports.get(4)).not.toHaveProperty("instructions");
            expect(agent.getInstructions()).not.toContain("Use for testing.");
            await agent.callTool({ name: "echo" });
            await eventually(() => updates.find((items) => items.includes("updated")));
            expect(remote.requestsTo("/bridge/servers/4/tools")).toHaveLength(2);
            expect(remote.toolReports.get(4)).not.toHaveProperty("instructions");
            remote.revision = "changed";
            remote.remoteTools.push({ name: "new_tool", inputSchema: { type: "object" } });
            await agent.callTool({ name: "mcp_manager__sync_server" });
            await eventually(() => updates.find((items) => items.includes("new_tool")));
        } finally {
            await agent.close();
        }
    }, 15_000);
}

test("agents can read scoped gateway and local prompts, resources and templates with a fresh assignment check", async () => {
    remote.instructions = "Use the assigned wiki.";
    remote.catalog = true;
    const vault = echoLaunch(1, "vault", {
        agent_hint: "Find private notes.",
        local_only: true,
        offer_prompts: true,
        offer_resources: true,
        env: { ECHO_CATALOG: "doc://vault", ECHO_INSTRUCTIONS: "Private", ECHO_GREETING: "Private" },
    });
    remote.servers = [vault, echoLaunch(2, "off", { env: { ECHO_CATALOG: "doc://off" } })];
    const agent = new Client({ name: "test-agent", version: "1.0.0" });
    try {
        await startAgent(agent);
        expect(agent.getInstructions()).toBe("Use the assigned wiki.\nLocal only — Echo (vault): Find private notes.");
        expect((await agent.listPrompts()).prompts.map(({ name }) => name)).toEqual(["guide", "vault__guide"]);
        expect((await agent.getPrompt({ name: "guide", arguments: { topic: "wiki" } })).messages[0]?.content).toMatchObject({
            text: "Gateway wiki",
        });
        expect((await agent.getPrompt({ name: "vault__guide", arguments: { topic: "private" } })).messages[0]?.content).toMatchObject({
            text: "Local guide private",
        });
        expect((await agent.listResources()).resources.map(({ uri }) => uri)).toEqual(["doc://gateway", "doc://vault"]);
        expect((await agent.listResourceTemplates()).resourceTemplates.map(({ uriTemplate }) => uriTemplate)).toEqual([
            "doc://gateway/{id}",
            "doc://vault/{id}",
        ]);
        for (const uri of ["doc://gateway", "doc://gateway/3"])
            expect((await agent.readResource({ uri })).contents).toEqual([{ uri, text: "Gateway document" }]);
        for (const uri of ["doc://vault", "doc://vault/3"])
            expect((await agent.readResource({ uri })).contents).toEqual([{ uri, text: "Local document" }]);
        await expect(agent.readResource({ uri: "file:///etc/hosts" })).rejects.toThrow("Not available");
        await expect(agent.readResource({ uri: "doc://off" })).rejects.toThrow("Not available");
        remote.servers = [vault, echoLaunch(3, "collision", { offer_resources: true, env: { ECHO_CATALOG: "doc://vault" } })];
        await expect(agent.readResource({ uri: "doc://vault" })).rejects.toThrow("Not available");
        await expect(agent.readResource({ uri: "doc://vault/13" })).rejects.toThrow("Not available");
        remote.servers = [];
        await expect(agent.readResource({ uri: "doc://vault/12" })).rejects.toThrow("Not available");
        await expect(agent.getPrompt({ name: "vault__guide", arguments: { topic: "private" } })).rejects.toThrow("Not available");
        expect(remote.catalogCalls).toEqual(["guide", "doc://gateway", "doc://gateway/3"]);
        expect(remote.toolReports.has(1)).toBe(false);
    } finally {
        await agent.close();
    }
}, 15_000);
