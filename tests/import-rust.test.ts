import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createCipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { eq } from "drizzle-orm";
import { decrypt } from "../src/server/crypto";
import {
    credentials,
    customTools,
    db,
    machineTokens,
    mcpAssignments,
    mcpServers,
    openDatabase,
    projects,
    setDatabase,
    users,
} from "../src/server/db";
import { importRust, openServerDatabase } from "../src/server/db/import-rust";
import { readPayload, staticSecretValue } from "../src/server/domain/credentials";
import { generateMachineToken } from "../src/server/domain/tokens";
import { setEnv } from "../src/server/env";
import { oauthAccessToken } from "../src/server/upstream/oauth";
import rust from "./fixtures/rust.sql" with { type: "text" };
import { caller } from "./helpers";
import { mcp } from "./helpers.gateway";
import { fixtureKey, v014 } from "./helpers.rust";
import { TEST_APP_KEY, testEnv } from "./setup";

let directory: string;
let source: string;
let destination: string;
let opened: ReturnType<typeof openDatabase> | undefined;
beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "mcpm-import-"));
    source = join(directory, "rust.sqlite");
    destination = join(directory, "bun.sqlite");
    setEnv(testEnv({ databasePath: destination, allowPrivateUpstreamUrls: true }));
    using old = new Database(source, { create: true });
    old.exec(rust);
});
afterEach(() => {
    opened?.$client.close();
    opened = undefined;
    rmSync(directory, { recursive: true, force: true });
});

function connect() {
    opened = openDatabase(destination);
    setDatabase(opened);
}
function command(key: string, ...args: string[]) {
    const entry = resolve(process.env.MCPM_SERVER_ENTRY ?? "src/server/main.ts");
    return Bun.spawnSync([process.execPath, "--no-env-file", entry, "import:rust", source, ...args], {
        cwd: directory,
        env: { PATH: process.env.PATH, APP_KEY: TEST_APP_KEY, DATABASE_PATH: destination, RUST_APP_KEY: key },
    });
}

test("the server CLI imports real Laravel rows without modifying the snapshot or exposing secrets", async () => {
    {
        using old = new Database(source);
        old.exec(`INSERT INTO user_identities(user_id, provider,provider_subject,created_at,updated_at) VALUES (1,'github','42',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
        INSERT INTO mcp_tools(user_id,mcp_server_id,upstream_name,exposed_name,raw_definition,last_seen_at) VALUES (1,1,'list','list','{"name":"list","inputSchema":{"type":"object","properties":{"my_field":{"type":"string"}}}}',CURRENT_TIMESTAMP);
        INSERT INTO activity_logs(user_id,source,mcp_method,status,target_kind,request_summary,created_at) VALUES
        (1,'mcp_gateway','tools/call','timeout','gateway','{"key":"value"}','2026-03-04T12:15:12.123456+00:00');`);
    }
    const original = readFileSync(source);
    const dry = command(fixtureKey, "--dry-run");
    expect(dry.stderr.toString()).toBe("");
    expect(dry.exitCode).toBe(0);
    expect(existsSync(destination)).toBe(false);
    const run = command(fixtureKey);
    expect(run.stderr.toString()).toBe("");
    expect(run.exitCode).toBe(0);
    expect(run.stdout.toString()).toContain("credentials: 2");
    expect(readFileSync(source).equals(original)).toBe(true);
    connect();
    const user = db.select().from(users).get()!;
    const signedIn = await caller().auth.login({ email: "test@example.com", password: "password" });
    expect(signedIn.id).toBe(user.id);
    const api = caller(user);
    expect((await api.settings.profile()).identities).toMatchObject([{ provider: "github", providerSubject: "42" }]);
    const token = (await api.tokens.secrets()).secrets[1]!;
    expect(token).toStartWith("mcpm_mt_");
    const agent = { authorization: `Bearer ${token}` };
    const listed = (await (await mcp(agent, "tools/list")).json()).result.tools;
    expect(listed.map((tool: { name: string }) => tool.name).sort()).toEqual(["demo__hello", "list"]);
    expect(listed.find((t: { name: string }) => t.name === "list").inputSchema.properties.my_field).toEqual({ type: "string" });
    const call = await mcp(agent, "tools/call", { name: "demo__hello" });
    expect((await call.json()).result.content[0].text).toBe("42");
    expect(db.select().from(machineTokens).get()!.boundProjectId).toBe(1);
    expect(db.select().from(projects).get()!.machineId).toBe(1);
    const servers = db.select().from(mcpServers).orderBy(mcpServers.id).all();
    expect(servers[0]?.authInjectionConfig).toEqual({ headerName: "X-Demo" });
    expect(servers[2]?.localConfig).toEqual({
        command: "example",
        args: ["--port", "1234"],
        env: { SOME_KEY: "demo" },
        secretEnv: "TOKEN",
        localOnly: true,
    });
    expect(decrypt(servers[1]!.oauthClientSecret!)).toBe("example-client-secret");
    const imported = db.select().from(credentials).orderBy(credentials.id).all();
    expect(staticSecretValue(imported[0]!)).toBe("example-credential");
    expect(readPayload(imported[1]!)).toEqual({ type: "oauth2", stored: null });
    expect(imported[0]!.secretPayload).toStartWith("v1.");
    expect(await api.activity.get({ id: 1 })).toMatchObject({
        log: { source: "gateway", targetKind: "builtin", status: "error", createdAt: new Date("2026-03-04T12:15:12.123Z") },
    });
    for (const sensitive of [fixtureKey, token, "example-client-secret", "example-credential"]) {
        expect(run.stdout.toString()).not.toContain(sensitive);
        expect(dry.stdout.toString()).not.toContain(sensitive);
    }
    expect(() => importRust(source, { key: fixtureKey })).toThrow("Destination contains data");
    expect(db.select().from(users).all()).toHaveLength(1);
});

