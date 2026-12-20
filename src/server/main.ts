#!/usr/bin/env bun
import { randomBytes } from "node:crypto";
import webApp from "../web/index.html";
import { userCommand } from "./auth/accounts";
import { setDatabase } from "./db";
import { backupCommand } from "./db/backup";
import { importRustCommand, openServerDatabase } from "./db/import-rust";
import { env } from "./env";
import { serve } from "./http";
import { startBackgroundTasks } from "./tasks";

const USAGE = `mcp-manager server

Usage: docker compose run --rm mcp-manager <command>

Commands:
  serve                       Start the web UI, API and MCP gateway
  user:create <email> <name>  Create a password account (prompts or reads MCPM_PASSWORD)
  user:list                   Show accounts, sign-in methods, machines and token activity
  user:password <email>       Set a password and sign out all browsers
  user:disable <email>        Block the account and sign out all browsers
  user:enable <email>         Restore access to a disabled account
  user:delete <email> [--force]  Preview or confirm permanent deletion
  backup [file]               Save a consistent SQLite snapshot without stopping the server
  key:generate                Print a new APP_KEY
  import:rust [file] [--dry-run]  Import a Rust SQLite snapshot into an empty database
`;

async function serveCommand(): Promise<number> {
    setDatabase(openServerDatabase());
    const stopTasks = startBackgroundTasks();
    const server = serve(webApp);
    console.log(`mcp-manager listening on ${server.url.href} (public URL ${env().appUrl})`);

    const shutdown = async () => {
        // A tool call may still be running for minutes; shutting down does not wait for it that long.
        setTimeout(() => process.exit(0), 10_000).unref();
        try {
            stopTasks();
        } catch (error) {
            console.error("Flushing buffered writes failed:", error);
        }
        await server.stop();
        process.exit(0);
    };
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);
    return new Promise(() => {});
}

async function main(): Promise<number> {
    const [command, ...args] = process.argv.slice(2);

    switch (command) {
        case "serve":
            return serveCommand();
        case "user:create":
        case "user:list":
        case "user:password":
        case "user:disable":
        case "user:enable":
        case "user:delete":
            return userCommand(command, args);
        case "backup":
            return backupCommand(args);
        case "import:rust":
            return importRustCommand(args);
        case "key:generate":
            console.log(`base64:${randomBytes(32).toString("base64")}`);
            return 0;
        case undefined:
        case "help":
        case "-h":
        case "--help":
            console.log(USAGE);
            return 0;
        default:
            console.error(`Unknown command \`${command}\`.\n\n${USAGE}`);
            return 1;
    }
}

try {
    process.exit(await main());
} catch (error) {
    console.error(error instanceof Error ? error.message : "Server startup failed.");
    process.exit(1);
}
