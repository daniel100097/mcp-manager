import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { eq } from "drizzle-orm";
import { version as appVersion } from "../package.json";
import { lastSeenBuffer } from "../src/server/audit";
import * as runtime from "../src/server/custom-tools/runtime";
import { JsToolError } from "../src/server/custom-tools/runtime";
import { db, machines, machineTokens, mcpAssignments, mcpServers, projects, users } from "../src/server/db";
import { setEnv } from "../src/server/env";
import { resetGatewayLimits } from "../src/server/gateway/context";
import { handleApiRequest } from "../src/server/http";
import { sessionPool, UpstreamMcpError } from "../src/server/upstream/client";
import { saveListedTools } from "../src/server/upstream/sync";
import { createMachine, createProject, createUser } from "./helpers";
import {
    activity,
    assign,
    CLIENT_IP,
    callTool,
    createCustomTool,
    createLocalServer,
    createServer,
    createToken,
    createTool,
    device,
    lastActivity,
    listedToolNames,
    listedTools,
    mcp,
    modernMcp,
    rpc,
    send,
    startUpstream,
    stubUpstreamCalls,
    watchExecutionCore,
} from "./helpers.gateway";
import { testEnv } from "./setup";

beforeEach(() => {
    resetGatewayLimits();
    watchExecutionCore();
});
afterEach(() => mock.restore());

const SERVER_META = { "io.modelcontextprotocol/serverInfo": { name: "mcp-manager", version: appVersion } };
const CLIENT_INFO = { capabilities: {}, clientInfo: { name: "test-client", version: "1.0.0" } };

/** A device whose machine has the server `yt` with the tool `yt__get_issue`. */
async function deviceWithTracker(options: Parameters<typeof device>[0] = {}) {
    const laptop = await device(options);
    const server = createServer(laptop.user, { name: "YouTrack", slug: "yt" });
    const tool = createTool(server, "get_issue", {
        exposedName: "yt__get_issue",
        rawDefinition: {
            name: "get_issue",
            description: "Fetch issue details",
            inputSchema: { type: "object", properties: { issue_id: { type: "string" } } },
        },
    });
    assign(server, laptop.machine);
    return { ...laptop, server, tool };
}

test("the gateway lists and calls tools, obeys the kill switches, discovers projects and records activity", async () => {
    expect((await send(null, "/mcp")).status).toBe(405);
    const anonymous = await mcp(null, "tools/list");
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("www-authenticate")).toBe("Bearer");

    const laptop = await deviceWithTracker({ agent: null });
    const upstreamCalls = stubUpstreamCalls();

    // A 2026-07-28 client lists the tools of its machine; the unknown project appears on that machine.
    const listed = await modernMcp(laptop, "tools/list", {}, { path: "/mcp?agent=codex&project=ACME-API" });
    expect(listed.status).toBe(200);
    const { tools } = (await listed.json()).result;
    expect(tools).toEqual([
        {
            name: "yt__get_issue",
            description: "Fetch issue details",
            inputSchema: { type: "object", properties: { issue_id: { type: "string" } } },
        },
    ]);

    // Older clients work without the routing headers and the per-request metadata.
    expect(await listedToolNames(laptop, { path: "/mcp?agent=codex&project=acme-api" })).toEqual(["yt__get_issue"]);

    const discovered = db.select().from(projects).where(eq(projects.projectKey, "acme-api")).get()!;
    expect(discovered).toMatchObject({ userId: laptop.user.id, machineId: laptop.machine.id, autoDiscovered: true, name: "acme-api" });

    // A call goes to the tool's server under its upstream name, and comes back as the server answered.
    const called = await modernMcp(
        laptop,
        "tools/call",
        { name: "yt__get_issue", arguments: { issue_id: "PROJ-42", api_token: "should-be-redacted" } },
        { path: "/mcp?agent=codex&project=acme-api" },
    );
    expect(called.status).toBe(200);
    expect((await called.json()).result).toEqual({
        resultType: "complete",
        _meta: SERVER_META,
        content: [{ type: "text", text: "Issue PROJ-42 OK" }],
        isError: false,
    });
    expect(upstreamCalls).toHaveBeenCalledTimes(1);
    const [connection, upstreamName, args] = upstreamCalls.mock.calls[0]!;
    expect(connection.id).toBe(laptop.server.id);
    expect(upstreamName).toBe("get_issue");
    expect(args).toEqual({ issue_id: "PROJ-42", api_token: "should-be-redacted" });

    const logged = lastActivity();
    expect(logged).toMatchObject({
        userId: laptop.user.id,
        source: "gateway",
        machineId: laptop.machine.id,
        machineName: laptop.machine.name,
        machineTokenId: laptop.token.id,
        projectId: discovered.id,
        projectKey: "acme-api",
        agentSlug: "codex",
        agentRaw: "codex",
        mcpMethod: "tools/call",
        targetKind: "mcp_server",
        mcpServerId: laptop.server.id,
        serverSlug: "yt",
        toolName: "yt__get_issue",
        status: "ok",
        requestSummary: { issue_id: "PROJ-42", api_token: "[REDACTED]" },
        responseSummary: { is_error: false, bytes: 43 },
        clientIp: CLIENT_IP,
    });

    // While the account is paused, tools are still listed, but no call goes through.
    db.update(users).set({ gatewayPaused: true }).where(eq(users.id, laptop.user.id)).run();
    expect(await listedToolNames(laptop, { path: "/mcp?agent=codex&project=acme-api" })).toEqual(["yt__get_issue"]);
    const paused = await callTool(laptop, "yt__get_issue", { issue_id: "PROJ-43" }, { path: "/mcp?agent=codex&project=acme-api" });
    expect(paused).toMatchObject({ failed: true, text: "Gateway is currently paused by the account owner." });
    expect(activity().filter((log) => log.status === "denied")).toHaveLength(1);
    expect(lastActivity()).toMatchObject({ status: "denied", targetKind: "builtin", toolName: "yt__get_issue" });

    // The same goes for a machine that is switched off.
    db.update(users).set({ gatewayPaused: false }).where(eq(users.id, laptop.user.id)).run();
    db.update(machines).set({ isEnabled: false }).where(eq(machines.id, laptop.machine.id)).run();
    const disabled = await callTool(laptop, "yt__get_issue", { issue_id: "PROJ-44" }, { path: "/mcp?agent=codex" });
    expect(disabled).toMatchObject({ failed: true, text: "This machine is currently disabled in mcp-manager." });
    expect(upstreamCalls).toHaveBeenCalledTimes(1);

    // A machine that is switched off discovers no projects either.
    await rpc(laptop, "tools/list", {}, { path: "/mcp?agent=codex&project=should-not-discover" });
    expect(db.select().from(projects).where(eq(projects.projectKey, "should-not-discover")).get()).toBeUndefined();
    expect(lastActivity().requestSummary).toEqual({ project_key_ignored: true });

    // When the token and the machine were last used is buffered, and written by the next flush.
    lastSeenBuffer.flush();
    expect(db.select().from(machineTokens).where(eq(machineTokens.id, laptop.token.id)).get()).toMatchObject({
        lastUsedAt: expect.any(Date),
        lastUsedIp: CLIENT_IP,
    });
    expect(db.select().from(machines).where(eq(machines.id, laptop.machine.id)).get()!.lastSeenAt).toBeInstanceOf(Date);
    expect(db.select().from(projects).where(eq(projects.id, discovered.id)).get()!.lastSeenAt).toBeInstanceOf(Date);

    // A tool name no tool can have is refused before any lookup, and cut short in the log.
    db.update(machines).set({ isEnabled: true }).where(eq(machines.id, laptop.machine.id)).run();
    const oversized = await callTool(laptop, "a".repeat(5000), {}, { path: "/mcp?agent=codex" });
    expect(oversized).toMatchObject({ failed: true, text: "Tool not found or invalid tool name." });
    expect(lastActivity().toolName).toHaveLength(255);

    // Browsers are turned away, and leave no project behind.
    const fromBrowser = await mcp(
        laptop,
        "tools/list",
        {},
        { path: "/mcp?agent=codex&project=from-a-browser", headers: { origin: "https://evil.example.com" } },
    );
    expect(fromBrowser.status).toBe(403);
    expect(db.select().from(projects).where(eq(projects.projectKey, "from-a-browser")).get()).toBeUndefined();
});

