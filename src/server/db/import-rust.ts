import { constants, Database } from "bun:sqlite";
import { statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { encrypt } from "../crypto";
import { hashToken } from "../domain/tokens";
import { env } from "../env";
import { openDatabase } from "./index";
import { convertCredential, decryptRust, rustKeys } from "./rust-secrets";

const columns = {
    users: "id name email email_verified_at gateway_paused agent_management_enabled created_at updated_at",
    user_identities: "id user_id provider provider_subject provider_email created_at updated_at",
    machines: "id user_id name slug description allow_project_auto_discovery is_enabled last_seen_at created_at updated_at",
    projects: "id user_id machine_id project_key name path_hint auto_discovered first_seen_at last_seen_at created_at updated_at",
    machine_tokens:
        "id user_id machine_id name token_prefix token_hash secret bound_agent_slug bound_project_id last_used_at last_used_ip expires_at revoked_at created_at updated_at",
    credentials:
        "id user_id name slug kind allowed_hosts secret_payload oauth_status oauth_expires_at last_refreshed_at created_at updated_at",
    mcp_servers:
        "id user_id name slug tool_prefix endpoint_url transport_mode detected_protocol_version auth_mode credential_id auth_injection_config oauth_config oauth_client_secret local_config share_mode linked_server_id is_enabled default_new_tools_mode sync_status last_synced_at last_sync_error timeout_ms created_at updated_at",
    mcp_tools:
        "id user_id mcp_server_id upstream_name exposed_name raw_definition is_enabled is_removed_upstream last_seen_at created_at updated_at",
    custom_tools:
        "id user_id name slug tool_prefix exposed_name description input_schema code allowed_hosts timeout_ms memory_limit_mb is_enabled created_at updated_at",
    custom_tool_credentials: "id user_id custom_tool_id credential_id alias created_at",
    mcp_assignments: "id user_id mcp_server_id custom_tool_id machine_id project_id created_at",
    activity_logs:
        "id user_id source machine_id machine_name machine_token_id project_id project_key agent_slug agent_raw mcp_method target_kind mcp_server_id server_slug custom_tool_id tool_name status request_summary response_summary console_output duration_ms client_ip created_at",
} as const;

type Table = keyof typeof columns;
type Row = Record<string, string | number | null>;
const tables = Object.keys(columns) as Table[];
const appTables = [...tables, "auth_sessions", "auth_verifications", "oauth_flows", "staged_uploads"];

class ImportError extends Error {}

function hasData(target: Database) {
    return appTables.some((table) => target.query(`SELECT 1 FROM ${table} LIMIT 1`).get() !== null);
}

function imported(target: Database) {
    return Boolean(
        target.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='rust_imports'").get() &&
            target.query("SELECT 1 FROM rust_imports LIMIT 1").get(),
    );
}

function assertEmpty(target: Database) {
    if (imported(target) || hasData(target))
        throw new ImportError("Destination contains data. Use a new Bun database or an empty installation.");
}

function defaultSource() {
    return join(env().storageDir, "app", "database.sqlite");
}

function snapshot(path: string) {
    const file = statSync(path, { throwIfNoEntry: false });
    if (!file?.isFile()) throw new ImportError("Rust SQLite snapshot not found. Supply the path to the database file.");
    const dest = statSync(env().databasePath, { throwIfNoEntry: false });
    if (dest && dest.dev === file.dev && dest.ino === file.ino) throw new ImportError("Source and destination must be different files.");
    const wal = statSync(`${path}-wal`, { throwIfNoEntry: false })?.size ?? 0;
    if ((wal > 0 && wal < 32) || statSync(`${path}-journal`, { throwIfNoEntry: false })?.size) {
        throw new ImportError("The source has an incomplete SQLite journal. Make a consistent snapshot with sqlite3 .backup first.");
    }
    // Immutable mode supports a read-only mount without sidecars. It would ignore committed WAL rows.
    const uri = pathToFileURL(path);
    uri.searchParams.set("mode", "ro");
    if (!wal) uri.searchParams.set("immutable", "1");
    const source = new Database(uri.href, constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI);
    try {
        source.exec("PRAGMA trusted_schema = OFF; PRAGMA query_only = ON; BEGIN");
        const names = new Set(
            source
                .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'")
                .all()
                .map((row) => row.name),
        );
        if (
            !tables.every((table) => names.has(table)) ||
            !source.query("SELECT 1 FROM pragma_table_info('users') WHERE name='password'").get()
        ) {
            throw new ImportError("Expected an mcp-manager Rust SQLite database. Check the source file and its schema version.");
        }
        if (
            names.has("tool_overrides") ||
            source.query("SELECT 1 FROM pragma_table_info('mcp_assignments') WHERE name='agent_filter_mode'").get()
        ) {
            throw new ImportError("This Rust database has legacy access rules. Run the Rust migrations on a copy before importing.");
        }
        return source;
    } catch (error) {
        source.close();
        throw error;
    }
}

const strings = z.record(z.string(), z.string());
const injection = z.object({
    header_name: z.string().optional(),
    scheme: z.string().optional(),
    query_param: z.string().optional(),
    extra_headers: strings.optional(),
});
const oauth = z.object({
    authorization_endpoint: z.string().optional(),
    token_endpoint: z.string().optional(),
    registration_endpoint: z.string().optional(),
    issuer: z.string().optional(),
    client_id: z.string().optional(),
    scopes: z.array(z.string()).optional(),
    resource: z.string().optional(),
    use_client_metadata_doc: z.boolean().optional(),
});
const local = z.object({
    command: z.string(),
    args: z.array(z.string()).default([]),
    env: strings.optional(),
    cwd: z.string().optional(),
    secret_env: z.string().optional(),
    local_only: z.boolean().optional(),
});

// Convert only known configuration fields. Names inside env, headers and JSON Schemas belong to their authors.
function config<T extends z.ZodObject>(schema: T, value: unknown) {
    const parsed = schema.parse(JSON.parse(z.string().parse(value)));
    return Object.fromEntries(
        Object.entries(parsed).map(([field, v]) => [field.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase()), v]),
    );
}

