import { Database } from "bun:sqlite";
import { closeSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { version } from "../../../package.json";
import { env } from "../env";

const timestamp = () => new Date().toISOString().replaceAll(":", "-");

function snapshot(database: Database, destination: string) {
    if (existsSync(destination)) throw new Error(`Backup destination already exists: ${destination}`);
    const directory = dirname(destination);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temporary = mkdtempSync(join(directory, ".mcpm-backup-"));
    try {
        const file = join(temporary, "snapshot.sqlite");
        closeSync(openSync(file, "wx", 0o600));
        database.run("VACUUM INTO ?", [file]);
        // Publish only a complete copy. link() refuses an existing file, even one created during VACUUM.
        linkSync(file, destination);
        return statSync(file).size;
    } finally {
        rmSync(temporary, { recursive: true, force: true });
    }
}

/** Back up the current on-disk schema without running migrations or importing a legacy volume. */
export function backupCommand(args: string[]) {
    if (args.length > 1 || args[0]?.startsWith("-")) {
        console.error("Usage: backup [file]");
        return 2;
    }
    const { databasePath, storageDir } = env();
    if (databasePath === ":memory:" || !statSync(databasePath, { throwIfNoEntry: false })?.isFile()) {
        throw new Error("DATABASE_PATH must point to an existing SQLite file.");
    }
    const destination = resolve(args[0] ?? join(storageDir, "backups", `mcp-manager-${version}-${timestamp()}.sqlite`));
    using database = new Database(databasePath, { readonly: true });
    database.run("PRAGMA busy_timeout = 5000");
    const size = snapshot(database, destination);
    console.log(`Backed up ${size} bytes to ${destination}`);
    return 0;
}

export function backupBeforeMigration(database: Database) {
    const directory = join(dirname(database.filename), "backups");
    const prefix = `${basename(database.filename)}.before-`;
    const destination = join(directory, `${prefix}${timestamp()}.sqlite`);
    const size = snapshot(database, destination);
    console.warn(`Before migrating, backed up ${size} bytes to ${destination}`);
    return () => {
        const previous = readdirSync(directory)
            .filter((name) => name.startsWith(prefix) && /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.\d{3}Z\.sqlite$/.test(name.slice(prefix.length)))
            .sort();
        for (const name of previous.slice(0, -3)) rmSync(join(directory, name), { force: true });
    };
}