test("wrong keys and damaged ciphertext roll back every record, leaving the destination reusable", () => {
    const wrong = command(TEST_APP_KEY);
    expect(wrong.exitCode).toBe(1);
    expect(wrong.stderr.toString()).toContain("machine_tokens row 1");
    expect(wrong.stderr.toString()).not.toContain(TEST_APP_KEY);
    using old = new Database(source);
    const original = old.query<{ secret_payload: string }, []>("SELECT secret_payload FROM credentials WHERE id=2").get()!;
    const envelope = JSON.parse(Buffer.from(original.secret_payload, "base64").toString());
    envelope.mac = "0".repeat(64);
    old.run("UPDATE credentials SET secret_payload=? WHERE id=2", [Buffer.from(JSON.stringify(envelope)).toString("base64")]);
    expect(() => importRust(source, { key: fixtureKey })).toThrow("credentials row 2");
    connect();
    expect(db.select().from(users).all()).toEqual([]);
    expect(db.select().from(credentials).all()).toEqual([]);
    old.run("UPDATE credentials SET secret_payload=? WHERE id=2", [original.secret_payload]);
    importRust(source, { key: TEST_APP_KEY, previousKeys: fixtureKey });
    expect(db.select().from(users).all()).toHaveLength(1);
});

function legacyVolume() {
    mkdirSync(join(directory, "app"));
    const path = join(directory, "app", "database.sqlite");
    using old = new Database(path, { create: true });
    old.exec(v014);
    setEnv(testEnv({ storageDir: directory, databasePath: destination, appKey: Buffer.from(fixtureKey.slice(7), "base64") }));
    return path;
}

test("v0.14.0 migrates automatically once with legacy sharing, project ownership and inherited assignments", async () => {
    const path = legacyVolume();
    {
        using old = new Database(path);
        old.exec(`UPDATE mcp_servers SET is_shared=1 WHERE id=1;
            INSERT INTO mcp_assignments(user_id,project_id,mcp_server_id,is_enabled) VALUES (1,1,1,1),(1,1,2,0);
            INSERT INTO users (id,name,email) VALUES (2,'Owner','other@example.com');
            INSERT INTO projects(user_id,name,project_key) VALUES (2,'Old','old');`);
    }
    const original = readFileSync(path);
    opened = openServerDatabase();
    setDatabase(opened);
    expect((await caller().auth.login({ email: "test@example.com", password: "password" })).id).toBe(1);
    expect(
        db
            .select()
            .from(projects)
            .orderBy(projects.id)
            .all()
            .map((row) => row.machineId),
    ).toEqual([1, 2]);
    expect(db.select().from(mcpServers).where(eq(mcpServers.id, 1)).get()?.shareMode).toBe("with_credentials");
    expect(db.select().from(customTools).get()?.toolPrefix).toBe("custom");
    expect(db.select().from(mcpAssignments).all()).toHaveLength(2);
    expect(db.select().from(customTools).get()?.exposedName).toBe("custom__hello");
    db.delete(users).run();
    opened.$client.close();
    opened = openServerDatabase();
    expect(opened.select().from(users).all()).toHaveLength(0);
    expect(readFileSync(path).equals(original)).toBe(true);
});