function normalize(row: Row, fields: string[]) {
    for (const field of fields) {
        const value = row[field];
        if (value === undefined) throw new ImportError(`Missing column ${field}. Run the Rust migrations on a copy first.`);
        if (typeof value === "number" && !Number.isSafeInteger(value)) throw new ImportError(`Invalid integer in ${field}.`);
        if (field.endsWith("_at") && typeof value === "string") {
            const time = Date.parse(value);
            if (!Number.isFinite(time)) throw new ImportError(`Invalid timestamp in ${field}.`);
            row[field] = time;
        }
    }
    row.created_at ??= row.updated_at ?? Date.now();
    row.updated_at ??= row.created_at;
}

function projectMachine(source: Database, target: Database, row: Row) {
    const id = z.number().int().parse(row.id);
    const userId = z.number().int().parse(row.user_id);
    const machine = source
        .query<{ id: number | null }, [number, number, number, number]>(`
        SELECT coalesce(
            (SELECT machine_id FROM machine_tokens WHERE user_id=? AND bound_project_id=?
             ORDER BY revoked_at IS NULL DESC,id DESC LIMIT 1),
            (SELECT m.id FROM activity_logs a JOIN machines m ON a.machine_id=m.id
             WHERE a.project_id=? AND m.user_id=? ORDER BY a.created_at DESC,a.id DESC LIMIT 1)
        ) AS id`)
        .get(userId, id, id, userId);
    if (machine?.id != null) return machine.id;
    const first = target.query<{ id: number }, [number]>("SELECT id FROM machines WHERE user_id=? ORDER BY id LIMIT 1").get(userId);
    if (first) return first.id;
    const now = Date.now();
    return Number(
        target.run("INSERT INTO machines(user_id,name,slug,created_at,updated_at) VALUES (?, 'Default machine','default-machine',?,?)", [
            userId,
            now,
            now,
        ]).lastInsertRowid,
    );
}

