import type { ErrorKind } from "../../../server/db";

export const ERROR_LABELS: Record<ErrorKind, string> = {
    timeout: "Timeout",
    auth_required: "Sign-in required",
    upstream: "Upstream failure",
    config: "Configuration",
    tool_error: "Tool error",
    internal: "Internal error",
    cancelled: "Cancelled",
};

/** The agents that name themselves when they connect, as the activity filter lists them. */
export const KNOWN_AGENTS = [
    { slug: "claude-code", label: "Claude Code" },
    { slug: "codex", label: "Codex" },
    { slug: "cursor", label: "Cursor" },
    { slug: "opencode", label: "OpenCode" },
    { slug: "antigravity", label: "Antigravity" },
    { slug: "t3-code", label: "T3 Code" },
] as const;

export function formatAgent(slug: string | null | undefined): string {
    if (!slug || slug === "unknown") return "Unknown agent";
    const known = KNOWN_AGENTS.find((agent) => agent.slug === slug);
    if (known) return known.label;
    if (slug === "web-playground") return "Tool Tester";
    return slug
        .split("-")
        .map((part) => (part ? part.charAt(0).toUpperCase() + part.slice(1) : part))
        .join(" ");
}

/** "Today", "Yesterday", or the date, in the browser's time zone. */
export function formatDayHeading(value: Date): string {
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const startOfDay = new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
    const daysAgo = Math.round((startOfToday - startOfDay) / 86_400_000);
    if (daysAgo === 0) return "Today";
    if (daysAgo === 1) return "Yesterday";
    return value.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

export function formatTimeOfDay(value: Date): string {
    return value.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

/** Consecutive entries of the same local day, in the order given. */
export function groupByDay<T extends { createdAt: Date }>(entries: T[]): { day: string; entries: T[] }[] {
    const groups: { day: string; entries: T[] }[] = [];
    for (const entry of entries) {
        const day = formatDayHeading(entry.createdAt);
        const last = groups.at(-1);
        if (last?.day === day) last.entries.push(entry);
        else groups.push({ day, entries: [entry] });
    }
    return groups;
}

/** A server's name for its slug. The log keeps the slug, so a deleted server shows as that. */
export function formatServer(slug: string | null, namesBySlug: Record<string, string>): string | null {
    if (!slug) return null;
    if (Object.hasOwn(namesBySlug, slug)) return namesBySlug[slug]!;
    return slug === "custom" ? "Custom" : slug;
}

/** "gateway", "bridge" or "web_playground" as words. */
export function formatSource(source: string): string {
    return source.replace("_", " ");
}
