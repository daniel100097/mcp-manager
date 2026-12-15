import { describe, expect, test } from "bun:test";
import { asc, eq } from "drizzle-orm";
import { activityLogs, db, type McpServer, mcpServers, mcpTools, type RawToolDefinition } from "../src/server/db";
import { executeUpstreamTool } from "../src/server/execution";
import {
    customToolNames,
    linkSharedServer,
    recordSyncError,
    refreshToolNames,
    saveListedTools,
    scheduledSyncsSettled,
    scheduleSync,
    syncLinkedServers,
    syncTools,
} from "../src/server/upstream/sync";
import { createUser } from "./helpers";
import {
    allowPrivateUpstreams,
    createCredential,
    createCustomTool,
    createServer,
    reloadServer,
    setUpCoreTests,
    startUpstream,
} from "./helpers.core";

setUpCoreTests();

const tool = (name: string, extra: Partial<RawToolDefinition> = {}): RawToolDefinition => ({
    name,
    description: `The ${name} tool`,
    inputSchema: { type: "object", properties: {} },
    ...extra,
});

const toolsOf = (server: McpServer) =>
    db.select().from(mcpTools).where(eq(mcpTools.mcpServerId, server.id)).orderBy(asc(mcpTools.id)).all();
const namesOf = (server: McpServer) => Object.fromEntries(toolsOf(server).map((row) => [row.upstreamName, row.exposedName]));

describe("storing the tools a server lists", () => {
    test("adds new tools, updates known ones and keeps the switch of tools that went missing", async () => {
        const user = await createUser();
        const server = createServer(user, { slug: "tracker" });

        expect(
            saveListedTools(server, [tool("get-issue"), tool("search"), tool("search", { description: "listed twice" })], "2025-06-18"),
        ).toBe(2);
        expect(namesOf(server)).toEqual({ "get-issue": "get_issue", search: "search" });
        expect(reloadServer(server)).toMatchObject({ syncStatus: "ok", detectedProtocolVersion: "2025-06-18", lastSyncError: null });
        expect(toolsOf(server).map((row) => row.rawDefinition.description)).toEqual(["The get-issue tool", "The search tool"]);

        const search = toolsOf(server)[1]!;
        db.update(mcpTools).set({ isEnabled: false }).where(eq(mcpTools.id, search.id)).run();

        // `search` is gone and `create` is new; `get-issue` has a new description.
        expect(saveListedTools(server, [tool("get-issue", { description: "Reads an issue" }), tool("create")], null)).toBe(2);
        const [getIssue, removed, created] = toolsOf(server);
        expect(getIssue).toMatchObject({ isRemovedUpstream: false, rawDefinition: { description: "Reads an issue" } });
        expect(removed).toMatchObject({ id: search.id, isRemovedUpstream: true, isEnabled: false });
        expect(created).toMatchObject({ upstreamName: "create", isEnabled: true });
        expect(reloadServer(server).detectedProtocolVersion).toBeNull();

        // A tool that comes back is the same row, with the user's switch as it was left.
        saveListedTools(server, [tool("search")], null);
        expect(toolsOf(server)[1]).toMatchObject({ id: search.id, isRemovedUpstream: false, isEnabled: false });
    });

    test("enables new tools as the server's setting says", async () => {
        const user = await createUser();
        const listed = [
            tool("read", { annotations: { readOnlyHint: true } }),
            tool("write", { annotations: { readOnlyHint: false } }),
            tool("plain"),
        ];
        const enabled = (server: McpServer) => Object.fromEntries(toolsOf(server).map((row) => [row.upstreamName, row.isEnabled]));

        const all = createServer(user, { toolPrefix: "a" });
        saveListedTools(all, listed, null);
        expect(enabled(all)).toEqual({ read: true, write: true, plain: true });

        const readOnly = createServer(user, { toolPrefix: "b", defaultNewToolsMode: "read_only_hint_only" });
        saveListedTools(readOnly, listed, null);
        expect(enabled(readOnly)).toEqual({ read: true, write: false, plain: false });

        const none = createServer(user, { toolPrefix: "c", defaultNewToolsMode: "disable_all" });
        saveListedTools(none, listed, null);
        expect(enabled(none)).toEqual({ read: false, write: false, plain: false });
    });

    test("names tools by prefix, by their own name, or by their server when names clash", async () => {
        const user = await createUser();
        const other = await createUser();
        const tracker = createServer(user, { slug: "tracker" });
        const wiki = createServer(user, { slug: "wiki" });
        const prefixed = createServer(user, { slug: "playwright", toolPrefix: "pw" });

        saveListedTools(tracker, [tool("search"), tool("get-issue")], null);
        expect(namesOf(tracker)).toEqual({ search: "search", "get-issue": "get_issue" });

        // A second unprefixed `search` makes both give way to their server's slug.
        saveListedTools(wiki, [tool("search"), tool("search_all_project_issues_with_custom_fields_and_attachments")], null);
        expect(namesOf(tracker)).toEqual({ search: "tracker__search", "get-issue": "get_issue" });
        expect(namesOf(wiki).search).toBe("wiki__search");
        expect(namesOf(wiki).search_all_project_issues_with_custom_fields_and_attachments!.length).toBeLessThanOrEqual(40);

        saveListedTools(prefixed, [tool("search"), tool("browser.navigate")], null);
        expect(namesOf(prefixed)).toEqual({ search: "pw__search", "browser.navigate": "pw__browser_navigate" });

        // Names are per user: someone else's `search` is no clash.
        const theirs = createServer(other, { slug: "tracker" });
        saveListedTools(theirs, [tool("search")], null);
        expect(namesOf(theirs)).toEqual({ search: "search" });

        // Once the clash is gone, the tool goes by its own name again.
        db.delete(mcpServers).where(eq(mcpServers.id, wiki.id)).run();
        refreshToolNames(user.id);
        expect(namesOf(tracker).search).toBe("search");
    });

    test("names tools around the user's custom tools and lets tools trade names", async () => {
        const user = await createUser();
        createCustomTool(user, { slug: "lookup", exposedName: "lookup" });
        expect(customToolNames(user.id)).toEqual(new Set(["lookup"]));

        const server = createServer(user, { slug: "tracker" });
        saveListedTools(server, [tool("lookup"), tool("alpha"), tool("beta")], null);
        expect(namesOf(server)).toEqual({ lookup: "tracker__lookup", alpha: "alpha", beta: "beta" });

        // Two tools that hold each other's name are both renamed, which a plain update could not do.
        const [, alpha, beta] = toolsOf(server);
        db.update(mcpTools).set({ exposedName: "parked" }).where(eq(mcpTools.id, alpha!.id)).run();
        db.update(mcpTools).set({ exposedName: "alpha" }).where(eq(mcpTools.id, beta!.id)).run();
        db.update(mcpTools).set({ exposedName: "beta" }).where(eq(mcpTools.id, alpha!.id)).run();
        expect(namesOf(server)).toMatchObject({ alpha: "beta", beta: "alpha" });

        refreshToolNames(user.id);
        expect(namesOf(server)).toEqual({ lookup: "tracker__lookup", alpha: "alpha", beta: "beta" });

        // A prefix set later renames the server's tools.
        db.update(mcpServers).set({ toolPrefix: "yt" }).where(eq(mcpServers.id, server.id)).run();
        refreshToolNames(user.id);
        expect(namesOf(server)).toEqual({ lookup: "yt__lookup", alpha: "yt__alpha", beta: "yt__beta" });
    });
});

