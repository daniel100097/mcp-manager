import { expect, setSystemTime, test } from "bun:test";
import { createMcpHandler, Server } from "@modelcontextprotocol/server";
import { eq } from "drizzle-orm";
import { activityLogs, db, mcpAssignments, mcpCatalogs, oauthFlows, sessions, users } from "../src/server/db";
import { refreshServers, startBackgroundTasks } from "../src/server/tasks";
import { sessionPool } from "../src/server/upstream/client";
import { saveListedTools, scheduledSyncsSettled, syncTools } from "../src/server/upstream/sync";
import { caller, createMachine, createProject, createUser } from "./helpers";
import { allowPrivateUpstreams, createCredential, createServer, reloadServer, serve, setUpCoreTests, startUpstream } from "./helpers.core";
import {
    assign,
    callTool,
    createLocalServer,
    createToken,
    device,
    lastActivity,
    listedTools,
    mcp,
    modernMcp,
    rpc,
    send,
} from "./helpers.gateway";

setUpCoreTests();

test("startup clears expired data and resumes interrupted syncs even with the schedule off", async () => {
    allowPrivateUpstreams({ toolSyncIntervalHours: 0 });
    const { user, machine } = await device();
    const old = new Date(0);
    db.insert(activityLogs).values({ userId: user.id, source: "gateway", mcpMethod: "tools/list", status: "ok", createdAt: old }).run();
    db.insert(sessions).values({ userId: user.id, token: "old", expiresAt: old }).run();
    db.insert(oauthFlows).values({ userId: user.id, state: "old", kind: "sso", payload: "", expiresAt: old }).run();
    const upstream = startUpstream();
    const server = createServer(user, { endpointUrl: upstream.url });
    const stale = createServer(user, { endpointUrl: upstream.url, syncStatus: "ok", lastSyncedAt: old });
    const unassigned = createServer(user, { endpointUrl: upstream.url, syncStatus: "ok", lastSyncedAt: old });
    const auth = createServer(user, { endpointUrl: upstream.url, syncStatus: "auth_required" });
    assign(auth, machine);
    assign(stale, machine);
    db.insert(mcpAssignments).values({ userId: user.id, mcpServerId: server.id, machineId: machine.id, expiresAt: old }).run();
    const stop = startBackgroundTasks(0);
    try {
        for (let i = 0; i < 100 && reloadServer(server).syncStatus === "pending"; i++) await Bun.sleep(10);
        expect(reloadServer(server).syncStatus).toBe("ok");
        expect(reloadServer(stale).lastSyncedAt).toEqual(old);
        expect(db.select().from(sessions).all()).toEqual([]);
        expect(db.select().from(oauthFlows).all()).toEqual([]);
        expect(db.select().from(activityLogs).all()).toEqual([]);
        expect(
            db
                .select()
                .from(mcpAssignments)
                .all()
                .map((assignment) => assignment.mcpServerId),
        ).toEqual([auth.id, stale.id]);
    } finally {
        stop();
    }
    allowPrivateUpstreams({ toolSyncIntervalHours: 1 });
    await refreshServers();
    expect(reloadServer(stale).lastSyncedAt!.getTime()).toBeGreaterThan(0);
    expect(reloadServer(unassigned).lastSyncedAt).toEqual(old);
    expect(reloadServer(auth).syncStatus).toBe("auth_required");
});

