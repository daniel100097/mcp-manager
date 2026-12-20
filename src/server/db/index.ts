import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { drizzle, SQLiteBunSession } from "drizzle-orm/bun-sqlite";
import type { MigrationMeta } from "drizzle-orm/migrator";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { backupBeforeMigration } from "./backup";
import { bundledMigrations } from "./bundle" with { type: "macro" };
import * as schema from "./schema";

export * from "./schema";
export { schema };

export type Db = ReturnType<typeof openDatabase>;

const migrations = bundledMigrations();

export function migrate(sqlite: Database, steps: MigrationMeta[]): void {
    const last = steps.at(-1);
    if (!last) return;
    const hasTable = (name: string) => sqlite.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
    if (
        hasTable("__drizzle_migrations") &&
        sqlite.query("SELECT 1 FROM __drizzle_migrations WHERE created_at >= ?").get(last.folderMillis)
    ) {
        return;
    }

    const prune = sqlite.filename !== ":memory:" && hasTable("users") ? backupBeforeMigration(sqlite) : undefined;
    const dialect = new SQLiteSyncDialect();
    const session = new SQLiteBunSession(sqlite, dialect, undefined);
    // The original Bun release recorded just 0000_init in its own journal.
    if (hasTable("_migrations") && sqlite.query("SELECT 1 FROM _migrations WHERE name='0000_init'").get()) {
        dialect.migrate([], session);
        const initial = steps[0]!;
        sqlite.run(
            "INSERT INTO __drizzle_migrations (hash, created_at) SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM __drizzle_migrations)",
            [initial.hash, initial.folderMillis],
        );
    }
    // Drizzle's transaction makes the PRAGMAs in generated rebuilds ineffective. Disable cascades
    // before BEGIN and fail inside the same transaction if the rebuilt tables have dangling keys.
    const checked = [
        ...last.sql,
        "CREATE TEMP TABLE migration_errors (violation INTEGER CHECK (violation = 0))",
        "INSERT INTO migration_errors SELECT 1 FROM pragma_foreign_key_check LIMIT 1",
        "DROP TABLE temp.migration_errors",
    ];
    sqlite.run("PRAGMA foreign_keys = OFF");
    try {
        dialect.migrate([...steps.slice(0, -1), { ...last, sql: checked }], session);
    } finally {
        sqlite.run("PRAGMA foreign_keys = ON");
    }
    try {
        prune?.();
    } catch (error) {
        console.warn("Could not remove older migration backups:", error);
    }
}

/** Opens the database at `path` (or `:memory:`) and brings its schema up to date. */
export function openDatabase(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });

    const sqlite = new Database(path, { create: true, strict: true });
    try {
        sqlite.run("PRAGMA busy_timeout = 5000");
        if (sqlite.query("SELECT 1 FROM pragma_table_info('users') WHERE name='password'").get()) {
            throw new Error("DATABASE_PATH points to the Rust database. Set a separate Bun destination and run import:rust.");
        }
        sqlite.run("PRAGMA journal_mode = WAL");
        sqlite.run("PRAGMA synchronous = NORMAL");
        sqlite.run("PRAGMA foreign_keys = ON");
        migrate(sqlite, migrations);
    } catch (error) {
        sqlite.close();
        throw error;
    }

    return drizzle(sqlite, { schema, casing: "snake_case" });
}

/** The application's database. Set once at start by `setDatabase`; tests point it at a fresh one. */
export let db: Db;

export function setDatabase(next: Db): void {
    db = next;
}

/** Whether `error` is SQLite refusing a duplicate of a unique value. */
export function isUniqueViolation(error: unknown): boolean {
    return error instanceof Error && /UNIQUE constraint failed/i.test(error.message);
}
