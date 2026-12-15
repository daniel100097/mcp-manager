import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { type BunSQLiteDatabase, drizzle, SQLiteBunSession } from "drizzle-orm/bun-sqlite";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { bundledMigrations } from "./bundle" with { type: "macro" };
import * as schema from "./schema";

export * from "./schema";
export { schema };

export type Db = BunSQLiteDatabase<typeof schema>;

const migrations = bundledMigrations();

function migrate(sqlite: Database): void {
    const dialect = new SQLiteSyncDialect();
    const session = new SQLiteBunSession(sqlite, dialect, undefined);
    // The original Bun release recorded just 0000_init in its own journal.
    if (
        sqlite.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='_migrations'").get() &&
        sqlite.query("SELECT 1 FROM _migrations WHERE name='0000_init'").get()
    ) {
        dialect.migrate([], session);
        const initial = migrations[0]!;
        sqlite.run(
            "INSERT INTO __drizzle_migrations (hash, created_at) SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM __drizzle_migrations)",
            [initial.hash, initial.folderMillis],
        );
    }
    dialect.migrate(migrations, session);
}

/** Opens the database at `path` (or `:memory:`) and brings its schema up to date. */
export function openDatabase(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });

    const sqlite = new Database(path, { create: true, strict: true });
    if (sqlite.query("SELECT 1 FROM pragma_table_info('users') WHERE name='password'").get()) {
        sqlite.close();
        throw new Error("DATABASE_PATH points to the Rust database. Set a separate Bun destination and run import:rust.");
    }
    sqlite.run("PRAGMA journal_mode = WAL");
    sqlite.run("PRAGMA synchronous = NORMAL");
    sqlite.run("PRAGMA busy_timeout = 5000");
    sqlite.run("PRAGMA foreign_keys = ON");
    try {
        migrate(sqlite);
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