test("a call reaches a real upstream MCP server", async () => {
    setEnv(testEnv({ allowPrivateUpstreamUrls: true }));
    const upstream = startUpstream();
    const laptop = await deviceWithTracker();
    db.update(mcpServers).set({ endpointUrl: upstream.url }).where(eq(mcpServers.id, laptop.server.id)).run();

    try {
        const called = await callTool(laptop, "yt__get_issue", { issue_id: "PROJ-42" });
        expect(called).toMatchObject({ failed: false, text: "Issue PROJ-42 OK" });
        expect(lastActivity()).toMatchObject({ status: "ok", serverSlug: "yt", toolName: "yt__get_issue" });
    } finally {
        await sessionPool.evictServer(laptop.server.id);
        await upstream.stop();
    }
});

test("a token locked to a project never acts for another one", async () => {
    const laptop = await deviceWithTracker();
    const project = createProject(laptop.machine, { projectKey: "acme-api" });
    const elsewhere = createProject(createMachine(laptop.user), { projectKey: "other-repo" });
    const locked = { ...laptop, ...createToken(laptop.machine, { boundAgentSlug: "codex", boundProjectId: project.id }) };
    const upstreamCalls = stubUpstreamCalls();

    // Without a project key, or with its own, the token works in its project.
    expect((await callTool(locked, "yt__get_issue", { issue_id: "PROJ-1" })).failed).toBe(false);
    expect(lastActivity()).toMatchObject({ projectId: project.id, projectKey: "acme-api" });
    expect((await callTool(locked, "yt__get_issue", {}, { path: "/mcp?project=ACME-API" })).failed).toBe(false);

    const mismatch = await callTool(locked, "yt__get_issue", { issue_id: "PROJ-45" }, { path: "/mcp?project=other-repo" });
    expect(mismatch).toMatchObject({ failed: true, text: "This machine token is bound to a different project." });
    expect(lastActivity()).toMatchObject({ status: "denied", projectKey: "acme-api" });
    expect(upstreamCalls).toHaveBeenCalledTimes(2);

    // The project's tools are still listed, with a note in the log.
    expect(await listedToolNames(locked, { path: "/mcp?project=other-repo" })).toEqual(["yt__get_issue"]);
    expect(lastActivity().requestSummary).toEqual({ project_conflict: true, requested_key: "other-repo" });

    // Locked to a project that is not on its machine, the token gets nothing at all.
    const astray = { ...laptop, ...createToken(laptop.machine, { boundAgentSlug: "codex", boundProjectId: elsewhere.id }) };
    expect(await listedToolNames(astray)).toEqual([]);
    expect((await callTool(astray, "yt__get_issue", {})).failed).toBe(true);
    expect(db.select().from(projects).all()).toHaveLength(2);
});

