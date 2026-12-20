import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { activityLogs, db, type User } from "../src/server/db";
import { handleApiRequest } from "../src/server/http";
import { caller, createMachine, createProject, createUser } from "./helpers";
import { createCustomTool, createServer, createToken, expectNotFound } from "./helpers.app";
import { sessionCookie } from "./helpers.core";

const HOUR = 3_600_000;

/** Records a tool call `ago` milliseconds in the past. */
function logCall(user: User, overrides: Partial<typeof activityLogs.$inferInsert> & { ago?: number } = {}) {
    const { ago = 0, ...values } = overrides;
    return db
        .insert(activityLogs)
        .values({
            userId: user.id,
            source: "gateway",
            mcpMethod: "tools/call",
            targetKind: "mcp_server",
            serverSlug: "tracker",
            toolName: "get_issue",
            agentSlug: "claude-code",
            status: "ok",
            durationMs: 12,
            createdAt: new Date(Date.now() - ago),
            ...values,
        })
        .returning()
        .get();
}

test("the activity log is listed newest first, filtered, and cut off at a limit", async () => {
    const user = await createUser();
    const api = caller(user);
    const machine = createMachine(user, { name: "Laptop" });
    const project = createProject(machine, { name: "Website", projectKey: "website" });
    createServer(user, { name: "Tracker", slug: "tracker" });

    const oldest = logCall(user, { ago: 3 * 24 * HOUR, machineId: machine.id, machineName: "Laptop", status: "error" });
    const middle = logCall(user, {
        ago: 2 * HOUR,
        agentSlug: "codex",
        projectId: project.id,
        projectKey: "website",
        requestSummary: { arguments: { id: "ABC-1" } },
    });
    const newest = logCall(user, { source: "web_playground", serverSlug: null, targetKind: "custom_tool", toolName: "notes" });
    logCall(await createUser());

    const all = await api.activity.list();
    expect(all.logs.map((log) => log.id)).toEqual([newest.id, middle.id, oldest.id]);
    expect(all).toMatchObject({ limit: 100, hasMore: false });
    // Payloads are left to the detail page.
    expect(all.logs[1]).not.toHaveProperty("requestSummary");
    expect(all.machines).toEqual([{ id: machine.id, name: "Laptop" }]);
    expect(all.projects).toMatchObject([{ id: project.id, name: "Website", projectKey: "website" }]);
    expect(all.servers).toMatchObject([{ name: "Tracker", slug: "tracker" }]);

    const ids = async (filter: Parameters<typeof api.activity.list>[0]) => (await api.activity.list(filter)).logs.map((log) => log.id);
    expect(await ids({ status: "error" })).toEqual([oldest.id]);
    expect(await ids({ source: "web_playground" })).toEqual([newest.id]);
    expect(await ids({ agent: "codex" })).toEqual([middle.id]);
    expect(await ids({ machineId: machine.id })).toEqual([oldest.id]);
    expect(await ids({ projectId: project.id })).toEqual([middle.id]);
    expect(await ids({ server: "tracker" })).toEqual([middle.id, oldest.id]);
    expect(await ids({ tool: "notes" })).toEqual([newest.id]);
    expect(await ids({ days: 1 })).toEqual([newest.id, middle.id]);
    expect(await ids({ server: "tracker", days: 1, agent: "codex" })).toEqual([middle.id]);
    // Blank filters, as an emptied form sends them, do not filter.
    expect(await ids({ status: "", agent: null, days: 0 })).toHaveLength(3);

    for (let i = 0; i < 30; i++) logCall(user, { ago: 10 * HOUR + i });
    const firstPage = await api.activity.list({ limit: 1 });
    expect(firstPage).toMatchObject({ limit: 25, hasMore: true });
    expect(firstPage.logs).toHaveLength(25);
    expect((await api.activity.list({ limit: 10_000 })).limit).toBe(500);
});

