import type { ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

export type Tone = "neutral" | "blue" | "green" | "amber" | "red";

const BADGE_TONES: Record<Tone, string> = {
    neutral: "bg-muted text-muted-foreground",
    blue: "bg-blue-500/10 text-blue-700 dark:text-blue-300",
    green: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
    amber: "bg-amber-500/15 text-amber-800 dark:text-amber-300",
    red: "bg-destructive/10 text-destructive",
};

const NOTICE_TONES: Record<Exclude<Tone, "neutral" | "green">, string> = {
    blue: "border-blue-500/20 bg-blue-500/10 text-blue-900 dark:text-blue-200",
    amber: "border-amber-500/30 bg-amber-500/10 text-amber-900 dark:text-amber-200",
    red: "border-destructive/30 bg-destructive/10 text-destructive",
};

/** A status label in the color of what it says: green for fine, amber for attention, red for broken. */
export function ToneBadge({ tone = "neutral", className, children }: { tone?: Tone; className?: string; children: ReactNode }) {
    return (
        <Badge variant="secondary" className={cn(BADGE_TONES[tone], className)}>
            {children}
        </Badge>
    );
}

/** A full-width message above or inside a page section. Amber and red ones are announced as alerts. */
export function Notice({ tone, className, children }: { tone: keyof typeof NOTICE_TONES; className?: string; children: ReactNode }) {
    return (
        <div
            role={tone === "blue" ? undefined : "alert"}
            className={cn("rounded-xl border px-4 py-3 text-sm", NOTICE_TONES[tone], className)}
        >
            {children}
        </div>
    );
}
