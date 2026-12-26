import { useQueryClient } from "@tanstack/react-query";
import { Clock } from "lucide-react";
import { useEffect, useState } from "react";
import { ToneBadge } from "@/components/app/tone";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { formatTimeLeft } from "@/lib/format";

const TICK_MS = 10_000;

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
    const end = expiresAt.getTime();

    useEffect(() => {
        setNow(Date.now());
        const timer = setInterval(() => {
            setNow(Date.now());
            if (Date.now() >= end) void queryClient.invalidateQueries();
        }, TICK_MS);
        return () => clearInterval(timer);
    }, [end, queryClient]);

    return (
        <ToneBadge tone="amber">
            <Clock />
            <time dateTime={expiresAt.toISOString()} title={`Removed automatically on ${expiresAt.toLocaleString()}`}>
                {formatTimeLeft(end - now)}
            </time>
        </ToneBadge>
    );
}

/** Acts as soon as a duration is picked, counted from now. Picking "No time limit" gives null. */
export function DurationPicker({
    label,
    placeholder,
    canLift = false,
    disabled,
    onPick,
}: {
    label: string;
    placeholder: string;
    /** Offers "No time limit", for access that has one. */
    canLift?: boolean;
    disabled: boolean;
    onPick: (minutes: number | null) => void;
}) {
    return (
        // Stays empty, so that it reads as an action and the same duration can be picked again.
        <Select value="" onValueChange={(value) => onPick(value === NO_LIMIT ? null : Number(value))} disabled={disabled}>
            <SelectTrigger size="sm" aria-label={label} className="border-transparent bg-transparent shadow-none dark:bg-transparent">
                <SelectValue placeholder={placeholder} />
            </SelectTrigger>
            <SelectContent>
                {ACCESS_DURATIONS.map((duration) => (
                    <SelectItem key={duration.value} value={duration.value}>
                        {duration.label}
                    </SelectItem>
                ))}
                {canLift && <SelectItem value={NO_LIMIT}>No time limit</SelectItem>}
            </SelectContent>
        </Select>
    );
}
