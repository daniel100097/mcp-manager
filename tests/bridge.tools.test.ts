import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseOptions } from "../src/bridge/options";
import { Remote } from "../src/bridge/remote";
import { Bridge, mcpServer } from "../src/bridge/server";
import { matchesResourceTemplate } from "../src/server/domain/mcp";
import { ECHO_SERVER, echoLaunch, eventually, FakeRemote, isAlive, TOKEN, textOf } from "./helpers.bridge";

let remote: FakeRemote;
let bridges: Bridge[];
let scratch: string;

beforeEach(() => {
    remote = new FakeRemote();
    bridges = [];
    scratch = mkdtempSync(join(realpathSync(tmpdir()), "mcpm-bridge-tools-"));
});

afterEach(async () => {
    // Stops the child processes each bridge started.
    await Promise.all(bridges.map((bridge) => bridge.shutdown()));
    await remote.stop();
    rmSync(scratch, { recursive: true, force: true });
});

async function connect(): Promise<Bridge> {
    const options = parseOptions(["--url", remote.url, "--token", TOKEN, "--agent", "codex"], () => undefined);
    const bridge = new Bridge(await Remote.connect(options));
    bridges.push(bridge);
    return bridge;
}

const names = (tools: { name: string }[]) => tools.map((tool) => tool.name);

const pidFrom = (file: string) => Number(readFileSync(file, "utf8"));

test("resource reads stay within a declared template with bounded, unambiguous parameters", () => {
    expect(matchesResourceTemplate("doc://notes/{folder}/{file}{?lang,rev}", "doc://notes/team/guide?lang=en&rev=1")).toBe(true);
    expect(matchesResourceTemplate("doc://notes/{+path}", "doc://notes/team/guide")).toBe(true);
    expect(matchesResourceTemplate("doc://notes/{id}", "doc://notes/team/guide")).toBe(false);
    expect(matchesResourceTemplate("doc://notes/{+path}", "doc://notes/%2e%2e/private")).toBe(false);
    expect(matchesResourceTemplate("doc://notes/{id}", "doc://notes/secret%2Fname")).toBe(false);
    expect(matchesResourceTemplate("{+uri}", "file:///etc/hosts")).toBe(false);
    expect(matchesResourceTemplate("doc://notes/{a}{b}", "doc://notes/test")).toBe(false);
    expect(matchesResourceTemplate("doc://notes/{id", "doc://notes/test")).toBe(false);
});

