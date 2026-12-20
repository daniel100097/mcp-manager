import { isDeepStrictEqual } from "node:util";
import { and, asc, eq, inArray, notExists } from "drizzle-orm";
import {
    credentials,
    customTools,
    db,
    isUniqueViolation,
    localToolDefinitions,
    type McpServer,
    type McpTool,
    mcpCatalogs,
    mcpServers,
    mcpTools,
    type RawToolDefinition,
    type SyncStatus,
    type User,
} from "../db";
import { exposedToolNames, generateExposedName } from "../domain/naming";
import { isLinkedServer, isLocalServer, isOfferedToOthers } from "../domain/policy";
import { sessionPool, UpstreamMcpError } from "./client";

export interface SyncOutcome {
    status: SyncStatus;
    toolCount: number;
    error: string | null;
}

const LOCAL_SYNC_HINT = "Local servers sync when `mcp-manager-bridge` starts on an assigned machine.";
const NO_LONGER_SHARED = "The owner no longer shares this MCP server.";
const MAX_SLUG_LEN = 24;

const failed = (status: SyncStatus, error: string): SyncOutcome => ({ status, toolCount: 0, error });

function staticCredential(server: McpServer) {
    if (server.credentialId === null || server.authMode === "oauth2") return undefined;
    return db
        .select({ payload: credentials.secretPayload, allowedHosts: credentials.allowedHosts })
        .from(credentials)
        .where(and(eq(credentials.id, server.credentialId), eq(credentials.userId, server.userId)))
        .get();
}

/** An earlier request must not publish metadata or failures for a different connection. */
function currentServerForSync(server: McpServer, credential: ReturnType<typeof staticCredential>) {
    const current = db
        .select()
        .from(mcpServers)
        .where(and(eq(mcpServers.id, server.id), eq(mcpServers.userId, server.userId)))
        .get();
    if (
        !current ||
        current.endpointUrl !== server.endpointUrl ||
        current.authMode !== server.authMode ||
        current.credentialId !== server.credentialId ||
        !isDeepStrictEqual(staticCredential(current), credential) ||
        !isDeepStrictEqual(current.authInjectionConfig, server.authInjectionConfig) ||
        !isDeepStrictEqual(current.oauthConfig, server.oauthConfig) ||
        current.oauthClientSecret !== server.oauthClientSecret ||
        current.offerPrompts !== server.offerPrompts ||
        current.offerResources !== server.offerResources
    )
        return undefined;
    return current;
}

/** Fetches the server's tool list and stores it. A linked server mirrors its shared source instead. */
export async function syncTools(mcpServerId: number): Promise<SyncOutcome> {
    const server = db.select().from(mcpServers).where(eq(mcpServers.id, mcpServerId)).get();
    if (!server) return failed("error", "MCP server no longer exists.");
    if (isLocalServer(server)) return failed("pending", LOCAL_SYNC_HINT);
    if (isLinkedServer(server)) return mirrorSharedTools(server);

    const credential = staticCredential(server);
    const stale = () => failed("pending", "The server settings changed during sync.");
    let listed: Awaited<ReturnType<typeof sessionPool.listTools>>;
    try {
        listed = await sessionPool.listTools(server);
    } catch (error) {
        if (!currentServerForSync(server, credential)) return stale();
        const status = error instanceof UpstreamMcpError && error.isAuthRequired ? "auth_required" : "error";
        // Anything but an UpstreamMcpError is a bug, and its text is not known to be free of secrets.
        const message = error instanceof UpstreamMcpError ? error.message : "Upstream MCP error: the tool list could not be fetched.";
        if (!(error instanceof UpstreamMcpError)) console.error(`Tool sync of MCP server ${mcpServerId} failed.`);

        db.update(mcpServers)
            .set({ syncStatus: status, lastSyncError: message })
            .where(and(eq(mcpServers.id, mcpServerId), eq(mcpServers.userId, server.userId)))
            .run();
        return failed(status, message);
    }

    try {
        const current = currentServerForSync(server, credential);
        if (!current) return stale();
        const toolCount = db.transaction((tx) => {
            const count = saveListedTools(current, listed.tools, listed.protocolVersion);
            if (listed.catalog) {
                tx.insert(mcpCatalogs)
                    .values({ mcpServerId, userId: server.userId, ...listed.catalog })
                    .onConflictDoUpdate({ target: mcpCatalogs.mcpServerId, set: listed.catalog })
                    .run();
            }
            return count;
        });
        syncLinkedServers(mcpServerId);
        return { status: "ok", toolCount, error: null };
    } catch {
        const message = "Failed to save synced tools.";
        recordSyncError(mcpServerId, message);
        return failed("error", message);
    }
}

