import { and, asc, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { type Credential, credentials, customToolCredentials, customTools, db, mcpServers } from "../db";
import { createStaticSecret, sealPayload } from "../domain/credentials";
import { normalizeAllowedHosts } from "../domain/slugs";
import { invalid, notFound, protectedProcedure, router } from "../trpc";
import { sessionPool } from "../upstream/client";
import { recordId, requiredText } from "./shared";

/** An MCP server or custom tool that uses a credential. */
interface CredentialReference {
    id: number;
    name: string;
    slug: string;
    kind: "mcp_server" | "custom_tool";
}

function ownedCredential(userId: number, id: number): Credential {
    const credential = db
        .select()
        .from(credentials)
        .where(and(eq(credentials.id, id), eq(credentials.userId, userId)))
        .get();
    return credential ?? notFound("Credential");
}

function allowedHostsFrom(raw: string): string[] {
    const hosts = normalizeAllowedHosts(raw);
    if (!hosts.ok) invalid("allowedHosts", hosts.message);
    return hosts.value;
}

/** The custom tools the credential is bound to, by name. */
function boundCustomToolNames(userId: number, credentialId: number): string[] {
    const names = db
        .select({ name: customTools.name })
        .from(customToolCredentials)
        .innerJoin(customTools, eq(customTools.id, customToolCredentials.customToolId))
        .where(and(eq(customToolCredentials.userId, userId), eq(customToolCredentials.credentialId, credentialId)))
        .all()
        .map((tool) => tool.name);
    return [...new Set(names)].sort();
}

export const credentialsRouter = router({
    /** The user's credentials and what uses each one. Never the secrets themselves. */
    list: protectedProcedure.query(({ ctx }) => {
        const userId = ctx.user.id;
        const references = new Map<number, CredentialReference[]>();
        const refer = (credentialId: number, reference: CredentialReference) =>
            references.set(credentialId, [...(references.get(credentialId) ?? []), reference]);

        const servers = db.select().from(mcpServers).where(eq(mcpServers.userId, userId)).orderBy(asc(mcpServers.name)).all();
        for (const server of servers) {
            if (server.credentialId !== null) {
                refer(server.credentialId, { id: server.id, name: server.name, slug: server.slug, kind: "mcp_server" });
            }
        }

        const bindings = db
            .select({ credentialId: customToolCredentials.credentialId, tool: customTools })
            .from(customToolCredentials)
            .innerJoin(customTools, eq(customTools.id, customToolCredentials.customToolId))
            .where(eq(customToolCredentials.userId, userId))
            .all();
        for (const { credentialId, tool } of bindings) {
            refer(credentialId, { id: tool.id, name: `${tool.name} (custom)`, slug: tool.exposedName, kind: "custom_tool" });
        }

        return {
            credentials: db
                .select()
                .from(credentials)
                .where(eq(credentials.userId, userId))
                .orderBy(desc(credentials.createdAt), desc(credentials.id))
                .all()
                .map((credential) => ({
                    id: credential.id,
                    name: credential.name,
                    slug: credential.slug,
                    kind: credential.kind,
                    allowedHosts: credential.allowedHosts,
                    oauthStatus: credential.oauthStatus,
                    oauthExpiresAt: credential.oauthExpiresAt,
                    lastRefreshedAt: credential.lastRefreshedAt,
                    referencedBy: references.get(credential.id) ?? [],
                    createdAt: credential.createdAt,
                })),
        };
    }),

    /** Stores a static secret, optionally limited to the hosts it may be sent to. */
    create: protectedProcedure
        .input(z.object({ name: requiredText(120), secretValue: requiredText(8192), allowedHosts: z.string().max(4096).default("") }))
        .mutation(({ ctx, input }) => {
            const credential = createStaticSecret(ctx.user.id, input.name, input.secretValue, allowedHostsFrom(input.allowedHosts));
            return { id: credential.id, message: "Credential saved." };
        }),

    /** Renames a credential, changes its hosts, and replaces its secret when a new one is given. */
    update: protectedProcedure
        .input(
            z.object({
                id: recordId,
                name: requiredText(120),
                secretValue: z.string().max(8192).nullish(),
                allowedHosts: z.string().max(4096).default(""),
            }),
        )
        .mutation(async ({ ctx, input }) => {
            const credential = ownedCredential(ctx.user.id, input.id);
            const allowedHosts = allowedHostsFrom(input.allowedHosts);

            // A custom tool may only send a bound credential to hosts its credential names.
            if (allowedHosts.length === 0 && boundCustomToolNames(ctx.user.id, credential.id).length > 0) {
                invalid("allowedHosts", "Allowed hosts cannot be cleared while this credential is bound to a custom tool.");
            }

            const newSecret = input.secretValue?.trim();
            if (newSecret && credential.kind !== "static_secret") {
                invalid("secretValue", "OAuth credentials cannot be overwritten with a static secret.");
            }

            db.update(credentials)
                .set({
                    name: input.name,
                    allowedHosts,
                    ...(newSecret ? { secretPayload: sealPayload({ type: "static_secret", value: newSecret }) } : {}),
                })
                .where(eq(credentials.id, credential.id))
                .run();

            await sessionPool.evictServersUsingCredential(credential.id);

            return { message: "Credential updated." };
        }),

    /** Deletes a credential that nothing uses any more. */
    delete: protectedProcedure.input(z.object({ id: recordId })).mutation(({ ctx, input }) => {
        const credential = ownedCredential(ctx.user.id, input.id);

        const servers = db
            .select({ name: mcpServers.name })
            .from(mcpServers)
            .where(and(eq(mcpServers.userId, ctx.user.id), eq(mcpServers.credentialId, credential.id)))
            .orderBy(asc(mcpServers.name))
            .all();
        if (servers.length > 0) {
            const names = servers.map((server) => server.name).join(", ");
            invalid("credential", `Cannot delete credential while it is used by MCP server(s): ${names}.`);
        }

        const toolNames = boundCustomToolNames(ctx.user.id, credential.id);
        if (toolNames.length > 0) {
            invalid("credential", `Cannot delete credential while it is bound to custom tool(s): ${toolNames.join(", ")}.`);
        }

        db.delete(credentials).where(eq(credentials.id, credential.id)).run();
        return { message: "Credential deleted." };
    }),
});