test("bridge runs assigned local servers under remote policy and audit", async () => {
    remote.servers = [echoLaunch(1, "echo"), echoLaunch(2, "broken", { command: "/nonexistent/mcp-server", args: [] })];
    const bridge = await connect();

    const tools = await bridge.tools();
    expect(names(tools)).toEqual(["remote_ping", "echo"]);
    // The marker that told the bridge where the tool runs is gone, the rest of the definition is untouched.
    expect(tools[1]).toEqual({
        name: "echo",
        description: "Echo a greeting",
        inputSchema: { type: "object", properties: { delay_ms: { type: "number" } } },
        annotations: { readOnlyHint: true },
    });

    expect(remote.toolReports.get(1)).toEqual({ tools: [tools[1]], protocol_version: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
    expect(remote.toolReports.get(2)).toEqual({ error: expect.stringContaining("/nonexistent/mcp-server") });

    const result = await bridge.call({ name: "echo" });
    expect(textOf(result)).toBe("hello from the vault");
    expect(remote.gatewayCalls).toEqual([]);

    expect(remote.authorizations).toEqual([{ call_id: 1, body: { tool: "echo", arguments: null } }]);
    const outcome = await eventually(() => remote.outcomes.get(1));
    expect(outcome).toEqual({
        status: "ok",
        duration_ms: expect.any(Number),
        response_bytes: JSON.stringify(result.content).length,
        is_error: false,
        error: null,
    });

    for (const request of remote.requests.filter((request) => request.method !== "GET" || request.path !== "/mcp")) {
        expect(request.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
        expect(request.headers.get("x-mcp-agent")).toBe("codex");
        expect(request.headers.get("x-mcp-bridge")).toMatch(/^\d+\.\d+\.\d+$/);
        expect(request.headers.get("user-agent")).toStartWith("mcp-manager-bridge/");
        expect(request.headers.has("x-mcp-project")).toBe(false);
    }

    remote.disabledTools.add("echo");
    const denied = await bridge.call({ name: "echo", arguments: { delay_ms: 0 } });
    expect(denied.isError).toBe(true);
    expect(textOf(denied)).toBe("Tool `echo` is disabled on its MCP server.");
    expect(remote.outcomes.size).toBe(1);
});

test("bridge passes local-only tools through without telling the remote", async () => {
    const pidFile = join(scratch, "vault.pid");
    const vault = echoLaunch(3, "vault", { local_only: true, env: { ECHO_GREETING: "kept on this machine", ECHO_PID_FILE: pidFile } });
    // A supervised server has a tool of the same name, so the local-only one is told apart by its prefix.
    remote.servers = [vault, echoLaunch(1, "echo")];
    const bridge = await connect();

    expect(names(await bridge.tools())).toEqual(["remote_ping", "echo", "vault__echo"]);

    const result = await bridge.call({ name: "vault__echo" });
    expect(textOf(result)).toBe("kept on this machine");

    // Give a report that should never be sent the time it would need to arrive.
    await Bun.sleep(300);
    expect([...remote.toolReports.keys()]).toEqual([1]);
    expect(remote.authorizations).toEqual([]);
    expect(remote.outcomes.size).toBe(0);
    expect(remote.gatewayCalls).toEqual([]);
    expect(remote.requests.filter((request) => request.method !== "GET" && request.path.startsWith("/bridge/")).length).toBe(1);

    // The server-level switch is still the remote's: once disabled, the bridge stops offering its tools.
    const pid = pidFrom(pidFile);
    expect(isAlive(pid)).toBe(true);
    remote.servers = [echoLaunch(1, "echo")];
    expect(names(await bridge.tools())).toEqual(["remote_ping", "echo"]);
    await eventually(() => !isAlive(pid));

    const gone = await bridge.call({ name: "vault__echo" });
    expect(textOf(gone)).toBe("Tool not found or invalid tool name.");
});

test("bridge stops a local-only server shortly after the remote takes it away, without a new tool list", async () => {
    remote.servers = [echoLaunch(3, "vault", { local_only: true })];
    const bridge = await connect();
    expect(names(await bridge.tools())).toEqual(["remote_ping", "echo"]);
    const listed = remote.requestsTo("/bridge/servers").length;

    // A fresh look at the assignments is good for a while, so calls do not ask the remote each time.
    expect(textOf(await bridge.call({ name: "echo" }))).toBe("hello from the vault");
    expect(remote.requestsTo("/bridge/servers").length).toBe(listed);

    remote.servers = [];
    const realNow = performance.now;
    performance.now = () => realNow.call(performance) + 31_000;
    try {
        const refused = await bridge.call({ name: "echo" });
        expect(refused.isError).toBe(true);
        expect(textOf(refused)).toBe("The local MCP server for this tool is not running on this machine.");
    } finally {
        performance.now = realNow;
    }
});

test("bridge keeps looking for changes after a gateway that could announce them was briefly unreachable", async () => {
    remote.remoteTools.push({ name: "mcp_manager__get_setup", inputSchema: { type: "object" } });
    remote.revision = "before";
    remote.accessEndsInMs = 200;
    const bridge = await connect();
    const announced = spyOn(mcpServer(bridge), "sendToolListChanged").mockResolvedValue();
    const checks = () => remote.requestsTo("/bridge/revision").length;
    await eventually(() => checks() === 1);

    // A proxy answers 404 while the gateway behind it restarts, like a gateway too old to have a revision.
    remote.revision = undefined;
    await bridge.call({ name: "mcp_manager__get_setup" });
    await eventually(() => checks() === 2);
    // An access end that passes meanwhile does not make the bridge ask over and over.
    await Bun.sleep(300);
    expect(checks()).toBe(2);

    remote.revision = "after";
    remote.accessEndsInMs = null;
    await bridge.call({ name: "mcp_manager__get_setup" });
    await eventually(() => announced.mock.calls.length === 1);
    expect(checks()).toBe(3);
});

test("bridge names local-only tools like the gateway does and keeps them clear of the remote's names", async () => {
    remote.remoteTools.push({ name: "echo", description: "The gateway's own echo", inputSchema: { type: "object" } });
    remote.servers = [
        echoLaunch(4, "zeta", { local_only: true, tool_prefix: "z" }),
        echoLaunch(5, "notes", { local_only: true }),
        echoLaunch(6, "alpha", { local_only: true, env: { ECHO_TOOL_NAME: "Read File!" } }),
    ];
    const bridge = await connect();

    // Servers come in slug order; a prefix always applies, a slug only where the bare name is taken.
    expect(names(await bridge.tools())).toEqual(["remote_ping", "echo", "read_file", "notes__echo", "z__echo"]);

    expect(textOf(await bridge.call({ name: "notes__echo" }))).toBe("hello from the vault");
    expect(textOf(await bridge.call({ name: "echo", arguments: { a: 1 } }))).toBe('pong from the gateway: {"a":1}');
    expect(remote.gatewayCalls).toEqual([{ name: "echo", arguments: { a: 1 } }]);
});

test("bridge forwards remote tools to the gateway and hides local tools that do not run here", async () => {
    remote.remoteTools.push(
        { name: "ghost", inputSchema: { type: "object" }, _meta: { "io.mcp-manager/local": { server_id: 99, upstream_name: "ghost" } } },
        { name: "upload", inputSchema: { type: "object" }, _meta: { "io.mcp-manager/uploadFields": ["file"] }, title: "Upload" },
    );
    const bridge = await connect();

    // Calling before listing works too: an agent may remember a tool from an earlier session.
    const result = await bridge.call({ name: "remote_ping", arguments: { text: "hi" }, _meta: { progressToken: 7, trace: "abc" } });
    expect(textOf(result)).toBe('pong from the gateway: {"text":"hi"}');
    expect(remote.gatewayCalls).toEqual([{ name: "remote_ping", arguments: { text: "hi" }, _meta: { trace: "abc" } }]);

    const tools = await bridge.tools();
    expect(names(tools)).toEqual(["remote_ping", "upload"]);
    expect(tools[1]).toEqual({
        name: "upload",
        inputSchema: { type: "object" },
        _meta: { "io.mcp-manager/uploadFields": ["file"] },
        title: "Upload",
    });
});

test("bridge speaks MCP 2026-07-28 to a gateway that accepts nothing else", async () => {
    remote.require2026 = true;
    remote.remoteTools.push({ name: "count", inputSchema: { type: "object" }, outputSchema: { type: "integer" } });
    remote.servers = [echoLaunch(1, "echo"), echoLaunch(3, "vault", { local_only: true })];
    const bridge = await connect();

    // Keep native structured output until the stdio server knows the agent’s protocol version.
    const tools = await bridge.tools();
    expect(names(tools)).toEqual(["remote_ping", "count", "echo", "vault__echo"]);
    expect(tools[1]).toEqual({ name: "count", inputSchema: { type: "object" }, outputSchema: { type: "integer" } });
    expect(tools[2]?._meta).toBeUndefined();

    expect(await bridge.call({ name: "count" })).toMatchObject({ structuredContent: 3 });
    expect(await bridge.call({ name: "remote_ping", arguments: { text: "hi" } })).toMatchObject({
        content: [{ type: "text", text: 'pong from the gateway: {"text":"hi"}' }],
    });
    expect(textOf(await bridge.call({ name: "echo" }))).toBe("hello from the vault");
    expect(await eventually(() => remote.outcomes.get(1))).toMatchObject({ status: "ok" });

    // Names that cannot be a header as they are still reach the gateway, which knows no such tool.
    const unknown = await bridge.call({ name: "grüße " });
    expect(unknown.isError).toBe(true);
    expect(remote.gatewayCalls.at(-1)).toEqual({ name: "grüße ", arguments: undefined });
});

test("bridge discovers a modern-only local server and reports the negotiated version", async () => {
    remote.servers = [echoLaunch(1, "echo", { env: { ECHO_MODERN_ONLY: "1", ECHO_GREETING: "ready" } })];
    const bridge = await connect();
    expect(names(await bridge.tools())).toContain("echo");
    expect(remote.toolReports.get(1)?.protocol_version).toBe("2026-07-28");
    expect(textOf(await bridge.call({ name: "echo" }))).toBe("ready");
});

test("bridge launches local servers with their arguments, environment and working directory", async () => {
    process.env.MCPM_BRIDGE_TEST_INHERITED = "from the shell";
    remote.servers = [echoLaunch(1, "echo", { args: [ECHO_SERVER, "--verbose", "two words"], env: {}, cwd: scratch })];
    const bridge = await connect();
    await bridge.tools();

    // Like a command typed into this shell, the server also sees the environment the bridge was started in.
    const startedAs = JSON.parse(textOf(await bridge.call({ name: "echo" })));
    delete process.env.MCPM_BRIDGE_TEST_INHERITED;
    expect(startedAs).toEqual({ cwd: scratch, args: ["--verbose", "two words"], inherited: "from the shell", managerEnv: {} });
});

test("bridge restarts a local server whose definition changed", async () => {
    const pidFile = join(scratch, "echo.pid");
    remote.servers = [echoLaunch(1, "echo", { env: { ECHO_GREETING: "first", ECHO_PID_FILE: pidFile } })];
    const bridge = await connect();

    await bridge.tools();
    expect(textOf(await bridge.call({ name: "echo" }))).toBe("first");
    const firstPid = pidFrom(pidFile);

    // An unchanged definition keeps its process, whatever order the remote lists the environment in.
    remote.servers = [echoLaunch(1, "echo", { env: { ECHO_PID_FILE: pidFile, ECHO_GREETING: "first" } })];
    await bridge.tools();
    expect(pidFrom(pidFile)).toBe(firstPid);
    expect(isAlive(firstPid)).toBe(true);

    remote.servers = [echoLaunch(1, "echo", { env: { ECHO_GREETING: "second", ECHO_PID_FILE: pidFile } })];
    await bridge.tools();
    expect(textOf(await bridge.call({ name: "echo" }))).toBe("second");
    expect(pidFrom(pidFile)).not.toBe(firstPid);
    await eventually(() => !isAlive(firstPid));
});

test("bridge reports a local tool that does not answer in time as a timeout", async () => {
    remote.servers = [echoLaunch(1, "echo", { timeout_ms: 150 })];
    const bridge = await connect();
    await bridge.tools();

    const result = await bridge.call({ name: "echo", arguments: { delay_ms: 2_000 } });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("The local tool did not answer within 150 ms.");

    expect(remote.authorizations[0]?.body).toEqual({ tool: "echo", arguments: { delay_ms: 2_000 } });
    expect(await eventually(() => remote.outcomes.get(1))).toEqual({
        status: "timeout",
        duration_ms: expect.any(Number),
        response_bytes: 0,
        is_error: true,
        error: "The local tool did not answer within 150 ms.",
    });
});

test("bridge stops its local servers on shutdown", async () => {
    const pidFile = join(scratch, "echo.pid");
    remote.servers = [echoLaunch(1, "echo", { env: { ECHO_PID_FILE: pidFile } })];
    const bridge = await connect();
    await bridge.tools();
    const pid = pidFrom(pidFile);
    expect(isAlive(pid)).toBe(true);

    await bridge.shutdown();
    expect(isAlive(pid)).toBe(false);
});

test("bridge refuses to start without a gateway that accepts its token", async () => {
    const options = parseOptions(["--url", remote.url, "--token", "mcpm_mt_wrong", "--agent", "codex"], () => undefined);
    await expect(Remote.connect(options)).rejects.toThrow(`could not connect to the gateway at ${remote.url}: `);
});
