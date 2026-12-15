import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";

/** A choice between a few options that are all visible, one of which is always selected. */
export function SegmentedControl<T extends string>({
    ariaLabel,
    value,
    onChange,
    options,
}: {
    ariaLabel: string;
    value: T;
    onChange: (value: T) => void;
    options: { value: T; label: string; disabled?: boolean; title?: string }[];
}) {
    return (
        <ToggleGroup
            type="single"
            variant="outline"
            size="sm"
            aria-label={ariaLabel}
            value={value}
            // Clicking the selected option would deselect it; one option always stays selected.
            onValueChange={(next) => next && onChange(next as T)}
            className="max-w-full flex-wrap"
        >
            {options.map((option) => (
                <ToggleGroupItem
                    key={option.value}
                    value={option.value}
                    disabled={option.disabled}
                    title={option.title}
                    className="px-2.5 text-xs data-[state=on]:bg-primary data-[state=on]:text-primary-foreground sm:text-sm"
                >
                    {option.label}
                </ToggleGroupItem>
            ))}
        </ToggleGroup>
    );
}
