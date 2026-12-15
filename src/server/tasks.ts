import { lastSeenBuffer, pruneActivityLogs } from "./audit";
import { pruneExpiredSessions } from "./auth/session";
import { cleanupStagedUploads } from "./uploads/service";

/** Starts the recurring housekeeping. Returns a function that stops it and flushes what is buffered. */
export function startBackgroundTasks(): () => void {
    const every = (ms: number, name: string, task: () => void) =>
        setInterval(() => {
            try {
                task();
            } catch (error) {
                console.error(`Background task ${name} failed:`, error);
            }
        }, ms);

    const timers = [
        every(30_000, "flush-last-seen", () => lastSeenBuffer.flush()),
        every(5 * 60_000, "cleanup-staged-uploads", cleanupStagedUploads),
        every(24 * 60 * 60_000, "prune-activity-logs", pruneActivityLogs),
        every(60 * 60_000, "prune-sessions", pruneExpiredSessions),
    ];

    return () => {
        for (const timer of timers) clearInterval(timer);
        lastSeenBuffer.flush();
    };
}