test("preserves OAuth access and refresh credentials with client authentication across key rotation", async () => {
    let form: URLSearchParams | undefined;
    let authorization: string | null = null;
    const provider = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
            form = new URLSearchParams(await request.text());
            authorization = request.headers.get("authorization");
            return Response.json({ access_token: "new-access", token_type: "Bearer", expires_in: 3600 });
        },
    });
    try {
        const issuer = provider.url.origin;
        const key = randomBytes(32);
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, iv);
        const stored = {
            client_id: "example-client",
            issuer,
            granted_scopes: ["read"],
            token_received_at: 1,
            token_response: { access_token: "old-access", refresh_token: "old-refresh", token_type: "bearer", expires_in: 3600 },
        };
        const value = Buffer.concat([cipher.update(JSON.stringify({ type: "o_auth2", stored })), cipher.final()]);
        const encrypted = Buffer.from(
            JSON.stringify({
                iv: iv.toString("base64"),
                value: value.toString("base64"),
                mac: "",
                tag: cipher.getAuthTag().toString("base64"),
            }),
        ).toString("base64");
        {
            using old = new Database(source);
            old.run("UPDATE credentials SET secret_payload=?,oauth_status='connected' WHERE id=2", [encrypted]);
            old.run("UPDATE mcp_servers SET oauth_config=? WHERE id=2", [
                JSON.stringify({
                    issuer,
                    client_id: "example-client",
                    token_endpoint: `${issuer}/token`,
                    authorization_endpoint: `${issuer}/authorize`,
                    resource: "https://example.org/mcp",
                }),
            ]);
        }
        importRust(source, { key: `base64:${key.toString("base64")}`, previousKeys: fixtureKey });
        connect();
        const account = db.select().from(credentials).where(eq(credentials.id, 2)).get()!;
        const server = db.select().from(mcpServers).where(eq(mcpServers.id, 2)).get()!;
        expect(readPayload(account)).toMatchObject({
            stored: { tokens: { access_token: "old-access", refresh_token: "old-refresh", scope: "read" } },
        });
        expect(await oauthAccessToken(server, account)).toBe("new-access");
        expect(form?.get("refresh_token")).toBe("old-refresh");
        expect(form?.get("resource")).toBe("https://example.org/mcp");
        expect(String(authorization).startsWith("Basic ") || form?.get("client_secret") === "example-client-secret").toBe(true);
    } finally {
        await provider.stop(true);
    }
});

test("rejects a live source journal, a non-Rust database, or an import into the source itself", () => {
    writeFileSync(`${source}-wal`, "pending");
    expect(() => importRust(source, { key: fixtureKey })).toThrow("journal");
    rmSync(`${source}-wal`);
    setEnv(testEnv({ databasePath: source }));
    expect(() => importRust(source, { key: fixtureKey })).toThrow("different files");
    expect(() => openDatabase(source)).toThrow("Rust database");
    new Database(destination, { create: true }).close();
    expect(() => importRust(destination, { key: fixtureKey })).toThrow("Rust SQLite");
});

test("automatic import fails closed on a wrong key and retries with the original key", () => {
    legacyVolume();
    setEnv(testEnv({ storageDir: directory, databasePath: destination }));
    expect(() => openServerDatabase()).toThrow("Automatic Rust migration failed");
    setEnv(testEnv({ storageDir: directory, databasePath: destination, appKey: Buffer.from(fixtureKey.slice(7), "base64") }));
    opened = openServerDatabase();
    expect(opened.select().from(users).all()).toHaveLength(1);
});

test("automatic import includes committed Rust WAL rows", () => {
    const path = legacyVolume();
    using legacy = new Database(path);
    legacy.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; UPDATE users SET name='WAL user' WHERE id=1");
    expect(existsSync(`${path}-wal`)).toBe(true);
    opened = openServerDatabase();
    expect(opened.select().from(users).get()?.name).toBe("WAL user");
});

test("v0.14.0 keeps tokens for the same project on separate machines scoped to their respective copies", async () => {
    const path = legacyVolume();
    const additional = generateMachineToken();
    {
        using old = new Database(path);
        old.exec("INSERT INTO machines (id,user_id,name,slug) VALUES(2,1,'Work','work')");
        old.run(
            "INSERT INTO machine_tokens(user_id,machine_id,name,token_prefix,token_hash,bound_project_id,bound_agent_slug) VALUES(1,2,'Work',?,?,1,'codex')",
            [additional.prefix, additional.hash],
        );
    }
    opened = openServerDatabase();
    setDatabase(opened);
    const original = (await caller(db.select().from(users).get()!).tokens.secrets()).secrets[1]!;
    for (const token of [original, additional.plaintext]) {
        const agent = { authorization: `Bearer ${token}` };
        const tools = (await (await mcp(agent, "tools/list")).json()).result.tools;
        expect(tools.map((tool: { name: string }) => tool.name)).toContain("custom__hello");
        const response = await mcp(agent, "tools/call", { name: "custom__hello" }, { path: "/mcp?project=wrong" });
        expect((await response.json()).result.isError).toBe(true);
    }
    expect(db.select().from(projects).all()).toHaveLength(2);
    expect(db.select().from(mcpAssignments).all()).toHaveLength(3);
});

test("rejects cross-account bindings without committing partial data or a completion marker", () => {
    const path = legacyVolume();
    {
        using old = new Database(path);
        old.exec(
            "PRAGMA foreign_keys=OFF; INSERT INTO users (id,name,email) VALUES (2,'Other','other@example.com'); UPDATE custom_tool_credentials SET user_id=2;",
        );
    }
    expect(() => openServerDatabase()).toThrow("wrong user");
    using target = new Database(destination, { readonly: true });
    expect(target.query("SELECT id FROM users").get()).toBeNull();
    expect(target.query("SELECT id FROM rust_imports").get()).toBeNull();
});
