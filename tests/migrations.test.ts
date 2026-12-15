import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionUser } from "../src/server/auth/session";
import { openDatabase, setDatabase } from "../src/server/db";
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