// v0.14 allowed tokens on several machines to lock to the same user-wide project.
// Keep each active lock and its assignments without giving the token a wider scope.
function preserveProjectLocks(target: Database) {
    const pairs = target
        .query<{ project_id: number; machine_id: number }, []>(`
        SELECT DISTINCT p.id AS project_id,t.machine_id FROM machine_tokens t
        JOIN projects p ON p.id=t.bound_project_id AND p.user_id=t.user_id
        WHERE p.machine_id<>t.machine_id AND t.revoked_at IS NULL
          AND (t.expires_at IS NULL OR t.expires_at>unixepoch()*1000)
        ORDER BY p.id,t.machine_id`)
        .all();
    for (const { project_id, machine_id } of pairs) {
        const copy = target.run(
            `INSERT INTO projects(user_id,machine_id,project_key,name,path_hint,auto_discovered,first_seen_at,last_seen_at,created_at,updated_at)
            SELECT user_id,?,project_key,name,NULL,auto_discovered,first_seen_at,last_seen_at,created_at,updated_at FROM projects WHERE id=?`,
            [machine_id, project_id],
        );
        const id = copy.lastInsertRowid;
        target.run(`UPDATE machine_tokens SET bound_project_id=? WHERE machine_id=? AND bound_project_id=?`, [id, machine_id, project_id]);
        target.run(
            `INSERT INTO mcp_assignments(user_id,mcp_server_id,custom_tool_id,project_id,created_at)
            SELECT user_id,mcp_server_id,custom_tool_id,?,created_at FROM mcp_assignments WHERE project_id=?`,
            [id, project_id],
        );
        target.run("UPDATE activity_logs SET project_id=? WHERE machine_id=? AND project_id=?", [id, machine_id, project_id]);
    }
    return pairs.length;
}