describe("syncing", () => {
    test("leaves local servers to the bridge and reports servers that are gone", async () => {
        const user = await createUser();
        const local = createServer(user, { transportMode: "local_stdio", endpointUrl: "", localConfig: { command: "npx", args: [] } });

        expect(await syncTools(local.id)).toEqual({
            status: "pending",
            toolCount: 0,
            error: "Local servers sync when `mcp-manager-bridge` starts on an assigned machine.",
        });
        expect(reloadServer(local).syncStatus).toBe("pending");
        expect(await syncTools(987_654)).toEqual({ status: "error", toolCount: 0, error: "MCP server no longer exists." });

        recordSyncError(local.id, "Something went wrong.");
        expect(reloadServer(local)).toMatchObject({ syncStatus: "error", lastSyncError: "Something went wrong." });
    });

    test("can run in the background without ever throwing", async () => {
        allowPrivateUpstreams();
        const upstream = startUpstream();
        const user = await createUser();
        const server = createServer(user, { endpointUrl: upstream.url });
        const unreachable = createServer(user, { endpointUrl: "http://127.0.0.1:1/mcp" });

        scheduleSync(server.id);
        scheduleSync(unreachable.id);
        scheduleSync(424_242);
        expect(reloadServer(server).syncStatus).toBe("pending");

        await scheduledSyncsSettled();
        expect(reloadServer(server).syncStatus).toBe("ok");
        expect(toolsOf(server)).toHaveLength(2);
        expect(reloadServer(unreachable).syncStatus).toBe("error");
    });
});

