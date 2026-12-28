import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Clock } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { ToneBadge } from "@/components/app/tone";
import {
    Select,
    SelectContent,
    SelectGroup,
    SelectItem,
    SelectLabel,
    SelectSeparator,
    SelectTrigger,
    SelectValue,
} from "@/components/ui/select";
import { useActionHandlers } from "@/lib/actions";
import { ENDING_SOON_MS, formatEnd, formatTimeLeft } from "@/lib/format";
import { useTRPC } from "@/lib/trpc";
import { cn } from "@/lib/utils";

const TICK_MS = 1_000;
const RELOAD_MS = 5_000;

/** How long temporary access can be given for. The values are minutes. */
export const ACCESS_DURATIONS = [
    { value: "15", label: "15 minutes" },
    { value: "30", label: "30 minutes" },
    { value: "60", label: "1 hour" },
    { value: "240", label: "4 hours" },
    { value: "480", label: "8 hours" },
    { value: "1440", label: "1 day" },
    { value: "10080", label: "7 days" },
];

const NO_LIMIT = "none";

/** Counts down to the end of temporary access, then reloads the page's data, which no longer has it. */
export function TimeLeft({ expiresAt }: { expiresAt: Date }) {
    const queryClient = useQueryClient();
    const [now, setNow] = useState(Date.now);
    const left = expiresAt.getTime() - now;
    const isOver = left <= 0;

    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), TICK_MS);
        return () => clearInterval(timer);
    }, []);

    useEffect(() => {
        if (!isOver) return;
        const reload = () => void queryClient.invalidateQueries();
        reload();
        // The server's clock decides when it is over, and may be behind this one.
        const timer = setInterval(reload, RELOAD_MS);
        return () => clearInterval(timer);
    }, [isOver, queryClient]);

    return (
        <ToneBadge tone={left < ENDING_SOON_MS ? "amber" : "neutral"} className="tabular-nums">
            <Clock className="size-3 text-current" />
            <time dateTime={expiresAt.toISOString()} title={`Removed automatically on ${expiresAt.toLocaleString()}`}>
                {formatTimeLeft(left)}
            </time>
        </ToneBadge>
    );
}

/** When access given now would end. The menu mounts it on opening, so it does not go stale while closed. */
function EndsAt({ minutes }: { minutes: number }) {
    return (
        <span className="ml-auto text-xs text-muted-foreground tabular-nums">
            until {formatEnd(new Date(Date.now() + minutes * 60_000))}
        </span>
    );
}

/** Acts as soon as a duration is picked, counted from now. Picking "No time limit" gives null. */
export function DurationPicker({
    label,
    heading,
    placeholder,
    canLift = false,
    disabled,
    className,
    onPick,
}: {
    label: string;
    heading: string;
    placeholder: ReactNode;
    /** Offers "No time limit", for access that has one. */
    canLift?: boolean;
    disabled: boolean;
    className?: string;
    onPick: (minutes: number | null) => void;
}) {
    return (
        // Stays empty, so that it reads as an action and the same duration can be picked again.
        <Select value="" onValueChange={(value) => onPick(value === NO_LIMIT ? null : Number(value))} disabled={disabled}>
            <SelectTrigger
                size="sm"
                aria-label={label}
                className={cn(
                    "cursor-pointer border-transparent bg-transparent shadow-none hover:bg-accent dark:bg-transparent",
                    className,
                )}
            >
                <SelectValue placeholder={placeholder} />
            </SelectTrigger>
            <SelectContent position="popper" align="end">
                <SelectGroup>
                    <SelectLabel>{heading}</SelectLabel>
                    {ACCESS_DURATIONS.map((duration) => (
                        <SelectItem key={duration.value} value={duration.value} className="pr-2 *:[span]:last:w-full">
                            {duration.label}
                            <EndsAt minutes={Number(duration.value)} />
                        </SelectItem>
                    ))}
                </SelectGroup>
                {canLift && (
                    <>
                        <SelectSeparator />
                        <SelectItem value={NO_LIMIT}>No time limit</SelectItem>
                    </>
                )}
            </SelectContent>
        </Select>
    );
}

/** The time limit of something already added. Shows what is left of it, and sets, restarts or lifts it. */
export function TimeLimitPicker({
    assignmentId,
    name,
    expiresAt,
    compact = false,
}: {
    assignmentId: number;
    name: string;
    expiresAt: Date | null;
    /** Shows only a clock when there is no limit. */
    compact?: boolean;
}) {
    const trpc = useTRPC();
    const setTimeLimit = useMutation(trpc.assignments.setTimeLimit.mutationOptions(useActionHandlers()));

    return (
        <DurationPicker
            label={`${expiresAt ? "Change" : "Set"} time limit for ${name}`}
            heading={expiresAt ? "New time limit, from now" : "Remove automatically after"}
            placeholder={expiresAt ? <TimeLeft expiresAt={expiresAt} /> : compact ? <Clock className="size-3.5" /> : "Set time limit"}
            canLift={expiresAt !== null}
            disabled={setTimeLimit.isPending}
            className={compact ? "gap-0.5 rounded-none px-1.5 data-[size=sm]:h-7 [&>svg]:size-3" : undefined}
            onPick={(expiresInMinutes) => setTimeLimit.mutate({ id: assignmentId, expiresInMinutes })}
        />
    );
}
