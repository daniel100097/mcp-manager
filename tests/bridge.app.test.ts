import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { parseOptions } from "../src/bridge/options";
import { Remote } from "../src/bridge/remote";
import { Bridge } from "../src/bridge/server";
import { db, type LocalServerConfig, type McpServer, mcpServers, mcpTools } from "../src/server/db";
import { createStaticSecret } from "../src/server/domain/credentials";
import { handleApiRequest } from "../src/server/http";
import { ECHO_SERVER, eventually, textOf } from "./helpers.bridge";
import { activity, assign, createLocalServer, type Device, device } from "./helpers.gateway";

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