describe("shared servers", () => {
    async function sharedTracker() {
        allowPrivateUpstreams();
        const upstream = startUpstream({
            tools: [tool("get_issue"), tool("whoami"), tool("delete_issue")],
            authorize: (request) => request.headers.get("authorization") === "Bearer alice-secret",
        });
        const alice = await createUser({ name: "Alice" });
        const bob = await createUser({ name: "Bob" });
        const source = createServer(alice, {
            name: "Tracker",
            slug: "tracker",
            endpointUrl: upstream.url,
            authMode: "bearer_token",
            credentialId: createCredential(alice, "alice-secret").id,
            shareMode: "with_credentials",
            timeoutMs: 12_000,
        });
        expect((await syncTools(source.id)).status).toBe("ok");
        return { upstream, alice, bob, source: reloadServer(source) };
    }

    test("are added to another account as a linked server with a copy of the offered tools", async () => {
        const { alice, bob, source } = await sharedTracker();
        const deleteIssue = toolsOf(source).find((row) => row.upstreamName === "delete_issue")!;
        db.update(mcpTools).set({ isEnabled: false }).where(eq(mcpTools.id, deleteIssue.id)).run();

        // Bob has a server called `tracker` already, so the linked one gets a numbered slug.
        createServer(bob, { slug: "tracker", toolPrefix: "mine" });
        const linked = linkSharedServer(bob, source);

        expect(linked).toMatchObject({
            userId: bob.id,
            name: "Tracker",
            slug: "tracker_2",
            endpointUrl: "",
            credentialId: null,
            authMode: "none",
            linkedServerId: source.id,
            timeoutMs: 12_000,
            syncStatus: "ok",
            detectedProtocolVersion: source.detectedProtocolVersion,
        });
        expect(namesOf(linked)).toEqual({ get_issue: "get_issue", whoami: "whoami" });
        expect(toolsOf(linked).every((row) => row.userId === bob.id)).toBe(true);

        // The same server can not be linked twice, and Alice's own tools are untouched.
        expect(() => linkSharedServer(bob, source)).toThrow();
        expect(db.select().from(mcpServers).where(eq(mcpServers.userId, bob.id)).all()).toHaveLength(2);
        expect(namesOf(source)).toEqual({ get_issue: "get_issue", whoami: "whoami", delete_issue: "delete_issue" });
        expect(alice.id).not.toBe(bob.id);
    });

    test("are called through the owner's server and credential, for as long as the owner offers them", async () => {
        const { upstream, bob, source } = await sharedTracker();
        const linked = linkSharedServer(bob, source);
        const whoami = () => toolsOf(linked).find((row) => row.upstreamName === "whoami")!;

        const output = await executeUpstreamTool(bob, whoami(), {});
        expect(output).toMatchObject({ isError: false, serverSlug: "tracker", content: [{ type: "text", text: "Bearer alice-secret" }] });
        // The call is logged for the caller only, under their own server.
        expect(db.select().from(activityLogs).all()).toMatchObject([{ userId: bob.id, mcpServerId: linked.id, status: "ok" }]);

        // A sync of the linked server mirrors the source without calling upstream.
        const requests = upstream.state.requests;
        expect(await syncTools(linked.id)).toEqual({ status: "ok", toolCount: 3, error: null });
        expect(upstream.state.requests).toBe(requests);

        // The owner switches a tool off: the copy is marked removed and can no longer be called.
        const ownersTool = toolsOf(source).find((row) => row.upstreamName === "whoami")!;
        db.update(mcpTools).set({ isEnabled: false }).where(eq(mcpTools.id, ownersTool.id)).run();
        syncLinkedServers(source.id);
        expect(whoami().isRemovedUpstream).toBe(true);
        await expect(executeUpstreamTool(bob, whoami(), {})).rejects.toThrow("no longer available");

        db.update(mcpTools).set({ isEnabled: true }).where(eq(mcpTools.id, ownersTool.id)).run();
        syncLinkedServers(source.id);
        expect(whoami().isRemovedUpstream).toBe(false);

        // The owner stops sharing: the linked server stays, unusable, and says why.
        db.update(mcpServers).set({ shareMode: "off" }).where(eq(mcpServers.id, source.id)).run();
        await expect(executeUpstreamTool(bob, whoami(), {})).rejects.toThrow("whose owner no longer offers it");
        syncLinkedServers(source.id);
        expect(reloadServer(linked)).toMatchObject({ syncStatus: "error", lastSyncError: "The owner no longer shares this MCP server." });
        expect(toolsOf(linked)).toHaveLength(3);

        db.update(mcpServers).set({ shareMode: "with_credentials" }).where(eq(mcpServers.id, source.id)).run();
        expect((await syncTools(linked.id)).status).toBe("ok");
        expect((await executeUpstreamTool(bob, whoami(), {})).isError).toBe(false);
    });

    test("refuse to run tools of local servers from the web", async () => {
        const user = await createUser();
        const local = createServer(user, { transportMode: "local_stdio", endpointUrl: "", localConfig: { command: "npx", args: [] } });
        saveListedTools(local, [tool("build")], null);

        await expect(executeUpstreamTool(user, toolsOf(local)[0]!, {})).rejects.toThrow("cannot be run from the web UI");
        db.update(mcpServers).set({ isEnabled: false }).where(eq(mcpServers.id, local.id)).run();
        await expect(executeUpstreamTool(user, toolsOf(local)[0]!, {})).rejects.toThrow("MCP server is currently disabled");
    });
});