test("scoped instructions and bridge revisions follow approved definitions and current assignments", async () => {
    const laptop = await device();
    const project = createProject(laptop.machine);
    const server = createServer(laptop.user, { name: "Tickets", holdChanges: true, agentHint: "Use tickets for bugs." });
    assign(server, project);
    const headers = { "x-mcp-project": project.projectKey, "x-mcp-bridge": "1.0.2" };
    const revision = async () => (await (await send(laptop, "/bridge/revision", { headers })).json()).revision;
    const before = await revision();
    const definition = (description: string) => [{ name: "find", description, inputSchema: { type: "object" } }];
    saveListedTools(server, definition("a"), null);
    const first = await revision();
    expect(first).not.toBe(before);
    expect(db.select().from(activityLogs).all()).toEqual([]);
    expect((await (await modernMcp(laptop, "server/discover", {}, { headers })).json()).result.instructions).toContain(
        "Use tickets for bugs.",
    );
    expect((await (await modernMcp(laptop, "server/discover")).json()).result.instructions).not.toContain("Tickets");
    expect(await (await send(laptop, "/bridge/whoami", { headers })).json()).toEqual({
        machine: laptop.machine.name,
        agent: "codex",
        project: project.projectKey,
    });
    saveListedTools(server, definition("b"), null);
    expect(await revision()).toBe(first);
    const api = caller(laptop.user);
    const pending = async () => (await api.mcpServers.get({ id: server.id })).tools[0]!;
    const tool = await pending();
    expect(tool.change?.before?.description).toBe("a");
    expect(tool.change?.after.description).toBe("b");
    const approval = { toolId: tool.id, revision: tool.change!.revision! };
    await expect(caller(await createUser()).mcpServers.approveDefinition(approval)).rejects.toMatchObject({ code: "NOT_FOUND" });
    saveListedTools(server, definition("c"), null);
    await expect(api.mcpServers.approveDefinition(approval)).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await listedTools(laptop, { headers }))[0].description).toBe("a");
    await api.mcpServers.approveDefinition({ ...approval, revision: (await pending()).change!.revision! });
    expect((await listedTools(laptop, { headers }))[0].description).toBe("c");
    expect(await revision()).not.toBe(first);
    db.update(users).set({ disabledAt: new Date() }).where(eq(users.id, laptop.user.id)).run();
    expect((await send(laptop, "/bridge/servers", { headers })).status).toBe(401);
    expect((await mcp(laptop, "tools/list")).status).toBe(401);
});

test("when temporary access ends, calls are denied and the bridge sees a new revision without the server", async () => {
    const laptop = await device();
    const remote = createServer(laptop.user, { slug: "admin" });
    const local = createLocalServer(laptop.user, { slug: "shell" });
    saveListedTools(remote, [{ name: "drop_table", inputSchema: { type: "object" } }], null);
    const headers: Record<string, string> = { "x-mcp-bridge": "1.0.2" };
    const bridge = async (path: string) => (await send(laptop, `/bridge/${path}`, { headers })).json();
    const { revision: without, access_ends_in_ms: noEnd } = await bridge("revision");
    expect(noEnd).toBeNull();

    const api = caller(laptop.user);
    await api.assignments.create({ mcpServerId: remote.id, machineId: laptop.machine.id, expiresInMinutes: 15 });
    await api.assignments.create({ mcpServerId: local.id, machineId: laptop.machine.id, expiresInMinutes: 15 });
    expect((await listedTools(laptop)).map((tool) => tool.name)).toEqual(["drop_table"]);
    expect((await bridge("servers")).servers).toMatchObject([{ slug: "shell" }]);
    const during = await bridge("revision");
    expect(during.revision).not.toBe(without);
    expect(during.access_ends_in_ms).toBeWithin(14 * 60_000, 15 * 60_000 + 1);

    // Only what reaches this machine and project counts, and what ends first.
    const project = createProject(laptop.machine, { projectKey: "editor" });
    await api.assignments.create({ mcpServerId: createServer(laptop.user).id, projectId: project.id, expiresInMinutes: 5 });
    expect((await bridge("revision")).access_ends_in_ms).toBeGreaterThan(14 * 60_000);
    headers["x-mcp-project"] = "editor";
    expect((await bridge("revision")).access_ends_in_ms).toBeWithin(4 * 60_000, 5 * 60_000 + 1);

    setSystemTime(new Date(Date.now() + 15 * 60_000));
    try {
        expect(await callTool(laptop, "drop_table")).toMatchObject({
            failed: true,
            text: "`admin` is not assigned to this machine or project.",
        });
        expect(lastActivity()).toMatchObject({ status: "denied", toolName: "drop_table" });
        expect(await listedTools(laptop)).toEqual([]);
        expect((await bridge("servers")).servers).toEqual([]);
        expect(await bridge("revision")).toEqual({ revision: without, access_ends_in_ms: null });
    } finally {
        setSystemTime();
    }
});

