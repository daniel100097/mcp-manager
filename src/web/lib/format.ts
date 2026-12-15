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

export function formatAbsoluteTime(value: Date | string): string {
    return new Date(value).toLocaleString();
}
