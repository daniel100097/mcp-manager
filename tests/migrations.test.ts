import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionUser } from "../src/server/auth/session";
import { migrate, openDatabase, setDatabase } from "../src/server/db";
import init from "../src/server/db/migrations/0000_init.sql" with { type: "text" };
import { generateMachineToken } from "../src/server/domain/tokens";
import { callerWithHeaders } from "./helpers";
import { mcp } from "./helpers.gateway";

test("the first Bun schema upgrades once and keeps credentials, linked accounts and machine access", async () => {
    const directory = mkdtempSync(join(tmpdir(), "mcpm-migrate-"));
    const path = join(directory, "existing.sqlite");
    try {
        const old = new Database(path, { create: true });
        const token = generateMachineToken();
        const password = "long-passphrase-".repeat(12);
        try {
            old.exec(init);
            old.exec(
                "CREATE TABLE _migrations(name TEXT PRIMARY KEY,ran_at INTEGER NOT NULL); INSERT INTO _migrations VALUES ('0000_init',1)",
            );
            old.run(
                "INSERT INTO users(id,name,email,password_hash,email_verified_at,created_at,updated_at) VALUES (7,'User','old@example.com',?,1,1,1)",
                [await Bun.password.hash(password)],
            );
            old.exec(`INSERT INTO user_identities (user_id,provider,provider_subject,created_at) VALUES (7,'google','original',1);
                INSERT INTO sessions (id_hash,user_id,expires_at,created_at) VALUES ('old',7,9999999999999,1);
                INSERT INTO machines (id,user_id,name,slug,created_at,updated_at) VALUES (5,7,'Laptop','laptop',1,1);`);
            old.run(
                "INSERT INTO machine_tokens(user_id,machine_id,name,token_prefix,token_hash,bound_agent_slug,created_at,updated_at) VALUES (7,5,'Agent',?,?,'codex',1,1)",
                [token.prefix, token.hash],
            );
        } finally {
            old.close();
        }
        openDatabase(path).$client.close();
        const upgraded = openDatabase(path);
        setDatabase(upgraded);
        try {
            const backups = join(directory, "backups");
            const files = readdirSync(backups);
            expect(files).toHaveLength(1);
            using snapshot = new Database(join(backups, files[0]!), { readonly: true });
            expect(snapshot.query("SELECT email FROM users WHERE password_hash IS NOT NULL").get()).toEqual({ email: "old@example.com" });
            expect(snapshot.query("SELECT 1 FROM sqlite_master WHERE name='__drizzle_migrations'").get()).toBeNull();
            const { api, responseHeaders } = callerWithHeaders();
            const user = await api.auth.login({ email: "old@example.com", password });
            expect(user).toMatchObject({ id: 7, hasPassword: true });
            const request = new Request("http://localhost:8000", {
                headers: { cookie: responseHeaders.getSetCookie()[0]!.split(";")[0]! },
            });
            const current = await sessionUser(request);
            expect(current?.id).toBe(7);
            expect((await callerWithHeaders(current).api.settings.profile()).identities).toMatchObject([
                { provider: "google", providerSubject: "original" },
            ]);
            expect((await mcp({ authorization: `Bearer ${token.plaintext}` }, "tools/list")).status).toBe(200);
            expect(upgraded.$client.query("PRAGMA foreign_key_check").all()).toEqual([]);
            expect(upgraded.$client.query("SELECT hash FROM __drizzle_migrations WHERE created_at = 1797266549624").all()).toHaveLength(1);
        } finally {
            upgraded.$client.close();
        }
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test("rebuilding a parent preserves its children and a broken reference rolls back the migration and its journal entry", () => {
    using sqlite = new Database(":memory:");
    sqlite.exec(`PRAGMA foreign_keys=ON;
        CREATE TABLE machines (id INTEGER PRIMARY KEY);
        CREATE TABLE projects (machine_id INTEGER REFERENCES machines(id) ON DELETE CASCADE);
        INSERT INTO machines VALUES (5);
        INSERT INTO projects VALUES (5);`);
    const rebuild = {
        hash: "rebuild",
        folderMillis: 1,
        bps: true,
        sql: [
            "PRAGMA foreign_keys=OFF",
            "CREATE TABLE __new_machines (id INTEGER PRIMARY KEY, label TEXT)",
            "INSERT INTO __new_machines (id) SELECT id FROM machines",
            "DROP TABLE machines",
            "ALTER TABLE __new_machines RENAME TO machines",
            "PRAGMA foreign_keys=ON",
        ],
    };
    migrate(sqlite, [rebuild]);
    expect(sqlite.query("SELECT * FROM projects").all()).toEqual([{ machine_id: 5 }]);
    expect(sqlite.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    const broken = { ...rebuild, hash: "broken", folderMillis: 2, sql: ["DELETE FROM machines"] };
    expect(() => migrate(sqlite, [rebuild, broken])).toThrow(/foreign_key_check/);
    expect(sqlite.query("SELECT hash FROM __drizzle_migrations").all()).toEqual([{ hash: "rebuild" }]);
    expect(sqlite.query("SELECT * FROM machines").all()).toEqual([{ id: 5, label: null }]);
    expect(sqlite.query("PRAGMA foreign_key_check").get()).toBeNull();
    sqlite.run("DELETE FROM machines");
    expect(sqlite.query("SELECT * FROM projects").all()).toEqual([]);
});

test("an upgrade stops when it cannot save a snapshot and successful upgrades retain only their last three copies", () => {
    const directory = mkdtempSync(join(tmpdir(), "mcpm-snapshots-"));
    const backups = join(directory, "backups");
    try {
        using sqlite = new Database(join(directory, "test.sqlite"));
        sqlite.exec("CREATE TABLE users (id INTEGER PRIMARY KEY); INSERT INTO users VALUES (1)");
        const step = (id: number) => ({
            hash: String(id),
            folderMillis: id,
            bps: true,
            sql: [`UPDATE users SET id=${id + 1}`],
        });
        expect(existsSync(backups)).toBeFalse();
        writeFileSync(backups, "cannot create directory here");
        expect(() => migrate(sqlite, [step(1)])).toThrow();
        expect(sqlite.query("SELECT id FROM users").get()).toEqual({ id: 1 });
        rmSync(backups);
        migrate(sqlite, [step(1)]);
        writeFileSync(join(backups, "manual.sqlite"), "unrelated");
        for (let id = 2; id <= 4; id++) {
            // These represent separate releases, with separate timestamps.
            Bun.sleepSync(2);
            migrate(sqlite, [step(id)]);
        }
        const retained = readdirSync(backups).sort();
        expect(retained.shift()).toBe("manual.sqlite");
        expect(retained).toHaveLength(3);
        expect(
            retained.map((name) => {
                using copy = new Database(join(backups, name), { readonly: true });
                return copy.query("SELECT id FROM users").get();
            }),
        ).toEqual([{ id: 2 }, { id: 3 }, { id: 4 }]);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});
