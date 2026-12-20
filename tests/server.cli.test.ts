import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Client, SERVER_INFO_META_KEY, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { eq } from "drizzle-orm";
import { version as appVersion } from "../package.json";
import { activityLogs, db, mcpServers, openDatabase, sessions, setDatabase, users } from "../src/server/db";
import { createStaticSecret } from "../src/server/domain/credentials";
import { setEnv } from "../src/server/env";
import { storeWebUpload } from "../src/server/uploads/service";
import { caller, createMachine, createUser } from "./helpers";
import { FakeRemote, TOKEN, textOf } from "./helpers.bridge";
import { assign, createCustomTool, createServer, createToken, createTool, device } from "./helpers.gateway";
import { TEST_APP_KEY, testEnv } from "./setup";

const entry = resolve(process.env.MCPM_SERVER_ENTRY ?? "src/server/main.ts");
const serverCommand = [process.execPath, "--no-env-file", entry];
let remote: FakeRemote;
let scratch: string;

beforeEach(() => {
    remote = new FakeRemote();
    scratch = mkdtempSync(join(tmpdir(), "mcpm-server-"));
});

afterEach(async () => {
    await remote.stop();
    rmSync(scratch, { recursive: true, force: true });
});

test("the Bun server initializes SQLite, signs in, proxies MCP and stays responsive during a looping tool", async () => {
    remote.require2026 = true;
    const path = join(scratch, "gateway.sqlite");
    const cwd = process.env.MCPM_SERVER_ENTRY ? dirname(entry) : scratch;
    const env = {
        PATH: process.env.PATH,
        APP_KEY: TEST_APP_KEY,
        APP_URL: "http://127.0.0.1",
        SERVER_HOST: "127.0.0.1",
        SERVER_PORT: "0",
        DATABASE_PATH: path,
        STORAGE_DIR: scratch,
        MCP_REQUIRE_2026: "true",
        ALLOW_PRIVATE_UPSTREAM_URLS: "true",
    };
    const admin = Bun.spawn([...serverCommand, "user:create", "login@example.com", "Admin"], {
        cwd,
        env: { ...env, MCPM_PASSWORD: "test-password" },
        stdin: "ignore",
        stdout: "ignore",
        stderr: "inherit",
    });
    expect(await admin.exited).toBe(0);

    const database = openDatabase(path);
    setDatabase(database);
    const laptop = await device();
    const credential = createStaticSecret(laptop.user.id, "Test upstream", TOKEN);
    const upstream = createServer(laptop.user, {
        endpointUrl: `${remote.url}/mcp`,
        authMode: "bearer_token",
        credentialId: credential.id,
        authInjectionConfig: { extraHeaders: { "x-mcp-agent": "test" } },
    });
    createTool(upstream, "remote_ping");
    assign(upstream, laptop.machine);
    assign(createCustomTool(laptop.user, { slug: "spin", code: "export default () => {while(true){}}", timeoutMs: 1500 }), laptop.machine);
    assign(createCustomTool(laptop.user, { slug: "quick" }), laptop.machine);
    database.$client.close();

    const child = Bun.spawn([...serverCommand, "serve"], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "inherit" });
    const client = new Client({ name: "test-agent", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
    try {
        const first = await child.stdout.getReader().read();
        const url = new TextDecoder().decode(first.value).match(/listening on (http:\/\/[^ ]+)/)?.[1];
        expect(url).toBeDefined();
        if (process.env.MCPM_SERVER_ENTRY) {
            const deepLink = new URL("/machines/1/connect", url);
            const page = await (await fetch(deepLink)).text();
            const assets = Array.from(page.matchAll(/(?:href|src)="([^"]+\.(?:js|css))"/g), (match) => new URL(match[1]!, deepLink));
            expect(assets.length).toBeGreaterThanOrEqual(2);
            for (const asset of assets) {
                const response = await fetch(asset);
                expect(response.headers.get("content-type")).toContain(asset.pathname.endsWith(".js") ? "javascript" : "text/css");
                expect((await response.text()).length).toBeGreaterThan(1000);
            }
        }
        const login = await fetch(new URL("/trpc/auth.login", url), {
            method: "POST",
            headers: { "content-type": "application/json", origin: new URL(url!).origin },
            body: JSON.stringify({ json: { email: "login@example.com", password: "test-password" } }),
        });
        expect(login.status).toBe(200);
        const cookie = login.headers.getSetCookie()[0]!.split(";")[0]!;
        const session = await fetch(new URL("/trpc/auth.session", url), { headers: { cookie } });
        expect((await session.json()).result.data.json.user.email).toBe("login@example.com");

        // One request per API route: Bun's router hands each to the API, and none to the web app that answers every other path.
        const routed = [
            ["GET", "/up", 200],
            ["GET", "/trpc/auth.session", 200],
            ["GET", "/activity/export", 401],
            ["GET", "/mcp", 405],
            ["GET", "/bridge/servers", 401],
            ["PUT", "/uploads/upl_unknown", 401],
            ["GET", "/auth/unknown/redirect", 404],
            ["GET", "/mcp-servers/oauth/callback", 302],
            ["GET", "/.well-known/mcp-client-metadata.json", 404],
        ] as const;
        for (const [method, path, status] of routed) {
            const response = await fetch(new URL(path, url), { method, redirect: "manual" });
            expect(`${method} ${path}: ${response.status}`).toBe(`${method} ${path}: ${status}`);
            expect(response.headers.get("content-type") ?? "").not.toContain("text/html");
        }

        await client.connect(
            new StreamableHTTPClientTransport(new URL("/mcp", url), {
                requestInit: { headers: { authorization: laptop.authorization } },
            }),
        );
        expect(client.getNegotiatedProtocolVersion()).toBe("2026-07-28");
        expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(["quick", "remote_ping", "spin"]);
        const result = await client.callTool({ name: "remote_ping", arguments: { value: 42 } });
        expect(textOf(result)).toBe('pong from the gateway: {"value":42}');
        expect(result._meta?.[SERVER_INFO_META_KEY]).toEqual({ name: "mcp-manager", version: appVersion });
        expect(remote.gatewayCalls).toHaveLength(1);
        const spin = client.callTool({ name: "spin" });
        await Bun.sleep(250);
        expect(await (await fetch(new URL("/up", url), { signal: AbortSignal.timeout(700) })).text()).toBe("ok");
        const quick = await client.callTool({ name: "quick", arguments: { n: 7 } });
        expect(JSON.parse(textOf(quick))).toEqual({ echo: { n: 7 } });
        expect(textOf(await spin)).toContain("timed out after 1500 ms");
    } finally {
        await client.close();
        child.kill("SIGTERM");
        await child.exited;
    }
}, 20000);

function operator(args: string[], password?: string) {
    const result = Bun.spawnSync([...serverCommand, ...args], {
        cwd: process.env.MCPM_SERVER_ENTRY ? dirname(entry) : scratch,
        env: {
            PATH: process.env.PATH,
            APP_KEY: TEST_APP_KEY,
            DATABASE_PATH: join(scratch, "gateway.sqlite"),
            STORAGE_DIR: scratch,
            MCPM_PASSWORD: password,
        },
        stdin: "ignore",
    });
    return { code: result.exitCode, output: result.stdout.toString() + result.stderr.toString() };
}

test("backup sees committed WAL rows, refuses existing files, and does not migrate the source", () => {
    const path = join(scratch, "gateway.sqlite");
    expect(operator(["backup"]).code).toBe(1);
    expect(existsSync(path)).toBeFalse();
    using live = new Database(path);
    live.exec("PRAGMA journal_mode=WAL; CREATE TABLE users (email TEXT); INSERT INTO users VALUES ('first@example.com')");
    const saved = operator(["backup"]);
    expect(saved.code).toBe(0);
    const backups = join(scratch, "backups");
    const file = join(backups, readdirSync(backups)[0]!);
    expect(saved.output).toContain(file);
    expect(saved.output).toContain(String(statSync(file).size));
    expect(statSync(file).mode & 0o777).toBe(0o600);
    live.run("INSERT INTO users VALUES ('second@example.com')");
    expect(operator(["backup", file]).code).toBe(1);
    using copy = new Database(file, { readonly: true });
    expect(copy.query("SELECT * FROM users").all()).toEqual([{ email: "first@example.com" }]);
    expect(live.query("SELECT name FROM sqlite_master WHERE type='table'").all()).toEqual([{ name: "users" }]);
    const manual = join(scratch, "custom.sqlite");
    expect(operator(["backup", manual]).code).toBe(0);
    using another = new Database(manual, { readonly: true });
    expect(another.query("SELECT * FROM users").all()).toHaveLength(2);
});

test("operator commands list accounts, reset or add passwords, disable and re-enable, and preview deletion", async () => {
    const path = join(scratch, "gateway.sqlite");
    setEnv(testEnv({ databasePath: path, storageDir: scratch }));
    const database = openDatabase(path);
    setDatabase(database);
    try {
        expect(operator(["user:create", "not-an-address", "Owner"], "a-password").code).toBe(1);
        const owner = await createUser({ email: "owner@example.com", name: "Owner" });
        const other = await createUser({ passwordHash: null });
        const machine = createMachine(owner);
        const used = new Date("2026-01-02T03:04:05.000Z");
        createToken(machine, { lastUsedAt: used });
        createToken(machine, { revokedAt: used });
        createToken(machine, { expiresAt: new Date(1) });
        const server = createServer(owner, { shareMode: "with_credentials" });
        createServer(other, { linkedServerId: server.id, name: "Linked server" });
        createServer(other, { name: "Independent" });
        const upload = await storeWebUpload(owner.id, new File(["sample"], "sample.txt"));
        for (const user of [owner, other]) {
            db.insert(activityLogs).values({ userId: user.id, source: "gateway", mcpMethod: "tools/list", status: "ok" }).run();
        }
        const list = operator(["user:list"]);
        expect(list.code).toEqual(0);
        expect(list.output).toContain(`owner@example.com\tOwner\tenabled\tcredential\t1\t1\t${used.toISOString()}`);
        expect(list.output).not.toContain("mcpm_mt_");

        await caller().auth.login({ email: owner.email, password: "password" });
        expect(db.select().from(sessions).all()).toHaveLength(1);
        const password = "a-new-password";
        expect(operator(["user:password", owner.email], "short").code).toBe(1);
        for (const { email } of [owner, other]) {
            const reset = operator(["user:password", email.toUpperCase()], password);
            expect(reset.code).toBe(0);
            expect(reset.output).not.toContain(password);
        }
        expect(db.select().from(sessions).all()).toHaveLength(0);
        await expect(caller().auth.login({ email: owner.email, password: "password" })).rejects.toThrow();
        for (const { email } of [owner, other]) await caller().auth.login({ email, password });
        expect(operator(["user:disable", owner.email]).code).toBe(0);
        expect(
            db
                .select()
                .from(sessions)
                .all()
                .map((row) => row.userId),
        ).toEqual([other.id]);
        expect(db.select().from(users).where(eq(users.id, owner.id)).get()?.disabledAt).toBeInstanceOf(Date);
        await expect(caller().auth.login({ email: owner.email, password })).rejects.toThrow();
        expect(operator(["user:enable", owner.email]).code).toBe(0);
        expect(db.select().from(users).where(eq(users.id, owner.id)).get()?.disabledAt).toBeNull();

        const preview = operator(["user:delete", owner.email]);
        expect(preview.code).toBe(1);
        expect(preview.output).toContain("Linked server");
        expect(preview.output).toContain(other.email);
        expect(preview.output).toContain("--force");
        expect(db.select().from(users).all()).toHaveLength(2);
        expect(existsSync(upload.storagePath!)).toBeTrue();
        expect(operator(["user:delete", owner.email, "--force"]).code).toBe(0);
        expect(existsSync(upload.storagePath!)).toBeFalse();
        expect(
            db
                .select()
                .from(users)
                .all()
                .map((row) => row.id),
        ).toEqual([other.id]);
        expect(
            db
                .select()
                .from(mcpServers)
                .all()
                .map((row) => row.name),
        ).toEqual(["Independent"]);
        expect(
            db
                .select()
                .from(activityLogs)
                .all()
                .map((row) => row.userId),
        ).toEqual([other.id]);
    } finally {
        database.$client.close();
    }
}, 20000);
