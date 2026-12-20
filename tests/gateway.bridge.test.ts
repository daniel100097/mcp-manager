import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { eq } from "drizzle-orm";
import { activityLogs, credentials, db, machines, mcpAssignments, mcpServers, mcpTools, users } from "../src/server/db";
import { sealPayload } from "../src/server/domain/credentials";
import { resetGatewayLimits } from "../src/server/gateway/context";
import { handleApiRequest } from "../src/server/http";
import { caller, createMachine, createProject } from "./helpers";
import { BRIDGE_COMMAND } from "./helpers.bridge";
import {
    activity,
    assign,
    CLIENT_IP,
    callTool,
    createLocalServer,
    createServer,
    createToken,
    createTool,
    type Device,
    device,
    type Json,
    lastActivity,
    listedTools,
    send,
    stubUpstreamCalls,
    watchExecutionCore,
} from "./helpers.gateway";

beforeEach(() => {
    resetGatewayLimits();
    watchExecutionCore();
});
afterEach(() => mock.restore());

/** A device whose machine runs the local server `notes`. */
async function deviceWithNotes() {
    const laptop = await device();
    const server = createLocalServer(laptop.user, { slug: "notes" });
    assign(server, laptop.machine);
    return { ...laptop, server };
}

const REPORTED_TOOLS = {
    protocol_version: "2025-06-18",
    tools: [
        {
            name: "search_notes",
            description: "Search local notes",
            inputSchema: { type: "object", properties: { query: { type: "string" } } },
        },
        {
            name: "delete_note",
            description: "Delete a local note",
            inputSchema: { type: "object", properties: { id: { type: "string" } } },
        },
    ],
};

const reportTools = (bridge: Device, serverId: number, report: unknown = REPORTED_TOOLS) =>
    send(bridge, `/bridge/servers/${serverId}/tools`, { method: "PUT", body: report });
const authorize = (bridge: Device, body: unknown) => send(bridge, "/bridge/tool-calls", { body });
const complete = (bridge: Device, callId: number, body: unknown) => send(bridge, `/bridge/tool-calls/${callId}`, { method: "PATCH", body });

async function launchSettings(bridge: Device, headers: Record<string, string> = {}): Promise<Json[]> {
    const response = await send(bridge, "/bridge/servers", { headers });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    return (await response.json()).servers;
}

test("the bridge receives launch settings only for local servers active on its machine", async () => {
    const anonymous = await send(null, "/bridge/servers");
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("www-authenticate")).toBe("Bearer");

    const laptop = await deviceWithNotes();
    const credential = db
        .insert(credentials)
        .values({
            userId: laptop.user.id,
            name: "Notes API key",
            slug: "notes-api-key",
            kind: "static_secret",
            secretPayload: sealPayload({ type: "static_secret", value: "s3cr3t" }),
        })
        .returning()
        .get();
    db.update(mcpServers)
        .set({
            credentialId: credential.id,
            toolPrefix: "nt",
            localConfig: {
                command: "notes-mcp",
                args: ["--stdio"],
                env: { NOTES_MODE: "readonly" },
                cwd: "/srv/notes",
                secretEnv: "NOTES_API_KEY",
            },
        })
        .where(eq(mcpServers.id, laptop.server.id))
        .run();

    // Someone else's local server, a remote server, and a local server of another machine are not this bridge's.
    const other = await deviceWithNotes();
    assign(createServer(laptop.user, { slug: "remote" }), laptop.machine);
    createLocalServer(laptop.user, { slug: "unassigned" });

    expect(await launchSettings(laptop)).toEqual([
        {
            id: laptop.server.id,
            slug: "notes",
            tool_prefix: "nt",
            name: "Local Notes",
            command: "notes-mcp",
            args: ["--stdio"],
            env: { NOTES_MODE: "readonly", NOTES_API_KEY: "s3cr3t" },
            cwd: "/srv/notes",
            timeout_ms: 30_000,
            local_only: false,
        },
    ]);
    expect(await launchSettings(other)).toMatchObject([{ id: other.server.id, env: {}, cwd: null }]);

    // A local server added to a project runs while the bridge works on that project.
    const inProject = createLocalServer(laptop.user, { slug: "project_notes" });
    assign(inProject, createProject(laptop.machine, { projectKey: "acme-api" }));
    expect((await launchSettings(laptop)).map((launch) => launch.slug)).toEqual(["notes"]);
    expect((await launchSettings(laptop, { "x-mcp-project": "acme-api" })).map((launch) => launch.slug)).toEqual([
        "notes",
        "project_notes",
    ]);

    // Nothing runs while the account is paused, the machine is off, or the server is off.
    db.update(users).set({ gatewayPaused: true }).where(eq(users.id, laptop.user.id)).run();
    expect(await launchSettings(laptop)).toEqual([]);
    db.update(users).set({ gatewayPaused: false }).where(eq(users.id, laptop.user.id)).run();
    db.update(machines).set({ isEnabled: false }).where(eq(machines.id, laptop.machine.id)).run();
    expect(await launchSettings(laptop)).toEqual([]);
    db.update(machines).set({ isEnabled: true }).where(eq(machines.id, laptop.machine.id)).run();
    db.update(mcpServers).set({ isEnabled: false }).where(eq(mcpServers.id, laptop.server.id)).run();
    expect(await launchSettings(laptop)).toEqual([]);

    // Fetching settings is no tool activity.
    expect(activity()).toEqual([]);
});

