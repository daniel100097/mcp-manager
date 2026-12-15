import { readMigrationFiles } from "drizzle-orm/migrator";

/** Bun evaluates this macro at build time, including the SQL and journal in the server bundle. */
export function bundledMigrations() {
    return readMigrationFiles({ migrationsFolder: `${import.meta.dir}/migrations` });
}
