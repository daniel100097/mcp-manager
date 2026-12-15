import { useId } from "react";
import { Link } from "react-router";
import { FieldError } from "@/components/app/field";
import { SegmentedControl } from "@/components/app/segmented-control";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";

/** A stored static secret a server can use. Never its value. */
export interface CredentialOption {
    id: number;
    name: string;
}

/** A server's secret: pasted in as a new value, or one stored before. */
export interface SecretChoice {
    source: "new" | "stored";
    secret: string;
    credentialId: number | null;
}

export const NO_SECRET: SecretChoice = { source: "new", secret: "", credentialId: null };

/** What a choice submits: the new secret or the stored credential, never both. */
export function secretInput(choice: SecretChoice): { secret: string | null; credentialId: number | null } {
    return choice.source === "new" ? { secret: choice.secret, credentialId: null } : { secret: null, credentialId: choice.credentialId };
}

// Radix has no empty item value, so "no credential" gets a value no credential id can be.
const NONE = "none";

/** Picks one of the stored credentials. `noneLabel` adds a choice that clears the selection. */
export function CredentialSelect({
    id,
    value,
    onChange,
    credentials,
    noneLabel,
    required = false,
}: {
    id?: string;
    value: number | null;
    onChange: (credentialId: number | null) => void;
    credentials: CredentialOption[];
    noneLabel?: string;
    required?: boolean;
}) {
    const selected = value === null ? (noneLabel ? NONE : "") : String(value);

    return (
        <Select required={required} value={selected} onValueChange={(next) => onChange(next === NONE ? null : Number(next))}>
            <SelectTrigger id={id} className="w-full min-w-0">
                <SelectValue placeholder="Select a credential…" />
            </SelectTrigger>
            <SelectContent>
                {noneLabel && <SelectItem value={NONE}>{noneLabel}</SelectItem>}
                {credentials.map((credential) => (
                    <SelectItem key={credential.id} value={String(credential.id)}>
                        {credential.name}
                    </SelectItem>
                ))}
            </SelectContent>
        </Select>
    );
}

/**
 * Takes a server's secret as a new value, which is stored as a credential along with the server, or as a
 * credential stored before. Submit it with `secretInput`.
 */
export function SecretPicker({
    value,
    onChange,
    credentials,
    errors,
    label,
    required = false,
    hint = "Stored encrypted as a new credential named after this server. It cannot be read back.",
    className,
}: {
    value: SecretChoice;
    onChange: (choice: SecretChoice) => void;
    credentials: CredentialOption[];
    /** Field errors of the form's mutation: `secret` and `credentialId` are shown here. */
    errors: Record<string, string>;
    label: string;
    required?: boolean;
    /** Shown under the field for a new secret. */
    hint?: string;
    className?: string;
}) {
    const inputId = useId();
    // Nothing is stored yet to pick from, so only a new secret can be given.
    const source = credentials.length > 0 ? value.source : "new";

    return (
        <div className={cn("grid content-start gap-1.5", className)}>
            <div className="flex flex-wrap items-center justify-between gap-2">
                <Label htmlFor={inputId}>
                    {label}
                    {required && <span className="text-destructive">*</span>}
                </Label>
                {credentials.length > 0 && (
                    <SegmentedControl<SecretChoice["source"]>
                        ariaLabel="Where the secret comes from"
                        value={source}
                        onChange={(next) => onChange({ ...value, source: next })}
                        options={[
                            { value: "new", label: "New secret" },
                            { value: "stored", label: "Stored credential" },
                        ]}
                    />
                )}
            </div>

            {source === "new" ? (
                <>
                    <Input
                        id={inputId}
                        type="password"
                        autoComplete="off"
                        placeholder="Paste the token or API key"
                        required={required}
                        value={value.secret}
                        onChange={(event) => onChange({ ...value, secret: event.target.value })}
                    />
                    <p className="text-xs text-muted-foreground">{hint}</p>
                </>
            ) : (
                <>
                    <CredentialSelect
                        id={inputId}
                        value={value.credentialId}
                        onChange={(credentialId) => onChange({ ...value, credentialId })}
                        credentials={credentials}
                        required={required}
                    />
                    <p className="text-xs text-muted-foreground">
                        Manage stored secrets under{" "}
                        <Link to="/credentials" className="underline">
                            Credentials
                        </Link>
                        .
                    </p>
                </>
            )}
            <FieldError message={source === "new" ? (errors.secret ?? errors.credentialId) : errors.credentialId} />
        </div>
    );
}