test("the bridge reports local tools, which only bridge clients are offered", async () => {
    const laptop = await deviceWithNotes();
    const outsider = await device();

    expect((await reportTools(outsider, laptop.server.id)).status).toBe(404);
    expect((await reportTools(laptop, 999)).status).toBe(404);
    expect((await send(null, `/bridge/servers/${laptop.server.id}/tools`, { method: "PUT", body: REPORTED_TOOLS })).status).toBe(401);

    const reported = await reportTools(laptop, laptop.server.id);
    expect(reported.status).toBe(200);
    expect(await reported.json()).toEqual({ tool_count: 2 });

    expect(db.select().from(mcpServers).where(eq(mcpServers.id, laptop.server.id)).get()).toMatchObject({
        syncStatus: "ok",
        detectedProtocolVersion: "2025-06-18",
    });
    expect(
        db
            .select()
            .from(mcpTools)
            .all()
            .map((tool) => [tool.upstreamName, tool.exposedName]),
    ).toEqual([
        ["search_notes", "search_notes"],
        ["delete_note", "delete_note"],
    ]);

    expect(await listedTools(laptop)).toEqual([]);
    const bridged = await listedTools(laptop, { headers: { "x-mcp-bridge": "1" } });
    expect(bridged.map((tool) => tool.name)).toEqual(["delete_note", "search_notes"]);
    expect(bridged[1]).toMatchObject({
        description: "Search local notes",
        inputSchema: { type: "object", properties: { query: { type: "string" } } },
        _meta: { "io.mcp-manager/local": { server_id: laptop.server.id, upstream_name: "search_notes" } },
    });
    expect((await callTool(laptop, "search_notes", { query: "todo" })).failed).toBe(true);

    // A server that did not start is reported with the reason, under the machine's name.
    const failed = await reportTools(laptop, laptop.server.id, { error: `spawn notes-mcp: No such file or directory ${"x".repeat(3000)}` });
    expect(await failed.json()).toEqual({ tool_count: 0 });
    const server = db.select().from(mcpServers).where(eq(mcpServers.id, laptop.server.id)).get()!;
    expect(server.syncStatus).toBe("error");
    expect(server.lastSyncError).toStartWith(`${laptop.machine.name}: spawn notes-mcp: No such file or directory`);
    expect(server.lastSyncError!.length).toBe(laptop.machine.name.length + 2 + 2000);

    const refusal = async (response: Response) => [response.status, (await response.json()).error];
    expect((await refusal(await reportTools(laptop, laptop.server.id, { tools: [{ name: "no_schema" }] })))[0]).toBe(422);
    expect((await refusal(await reportTools(laptop, laptop.server.id, "{")))[0]).toBe(422);
    expect((await send(laptop, `/bridge/servers/${laptop.server.id}/tools`, { method: "PUT" })).status).toBe(400);
    const tooMany = { tools: Array.from({ length: 501 }, (_, n) => ({ name: `tool_${n}`, inputSchema: { type: "object" } })) };
    expect(await refusal(await reportTools(laptop, laptop.server.id, tooMany))).toEqual([422, "A server may report at most 500 tools."]);

    // Reports are taken only for a server that runs on this machine right now.
    db.delete(mcpAssignments).run();
    expect((await reportTools(laptop, laptop.server.id)).status).toBe(404);
    assign(laptop.server, laptop.machine);
    db.update(mcpServers).set({ isEnabled: false }).where(eq(mcpServers.id, laptop.server.id)).run();
    expect((await reportTools(laptop, laptop.server.id)).status).toBe(404);
    db.update(mcpServers).set({ isEnabled: true }).where(eq(mcpServers.id, laptop.server.id)).run();
    db.update(users).set({ gatewayPaused: true }).where(eq(users.id, laptop.user.id)).run();
    expect((await reportTools(laptop, laptop.server.id)).status).toBe(404);
    db.update(users).set({ gatewayPaused: false }).where(eq(users.id, laptop.user.id)).run();
    const remote = createServer(laptop.user, { slug: "remote" });
    assign(remote, laptop.machine);
    expect((await reportTools(laptop, remote.id)).status).toBe(404);
    expect((await reportTools(laptop, laptop.server.id)).status).toBe(200);
});