test("paging past 500 events keeps timestamp ties in order while new events arrive", async () => {
    const user = await createUser();
    const api = caller(user);
    const createdAt = new Date();
    const ids = Array.from({ length: 524 }, () => logCall(user, { createdAt }).id).reverse();
    const oldest = logCall(user, { ago: HOUR });
    logCall(await createUser(), { createdAt });
    const first = await api.activity.list({ limit: 500 });
    expect(first.logs.map((row) => row.id)).toEqual(ids.slice(0, 500));
    expect(first.nextCursor).toEqual({ createdAt, id: ids[499]! });

    logCall(user, { createdAt });
    db.delete(activityLogs).where(eq(activityLogs.id, first.nextCursor!.id)).run();
    const second = await api.activity.list({ cursor: first.nextCursor, limit: 25 });
    expect(second.logs.map((row) => row.id)).toEqual([...ids.slice(500), oldest.id]);
    expect(second).toMatchObject({ nextCursor: null, hasMore: false });
});

test("activity filters by token, method, failure, unknown agent and inclusive date range", async () => {
    const user = await createUser();
    const api = caller(user);
    const machine = createMachine(user);
    const { token } = createToken(machine, { name: "Desktop", revokedAt: new Date() });
    const { token: foreign } = createToken(createMachine(await createUser()));
    const from = new Date(Date.now() - 3 * HOUR);
    const to = new Date(Date.now() - HOUR);
    const failed = logCall(user, { createdAt: from, machineTokenId: token.id, status: "error", errorKind: "timeout", agentSlug: null });
    const listing = logCall(user, { createdAt: to, machineTokenId: token.id, agentSlug: "unknown", mcpMethod: "tools/list" });
    logCall(user, { createdAt: new Date(from.getTime() - 1) });
    logCall(user, { createdAt: new Date(to.getTime() + 1) });

    const page = await api.activity.list({ from, to });
    expect(page.logs.map((row) => row.id)).toEqual([listing.id, failed.id]);
    expect(page.tokens).toEqual([{ id: token.id, name: token.name, machineId: machine.id, revokedAt: token.revokedAt }]);
    expect((await api.activity.list({ agent: "unknown" })).logs.map((row) => row.id)).toEqual([listing.id, failed.id]);
    expect((await api.activity.list({ tokenId: token.id, method: "tools/list" })).logs.map((row) => row.id)).toEqual([listing.id]);
    expect((await api.activity.list({ errorKind: "timeout" })).logs).toMatchObject([{ id: failed.id, errorKind: "timeout" }]);
    expect((await api.activity.get({ id: failed.id })).token).toEqual({ id: token.id, name: token.name, revokedAt: token.revokedAt });
    const stale = logCall(user, { machineTokenId: foreign.id });
    expect((await api.activity.get({ id: stale.id })).token).toBeNull();
});

test("activity downloads require a session, follow filters across pages and omit private details", async () => {
    const user = await createUser();
    const cookie = await sessionCookie(user);
    const { token, plaintext } = createToken(createMachine(user));
    const details = {
        machineTokenId: token.id,
        status: "error" as const,
        errorKind: "timeout" as const,
        requestSummary: { args: "omitted" },
        responseSummary: { error: "omitted" },
        consoleOutput: "omitted",
        clientIp: "192.0.2.19",
        createdAt: new Date(),
    };
    const ids = Array.from({ length: 501 }, () => logCall(user, details).id).reverse();
    logCall(user, { ...details, mcpMethod: "tools/list" });
    logCall(user, { ...details, errorKind: "upstream" });
    logCall(user, { ...details, machineTokenId: null });
    logCall(await createUser(), details);
    const download = async (params: string, method = "GET", authenticated = true) => {
        const request = new Request(`http://localhost:8000/activity/export?${params}`, {
            method,
            headers: authenticated ? { cookie } : {},
        });
        return (await handleApiRequest(request, { clientIp: "203.0.113.1" }))!;
    };
    expect((await download("format=csv", "GET", false)).status).toBe(401);
    expect((await download("format=csv", "POST")).status).toBe(405);
    expect((await download("format=invalid")).status).toBe(400);
    expect((await download("format=csv&from=invalid")).status).toBe(400);

    const filter = `tokenId=${token.id}&method=tools%2Fcall&errorKind=timeout`;
    const response = await download(`format=ndjson&${filter}`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toContain("activity.ndjson");
    expect(response.headers.get("cache-control")).toContain("no-store");
    const text = await response.text();
    expect(
        text
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line).id),
    ).toEqual(ids);
    for (const hidden of ["omitted", "192.0.2.19", plaintext, token.tokenHash]) expect(text).not.toContain(hidden);
    expect(await (await download(`format=ndjson&${filter}&from=${new Date(details.createdAt.getTime() + 1).toISOString()}`)).text()).toBe(
        "",
    );

    logCall(user, { machineName: '=HYPERLINK("example")', toolName: "csv", serverSlug: "app, tracker" });
    const csv = await download("format=csv&tool=csv");
    expect(csv.headers.get("content-type")).toContain("text/csv");
    const rows = (await csv.text()).trim().split("\r\n");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain("errorKind");
    expect(rows[1]).toContain(`"'=HYPERLINK(""example"")"`);
    expect(rows[1]).toContain('"app, tracker"');
});