test("remote prompts and resources are opt-in, scoped, routed by advertised names and audited without content", async () => {
    allowPrivateUpstreams();
    const calls: string[] = [];
    const handler = createMcpHandler(
        () => {
            const mcp = new Server({ name: "notes", version: "1" }, { capabilities: { prompts: {}, resources: {}, tools: {} } });
            mcp.setRequestHandler("tools/list", () => ({ tools: [] }));
            mcp.setRequestHandler("prompts/list", () => ({ prompts: [{ name: "suggest" }] }));
            mcp.setRequestHandler("prompts/get", ({ params }) => {
                calls.push(params.name);
                return { messages: [{ role: "user" as const, content: { type: "text" as const, text: "Draft a note" } }] };
            });
            mcp.setRequestHandler("resources/list", () => ({ resources: [{ uri: "notes://index", name: "Index" }] }));
            mcp.setRequestHandler("resources/templates/list", () => ({
                resourceTemplates: [{ uriTemplate: "notes://files/{id}", name: "File" }],
            }));
            mcp.setRequestHandler("resources/read", ({ params }) => {
                calls.push(params.uri);
                return { contents: [{ uri: params.uri, text: "Private note" }] };
            });
            return mcp;
        },
        { legacy: "reject" },
    );
    const upstream = serve((request) => handler.fetch(request));
    const laptop = await device();
    const server = createServer(laptop.user, { endpointUrl: upstream.url, slug: "notes" });
    assign(server, laptop.machine);
    expect((await (await mcp(laptop, "prompts/list")).json()).error.code).toBe(-32601);
    await caller(laptop.user).mcpServers.agentSettings({ id: server.id, offerResources: true, offerPrompts: true, holdChanges: false });
    await scheduledSyncsSettled();
    expect(reloadServer(server).lastSyncError).toBeNull();
    const otherMachine = createMachine(laptop.user);
    const desktop = { machine: otherMachine, user: laptop.user, ...createToken(otherMachine, { boundAgentSlug: "test" }) };
    expect((await (await mcp(desktop, "prompts/list")).json()).error.code).toBe(-32601);
    const capabilities = (await (await modernMcp(laptop, "server/discover")).json()).result.capabilities;
    expect(capabilities).toMatchObject({ resources: {}, prompts: {} });
    expect((await rpc(laptop, "prompts/list")).prompts[0].name).toBe("notes__suggest");
    expect((await rpc(laptop, "prompts/get", { name: "notes__suggest" })).messages[0].content.text).toBe("Draft a note");
    expect((await rpc(laptop, "resources/list")).resources[0].uri).toBe("notes://index");
    expect((await rpc(laptop, "resources/templates/list")).resourceTemplates[0].uriTemplate).toBe("notes://files/{id}");
    for (const uri of ["notes://index", "notes://files/4"]) {
        expect((await rpc(laptop, "resources/read", { uri })).contents[0].text).toBe("Private note");
        expect(lastActivity()).toMatchObject({ mcpMethod: "resources/read", status: "ok", mcpServerId: server.id, responseSummary: null });
    }
    expect((await (await mcp(laptop, "resources/read", { uri: "file:///etc/hosts" })).json()).error.code).toBe(-32602);
    expect(lastActivity().status).toBe("denied");
    const api = caller(laptop.user).mcpServers;
    await api.updateRemote({ id: server.id, isEnabled: false, endpointUrl: startUpstream().url });
    expect(reloadServer(server).syncStatus).toBe("pending");
    expect(db.select().from(mcpCatalogs).all()).toEqual([]);
    await api.setEnabled({ id: server.id, isEnabled: true });
    await scheduledSyncsSettled();
    expect(reloadServer(server).syncStatus).toBe("ok");
    expect((await rpc(laptop, "resources/list")).resources).toEqual([]);
    expect((await (await mcp(laptop, "resources/read", { uri: "notes://index" })).json()).error.code).toBe(-32602);
    db.delete(mcpAssignments).run();
    expect((await (await mcp(laptop, "resources/read", { uri: "notes://index" })).json()).error.code).toBe(-32601);
    expect(calls).toEqual(["suggest", "notes://index", "notes://files/4"]);
});

