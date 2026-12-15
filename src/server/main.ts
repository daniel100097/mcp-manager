#!/usr/bin/env bun
import { randomBytes } from "node:crypto";
import webApp from "../web/index.html";
import { db, isUniqueViolation, setDatabase, userIdentities, users } from "./db";
import { importRustCommand, openServerDatabase } from "./db/import-rust";
import { env } from "./env";
import { serve } from "./http";
import { startBackgroundTasks } from "./tasks";

const USAGE = `mcp-manager server

Usage: docker compose run --rm mcp-manager <command>

Commands:
  serve                       Start the web UI, API and MCP gateway
  user:create <email> <name>  Create a password account (prompts or reads MCPM_PASSWORD)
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

async function createUserCommand(args: string[]): Promise<number> {
    const [email, ...nameParts] = args;
    const name = nameParts.join(" ");
    if (!email || !name) {
        console.error("Usage: docker compose run --rm mcp-manager user:create <email> <name>");
        return 1;
    }

    const password = process.env.MCPM_PASSWORD ?? prompt("Password:") ?? "";
    if (password.length < 8) {
        console.error("The password must be at least 8 characters.");
        return 1;
    }

    setDatabase(openServerDatabase());

    try {
        const hash = await Bun.password.hash(password);
        db.transaction((tx) => {
            const user = tx.insert(users).values({ email: email.toLowerCase(), name, emailVerifiedAt: new Date() }).returning().get();
            tx.insert(userIdentities)
                .values({ userId: user.id, provider: "credential", providerSubject: String(user.id), password: hash })
                .run();
        });
    } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        console.error(`A user with the email ${email} already exists.`);
        return 1;
    }
    console.log(`Created ${email}.`);
    return 0;
}

async function main(): Promise<number> {
    const [command, ...args] = process.argv.slice(2);

    switch (command) {
        case "serve":
            return serveCommand();
        case "user:create":
            return createUserCommand(args);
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
