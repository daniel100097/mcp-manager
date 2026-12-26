import { and, eq, exists, isNull, lt, or } from "drizzle-orm";
import { lastSeenBuffer, pruneActivityLogs } from "./audit";
import { pruneExpiredSessions } from "./auth/session";
import { db, mcpAssignments, mcpServers, users } from "./db";
import { isCurrentAssignment, removeExpiredAssignments } from "./domain/assignments";
import { env } from "./env";
import { cleanupStagedUploads } from "./uploads/service";
import { syncTools } from "./upstream/sync";

const HOUR = 60 * 60_000;

/** Resume pending syncs even when periodic refresh is disabled. Skip disabled accounts and OAuth sign-ins. */
export async function refreshServers(stopped = () => false) {
    const interval = env().toolSyncIntervalHours;
    const cutoff = new Date(Date.now() - interval * HOUR);
    const assigned = db
        .select()
        .from(mcpAssignments)
        .where(and(eq(mcpAssignments.mcpServerId, mcpServers.id), isCurrentAssignment()));
    const servers = db
        .select({ id: mcpServers.id })
        .from(mcpServers)
        .innerJoin(users, eq(users.id, mcpServers.userId))
        .where(
            and(
                isNull(users.disabledAt),
                eq(mcpServers.isEnabled, true),
                eq(mcpServers.transportMode, "streamable_http"),
                isNull(mcpServers.linkedServerId),
                or(
                    eq(mcpServers.syncStatus, "pending"),
                    interval
                        ? and(
                              exists(assigned),
                              or(
                                  and(
                                      eq(mcpServers.syncStatus, "ok"),
                                      or(isNull(mcpServers.lastSyncedAt), lt(mcpServers.lastSyncedAt, cutoff)),
                                  ),
                                  and(eq(mcpServers.syncStatus, "error"), lt(mcpServers.updatedAt, cutoff)),
                              ),
                          )
                        : undefined,
                ),
            ),
        )
        .orderBy(mcpServers.id)
        .all();
    for (const server of servers) {
        if (stopped()) break;
        await syncTools(server.id);
    }
}

/** Starts the recurring housekeeping. Returns a function that stops it and flushes what is buffered. */
export function startBackgroundTasks(startDelayMs = 10_000): () => void {
    let stopped = false;
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    function schedule(ms: number, name: string, task: () => void | Promise<void>) {
        const run = async () => {
            try {
                await task();
            } catch (error) {
                console.error(`Background task ${name} failed:`, error);
            }
            if (!stopped) timers.set(name, setTimeout(run, ms).unref());
        };
        timers.set(name, setTimeout(run, startDelayMs).unref());
    }

    schedule(30_000, "flush-last-seen", () => lastSeenBuffer.flush());
    schedule(60_000, "remove-expired-assignments", removeExpiredAssignments);
    schedule(5 * 60_000, "cleanup-staged-uploads", cleanupStagedUploads);
    schedule(24 * HOUR, "prune-activity-logs", pruneActivityLogs);
    schedule(HOUR, "prune-sessions", pruneExpiredSessions);
    schedule(HOUR, "sync-servers", () => refreshServers(() => stopped));

    return () => {
        stopped = true;
        for (const timer of timers.values()) clearTimeout(timer);
        lastSeenBuffer.flush();
    };
}