test("a late sync error cannot overwrite a new connection's pending sync after a header edit", async () => {
    allowPrivateUpstreams();
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<Response>();
    const upstream = serve(() => {
        started.resolve();
        return finish.promise;
    });
    const user = await createUser();
    const server = createServer(user, { endpointUrl: upstream.url, syncStatus: "ok" });
    const old = syncTools(server.id);
    await started.promise;
    try {
        await caller(user).mcpServers.updateRemote({ id: server.id, isEnabled: false, extraHeadersJson: '{"X-Account":"new"}' });
    } finally {
        finish.resolve(new Response("Old account", { status: 401 }));
    }
    expect((await old).status).toBe("pending");
    expect(reloadServer(server)).toMatchObject({ syncStatus: "pending", lastSyncError: null });
});

test("a timeout leaves concurrent work alive, failure summaries hide credentials and responses are bounded", async () => {
    allowPrivateUpstreams();
    const secret = "unique-test-credential";
    let starts = 0;
    const handler = createMcpHandler(
        () => {
            const mcp = new Server({ name: "slow", version: "1" }, { capabilities: { tools: {} } });
            mcp.setRequestHandler("tools/list", () => ({ tools: [{ name: "fail", inputSchema: { type: "object" as const } }] }));
            mcp.setRequestHandler("tools/call", async ({ params }) => {
                if (params.name === "fail")
                    return {
                        isError: true,
                        content: [{ type: "text" as const, text: `Bad key ${secret} https://example.com?token=hidden` }],
                    };
                if (params.name === "big") return { content: [{ type: "text" as const, text: "X".repeat(9 * 1024 * 1024) }] };
                await Bun.sleep(params.name === "slow" ? 1400 : 640);
                return { content: [{ type: "text" as const, text: "done" }] };
            });
            return mcp;
        },
        { legacy: "reject" },
    );
    const upstream = serve((request) => {
        if (request.headers.get("mcp-method") === "server/discover") starts++;
        return handler.fetch(request);
    });
    const laptop = await device();
    const server = createServer(laptop.user, {
        endpointUrl: upstream.url,
        timeoutMs: 1000,
        authMode: "bearer_token",
        credentialId: createCredential(laptop.user, secret).id,
    });
    assign(server, laptop.machine);
    await syncTools(server.id);
    const failure = await callTool(laptop, "fail");
    expect(failure.failed).toBe(true);
    expect(lastActivity()).toMatchObject({
        status: "error",
        errorKind: "tool_error",
        responseSummary: { error: "Bad key [REDACTED] https://example.com?<redacted>" },
    });
    expect(JSON.stringify(lastActivity())).not.toContain(secret);
    const slow = sessionPool.callTool(server, "slow", {}).catch((error) => error);
    await Bun.sleep(600);
    const concurrent = sessionPool.callTool(server, "other", {});
    expect(await slow).toMatchObject({ kind: "timeout" });
    expect((await concurrent).content).toEqual([{ type: "text", text: "done" }]);
    expect(starts).toBe(1);
    await expect(sessionPool.callTool(server, "big", {})).rejects.toThrow("Response exceeds the 8 MB limit");
    expect(starts).toBe(1);
    await sessionPool.callTool(server, "fail", {}, { userId: laptop.user.id + 1 });
    expect(starts).toBe(2);
});