function copyData(source: Database, target: Database, keys: Buffer[]) {
    assertEmpty(target);
    target.exec("PRAGMA defer_foreign_keys = ON");
    const counts: Record<string, number> = {};
    let reconnect = 0;
    let skipped = 0;
    let assigned = 0;
    const oauthServer = source.query<{ oauth_config: string | null }, [number, number]>(
        "SELECT oauth_config FROM mcp_servers WHERE credential_id=? AND user_id=? AND auth_mode='oauth2' LIMIT 1",
    );

    function copy(table: Table, transform?: (row: Row) => void) {
        const fields = columns[table].split(" ");
        const insert = target.prepare(`INSERT INTO ${table} (${fields.join(",")}) VALUES (${fields.map(() => "?").join(",")})`);
        counts[table] = 0;
        for (const row of source.query<Row, []>(`SELECT * FROM ${table} ORDER BY id`).iterate()) {
            try {
                if (!Number.isSafeInteger(row.id)) throw new ImportError("Invalid id.");
                if (table === "mcp_assignments" && row.is_enabled === 0) {
                    skipped++;
                    continue;
                }
                transform?.(row);
                normalize(row, fields);
                insert.run(...fields.map((field) => row[field]!));
                counts[table]++;
            } catch (error) {
                const reason = error instanceof ImportError ? error.message : "Invalid data or broken reference.";
                const id = typeof row.id === "number" ? row.id : "unknown";
                throw new ImportError(`Cannot import ${table} row ${id}. ${reason}`);
            }
        }
        // Deleted ids can still appear in the activity history.
        const sequence = source.query<{ seq: number }, [string]>("SELECT seq FROM sqlite_sequence WHERE name=?").get(table);
        if (sequence) {
            const updated = target.run("UPDATE sqlite_sequence SET seq=max(seq,?) WHERE name=?", [sequence.seq, table]);
            if (!updated.changes) target.run("INSERT INTO sqlite_sequence(name,seq) VALUES (?,?)", [table, sequence.seq]);
        }
    }
    function unseal(value: unknown) {
        try {
            return decryptRust(z.string().parse(value), keys);
        } catch {
            throw new ImportError("Cannot authenticate encrypted data. Check RUST_APP_KEY and RUST_APP_PREVIOUS_KEYS.");
        }
    }

    copy("users", (row) => {
        row.email = z.email().parse(row.email).toLowerCase();
        row.agent_management_enabled ??= 0;
    });
    copy("user_identities", (row) => {
        if (row.provider === "credential") throw new ImportError("Reserved identity provider.");
    });
    const password = target.prepare(`INSERT INTO user_identities(user_id,provider,provider_subject,password,created_at,updated_at)
        SELECT id,'credential',CAST(id AS TEXT),?,created_at,updated_at FROM users WHERE id=?`);
    for (const row of source
        .query<{ id: number; password: string }, []>("SELECT id,password FROM users WHERE password IS NOT NULL")
        .iterate()) {
        if (!/^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/.test(row.password))
            throw new ImportError(`Unsupported password format for user ${row.id}.`);
        password.run(row.password, row.id);
    }
    copy("machines");
    copy("projects", (row) => {
        if (row.machine_id == null) {
            row.machine_id = projectMachine(source, target, row);
            assigned++;
        }
    });
    copy("machine_tokens", (row) => {
        if (row.secret == null || row.revoked_at != null) {
            row.secret = null;
            return;
        }
        const plaintext = unseal(row.secret);
        if (hashToken(plaintext) !== row.token_hash) throw new ImportError("The token does not match its stored hash.");
        row.secret = encrypt(plaintext);
    });
    copy("credentials", (row) => {
        z.array(z.string()).parse(JSON.parse(String(row.allowed_hosts)));
        const settings = row.kind === "oauth2" ? oauthServer.get(Number(row.id), Number(row.user_id))?.oauth_config : null;
        const credential = convertCredential(unseal(row.secret_payload), String(row.kind), settings ? config(oauth, settings) : null);
        row.secret_payload = credential.sealed;
        row.oauth_expires_at ??= credential.expiresAt;
        if (credential.needsReconnect) reconnect++;
    });
    copy("mcp_servers", (row) => {
        row.tool_prefix ??= "";
        row.share_mode ??= row.is_shared ? "with_credentials" : "off";
        row.auth_injection_config = JSON.stringify(config(injection, row.auth_injection_config));
        if (row.oauth_config != null) row.oauth_config = JSON.stringify(config(oauth, row.oauth_config));
        if (row.oauth_client_secret != null) row.oauth_client_secret = encrypt(unseal(row.oauth_client_secret));
        row.local_config = row.local_config == null ? null : JSON.stringify(config(local, row.local_config));
        row.linked_server_id ??= null;
    });
    copy("mcp_tools", (row) => {
        z.looseObject({ name: z.string() }).parse(JSON.parse(String(row.raw_definition)));
    });
    copy("custom_tools", (row) => {
        row.tool_prefix ??= "custom";
        z.array(z.string()).parse(JSON.parse(String(row.allowed_hosts)));
        z.looseObject({}).parse(JSON.parse(String(row.input_schema)));
    });
    copy("custom_tool_credentials");
    copy("mcp_assignments");
    copy("activity_logs", (row) => {
        if (row.source === "mcp_gateway" || row.source === "staged_upload") row.source = "gateway";
        if (row.source === "local_bridge") row.source = "bridge";
        if (row.target_kind === "gateway") row.target_kind = "builtin";
        if (row.status === "timeout" || row.status === "auth_error") row.status = "error";
        if (row.request_summary != null) JSON.parse(String(row.request_summary));
        if (row.response_summary != null && JSON.parse(String(row.response_summary))?.pending === true && row.source === "bridge")
            row.status = "pending";
    });
    const copies = assigned ? preserveProjectLocks(target) : 0;
    counts.projects = target.query<{ n: number }, []>("SELECT count(*) n FROM projects").get()!.n;
    counts.machines = target.query<{ n: number }, []>("SELECT count(*) n FROM machines").get()!.n;
    skipped += target.run(`DELETE FROM mcp_assignments AS a WHERE a.project_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM projects p JOIN mcp_assignments m ON p.machine_id=m.machine_id
        WHERE p.id=a.project_id AND (m.mcp_server_id=a.mcp_server_id OR m.custom_tool_id=a.custom_tool_id))`).changes;
    counts.mcp_assignments = target.query<{ n: number }, []>("SELECT count(*) n FROM mcp_assignments").get()!.n;
    if (target.query("PRAGMA foreign_key_check").get()) throw new ImportError("A reference is missing or belongs to the wrong user.");
    target.run("INSERT INTO rust_imports(id,completed_at) VALUES (1,?)", [Date.now()]);
    return { counts, reconnect, skipped, assigned, copies };
}