const running = new Set<Promise<unknown>>();

/** Runs `syncTools` in the background, as the queued job did. Never throws. */
export function scheduleSync(mcpServerId: number): void {
    const sync = syncTools(mcpServerId)
        .catch((error) => console.error(`Tool sync of MCP server ${mcpServerId} failed:`, error))
        .finally(() => running.delete(sync));
    running.add(sync);
}

/** Resolves once every sync started by `scheduleSync` has finished. */
export async function scheduledSyncsSettled(): Promise<void> {
    while (running.size > 0) await Promise.all(running);
}

export function recordSyncError(mcpServerId: number, message: string): void {
    db.update(mcpServers).set({ syncStatus: "error", lastSyncError: message }).where(eq(mcpServers.id, mcpServerId)).run();
}

/** Renames the user's MCP tools to what the naming rules give them now, around their custom tools' names. */
export function refreshToolNames(userId: number): void {
    const servers = new Map(
        db
            .select()
            .from(mcpServers)
            .where(eq(mcpServers.userId, userId))
            .all()
            .map((server) => [server.id, server]),
    );
    const tools = db.select().from(mcpTools).where(eq(mcpTools.userId, userId)).orderBy(asc(mcpTools.id)).all();

    const names = exposedToolNames(
        tools.map((tool) => {
            const server = servers.get(tool.mcpServerId);
            return { serverSlug: server?.slug ?? "server", toolPrefix: server?.toolPrefix ?? "", upstreamName: tool.upstreamName };
        }),
        customToolNames(userId),
    );

    const renamed = tools
        .map((tool, i) => ({ id: tool.id, from: tool.exposedName, to: names[i]! }))
        .filter((tool) => tool.from !== tool.to);
    if (renamed.length === 0) return;

    db.transaction((tx) => {
        // Tools may trade names, which the unique index only allows through a name none of them ends up with.
        for (const tool of renamed) {
            tx.update(mcpTools)
                .set({ exposedName: `renaming__${tool.id}` })
                .where(eq(mcpTools.id, tool.id))
                .run();
        }
        for (const tool of renamed) {
            tx.update(mcpTools).set({ exposedName: tool.to }).where(eq(mcpTools.id, tool.id)).run();
        }
    });
}

/** Gateway names of the user's custom tools, which MCP tools are named around. */
export function customToolNames(userId: number): Set<string> {
    return new Set(
        db
            .select({ exposedName: customTools.exposedName })
            .from(customTools)
            .where(eq(customTools.userId, userId))
            .all()
            .map((tool) => tool.exposedName),
    );
}

function enabledAtFirst(server: McpServer, tool: RawToolDefinition): boolean {
    if (server.defaultNewToolsMode === "disable_all") return false;
    if (server.defaultNewToolsMode === "read_only_hint_only") return tool.annotations?.readOnlyHint === true;
    return true;
}

type DefinitionHistory = Pick<McpTool, "rawDefinition" | "previousDefinition" | "pendingDefinition" | "definitionChangedAt">;