test("bridge tool calls are authorized by the policy and recorded with their outcome", async () => {
    const laptop = await deviceWithNotes();
    await reportTools(laptop, laptop.server.id, { tools: [REPORTED_TOOLS.tools[0]] });
    createTool(laptop.server, "delete_note", { isEnabled: false });
    db.update(mcpServers).set({ timeoutMs: 45_000 }).where(eq(mcpServers.id, laptop.server.id)).run();

    const denied = await authorize(laptop, { tool: "delete_note", arguments: { id: "42" } });
    expect(denied.status).toBe(200);
    expect(await denied.json()).toEqual({ allowed: false, reason: "Tool `delete_note` is disabled on its MCP server." });
    expect(lastActivity()).toMatchObject({
        source: "bridge",
        status: "denied",
        mcpMethod: "tools/call",
        targetKind: "builtin",
        toolName: "delete_note",
        requestSummary: { id: "42" },
        responseSummary: { error: "Tool `delete_note` is disabled on its MCP server." },
    });

    const allowed = await authorize(laptop, { tool: "search_notes", arguments: { query: "todo", api_token: "hunter2" } });
    expect(allowed.status).toBe(200);
    const verdict = await allowed.json();
    expect(verdict).toEqual({
        allowed: true,
        call_id: expect.any(Number),
        server_id: laptop.server.id,
        upstream_name: "search_notes",
        timeout_ms: 45_000,
    });
    const logged = () => db.select().from(activityLogs).where(eq(activityLogs.id, verdict.call_id)).get()!;

    // Until the bridge says how the call went, the entry says that it has not.
    expect(logged()).toMatchObject({
        source: "bridge",
        status: "pending",
        agentSlug: "codex",
        machineId: laptop.machine.id,
        machineTokenId: laptop.token.id,
        targetKind: "mcp_server",
        mcpServerId: laptop.server.id,
        serverSlug: "notes",
        toolName: "search_notes",
        requestSummary: { query: "todo", api_token: "[REDACTED]" },
        responseSummary: { pending: true, error: "The bridge has not reported a result for this call." },
        durationMs: 0,
    });

    // Only the token that opened a call may close it, and only once.
    const outsider = await device();
    expect((await complete(outsider, verdict.call_id, { status: "ok", duration_ms: 1 })).status).toBe(404);
    expect((await send(null, `/bridge/tool-calls/${verdict.call_id}`, { method: "PATCH", body: { status: "ok" } })).status).toBe(401);
    const unknownStatus = await complete(laptop, verdict.call_id, { status: "fine" });
    expect([unknownStatus.status, await unknownStatus.json()]).toEqual([422, { error: "Unknown status `fine`." }]);
    expect((await complete(laptop, verdict.call_id, { duration_ms: 1 })).status).toBe(422);
    expect(logged().status).toBe("pending");

    const closed = await complete(laptop, verdict.call_id, { status: "ok", duration_ms: 87, response_bytes: 512, is_error: false });
    expect(closed.status).toBe(204);
    expect(await closed.text()).toBe("");
    expect(logged()).toMatchObject({ status: "ok", durationMs: 87, responseSummary: { is_error: false, bytes: 512 } });
    expect(logged().requestSummary).toEqual({ query: "todo", api_token: "[REDACTED]" });

    expect((await complete(laptop, verdict.call_id, { status: "error", error: "rewritten" })).status).toBe(404);
    expect((await complete(laptop, 999, { status: "ok" })).status).toBe(404);
    // An entry the gateway wrote for its own call is not the bridge's to change.
    expect((await complete(laptop, 1, { status: "ok" })).status).toBe(404);
    expect(logged().status).toBe("ok");

    // A failed or timed-out call is closed with the reason. The bridge sends no arguments as `null`.
    for (const [status, error] of [
        ["error", "notes-mcp exited"],
        ["timeout", `timed out ${"x".repeat(3000)}`],
    ] as const) {
        const { call_id: callId } = await (await authorize(laptop, { tool: "search_notes", arguments: null })).json();
        expect((await complete(laptop, callId, { status, duration_ms: 30_000, response_bytes: 0, is_error: true, error })).status).toBe(
            204,
        );
        const row = db.select().from(activityLogs).where(eq(activityLogs.id, callId)).get()!;
        expect(row).toMatchObject({ status: "error", durationMs: 30_000, requestSummary: null });
        expect((row.responseSummary as { error: string }).error).toBe(error.slice(0, 2000));
    }
});

