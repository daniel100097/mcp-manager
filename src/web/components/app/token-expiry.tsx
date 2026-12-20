import { Field } from "@/components/app/field";
import { OptionalSelect } from "@/components/app/optional-select";

const durations = [7, 30, 90, 365].map((days) => ({ value: String(days), label: `${days} days` }));

export function TokenExpiry({
    value,
    onChange,
    error,
    current,
}: {
    value: string;
    onChange: (value: string) => void;
    error?: string;
    current?: Date | null;
}) {
    const options = current ? [{ value: "keep", label: `Keep ${current.toLocaleString()}` }, ...durations] : durations;
    return (
        <Field label={current === undefined ? "Expires" : "Replacement expires"} error={error}>
            {(id) => <OptionalSelect id={id} value={value} onChange={onChange} noneLabel="Never" options={options} />}
        </Field>
    );
}