test("MCP_REQUIRE_2026 turns away requests of an older or unnamed protocol version", async () => {
    setEnv(testEnv({ mcpRequire2026: true }));
    const laptop = await deviceWithTracker();

    for (const version of [null, "2025-11-25"]) {
        const refused = await mcp(laptop, "tools/list", {}, { version });
        expect(refused.status).toBe(400);
        expect(await refused.json()).toEqual({ error: "This gateway requires MCP-Protocol-Version: 2026-07-28." });
    }
    expect(activity()).toHaveLength(0);

    expect((await modernMcp(laptop, "tools/list")).status).toBe(200);
});

test("the gateway turns away clients that do not name their agent", async () => {
    const laptop = await device({ agent: null });

    const unnamed = await mcp(laptop, "tools/list", {}, { headers: { "user-agent": "some-http-client/1.0" } });
    expect(unnamed.status).toBe(400);
    expect((await unnamed.json()).error).toBe(
        "Name the connecting agent: add `?agent=<name>` to the MCP URL, send an `X-MCP-Agent` header, pass `--agent` to `mcp-manager-bridge`, or use a machine token locked to an agent.",
    );
    expect(activity()).toHaveLength(0);

    // A name in the URL, in the header, or a client the gateway recognizes is enough.
    await rpc(laptop, "tools/list", {}, { path: "/mcp?agent=My%20Agent" });
    await rpc(laptop, "tools/list", {}, { headers: { "x-mcp-agent": "my-agent" } });
    await rpc(laptop, "tools/list", {}, { headers: { "user-agent": "claude-code/2.1" } });
    await rpc(laptop, "tools/list", {}, { path: "/mcp?agent=from-the-url", headers: { "x-mcp-agent": "From The Header" } });
    expect(activity().map((log) => [log.agentSlug, log.agentRaw])).toEqual([
        ["my-agent", "My Agent"],
        ["my-agent", "my-agent"],
        ["claude-code", "claude-code/2.1"],
        ["from-the-header", "From The Header"],
    ]);

    // A token locked to an agent names every client that uses it, whatever the client says.
    db.update(machineTokens).set({ boundAgentSlug: "codex" }).where(eq(machineTokens.id, laptop.token.id)).run();
    await rpc(laptop, "tools/list", {}, { headers: { "user-agent": "some-http-client/1.0", "x-mcp-agent": "cursor" } });
    expect(lastActivity().agentSlug).toBe("codex");
});