test("a call's detail links only to what still exists", async () => {
    const user = await createUser();
    const api = caller(user);
    const machine = createMachine(user);
    const project = createProject(machine);
    const server = createServer(user);
    const tool = createCustomTool(user);
    const foreignMachine = createMachine(await createUser());

    const log = logCall(user, {
        machineId: machine.id,
        projectId: project.id,
        mcpServerId: server.id,
        requestSummary: { arguments: { id: "ABC-1" } },
        responseSummary: { content: [{ type: "text", text: "done" }] },
        consoleOutput: "fetching ABC-1",
        clientIp: "203.0.113.9",
    });
    const page = await api.activity.get({ id: log.id });
    expect(page.log).toMatchObject({
        id: log.id,
        requestSummary: { arguments: { id: "ABC-1" } },
        responseSummary: { content: [{ type: "text", text: "done" }] },
        consoleOutput: "fetching ABC-1",
        clientIp: "203.0.113.9",
    });
    expect(page.links).toEqual({ machineId: machine.id, projectId: project.id, mcpServerId: server.id, customToolId: null });

    // The log outlives what it names.
    await api.projects.delete({ id: project.id });
    const custom = logCall(user, { machineId: foreignMachine.id, projectId: project.id, mcpServerId: null, customToolId: tool.id });
    expect((await api.activity.get({ id: custom.id })).links).toEqual({
        machineId: null,
        projectId: null,
        mcpServerId: null,
        customToolId: tool.id,
    });
    expect((await api.activity.get({ id: log.id })).links.projectId).toBeNull();
});

test("users cannot read another user's activity", async () => {
    const owner = await createUser();
    const log = logCall(owner);
    const other = caller(await createUser());

    await expectNotFound(other.activity.get({ id: log.id }));
    expect((await other.activity.list()).logs).toEqual([]);
    expect((await other.dashboard.show()).recentActivity).toEqual([]);
    expect((await other.dashboard.show()).flow.totalActions).toBe(0);
});

