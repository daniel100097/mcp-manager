import { rmSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { and, eq, gt, isNull, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { z } from "zod";
import {
    activityLogs,
    db,
    isUniqueViolation,
    machines,
    machineTokens,
    mcpServers,
    oauthFlows,
    sessions,
    setDatabase,
    stagedUploads,
    userIdentities,
    users,
} from "../db";
import { openServerDatabase } from "../db/import-rust";
import { env } from "../env";

async function readPassword(): Promise<string> {
    if (process.env.MCPM_PASSWORD !== undefined) return process.env.MCPM_PASSWORD;
    // In terminal mode readline disables local echo. Omitting its output keeps the password hidden.
    const input = createInterface({ input: process.stdin, terminal: process.stdin.isTTY });
    try {
        process.stderr.write("Password: ");
        for await (const line of input) return line;
        throw new Error("No password provided. Set MCPM_PASSWORD for non-interactive use.");
    } finally {
        input.close();
        process.stderr.write("\n");
    }
}

function listUsers() {
    const now = new Date();
    const active = and(
        eq(machineTokens.userId, users.id),
        isNull(machineTokens.revokedAt),
        or(isNull(machineTokens.expiresAt), gt(machineTokens.expiresAt, now)),
    );
    const accounts = db
        .select({
            email: users.email,
            name: users.name,
            disabledAt: users.disabledAt,
            providers: sql<string>`(SELECT group_concat(${userIdentities.provider}) FROM ${userIdentities} WHERE ${userIdentities.userId} = ${users.id})`,
            machines: db.$count(machines, eq(machines.userId, users.id)),
            tokens: db.$count(machineTokens, active),
            lastUse:
                sql`(SELECT max(${machineTokens.lastUsedAt}) FROM ${machineTokens} WHERE ${machineTokens.userId} = ${users.id})`.mapWith(
                    machineTokens.lastUsedAt,
                ),
        })
        .from(users)
        .orderBy(users.email)
        .all();
    console.log("Email\tName\tStatus\tSign-in methods\tMachines\tActive tokens\tLast token use");
    for (const account of accounts) {
        const { email, name, disabledAt, providers, machines, tokens, lastUse } = account;
        const values = [
            email,
            name,
            disabledAt ? "disabled" : "enabled",
            providers ?? "-",
            machines,
            tokens,
            lastUse?.toISOString() ?? "-",
        ];
        console.log(values.map((value) => String(value).replace(/\p{Cc}/gu, " ")).join("\t"));
    }
}

function deleteUser(userId: number, force: boolean) {
    const files = db.transaction(
        (tx) => {
            const source = alias(mcpServers, "source");
            const links = tx
                .select({ email: users.email, name: mcpServers.name })
                .from(mcpServers)
                .innerJoin(source, eq(source.id, mcpServers.linkedServerId))
                .innerJoin(users, eq(users.id, mcpServers.userId))
                .where(and(eq(source.userId, userId), ne(mcpServers.userId, userId)))
                .all();
            for (const link of links) console.warn(`Also removes linked server ${JSON.stringify(link.name)} from ${link.email}.`);
            if (!force) throw new Error("This permanently deletes the account and its data. Run again with --force to confirm.");
            const uploads = tx
                .select({ publicId: stagedUploads.publicId })
                .from(stagedUploads)
                .where(eq(stagedUploads.userId, userId))
                .all();
            tx.delete(oauthFlows).where(eq(oauthFlows.userId, userId)).run();
            tx.delete(activityLogs).where(eq(activityLogs.userId, userId)).run();
            tx.delete(users).where(eq(users.id, userId)).run();
            return uploads;
        },
        { behavior: "immediate" },
    );
    for (const { publicId } of files) {
        if (/^upl_[a-f0-9]{32}$/.test(publicId)) rmSync(join(env().storageDir, "uploads", publicId), { force: true });
    }
}

type UserCommand = "user:list" | "user:create" | "user:password" | "user:disable" | "user:enable" | "user:delete";

export async function userCommand(command: UserCommand, args: string[]) {
    if (command === "user:list") {
        if (args.length) throw new Error("Usage: user:list");
        setDatabase(openServerDatabase());
        listUsers();
        return 0;
    }

    const [address, ...rest] = args;
    const email = address?.trim().toLowerCase();
    const name = rest.join(" ").trim();
    const force = command === "user:delete" && rest.length === 1 && rest[0] === "--force";
    if (command === "user:create") {
        if (!email || !name) throw new Error("Usage: user:create <email> <name>");
        if (!z.email().safeParse(email).success) throw new Error("Enter a valid email address.");
    } else if (!email || email.startsWith("-") || (rest.length && !force)) {
        throw new Error(`Usage: ${command} <email>${command === "user:delete" ? " [--force]" : ""}`);
    }

    let hash: string | undefined;
    if (command === "user:create" || command === "user:password") {
        const password = await readPassword();
        if (password.length < 8) throw new Error("The password must be at least 8 characters.");
        hash = await Bun.password.hash(password);
    }
    setDatabase(openServerDatabase());

    if (command === "user:create") {
        try {
            db.transaction((tx) => {
                const user = tx.insert(users).values({ email, name, emailVerifiedAt: new Date() }).returning().get();
                tx.insert(userIdentities)
                    .values({ userId: user.id, provider: "credential", providerSubject: String(user.id), password: hash })
                    .run();
            });
        } catch (error) {
            if (!isUniqueViolation(error)) throw error;
            throw new Error(`A user with the email ${email} already exists.`);
        }
        console.log(`Created ${email}.`);
        return 0;
    }

    const account = db.select({ id: users.id }).from(users).where(eq(users.email, email)).get();
    if (!account) throw new Error(`No account found for ${email}.`);
    const userId = account.id;
    if (command === "user:delete") {
        deleteUser(userId, force);
        console.log(`Deleted ${email}.`);
        return 0;
    }

    db.transaction((tx) => {
        if (command === "user:password") {
            const updated = tx
                .update(userIdentities)
                .set({ password: hash })
                .where(and(eq(userIdentities.userId, userId), eq(userIdentities.provider, "credential")))
                .returning({ id: userIdentities.id })
                .get();
            if (!updated) {
                tx.insert(userIdentities)
                    .values({ userId, provider: "credential", providerSubject: String(userId), password: hash })
                    .run();
            }
        } else {
            tx.update(users)
                .set({ disabledAt: command === "user:disable" ? new Date() : null })
                .where(eq(users.id, userId))
                .run();
        }
        if (command !== "user:enable") {
            tx.delete(sessions).where(eq(sessions.userId, userId)).run();
            tx.delete(oauthFlows).where(eq(oauthFlows.userId, userId)).run();
        }
    });
    const action = command === "user:password" ? "Changed password for" : command === "user:disable" ? "Disabled" : "Enabled";
    console.log(`${action} ${email}.`);
    return 0;
}