test("only a valid machine token gets in, and only so often", async () => {
    const laptop = await device();
    const refusal = async (authorization: string) => {
        const response = await mcp({ authorization }, "tools/list");
        expect(response.headers.get("www-authenticate")).toBe("Bearer");
        return [response.status, (await response.json()).error];
    };

    expect(await refusal("Basic abc")).toEqual([401, "Missing or malformed Bearer machine token."]);
    expect(await refusal("Bearer some-other-token")).toEqual([401, "Invalid machine token format."]);
    expect(await refusal("Bearer mcpm_mt_unknown")).toEqual([401, "Invalid machine token."]);

    db.update(machineTokens)
        .set({ expiresAt: new Date(Date.now() - 1000) })
        .where(eq(machineTokens.id, laptop.token.id))
        .run();
    expect(await refusal(laptop.authorization)).toEqual([401, "This machine token has expired."]);
    db.update(machineTokens).set({ expiresAt: null, revokedAt: new Date() }).where(eq(machineTokens.id, laptop.token.id)).run();
    expect(await refusal(laptop.authorization)).toEqual([401, "This machine token has been revoked."]);
    db.update(machineTokens).set({ revokedAt: null }).where(eq(machineTokens.id, laptop.token.id)).run();

    // The scheme is not case sensitive.
    expect((await mcp({ authorization: laptop.authorization.replace("Bearer", "bearer") }, "tools/list")).status).toBe(200);

    // 120 requests a minute per token, counted over `/mcp` and the bridge API alike.
    for (let request = 2; request <= 119; request++) await mcp(laptop, "ping");
    expect((await send(laptop, "/bridge/servers")).status).toBe(200);
    for (const limited of [await mcp(laptop, "ping"), await send(laptop, "/bridge/servers")]) {
        expect(limited.status).toBe(429);
        expect(Number(limited.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
        expect(await limited.json()).toEqual({ error: "Rate limit exceeded for this machine token." });
    }

    // Another token of the same machine has its own allowance.
    expect((await mcp(createToken(laptop.machine, { boundAgentSlug: "codex" }), "ping")).status).toBe(200);
});

test("clients of every supported protocol version are served, and no others", async () => {
    const laptop = await deviceWithTracker();

    // The handshake answers with the client's version when the gateway speaks it, else with its newest that has a handshake.
    for (const [requested, answered] of [
        ["2024-11-05", "2024-11-05"],
        ["2025-03-26", "2025-03-26"],
        ["2025-06-18", "2025-06-18"],
        ["2025-11-25", "2025-11-25"],
        ["2025-01-01", "2025-11-25"],
    ]) {
        const result = await rpc(laptop, "initialize", { protocolVersion: requested, ...CLIENT_INFO }, { version: requested });
        expect(result).toEqual({
            protocolVersion: answered,
            capabilities: { tools: {} },
            serverInfo: { name: "mcp-manager", version: appVersion },
            instructions:
                "Unified remote MCP gateway managed by mcp-manager. Tools are dynamically scoped by machine and project.\nYouTrack (yt__get_issue)",
        });
    }
    // A modern version header cannot accompany a legacy handshake.
    for (const version of ["2026-07-28", "2031-01-01"]) {
        const mixed = await mcp(laptop, "initialize", { protocolVersion: version, ...CLIENT_INFO }, { version });
        expect(mixed.status).toBe(400);
        expect((await mixed.json()).error.code).toBe(-32020);
    }
    // The first request of a client may come without the header, but not with one that contradicts it.
    await rpc(laptop, "initialize", { protocolVersion: "2025-06-18", ...CLIENT_INFO }, { version: null });
    const contradiction = await mcp(laptop, "initialize", { protocolVersion: "2025-06-18", ...CLIENT_INFO }, { version: "2025-11-25" });
    expect(contradiction.status).toBe(400);
    expect((await contradiction.json()).error.code).toBe(-32600);

    // There are no sessions: every later request stands for itself.
    const initialized = await send(laptop, "/mcp", {
        headers: { accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" },
        body: { jsonrpc: "2.0", method: "notifications/initialized" },
    });
    expect(initialized.status).toBe(202);
    expect(initialized.headers.get("mcp-session-id")).toBeNull();
    expect(await rpc(laptop, "ping")).toEqual({});

    for (const version of ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25", null]) {
        expect(await listedToolNames(laptop, { version })).toEqual(["yt__get_issue"]);
    }
    const unknownVersion = await mcp(laptop, "tools/list", {}, { version: "2031-01-01" });
    expect(unknownVersion.status).toBe(400);
    expect((await unknownVersion.json()).error).toMatchObject({ code: -32602, data: { envelope: { missing: ["_meta"] } } });

    // Without sessions there is nothing to answer a response with, and nothing but tools to ask for.
    const unknownMethod = await mcp(laptop, "resources/list");
    expect(unknownMethod.status).toBe(200);
    expect(await unknownMethod.json()).toEqual({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: "resources/list" } });
    const response = await send(laptop, "/mcp", {
        headers: { accept: "application/json, text/event-stream" },
        body: { jsonrpc: "2.0", id: 1, result: {} },
    });
    expect(response.status).toBe(400);
});

test("2026-07-28 clients name their version and capabilities with every request", async () => {
    const laptop = await deviceWithTracker();
    stubUpstreamCalls();
    const meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
    const refusal = async (response: Response) => [response.status, (await response.json()).error.code];

    const discovered = await modernMcp(laptop, "server/discover");
    expect(discovered.status).toBe(200);
    expect((await discovered.json()).result).toEqual({
        resultType: "complete",
        supportedVersions: ["2026-07-28"],
        capabilities: { tools: {} },
        instructions:
            "Unified remote MCP gateway managed by mcp-manager. Tools are dynamically scoped by machine and project.\nYouTrack (yt__get_issue)",
        ttlMs: 0,
        cacheScope: "private",
        _meta: { "io.modelcontextprotocol/serverInfo": { name: "mcp-manager", version: appVersion } },
    });

    // Results say that they are complete and must not be cached. Older clients are not sent these fields.
    const listed = (await (await modernMcp(laptop, "tools/list")).json()).result;
    expect(listed).toMatchObject({ resultType: "complete", ttlMs: 0, cacheScope: "private" });
    expect(Object.keys(await rpc(laptop, "tools/list", {}))).toEqual(["tools"]);

    const denied = (await (await modernMcp(laptop, "tools/call", { name: "nothing_here" })).json()).result;
    expect(denied).toEqual({
        _meta: SERVER_META,
        resultType: "complete",
        content: [{ type: "text", text: "Tool not found or not available in this context." }],
        isError: true,
    });
    expect((await callTool(laptop, "nothing_here")).result).toEqual({ content: denied.content, isError: true });

    // The version has to be in the header and in `_meta`, and the two have to agree.
    const headers = { "mcp-method": "tools/list" };
    expect(await refusal(await mcp(laptop, "tools/list", {}, { version: "2026-07-28", headers }))).toEqual([400, -32602]);
    expect(
        await refusal(
            await mcp(
                laptop,
                "tools/list",
                { _meta: { ...meta, "io.modelcontextprotocol/clientCapabilities": null } },
                { version: "2026-07-28", headers },
            ),
        ),
    ).toEqual([400, -32602]);
    expect(await refusal(await mcp(laptop, "tools/list", { _meta: meta }, { version: null }))).toEqual([400, -32020]);
    expect(await refusal(await mcp(laptop, "tools/list", { _meta: meta }, { version: "2025-11-25" }))).toEqual([400, -32020]);

    // A version the gateway does not speak is answered with the ones it does.
    const future = await mcp(
        laptop,
        "tools/list",
        { _meta: { ...meta, "io.modelcontextprotocol/protocolVersion": "2031-01-01" } },
        { version: "2031-01-01", headers },
    );
    expect(future.status).toBe(400);
    expect((await future.json()).error).toEqual({
        code: -32022,
        message: "Unsupported protocol version: 2031-01-01",
        data: { requested: "2031-01-01", supported: ["2026-07-28"] },
    });

    // The headers proxies route by have to match the body.
    expect(await refusal(await modernMcp(laptop, "tools/list", {}, { headers: { "mcp-method": "tools/call" } }))).toEqual([400, -32020]);
    expect(await refusal(await mcp(laptop, "tools/list", { _meta: meta }, { version: "2026-07-28" }))).toEqual([400, -32020]);
    const call = { name: "yt__get_issue", arguments: { issue_id: "PROJ-1" } };
    expect(await refusal(await modernMcp(laptop, "tools/call", call, { headers: { "mcp-name": "yt__other" } }))).toEqual([400, -32020]);
    const encodedName = `=?base64?${Buffer.from("yt__get_issue").toString("base64")}?=`;
    expect((await modernMcp(laptop, "tools/call", call, { headers: { "mcp-name": encodedName } })).status).toBe(200);

    // What only the handshake versions have is not found, as an HTTP error too.
    expect(await refusal(await modernMcp(laptop, "ping"))).toEqual([404, -32601]);
    expect(await refusal(await modernMcp(laptop, "resources/list"))).toEqual([404, -32601]);

    expect(activity().every((log) => log.mcpMethod === "tools/list" || log.mcpMethod === "tools/call")).toBe(true);
});

test("requests that are not MCP over Streamable HTTP are refused", async () => {
    const laptop = await deviceWithTracker();
    const json = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    const listTools = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" });
    const post = (headers: Record<string, string>, body: string) => send(laptop, "/mcp", { method: "POST", headers, body });

    expect((await post(json, listTools)).status).toBe(200);
    expect((await post({ ...json, accept: "application/json" }, listTools)).status).toBe(406);
    expect((await post({ ...json, accept: "application/json, text/event-stream;q=0" }, listTools)).status).toBe(406);
    expect((await post({ ...json, "content-type": "text/plain" }, listTools)).status).toBe(415);
    expect((await post({ ...json, host: "evil.example.com" }, listTools)).status).toBe(403);
    expect((await post({ ...json, host: "LOCALHOST:9999" }, listTools)).status).toBe(200);
    expect(
        (await post(json, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { pad: "x".repeat(2 * 1024 * 1024) } })))
            .status,
    ).toBe(413);

    const notJson = await post(json, "{");
    expect(notJson.status).toBe(400);
    expect((await notJson.json()).error.code).toBe(-32700);

    const notRpc = await post(json, JSON.stringify({ id: 7, method: "tools/list" }));
    expect(notRpc.status).toBe(400);
    expect(await notRpc.json()).toMatchObject({ id: 7, error: { code: -32600 } });

    for (const method of ["GET", "DELETE", "PUT"]) {
        const response = await send(laptop, "/mcp", { method, headers: json });
        expect(response.status).toBe(405);
        expect(response.headers.get("allow")).toBe("POST");
    }
    expect(await (await send(null, "/mcp")).json()).toEqual({
        error: "This unified MCP gateway runs in stateless Streamable HTTP mode. Send JSON-RPC requests via POST /mcp.",
    });
});

