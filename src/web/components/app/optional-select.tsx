import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

// Radix has no empty item value, so the "none" choice gets a value no real option uses.
const NONE = "__none__";

/** A select whose first choice means "none", reported as an empty string. */
export function OptionalSelect({
    id,
    value,
    onChange,
    noneLabel,
    options,
}: {
    id?: string;
    value: string;
    onChange: (value: string) => void;
    noneLabel: string;
    options: { value: string; label: string }[];
}) {
    return (
        <Select value={value || NONE} onValueChange={(next) => onChange(next === NONE ? "" : next)}>
            <SelectTrigger id={id} className="w-full min-w-0">
                <SelectValue />
            </SelectTrigger>
            <SelectContent>
                <SelectItem value={NONE}>{noneLabel}</SelectItem>
                {options.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                        {option.label}
                    </SelectItem>
                ))}
            </SelectContent>
        </Select>
    );
}