test("the bridge is refused what the gateway refuses", async () => {
    const laptop = await deviceWithNotes();
    await reportTools(laptop, laptop.server.id, { tools: [REPORTED_TOOLS.tools[0]] });
    const remote = createServer(laptop.user, { slug: "tracker" });
    createTool(remote, "get_issue");
    assign(remote, laptop.machine);
    const reason = async (body: unknown, headers: Record<string, string> = {}) => {
        const response = await send(laptop, "/bridge/tool-calls", { body, headers });
        expect(response.status).toBe(200);
        return (await response.json()).reason;
    };

    // Tools the gateway runs itself are not authorized for the machine.
    const remoteTool = await authorize(laptop, { tool: "get_issue" });
    expect([remoteTool.status, await remoteTool.json()]).toEqual([
        422,
        { error: "`get_issue` does not run locally; call it through the MCP gateway." },
    ]);
    expect(activity()).toEqual([]);

    expect(await reason({ tool: "nothing_here" })).toBe("Tool not found or not available in this context.");
    expect(await reason({ tool: "Not A Name" })).toBe("Tool not found or invalid tool name.");
    expect(lastActivity()).toMatchObject({ source: "bridge", status: "denied", toolName: "Not A Name" });

    db.delete(mcpAssignments).where(eq(mcpAssignments.mcpServerId, laptop.server.id)).run();
    expect(await reason({ tool: "search_notes" })).toBe("`notes` is not assigned to this machine or project.");
    const project = createProject(laptop.machine, { projectKey: "acme-api" });
    assign(laptop.server, project);
    expect(await reason({ tool: "search_notes" })).toBe("`notes` is not assigned to this machine or project.");
    const inProject = await send(laptop, "/bridge/tool-calls", {
        body: { tool: "search_notes" },
        headers: { "x-mcp-project": "acme-api" },
    });
    expect(await inProject.json()).toMatchObject({ allowed: true });
    expect(lastActivity()).toMatchObject({ projectId: project.id, projectKey: "acme-api", status: "pending" });

    db.update(users).set({ gatewayPaused: true }).where(eq(users.id, laptop.user.id)).run();
    expect(await reason({ tool: "search_notes" }, { "x-mcp-project": "acme-api" })).toBe(
        "Gateway is currently paused by the account owner.",
    );
    expect(lastActivity()).toMatchObject({ source: "bridge", status: "denied" });

    expect((await authorize(laptop, { arguments: {} })).status).toBe(422);
    expect((await authorize(laptop, "not json")).status).toBe(422);
    expect((await send(laptop, "/bridge/tool-calls", { method: "POST" })).status).toBe(400);

    // The bridge names its agent like every other client, unless its token does. Closing a call needs no name.
    const unnamed = await device({ agent: null });
    for (const [path, method] of [
        ["/bridge/servers", "GET"],
        [`/bridge/servers/${laptop.server.id}/tools`, "PUT"],
        ["/bridge/tool-calls", "POST"],
    ]) {
        expect(
            (await send(unnamed, path!, { method, headers: { "user-agent": "bridge/0.1" }, body: method === "GET" ? undefined : {} }))
                .status,
        ).toBe(400);
    }
    expect((await send(unnamed, "/bridge/servers", { headers: { "x-mcp-agent": "codex" } })).status).toBe(200);
    expect((await send(unnamed, "/bridge/tool-calls/1", { method: "PATCH", body: { status: "ok" } })).status).toBe(404);

    expect((await send(laptop, "/bridge/nothing")).status).toBe(404);
    const wrongMethod = await send(laptop, "/bridge/servers", { method: "DELETE" });
    expect([wrongMethod.status, wrongMethod.headers.get("allow")]).toEqual([405, "GET"]);
});