function sourceKeys(key?: string, previousKeys?: string) {
    try {
        return rustKeys(key, previousKeys, env().appKey);
    } catch {
        throw new ImportError("Invalid Rust key. Check RUST_APP_KEY and RUST_APP_PREVIOUS_KEYS.");
    }
}

function report({ counts, assigned, skipped, reconnect, copies }: ReturnType<typeof copyData>, dryRun = false) {
    console.log(dryRun ? "Dry run passed. No data was written." : "Rust import complete.");
    for (const [table, count] of Object.entries(counts)) console.log(`${table}: ${count}`);
    if (assigned) console.log(`Assigned ${assigned} legacy projects to machines.`);
    if (copies) console.log(`Created ${copies} additional machine-specific projects to preserve token locks.`);
    if (skipped) console.log(`Skipped ${skipped} disabled or inherited assignments.`);
    if (reconnect) console.warn(`${reconnect} OAuth credentials lack refresh metadata. Reconnect them before expiration.`);
    console.log("Browser sessions, pending authorizations, staged uploads and queued jobs are excluded.");
}

function importFailure(error: unknown) {
    return error instanceof ImportError ? error.message : "Import failed. Check the SQLite snapshot, keys and destination permissions.";
}

export function openServerDatabase() {
    const database = openDatabase(env().databasePath);
    const target = database.$client;
    try {
        const path = defaultSource();
        if (imported(target) || !statSync(path, { throwIfNoEntry: false })) return database;
        const result = target
            .transaction(() => {
                if (imported(target)) return;
                if (hasData(target)) {
                    console.warn("Rust database found. Skipping automatic import because the Bun database contains data.");
                    return;
                }
                using source = snapshot(path);
                const keys = sourceKeys(process.env.RUST_APP_KEY, process.env.RUST_APP_PREVIOUS_KEYS ?? process.env.APP_PREVIOUS_KEYS);
                return copyData(source, target, keys);
            })
            .immediate();
        if (result) report(result);
        return database;
    } catch (error) {
        target.close();
        throw new ImportError(`Automatic Rust migration failed. ${importFailure(error)}`);
    }
}

export function importRust(
    path: string,
    { dryRun = false, key, previousKeys }: { dryRun?: boolean; key?: string; previousKeys?: string } = {},
) {
    const settings = env();
    const keys = sourceKeys(key, previousKeys);
    using source = snapshot(path);
    if (!dryRun && settings.databasePath === ":memory:") throw new ImportError("Set DATABASE_PATH to a persistent destination.");
    if (statSync(settings.databasePath, { throwIfNoEntry: false })?.size) {
        using existing = new Database(settings.databasePath, { readonly: true });
        if (!existing.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='__drizzle_migrations'").get()) {
            throw new ImportError("Destination is not a Bun database. Use a separate, empty destination.");
        }
        assertEmpty(existing);
    }
    using target = openDatabase(dryRun ? ":memory:" : settings.databasePath).$client;
    return target.transaction(() => copyData(source, target, keys)).immediate();
}

export function importRustCommand(args: string[]) {
    const dryRun = args.includes("--dry-run");
    const paths = args.filter((arg) => arg !== "--dry-run");
    if (paths.length > 1 || paths[0]?.startsWith("-")) {
        console.error("Usage: import:rust [snapshot.sqlite] [--dry-run]");
        return 2;
    }
    try {
        const source = paths[0] ?? defaultSource();
        const result = importRust(source, {
            dryRun,
            key: process.env.RUST_APP_KEY,
            previousKeys: process.env.RUST_APP_PREVIOUS_KEYS ?? process.env.APP_PREVIOUS_KEYS,
        });
        report(result, dryRun);
        return 0;
    } catch (error) {
        console.error(importFailure(error));
        return 1;
    }
}
