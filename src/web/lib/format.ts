/** "5m ago", "3d ago", or "Never" for a missing time. */
export function formatRelativeTime(value: Date | string | null | undefined): string {
    if (!value) return "Never";
    const seconds = Math.round((Date.now() - new Date(value).getTime()) / 1000);
    if (seconds < 45) return "Just now";
    if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
    if (seconds < 86_400) return `${Math.round(seconds / 3600)}h ago`;
    if (seconds < 30 * 86_400) return `${Math.round(seconds / 86_400)}d ago`;
    return new Date(value).toLocaleDateString();
}

/** Temporary access is about to end when less than this is left. It then counts down in seconds. */
export const ENDING_SOON_MS = 5 * 60_000;

/**
 * "2d 4h left", "3h 20m left", "12m left", or "4m 32s left" when it ends soon. Rounds up, so that time that is
 * not over yet never reads as zero.
 */
export function formatTimeLeft(ms: number): string {
    if (ms <= 0) return "Ending";
    const seconds = ms < ENDING_SOON_MS ? Math.ceil(ms / 1000) : Math.ceil(ms / 60_000) * 60;
    const units = [
        [Math.floor(seconds / 86_400), "d"],
        [Math.floor((seconds % 86_400) / 3600), "h"],
        [Math.floor((seconds % 3600) / 60), "m"],
        [seconds % 60, "s"],
    ] as const;
    const first = units.findIndex(([amount]) => amount > 0);
    const shown = units.slice(first, first + 2).filter(([amount]) => amount > 0);
    return `${shown.map(([amount, unit]) => `${amount}${unit}`).join(" ")} left`;
}

/** "14:30" for today, "Tue 14:30" within the week, or "Jan 5 14:30". */
export function formatEnd(end: Date, now = new Date()): string {
    const time = end.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
    if (end.toDateString() === now.toDateString()) return time;
    // A week ahead has the same name as today.
    const isThisWeek = end.getTime() - now.getTime() < 6 * 86_400_000;
    return `${end.toLocaleDateString("en", isThisWeek ? { weekday: "short" } : { month: "short", day: "numeric" })} ${time}`;
}