test("local-only servers keep their tools unknown to the gateway", async () => {
    const laptop = await deviceWithNotes();
    db.update(mcpServers)
        .set({ localConfig: { command: "notes-mcp", args: ["--stdio"], localOnly: true } })
        .where(eq(mcpServers.id, laptop.server.id))
        .run();

    expect(await launchSettings(laptop)).toMatchObject([{ id: laptop.server.id, command: "notes-mcp", local_only: true }]);

    expect((await reportTools(laptop, laptop.server.id)).status).toBe(404);
    expect((await reportTools(laptop, laptop.server.id, { error: "spawn notes-mcp: No such file or directory" })).status).toBe(404);
    expect(db.select().from(mcpTools).all()).toEqual([]);
    expect(db.select().from(mcpServers).where(eq(mcpServers.id, laptop.server.id)).get()!.syncStatus).toBe("pending");
});

test("mcp-manager-bridge runs a local server through this gateway", async () => {
    const laptop = await device({ agent: null });
    const credential = db
        .insert(credentials)
        .values({
            userId: laptop.user.id,
            name: "Greeting",
            slug: "greeting",
            kind: "static_secret",
            secretPayload: sealPayload({ type: "static_secret", value: "hello from the vault" }),
        })
        .returning()
        .get();
    const echo = createLocalServer(laptop.user, {
        slug: "echo",
        credentialId: credential.id,
        localConfig: { command: process.execPath, args: [`${import.meta.dir}/fixtures/bridge-echo-mcp.ts`], secretEnv: "ECHO_GREETING" },
    });
    assign(echo, laptop.machine);
    const remote = createServer(laptop.user, { slug: "tracker" });
    createTool(remote, "get_issue");
    assign(remote, laptop.machine);
    const upstreamCalls = stubUpstreamCalls();

    const gateway = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: async (request) => (await handleApiRequest(request, { clientIp: CLIENT_IP })) ?? new Response("Not found", { status: 404 }),
    });
    const scratch = mkdtempSync(join(tmpdir(), "mcpm-gateway-bridge-"));
    const agent = new Client({ name: "test-agent", version: "1.0.0" });

    try {
        await agent.connect(
            new StdioClientTransport({
                command: BRIDGE_COMMAND[0]!,
                args: [...BRIDGE_COMMAND.slice(1), "--url", `http://127.0.0.1:${gateway.port}`, "--agent", "codex"],
                env: { PATH: process.env.PATH ?? "", MCP_MANAGER_TOKEN: laptop.authorization.replace("Bearer ", "") },
                cwd: scratch,
                stderr: "pipe",
            }),
        );

        // The bridge started the server, reported its tool, and lists it beside the gateway's own.
        const { tools } = await agent.listTools();
        expect(tools.map((tool) => tool.name)).toEqual(["echo", "get_issue"]);
        expect(tools[0]?._meta).toBeUndefined();
        expect(db.select().from(mcpTools).where(eq(mcpTools.mcpServerId, echo.id)).all()).toMatchObject([{ upstreamName: "echo" }]);
        expect(db.select().from(mcpServers).where(eq(mcpServers.id, echo.id)).get()!.syncStatus).toBe("ok");

        // A local tool runs on the machine, with the secret the gateway handed over, and is logged here.
        const local = await agent.callTool({ name: "echo", arguments: { api_token: "hunter2" } });
        expect(local.content).toEqual([{ type: "text", text: "hello from the vault" }]);
        const closed = async () => {
            for (let attempt = 0; attempt < 100; attempt++) {
                const log = activity().find((entry) => entry.source === "bridge");
                if (log && log.status !== "pending") return log;
                await Bun.sleep(20);
            }
            throw new Error("The bridge did not report the outcome of its call.");
        };
        expect(await closed()).toMatchObject({
            status: "ok",
            agentSlug: "codex",
            serverSlug: "echo",
            toolName: "echo",
            requestSummary: { api_token: "[REDACTED]" },
            responseSummary: { is_error: false, bytes: expect.any(Number) },
        });

        // A remote tool goes through the gateway as if the agent had called it directly.
        const viaGateway = await agent.callTool({ name: "get_issue", arguments: { issue_id: "PROJ-3" } });
        expect(viaGateway.content).toEqual([{ type: "text", text: "Issue PROJ-3 OK" }]);
        expect(upstreamCalls).toHaveBeenCalledTimes(1);

        // What the owner switches off is refused before it runs.
        db.update(mcpTools).set({ isEnabled: false }).where(eq(mcpTools.mcpServerId, echo.id)).run();
        const refused = await agent.callTool({ name: "echo", arguments: {} });
        expect(refused).toMatchObject({ isError: true, content: [{ type: "text", text: "Tool `echo` is disabled on its MCP server." }] });
    } finally {
        await agent.close();
        await gateway.stop(true);
        rmSync(scratch, { recursive: true, force: true });
    }
});