test("agents get what is added to their machine or their project, as the policy decides on every call", async () => {
    const laptop = await device();
    const devboxMachine = createMachine(laptop.user);
    const devbox = { ...laptop, machine: devboxMachine, ...createToken(devboxMachine, { boundAgentSlug: "codex" }) };
    const api = createProject(laptop.machine, { projectKey: "api" });
    createProject(laptop.machine, { projectKey: "website" });
    const server = createServer(laptop.user, { slug: "yt" });
    createTool(server, "get_issue");
    createTool(server, "delete_issue", { isEnabled: false });
    createTool(server, "gone_issue", { isRemovedUpstream: true });
    const upstreamCalls = stubUpstreamCalls();
    const inProject = (key: string) => ({ headers: { "x-mcp-project": key } });

    // Unassigned, the server reaches nobody.
    expect(await listedToolNames(laptop)).toEqual([]);
    expect(await callTool(laptop, "get_issue")).toMatchObject({ failed: true, text: "`yt` is not assigned to this machine or project." });

    // Added to one project, it is there only while working on that project.
    const onProject = assign(server, api);
    expect(await listedToolNames(laptop, inProject("api"))).toEqual(["get_issue"]);
    expect(await listedToolNames(laptop, inProject("website"))).toEqual([]);
    expect(await listedToolNames(laptop)).toEqual([]);
    expect((await callTool(laptop, "get_issue", {}, inProject("api"))).failed).toBe(false);
    expect((await callTool(laptop, "get_issue", {}, inProject("website"))).failed).toBe(true);

    // Added to the laptop, its enabled tools are there in every project; the devbox still has none.
    db.delete(mcpAssignments).where(eq(mcpAssignments.id, onProject.id)).run();
    assign(server, laptop.machine);
    expect(await listedToolNames(laptop)).toEqual(["get_issue"]);
    expect(await listedToolNames(laptop, inProject("website"))).toEqual(["get_issue"]);
    expect(await listedToolNames(devbox)).toEqual([]);
    expect((await callTool(devbox, "get_issue")).failed).toBe(true);

    // A tool is on or off on its server, for every machine and project alike.
    expect(await callTool(laptop, "delete_issue")).toMatchObject({
        failed: true,
        text: "Tool `delete_issue` is disabled on its MCP server.",
    });
    expect(await callTool(laptop, "gone_issue")).toMatchObject({ failed: true, text: "Tool not found or not available in this context." });
    expect(lastActivity()).toMatchObject({ status: "denied", targetKind: "builtin", toolName: "gone_issue", mcpServerId: null });

    // The server's own switch takes all of its tools away.
    db.update(mcpServers).set({ isEnabled: false }).where(eq(mcpServers.id, server.id)).run();
    expect(await listedToolNames(laptop)).toEqual([]);
    expect(await callTool(laptop, "get_issue")).toMatchObject({ failed: true, text: "MCP server `yt` is currently disabled." });

    // One user's tools are no one else's.
    const stranger = await device();
    expect(await listedToolNames(stranger)).toEqual([]);
    expect(await callTool(stranger, "get_issue")).toMatchObject({ failed: true, text: "Tool not found or not available in this context." });
    expect(upstreamCalls).toHaveBeenCalledTimes(1);
});

