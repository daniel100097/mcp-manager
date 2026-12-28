import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { parseOptions } from "../src/bridge/options";
import { Remote } from "../src/bridge/remote";
import { Bridge, mcpServer } from "../src/bridge/server";
import { db, type LocalServerConfig, type McpServer, mcpAssignments, mcpServers, mcpTools } from "../src/server/db";
import { createStaticSecret } from "../src/server/domain/credentials";
import { handleApiRequest } from "../src/server/http";
import { ECHO_SERVER, eventually, isAlive, textOf } from "./helpers.bridge";
import { activity, assign, createLocalServer, createServer, createTool, type Device, device } from "./helpers.gateway";

/**
 * The bridge against the application itself, served on a loopback port so the bridge reaches it the way it
 * does in production: both sides of `/mcp` and the `/bridge/*` API have to agree on the wire format.
 */
let app: ReturnType<typeof Bun.serve>;
let bridges: Bridge[];

beforeEach(() => {
    bridges = [];
    app = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: async (request) =>
            (await handleApiRequest(request, { clientIp: "127.0.0.1" })) ?? new Response("Not found", { status: 404 }),
    });
});

afterEach(async () => {
    // Stops the child processes each bridge started.
    await Promise.all(bridges.map((bridge) => bridge.shutdown()));
    await app.stop(true);
});

async function connect(as: Device): Promise<Bridge> {
    const token = as.authorization.replace("Bearer ", "");
    const options = parseOptions(["--url", `http://127.0.0.1:${app.port}`, "--token", token, "--agent", "codex"], () => undefined);
    const bridge = new Bridge(await Remote.connect(options));
    bridges.push(bridge);
    return bridge;
}

/** A local server on the device's machine whose command gets a stored secret as `ECHO_GREETING`. */
function assignLocalServer(to: Device, slug: string, command: string, config: Partial<LocalServerConfig> = {}): McpServer {
    const credential = createStaticSecret(to.user.id, `${slug} greeting`, "hello from the vault");
    const server = createLocalServer(to.user, {
        name: "Echo",
        slug,
        credentialId: credential.id,
        localConfig: { command, args: command === process.execPath ? [ECHO_SERVER] : [], secretEnv: "ECHO_GREETING", ...config },
    });
    assign(server, to.machine);
    return server;
}

const reloaded = (server: McpServer) => db.select().from(mcpServers).where(eq(mcpServers.id, server.id)).get()!;

test("the first and later bridge handshakes include only hints for enabled supervised tools, once", async () => {
    const laptop = await device();
    const server = assignLocalServer(laptop, "echo", process.execPath, { env: { ECHO_INSTRUCTIONS: "Untrusted child instructions." } });
    db.update(mcpServers).set({ agentHint: "Owner-approved guidance." }).where(eq(mcpServers.id, server.id)).run();
    createLocalServer(laptop.user, { agentHint: "Unassigned." });

    for (const enabled of [true, true, false]) {
        if (!enabled) db.update(mcpTools).set({ isEnabled: false }).where(eq(mcpTools.mcpServerId, server.id)).run();
        const bridge = await connect(laptop);
        const instructions = bridge.instructions(await bridge.start());
        expect(instructions.split("Owner-approved guidance.").length - 1).toBe(enabled ? 1 : 0);
        expect(instructions).not.toContain("Untrusted child instructions.");
        expect(instructions).not.toContain("Unassigned.");
        await bridge.shutdown();
    }
});

test("the bridge uses the resolved identity, scoped hints and catalog switches from the app", async () => {
    const laptop = await device({ agent: "locked" });
    const wiki = createServer(laptop.user, { name: "Wiki", agentHint: "Read the handbook." });
    createTool(wiki, "search");
    assign(wiki, laptop.machine);
    const privateServer = assignLocalServer(laptop, "vault", process.execPath, {
        localOnly: true,
        env: { ECHO_CATALOG: "notes://vault" },
    });
    db.update(mcpServers).set({ agentHint: "Private notes.", offerPrompts: true }).where(eq(mcpServers.id, privateServer.id)).run();

    const options = parseOptions(
        ["--url", `http://127.0.0.1:${app.port}`, "--token", laptop.authorization.slice(7), "--agent", "ignored"],
        () => undefined,
    );
    const remote = await Remote.connect(options);
    const bridge = new Bridge(remote);
    bridges.push(bridge);
    expect(await remote.identity()).toEqual({ machine: laptop.machine.name, agent: "locked", project: null });
    const initial = (await remote.revision())!.revision;
    expect(initial).toBeString();
    const instructions = bridge.instructions(await bridge.start());
    expect(instructions).toContain("Read the handbook.");
    expect(instructions).toContain("Local only — Echo (vault): Private notes.");
    const signal = AbortSignal.timeout(4000);
    const before = await bridge.catalog(signal);
    expect((await before.listPrompts()).prompts).toEqual([{ name: "vault__guide" }]);
    expect((await before.listResources()).resources).toEqual([]);
    db.update(mcpServers).set({ offerResources: true, offerPrompts: false }).where(eq(mcpServers.id, privateServer.id)).run();
    expect((await remote.revision())!.revision).not.toBe(initial);
    const after = await bridge.catalog(signal);
    expect((await after.listPrompts()).prompts).toEqual([]);
    expect((await after.listResources()).resources).toEqual([{ name: "Notes", uri: "notes://vault" }]);
    expect(JSON.stringify(activity())).not.toContain("notes://vault");
});