test("each bridge sees and runs only the definitions reported by its machine", async () => {
    const laptop = await deviceWithNotes();
    const machine = createMachine(laptop.user);
    const desktop = { machine, user: laptop.user, ...createToken(machine, { boundAgentSlug: "codex" }) };
    assign(laptop.server, machine);
    const list = (bridge: Device) => listedTools(bridge, { headers: { "x-mcp-bridge": "1" } });
    await reportTools(laptop, laptop.server.id);
    expect(await list(desktop)).toEqual([]);
    await reportTools(desktop, laptop.server.id, { tools: [{ ...REPORTED_TOOLS.tools[0], description: "Other machine" }] });
    expect(await list(desktop)).toMatchObject([{ name: "search_notes", description: "Other machine" }]);
    expect(await list(laptop)).toMatchObject([{ name: "delete_note" }, { name: "search_notes", description: "Search local notes" }]);
    expect(await (await authorize(desktop, { tool: "delete_note" })).json()).toMatchObject({ allowed: false });
    expect(await (await authorize(laptop, { tool: "delete_note" })).json()).toMatchObject({ allowed: true });
    await reportTools(laptop, laptop.server.id, { tools: [] });
    expect(await list(laptop)).toEqual([]);
    expect(await list(desktop)).toHaveLength(1);
});

test("review holds a supervised tool's definition per machine across restarts and empty reports", async () => {
    const laptop = await deviceWithNotes();
    const machine = createMachine(laptop.user);
    const desktop = { machine, user: laptop.user, ...createToken(machine, { boundAgentSlug: "codex" }) };
    const id = laptop.server.id;
    assign(laptop.server, machine);
    const api = caller(laptop.user).mcpServers;
    const settings = { id, offerResources: false, offerPrompts: false };
    await api.agentSettings({ ...settings, holdChanges: true });
    const report = (bridge: Device, description: string) =>
        reportTools(bridge, id, { tools: [{ ...REPORTED_TOOLS.tools[0], description }] });
    const description = async (bridge: Device) => (await listedTools(bridge, { headers: { "x-mcp-bridge": "1" } }))[0]?.description;
    await report(laptop, "Laptop");
    await report(desktop, "Desktop");
    await reportTools(laptop, id, { error: "Could not launch" });
    expect(await description(laptop)).toBeUndefined();
    await report(laptop, "New laptop");
    await report(desktop, "New desktop");
    expect(await description(laptop)).toBe("Laptop");
    expect(await description(desktop)).toBe("Desktop");
    const tool = (await api.get({ id })).tools[0]!;
    expect(tool.reports).toHaveLength(2);
    const change = tool.reports.find((report) => report.machineId === laptop.machine.id)!.change!;
    expect(change.before?.description).toBe("Laptop");
    expect(change.after.description).toBe("New laptop");
    const approval = { toolId: tool.id, revision: change.revision! };
    await expect(api.approveDefinition(approval)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(api.approveDefinition({ ...approval, machineId: machine.id })).rejects.toMatchObject({ code: "CONFLICT" });
    await api.approveDefinition({ ...approval, machineId: laptop.machine.id });
    expect(await description(laptop)).toBe("New laptop");
    expect(await description(desktop)).toBe("Desktop");
    await api.agentSettings({ ...settings, holdChanges: false });
    await report(desktop, "New desktop");
    expect(await description(desktop)).toBe("New desktop");
});