test("a shared server is called through its owner's server while the owner offers it", async () => {
    const owner = await createUser();
    const source = createServer(owner, { slug: "tracker", shareMode: "with_credentials" });
    createTool(source, "get_issue");

    const laptop = await device();
    const linked = createServer(laptop.user, { slug: "tracker", endpointUrl: "", linkedServerId: source.id });
    createTool(linked, "get_issue");
    assign(linked, laptop.machine);
    const upstreamCalls = stubUpstreamCalls();

    expect(await listedToolNames(laptop)).toEqual(["get_issue"]);
    expect((await callTool(laptop, "get_issue", { issue_id: "PROJ-7" })).failed).toBe(false);
    expect(upstreamCalls.mock.calls[0]![0].id).toBe(source.id);
    // The call is the caller's activity, on the server in the caller's account.
    expect(activity().map((log) => log.userId)).toEqual([laptop.user.id, laptop.user.id]);
    expect(lastActivity()).toMatchObject({ mcpServerId: linked.id, serverSlug: "tracker" });

    db.update(mcpServers).set({ shareMode: "off" }).where(eq(mcpServers.id, source.id)).run();
    expect(await listedToolNames(laptop)).toEqual([]);
    expect(await callTool(laptop, "get_issue")).toMatchObject({
        failed: true,
        text: "`tracker` is a shared MCP server whose owner no longer offers it or this tool.",
    });
    expect(upstreamCalls).toHaveBeenCalledTimes(1);
});

test("tool definitions reach agents under their gateway name, and local tools only through the bridge", async () => {
    const laptop = await device();
    const local = createLocalServer(laptop.user, { slug: "notes" });
    saveListedTools(local, [{ name: "search_notes", inputSchema: { type: "object" }, _meta: { kept: true } }], null, laptop.machine.id);
    const remote = createServer(laptop.user, { slug: "pw" });
    createTool(remote, "browser.navigate", {
        exposedName: "pw__browser_navigate",
        rawDefinition: {
            name: "browser.navigate",
            title: "Navigate",
            description: "Open a page",
            inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
            outputSchema: { type: "object", properties: { status: { type: "integer" } } },
            annotations: { readOnlyHint: true },
            _meta: { "vendor/hint": 1 },
            execution: { taskSupport: "optional" },
        },
    });
    createTool(remote, "list_tabs", {
        rawDefinition: { name: "list_tabs", inputSchema: { type: "object" }, outputSchema: { type: "array", items: { type: "string" } } },
    });
    assign(remote, laptop.machine);
    assign(local, laptop.machine);
    const upstreamCalls = stubUpstreamCalls();

    const direct = await listedTools(laptop);
    expect(direct).toEqual([
        {
            name: "list_tabs",
            inputSchema: { type: "object" },
            outputSchema: { type: "object", properties: { result: { type: "array", items: { type: "string" } } }, required: ["result"] },
        },
        {
            name: "pw__browser_navigate",
            title: "Navigate",
            description: "Open a page",
            inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
            outputSchema: { type: "object", properties: { status: { type: "integer" } } },
            annotations: { readOnlyHint: true },
            _meta: { "vendor/hint": 1 },
        },
    ]);
    // Only 2026-07-28 knows output that is not an object.
    const modern = (await (await modernMcp(laptop, "tools/list")).json()).result.tools;
    expect(modern[0]).toEqual({ ...direct[0], outputSchema: { type: "array", items: { type: "string" } } });

    const bridged = await listedTools(laptop, { headers: { "x-mcp-bridge": "0.1.0" } });
    expect(bridged.map((tool) => tool.name)).toEqual(["list_tabs", "pw__browser_navigate", "search_notes"]);
    expect(bridged[2]._meta).toEqual({ kept: true, "io.mcp-manager/local": { server_id: local.id, upstream_name: "search_notes" } });

    // The gateway can not run a tool that lives on the machine, whoever asks.
    for (const headers of [undefined, { "x-mcp-bridge": "0.1.0" }]) {
        expect(await callTool(laptop, "search_notes", { query: "todo" }, { headers })).toMatchObject({
            failed: true,
            text: "`search_notes` runs on the developer machine. Connect this agent through `mcp-manager-bridge` to use it.",
        });
    }
    expect(lastActivity()).toMatchObject({ status: "denied", targetKind: "mcp_server", mcpServerId: local.id, serverSlug: "notes" });
    expect(upstreamCalls).not.toHaveBeenCalled();
});

test("a failing upstream call is an error result the agent can read", async () => {
    const laptop = await deviceWithTracker();
    const upstreamCalls = spyOn(sessionPool, "callTool");
    spyOn(console, "error").mockImplementation(() => {});

    upstreamCalls.mockResolvedValueOnce({
        content: [{ type: "text", text: "No such issue" }],
        isError: true,
        structuredContent: { code: 404 },
    });
    const toolError = await callTool(laptop, "yt__get_issue", { issue_id: "NOPE" });
    expect(toolError.result).toEqual({
        content: [{ type: "text", text: "No such issue" }],
        isError: true,
        structuredContent: { code: 404 },
    });
    expect(lastActivity()).toMatchObject({ status: "error", responseSummary: { is_error: true, bytes: 40 } });

    upstreamCalls.mockRejectedValueOnce(new UpstreamMcpError("timeout", "Upstream MCP request timed out after 30000 ms"));
    expect(await callTool(laptop, "yt__get_issue")).toMatchObject({ failed: true, text: "Upstream MCP request timed out after 30000 ms" });
    expect(lastActivity()).toMatchObject({
        status: "error",
        targetKind: "mcp_server",
        serverSlug: "yt",
        responseSummary: { error: "Upstream MCP request timed out after 30000 ms" },
    });

    upstreamCalls.mockRejectedValueOnce(new UpstreamMcpError("auth_required", "Authentication required: connect the server"));
    expect((await callTool(laptop, "yt__get_issue")).text).toBe("Authentication required: connect the server");

    // What went wrong inside the gateway is none of the agent's business.
    for (const failure of [new UpstreamMcpError("internal", "Database error: disk I/O"), new Error("boom")]) {
        upstreamCalls.mockRejectedValueOnce(failure);
        expect(await callTool(laptop, "yt__get_issue")).toMatchObject({ failed: true, text: "Internal gateway error" });
        expect(lastActivity()).toMatchObject({ status: "error", responseSummary: { error: "Internal gateway error" } });
    }

    // Legacy clients receive an object wrapper and the same text fallback as modern clients.
    upstreamCalls.mockResolvedValue({ content: [], structuredContent: ["a", "b"] });
    expect((await callTool(laptop, "yt__get_issue")).result).toEqual({
        content: [{ type: "text", text: '["a","b"]' }],
        structuredContent: { result: ["a", "b"] },
    });
    const modern = await modernMcp(laptop, "tools/call", { name: "yt__get_issue" });
    expect((await modern.json()).result).toEqual({
        _meta: SERVER_META,
        resultType: "complete",
        content: [{ type: "text", text: '["a","b"]' }],
        structuredContent: ["a", "b"],
    });
});