function reviewDefinition(existing: DefinitionHistory | undefined, listed: RawToolDefinition, hold: boolean, now: Date): DefinitionHistory {
    if (!existing) return { rawDefinition: listed, previousDefinition: null, pendingDefinition: null, definitionChangedAt: null };
    const changed = !isDeepStrictEqual(existing.rawDefinition, listed);
    const pending = changed && hold;
    return {
        rawDefinition: pending ? existing.rawDefinition : listed,
        previousDefinition: changed && !hold ? existing.rawDefinition : existing.previousDefinition,
        definitionChangedAt: changed && !isDeepStrictEqual(existing.pendingDefinition, listed) ? now : existing.definitionChangedAt,
        pendingDefinition: pending ? listed : null,
    };
}

/** Stores the tools a server lists: updates known ones, adds new ones, marks missing ones removed. Returns the count. */
export function saveListedTools(server: McpServer, tools: RawToolDefinition[], protocolVersion: string | null, machineId?: number): number {
    const now = new Date();

    const toolCount = db.transaction((tx) => {
        const known = new Map(
            tx
                .select()
                .from(mcpTools)
                .where(and(eq(mcpTools.mcpServerId, server.id), eq(mcpTools.userId, server.userId)))
                .all()
                .map((tool) => [tool.upstreamName, tool]),
        );
        const reports = new Map<number, typeof localToolDefinitions.$inferSelect>();
        if (machineId !== undefined && known.size) {
            const rows = tx
                .select()
                .from(localToolDefinitions)
                .where(
                    and(
                        eq(localToolDefinitions.userId, server.userId),
                        eq(localToolDefinitions.machineId, machineId),
                        inArray(
                            localToolDefinitions.mcpToolId,
                            [...known.values()].map((tool) => tool.id),
                        ),
                    ),
                )
                .all();
            for (const row of rows) reports.set(row.mcpToolId, row);
        }
        const usedNames = customToolNames(server.userId);
        for (const tool of tx
            .select({ exposedName: mcpTools.exposedName })
            .from(mcpTools)
            .where(eq(mcpTools.userId, server.userId))
            .all()) {
            usedNames.add(tool.exposedName);
        }

        const seen = new Set<string>();
        for (const tool of tools) {
            // A server may list a name twice; the first one counts.
            if (typeof tool.name !== "string" || seen.has(tool.name)) continue;
            seen.add(tool.name);

            const existing = known.get(tool.name);
            const prior = machineId === undefined ? existing : existing && reports.get(existing.id);
            const history = reviewDefinition(prior, tool, server.holdChanges, now);
            let mcpToolId: number;
            if (existing) {
                mcpToolId = existing.id;
                tx.update(mcpTools)
                    .set({
                        ...(machineId === undefined ? history : { rawDefinition: history.rawDefinition }),
                        isRemovedUpstream: false,
                        lastSeenAt: now,
                    })
                    .where(eq(mcpTools.id, existing.id))
                    .run();
            } else {
                // A prefixed name is always free until all names are settled below.
                const exposedName = generateExposedName(server.slug, tool.name, usedNames);
                usedNames.add(exposedName);
                mcpToolId = tx
                    .insert(mcpTools)
                    .values({
                        userId: server.userId,
                        mcpServerId: server.id,
                        upstreamName: tool.name,
                        exposedName,
                        rawDefinition: tool,
                        isEnabled: enabledAtFirst(server, tool),
                        isRemovedUpstream: false,
                        lastSeenAt: now,
                    })
                    .returning({ id: mcpTools.id })
                    .get().id;
            }
            if (machineId !== undefined) {
                tx.insert(localToolDefinitions)
                    .values({ userId: server.userId, machineId, mcpToolId, ...history })
                    .onConflictDoUpdate({
                        target: [localToolDefinitions.mcpToolId, localToolDefinitions.machineId],
                        set: { ...history, isAvailable: true },
                    })
                    .run();
            }
        }

        // Tools the server no longer lists keep their row, and with it the user's switch.
        for (const [upstreamName, tool] of known) {
            if (seen.has(upstreamName) || tool.isRemovedUpstream) continue;
            const available = and(
                eq(localToolDefinitions.userId, server.userId),
                eq(localToolDefinitions.mcpToolId, tool.id),
                eq(localToolDefinitions.isAvailable, true),
            );
            if (machineId !== undefined) {
                // Keep the approved baseline across a failed launch or a temporary disappearance.
                tx.update(localToolDefinitions)
                    .set({ isAvailable: false, pendingDefinition: null })
                    .where(and(available, eq(localToolDefinitions.machineId, machineId)))
                    .run();
            }
            const elsewhere = tx.select({ id: localToolDefinitions.machineId }).from(localToolDefinitions).where(available);
            tx.update(mcpTools)
                .set({ isRemovedUpstream: true, pendingDefinition: null })
                .where(
                    and(
                        eq(mcpTools.userId, server.userId),
                        eq(mcpTools.id, tool.id),
                        machineId === undefined ? undefined : notExists(elsewhere),
                    ),
                )
                .run();
        }

        tx.update(mcpServers)
            .set({ detectedProtocolVersion: protocolVersion, syncStatus: "ok", lastSyncedAt: now, lastSyncError: null })
            .where(eq(mcpServers.id, server.id))
            .run();

        return seen.size;
    });

    refreshToolNames(server.userId);
    return toolCount;
}