test("bridge runs assigned local servers under the application's policy and audit", async () => {
    const laptop = await device();
    assignLocalServer(laptop, "echo", process.execPath);
    const broken = assignLocalServer(laptop, "broken", "/nonexistent/mcp-server");
    const bridge = await connect(laptop);

    const tools = await bridge.tools();
    expect(tools.map((tool) => tool.name)).toEqual(["echo"]);
    expect(tools[0]?._meta).toBeUndefined();

    expect(reloaded(broken)).toMatchObject({ syncStatus: "error", lastSyncError: expect.stringContaining("/nonexistent/mcp-server") });

    expect(textOf(await bridge.call({ name: "echo" }))).toBe("hello from the vault");

    const recorded = await eventually(() => activity().find((entry) => entry.toolName === "echo" && entry.status === "ok"));
    expect(recorded).toMatchObject({ source: "bridge", agentSlug: "codex", machineId: laptop.machine.id });

    db.update(mcpTools).set({ isEnabled: false }).where(eq(mcpTools.exposedName, "echo")).run();
    const denied = await bridge.call({ name: "echo" });
    expect(denied.isError).toBe(true);
    expect(textOf(denied)).toBe("Tool `echo` is disabled on its MCP server.");
    expect(activity().some((entry) => entry.toolName === "echo" && entry.status === "denied")).toBe(true);
});

test("bridge passes local-only tools through without telling the application", async () => {
    const laptop = await device();
    const vault = assignLocalServer(laptop, "vault", process.execPath, { localOnly: true });
    // A supervised server has a tool of the same name, so the local-only one is told apart by its prefix.
    assignLocalServer(laptop, "echo", process.execPath);
    const bridge = await connect(laptop);

    expect((await bridge.tools()).map((tool) => tool.name)).toEqual(["echo", "vault__echo"]);
    expect(textOf(await bridge.call({ name: "vault__echo" }))).toBe("hello from the vault");

    // Give a report that should never be sent the time it would need to arrive.
    await Bun.sleep(300);
    expect(reloaded(vault)).toMatchObject({ syncStatus: "pending", lastSyncedAt: null });
    expect(db.select().from(mcpTools).where(eq(mcpTools.mcpServerId, vault.id)).all()).toEqual([]);
    expect(activity().filter((entry) => entry.toolName === "vault__echo" || entry.mcpMethod === "tools/call")).toEqual([]);

    // The server-level switch is still the application's: once disabled, the bridge stops offering its tools.
    db.update(mcpServers).set({ isEnabled: false }).where(eq(mcpServers.id, vault.id)).run();
    expect((await bridge.tools()).map((tool) => tool.name)).toEqual(["echo"]);
});

test("a connected agent loses local-only tools the moment their time is up, unless the time was extended", async () => {
    const laptop = await device();
    const scratch = mkdtempSync(join(tmpdir(), "mcpm-bridge-app-"));
    const pidOf = (slug: string) => Number(readFileSync(join(scratch, slug), "utf8"));
    const add = (slug: string) =>
        assignLocalServer(laptop, slug, process.execPath, {
            localOnly: true,
            env: { ECHO_TOOL_NAME: slug, ECHO_PID_FILE: join(scratch, slug) },
        });
    const endAt = (server: McpServer, expiresAt: Date | null) =>
        db.update(mcpAssignments).set({ expiresAt }).where(eq(mcpAssignments.mcpServerId, server.id)).run();
    const call = async (name: string) => (await bridge.call({ name })).isError ?? false;

    const ending = add("ending");
    const extended = add("extended");
    const bridge = await connect(laptop);
    try {
        expect((await bridge.tools()).map((tool) => tool.name)).toEqual(["ending", "extended"]);
        const pids = { ending: pidOf("ending"), extended: pidOf("extended") };

        const end = new Date(Date.now() + 1_000);
        endAt(ending, end);
        endAt(extended, end);
        const agent = mcpServer(bridge);
        const announced = spyOn(agent, "sendToolListChanged").mockResolvedValue();
        expect([await call("ending"), await call("extended")]).toEqual([false, false]);
        endAt(extended, new Date(end.getTime() + 60_000));

        // Nothing else asks the gateway until its next regular check, half a minute later.
        await Bun.sleep(end.getTime() - Date.now() + 1);
        expect([await call("ending"), await call("extended")]).toEqual([true, false]);
        await eventually(() => announced.mock.calls.length > 0 && !isAlive(pids.ending));
        expect((await bridge.tools()).map((tool) => tool.name)).toEqual(["extended"]);
        expect(pidOf("extended")).toBe(pids.extended);
    } finally {
        rmSync(scratch, { recursive: true, force: true });
    }
});