test("custom tools run in the gateway, and tools that take files come with the upload tool", async () => {
    const laptop = await device();
    const plain = createCustomTool(laptop.user, { slug: "summarize", exposedName: "custom__summarize", description: "Summarize text" });
    assign(plain, laptop.machine);

    expect(await listedTools(laptop)).toEqual([
        { name: "custom__summarize", description: "Summarize text", inputSchema: { type: "object", properties: {} } },
    ]);
    const refused = await callTool(laptop, "mcp_manager__create_upload", { filename: "screenshot.png" });
    expect(refused).toMatchObject({
        failed: true,
        text: "Staged uploads are not enabled because no upload-capable tool is assigned to this context.",
    });
    expect(lastActivity()).toMatchObject({ status: "denied", targetKind: "builtin", toolName: "mcp_manager__create_upload" });

    const ran = await callTool(laptop, "custom__summarize", { text: "hello" });
    expect(ran).toMatchObject({ failed: false, text: JSON.stringify({ echo: { text: "hello" } }, null, 2) });
    expect(lastActivity()).toMatchObject({
        status: "ok",
        targetKind: "custom_tool",
        serverSlug: "custom",
        customToolId: plain.id,
        mcpServerId: null,
        toolName: "custom__summarize",
        requestSummary: { text: "hello" },
        responseSummary: { bytes: ran.text.length },
    });

    const attach = createCustomTool(laptop.user, {
        slug: "attach",
        inputSchema: {
            type: "object",
            properties: { issue_id: { type: "string" }, upload_id: { type: "string", "x-mcp-upload": true } },
            required: ["issue_id", "upload_id"],
        },
    });
    assign(attach, laptop.machine);

    // The upload marker is ours; agents see a plain schema and learn about the field from `_meta`.
    const tools = await listedTools(laptop);
    expect(tools.map((tool) => tool.name)).toEqual(["attach", "custom__summarize", "mcp_manager__create_upload"]);
    expect(tools[0]).toEqual({
        name: "attach",
        description: "A custom tool",
        inputSchema: {
            type: "object",
            properties: { issue_id: { type: "string" }, upload_id: { type: "string" } },
            required: ["issue_id", "upload_id"],
        },
        _meta: { "io.mcp-manager/uploadFields": ["upload_id"] },
    });
    expect(tools[2].inputSchema.required).toEqual(["filename"]);

    expect(await callTool(laptop, "mcp_manager__create_upload", { filename: "  " })).toMatchObject({
        failed: true,
        text: "Argument `filename` is required and must be a non-empty string.",
    });
    for (const size of [0, -5, 1.5, "big"]) {
        expect(await callTool(laptop, "mcp_manager__create_upload", { filename: "a.png", size_bytes: size })).toMatchObject({
            failed: true,
            text: "Argument `size_bytes` must be a positive integer.",
        });
    }
    expect(lastActivity()).toMatchObject({ status: "error", targetKind: "builtin" });

    const staged = await callTool(laptop, "mcp_manager__create_upload", {
        filename: "screenshot.png",
        mime_type: "image/png",
        size_bytes: 245120,
    });
    expect(staged.failed).toBe(false);
    const upload = JSON.parse(staged.text);
    expect(Object.keys(upload)).toEqual(["upload_id", "upload_url", "upload_ticket", "curl_command", "expires_in_seconds", "note"]);
    expect(upload.upload_url).toBe(`http://localhost:8000/uploads/${upload.upload_id}`);
    expect(upload.curl_command).toContain(upload.upload_ticket);
    // The ticket is what authorizes the upload, so it is in the answer and nowhere else.
    expect(lastActivity()).toMatchObject({
        status: "ok",
        toolName: "mcp_manager__create_upload",
        responseSummary: { upload_id: upload.upload_id, expires_in_seconds: upload.expires_in_seconds },
    });
    expect(JSON.stringify(lastActivity())).not.toContain(upload.upload_ticket);

    const tooLarge = await callTool(laptop, "mcp_manager__create_upload", { filename: "movie.mp4", size_bytes: 60 * 1024 * 1024 });
    expect(tooLarge).toMatchObject({ failed: true, text: "File size exceeds the 50 MB upload limit" });

    // A tool that fails says why, unless the reason lies inside the gateway.
    const runs = spyOn(runtime, "executeCustomTool");
    runs.mockRejectedValueOnce(new JsToolError("timeout", "Custom tool execution timed out after 15000 ms"));
    expect(await callTool(laptop, "attach", {})).toMatchObject({ failed: true, text: "Custom tool execution timed out after 15000 ms" });
    expect(lastActivity()).toMatchObject({ status: "error", targetKind: "custom_tool", customToolId: attach.id });
    spyOn(console, "error").mockImplementation(() => {});
    runs.mockRejectedValueOnce(new JsToolError("internal", "Database error: locked"));
    expect((await callTool(laptop, "attach", {})).text).toBe("Internal gateway error");
});