const isSlugTaken = (error: unknown) => isUniqueViolation(error) && /mcp_servers\.slug/.test((error as Error).message);

/** Adds another user's shared server to `user`'s account as a linked server holding a copy of its tools. */
export function linkSharedServer(user: User, source: McpServer): McpServer {
    for (let suffix = 1; ; suffix++) {
        // The user may have a server with this slug already, so the linked one gets a numbered slug.
        const ending = suffix === 1 ? "" : `_${suffix}`;
        const slug = `${source.slug.slice(0, MAX_SLUG_LEN - ending.length).replace(/_+$/, "")}${ending}`;

        try {
            const linked = db
                .insert(mcpServers)
                .values({
                    userId: user.id,
                    name: source.name,
                    slug,
                    endpointUrl: "",
                    authInjectionConfig: {},
                    linkedServerId: source.id,
                    syncStatus: "pending",
                    timeoutMs: source.timeoutMs,
                })
                .returning()
                .get();
            mirrorSharedTools(linked);
            return db.select().from(mcpServers).where(eq(mcpServers.id, linked.id)).get() ?? linked;
        } catch (error) {
            if (!isSlugTaken(error) || suffix > 50) throw error;
        }
    }
}

/** Refreshes the linked servers of other users after their shared source changed. */
export function syncLinkedServers(sourceId: number): void {
    for (const linked of db.select().from(mcpServers).where(eq(mcpServers.linkedServerId, sourceId)).all()) {
        mirrorSharedTools(linked);
    }
}

/** Copies the tools a shared server currently offers into one linked server. */
function mirrorSharedTools(linked: McpServer): SyncOutcome {
    const source =
        linked.linkedServerId === null ? undefined : db.select().from(mcpServers).where(eq(mcpServers.id, linked.linkedServerId)).get();
    if (!source || !isOfferedToOthers(source)) {
        recordSyncError(linked.id, NO_LONGER_SHARED);
        return failed("error", NO_LONGER_SHARED);
    }

    const offered = db
        .select({ rawDefinition: mcpTools.rawDefinition })
        .from(mcpTools)
        .where(and(eq(mcpTools.mcpServerId, source.id), eq(mcpTools.isEnabled, true), eq(mcpTools.isRemovedUpstream, false)))
        .all()
        .map((tool) => tool.rawDefinition);

    const toolCount = saveListedTools(linked, offered, source.detectedProtocolVersion);
    return { status: "ok", toolCount, error: null };
}
