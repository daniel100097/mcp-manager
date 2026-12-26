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

/** "12m left", "3h 20m left", or "2d 4h left". Rounds up, so that time that is not over yet never reads as zero. */
export function formatTimeLeft(ms: number): string {
    const minutes = Math.ceil(ms / 60_000);
    if (minutes <= 0) return "Ending";
    const units = [
        [Math.floor(minutes / 1440), "d"],
        [Math.floor((minutes % 1440) / 60), "h"],
        [minutes % 60, "m"],
    ] as const;
    const first = units.findIndex(([amount]) => amount > 0);
    const shown = units.slice(first, first + 2).filter(([amount]) => amount > 0);
    return `${shown.map(([amount, unit]) => `${amount}${unit}`).join(" ")} left`;
}