test("projects are discovered within limits, on machines that allow it", async () => {
    const laptop = await device();
    const withProject = (key: string, path?: string) => ({
        headers: { "x-mcp-project": key, ...(path ? { "x-mcp-project-path": path } : {}) },
    });
    const project = (key: string) => db.select().from(projects).where(eq(projects.projectKey, key)).get();

    // The header wins over the URL, and the path the client reports is kept as a hint.
    await rpc(
        laptop,
        "tools/list",
        {},
        { path: "/mcp?project=from-url", ...withProject("Acme.API", ` /home/dev/acme ${"x".repeat(600)}`) },
    );
    expect(project("from-url")).toBeUndefined();
    expect(project("acme.api")).toMatchObject({ autoDiscovered: true, firstSeenAt: expect.any(Date) });
    expect(project("acme.api")!.pathHint).toHaveLength(512);
    await rpc(laptop, "tools/list", {}, withProject("acme.api", "/srv/acme"));
    expect(project("acme.api")!.pathHint).toBe("/srv/acme");
    expect(lastActivity()).toMatchObject({ projectKey: "acme.api", requestSummary: null });

    // A project the user created keeps the path the user gave it.
    createProject(laptop.machine, { projectKey: "manual", pathHint: "/by/hand" });
    await rpc(laptop, "tools/list", {}, withProject("manual", "/reported"));
    expect(project("manual")!.pathHint).toBe("/by/hand");

    // A key that is no project key is no project.
    await rpc(laptop, "tools/list", {}, withProject("not a key!"));
    expect(lastActivity()).toMatchObject({ projectId: null, requestSummary: null });

    // The same key on another machine is another project.
    const devbox = createMachine(laptop.user);
    await rpc({ ...laptop, ...createToken(devbox, { boundAgentSlug: "codex" }) }, "tools/list", {}, withProject("acme.api"));
    expect(
        db
            .select()
            .from(projects)
            .where(eq(projects.projectKey, "acme.api"))
            .all()
            .map((found) => found.machineId),
    ).toEqual([laptop.machine.id, devbox.id]);

    // A machine discovers 30 projects an hour.
    for (let n = 2; n <= 30; n++) await rpc(laptop, "tools/list", {}, withProject(`repo-${n}`));
    expect(project("repo-30")).toBeDefined();
    await rpc(laptop, "tools/list", {}, withProject("repo-31"));
    expect(project("repo-31")).toBeUndefined();
    expect(lastActivity().requestSummary).toEqual({ project_key_ignored: true });
    // Known projects are still found.
    await rpc(laptop, "tools/list", {}, withProject("repo-30"));
    expect(lastActivity().projectKey).toBe("repo-30");

    // A machine whose owner switched discovery off discovers none.
    resetGatewayLimits();
    db.update(machines).set({ allowProjectAutoDiscovery: false }).where(eq(machines.id, laptop.machine.id)).run();
    await rpc(laptop, "tools/list", {}, withProject("unwanted"));
    expect(project("unwanted")).toBeUndefined();

    // An account holds 500 discovered projects at most.
    db.update(machines).set({ allowProjectAutoDiscovery: true }).where(eq(machines.id, laptop.machine.id)).run();
    const discovered = db
        .select()
        .from(projects)
        .all()
        .filter((found) => found.autoDiscovered).length;
    for (let n = discovered; n < 500; n++) createProject(devbox, { projectKey: `filler-${n}`, autoDiscovered: true });
    await rpc(laptop, "tools/list", {}, withProject("one-too-many"));
    expect(project("one-too-many")).toBeUndefined();
});

test("a stored tool without an input schema is listed with an empty one", async () => {
    const laptop = await device();
    const server = createServer(laptop.user, { slug: "bare" });
    createTool(server, "bare_tool", { rawDefinition: { name: "bare_tool" } });
    assign(server, laptop.machine);

    expect(await listedTools(laptop)).toEqual([{ name: "bare_tool", inputSchema: { type: "object", properties: {} } }]);
});

for (const mode of ["legacy", "auto"] as const) {
    test(`an MCP SDK client in ${mode} mode connects over HTTP, lists the tools and calls one`, async () => {
        setEnv(testEnv({ mcpRequire2026: mode === "auto" }));
        const laptop = await deviceWithTracker({ agent: null });
        stubUpstreamCalls();
        const gateway = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch: async (request) =>
                (await handleApiRequest(request, { clientIp: CLIENT_IP })) ?? new Response("Not found", { status: 404 }),
        });
        const client = new Client({ name: "claude-code", version: "2.1.0" }, { versionNegotiation: { mode } });

        try {
            const url = new URL(`http://127.0.0.1:${gateway.port}/mcp?agent=claude-code&project=acme-api`);
            await client.connect(
                new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: laptop.authorization } } }),
            );
            expect(client.getNegotiatedProtocolVersion()).toBe(mode === "auto" ? "2026-07-28" : "2025-11-25");
            expect(client.getServerVersion()).toEqual({ name: "mcp-manager", version: appVersion });
            expect(client.getServerCapabilities()).toEqual({ tools: {} });
            expect(client.getInstructions()).toContain("mcp-manager");

            expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["yt__get_issue"]);
            const result = await client.callTool({ name: "yt__get_issue", arguments: { issue_id: "PROJ-42" } });
            expect(result).toMatchObject({ content: [{ type: "text", text: "Issue PROJ-42 OK" }], isError: false });
            expect(lastActivity()).toMatchObject({ agentSlug: "claude-code", projectKey: "acme-api", status: "ok" });
        } finally {
            await client.close();
            await gateway.stop(true);
        }
    });
}
