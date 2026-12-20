import { isDeepStrictEqual } from "node:util";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { type Credential, credentials, db, mcpCatalogs, mcpServers } from "../db";
import { sealPayload } from "../domain/credentials";
import { sessionPool } from "./client";
import { scheduleSync } from "./sync";

/** Catalog entries can depend on the identity behind a static secret. Retire them in the same commit as the credential. */
export async function updateStoredCredential(
    credential: Credential,
    changes: { name?: string; allowedHosts?: string[]; secretValue?: string },
) {
    const { name, allowedHosts, secretValue } = changes;
    const hostsChanged = allowedHosts !== undefined && !isDeepStrictEqual(new Set(allowedHosts), new Set(credential.allowedHosts));
    const secretPayload =
        credential.kind === "static_secret" && secretValue ? sealPayload({ type: "static_secret", value: secretValue }) : undefined;
    const refresh = secretPayload !== undefined || (credential.kind === "static_secret" && hostsChanged);
    const remote = and(
        eq(mcpServers.userId, credential.userId),
        eq(mcpServers.credentialId, credential.id),
        eq(mcpServers.transportMode, "streamable_http"),
        isNull(mcpServers.linkedServerId),
    );

    db.transaction((tx) => {
        tx.update(credentials)
            .set({ name, allowedHosts, secretPayload })
            .where(and(eq(credentials.id, credential.id), eq(credentials.userId, credential.userId)))
            .run();
        if (!refresh) return;
        const affected = tx.select({ id: mcpServers.id }).from(mcpServers).where(remote);
        tx.delete(mcpCatalogs)
            .where(and(eq(mcpCatalogs.userId, credential.userId), inArray(mcpCatalogs.mcpServerId, affected)))
            .run();
        tx.update(mcpServers).set({ syncStatus: "pending", lastSyncError: null }).where(remote).run();
    });

    if (!refresh) return;
    await sessionPool.evictServersUsingCredential(credential.id);
    // A server can be switched off while its old session closes.
    const enabled = db
        .select({ id: mcpServers.id })
        .from(mcpServers)
        .where(and(remote, eq(mcpServers.isEnabled, true), eq(mcpServers.syncStatus, "pending")))
        .all();
    for (const { id } of enabled) scheduleSync(id);
}