test("the dashboard charts who called what and lists what is newest", async () => {
    const user = await createUser({ name: "Ada  Lovelace" });
    const api = caller(user);
    const laptop = createMachine(user, { name: "Laptop" });
    const devbox = createMachine(user, { name: "Devbox" });
    const website = createProject(laptop, { name: "Website", projectKey: "website" });
    createToken(laptop);
    createServer(user, { name: "Tracker", slug: "tracker", oauthClientSecret: "sealed" });

    const onLaptop = { machineId: laptop.id, machineName: "Laptop" };
    logCall(user, { ...onLaptop, projectId: website.id, projectKey: "website" });
    logCall(user, { ...onLaptop, projectId: website.id, projectKey: "website" });
    logCall(user, { ...onLaptop, toolName: "list_issues" });
    logCall(user, { ...onLaptop, agentSlug: "codex", serverSlug: null, targetKind: "custom_tool", toolName: "notes" });
    logCall(user, { machineId: devbox.id, machineName: "Devbox", agentSlug: "codex", serverSlug: "wiki", toolName: "search" });
    logCall(user, {
        source: "web_playground",
        agentSlug: "web-playground",
        serverSlug: null,
        targetKind: "builtin",
        toolName: "mcp_manager__list_servers",
        status: "error",
        responseSummary: { error: "x".repeat(500) },
    });
    // Neither old calls nor other methods nor other users count.
    logCall(user, { ago: 30 * HOUR });
    logCall(user, { mcpMethod: "tools/list" });
    logCall(await createUser());

    const home = await api.dashboard.show();
    expect(home).toMatchObject({ firstName: "Ada", gatewayPaused: false, window: "24h", pivot: "agent" });
    expect(home.flow).toEqual({
        totalActions: 6,
        pivot: "agent",
        branches: [
            {
                key: "claude-code",
                label: "Claude Code",
                filterValue: "claude-code",
                count: 3,
                targets: [{ key: "srv:tracker", label: "tracker", serverSlug: "tracker", count: 3 }],
            },
            {
                key: "codex",
                label: "Codex",
                filterValue: "codex",
                count: 2,
                targets: [
                    { key: "custom:notes", label: "notes", serverSlug: null, count: 1 },
                    { key: "srv:wiki", label: "wiki", serverSlug: "wiki", count: 1 },
                ],
            },
            {
                key: "web-playground",
                label: "Web Tester",
                filterValue: "web-playground",
                count: 1,
                targets: [{ key: "gw:mcp_manager__list_servers", label: "mcp_manager__list_servers", serverSlug: null, count: 1 }],
            },
        ],
    });

    const byMachine = (await api.dashboard.show({ pivot: "machine" })).flow;
    expect(byMachine.branches.map((branch) => [branch.key, branch.label, branch.filterValue, branch.count])).toEqual([
        [`m:${laptop.id}`, "Laptop", String(laptop.id), 4],
        [`m:${devbox.id}`, "Devbox", String(devbox.id), 1],
        ["web", "Web Playground", null, 1],
    ]);
    const byProject = (await api.dashboard.show({ pivot: "project" })).flow;
    expect(byProject.branches.map((branch) => [branch.key, branch.label, branch.count])).toEqual([
        ["none", "Machine-wide", 4],
        [`p:${website.id}`, "website", 2],
    ]);

    const week = await api.dashboard.show({ window: "7d", pivot: "nonsense" });
    expect(week).toMatchObject({ window: "7d", pivot: "agent" });
    expect(week.flow.totalActions).toBe(7);

    // The feed carries summaries: a long error is cut, payloads are left out.
    expect(home.recentActivity).toHaveLength(7);
    expect(home.recentActivity.find((row) => row.status === "error")?.error).toHaveLength(240);
    expect(home.recentActivity[0]).not.toHaveProperty("requestSummary");

    expect(home.machines.map((machine) => [machine.name, machine.tokensCount])).toEqual([
        ["Devbox", 0],
        ["Laptop", 1],
    ]);
    expect(home.projects).toMatchObject([{ name: "Website", machineName: "Laptop" }]);
    expect(home.mcpServers).toMatchObject([{ slug: "tracker" }]);
    expect(home.mcpServers[0]).not.toHaveProperty("oauthClientSecret");

    await api.settings.setGatewayPaused({ paused: true });
    const { users } = await import("../src/server/db");
    const paused = db.select().from(users).get()!;
    expect((await caller(paused).dashboard.show()).gatewayPaused).toBe(true);
});

test("a branch with many targets groups the smallest as Other", async () => {
    const user = await createUser();
    for (let i = 0; i < 12; i++) {
        logCall(user, { serverSlug: `server_${String(i).padStart(2, "0")}` });
        if (i < 2) logCall(user, { serverSlug: `server_${String(i).padStart(2, "0")}` });
    }

    const [branch] = (await caller(user).dashboard.show()).flow.branches;
    expect(branch?.count).toBe(14);
    expect(branch?.targets).toHaveLength(11);
    expect(branch?.targets.slice(0, 3).map((target) => [target.label, target.count])).toEqual([
        ["server_00", 2],
        ["server_01", 2],
        ["server_02", 1],
    ]);
    expect(branch?.targets.at(-1)).toEqual({ key: "claude-code:other", label: "Other", serverSlug: null, count: 2 });
});
