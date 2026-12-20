import { useId } from "react";
import { Field } from "@/components/app/field";
import { type CredentialOption, CredentialSelect, NO_SECRET, type SecretChoice, SecretPicker } from "@/components/app/secret-picker";
import { Notice } from "@/components/app/tone";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

/** How the bridge launches a local server, as its form holds it. */
export interface LocalServerValues {
    command: string;
    /** One argument per line. */
    argsText: string;
    /** `NAME=value`, one per line. */
    envText: string;
    secretEnv: string;
    cwd: string;
    localOnly: boolean;
    /** The stored credential to inject. Forms that take a new secret use `secret` instead. */
    credentialId: number | null;
    secret: SecretChoice;
}

interface LocalConfig {
    command: string;
    args: string[];
    env?: Record<string, string>;
    cwd?: string;
    secretEnv?: string;
    localOnly?: boolean;
}

/** The form values for a stored launch configuration, or for a new server without one. */
export function localServerValues(config?: LocalConfig | null, credentialId: number | null = null): LocalServerValues {
    return {
        command: config?.command ?? "",
        argsText: config?.args.join("\n") ?? "",
        envText: Object.entries(config?.env ?? {})
            .map(([name, value]) => `${name}=${value}`)
            .join("\n"),
        secretEnv: config?.secretEnv ?? "",
        cwd: config?.cwd ?? "",
        localOnly: config?.localOnly ?? false,
        credentialId,
        secret: NO_SECRET,
    };
}

/** The launch settings of a local server. Lays its fields out in the two-column grid of the form around it. */
export function LocalServerFields({
    values,
    onChange,
    credentials,
    errors,
    allowNewSecret = false,
}: {
    values: LocalServerValues;
    onChange: (values: LocalServerValues) => void;
    credentials: CredentialOption[];
    errors: Record<string, string>;
    /** Lets a secret be pasted in, to be stored as a new credential along with a new server. */
    allowNewSecret?: boolean;
}) {
    const localOnlyId = useId();
    const packageRunner = /(?:^|[/\\])(?:npx|uvx)(?:\.cmd|\.exe)?$/i.test(values.command.trim());
    const versionPinned = /(?:@|==)\d+\.\d+\.\d+(?:[-+][\w.-]+)?\s*$/m.test(values.argsText);
    const set = <K extends keyof LocalServerValues>(field: K, value: LocalServerValues[K]) => onChange({ ...values, [field]: value });

    return (
        <>
            <Field
                label="Command"
                hint="Executable on the developer machine, resolved through its PATH."
                error={errors.command}
                required
                className="sm:col-span-2"
            >
                {(id) => (
                    <Input
                        id={id}
                        value={values.command}
                        onChange={(event) => set("command", event.target.value)}
                        placeholder="npx"
                        className="font-mono"
                        required
                    />
                )}
            </Field>

            <Field label="Arguments" hint="One argument per line." error={errors.argsText}>
                {(id) => (
                    <Textarea
                        id={id}
                        rows={4}
                        value={values.argsText}
                        onChange={(event) => set("argsText", event.target.value)}
                        placeholder={"-y\n@acme/notes-mcp"}
                        className="min-h-24 font-mono text-xs md:text-xs"
                        spellCheck={false}
                    />
                )}
            </Field>

            <Field
                label="Environment variables"
                hint="NAME=value, one per line. Stored as plain text; inject secrets from a credential instead."
                error={errors.envText}
            >
                {(id) => (
                    <Textarea
                        id={id}
                        rows={4}
                        value={values.envText}
                        onChange={(event) => set("envText", event.target.value)}
                        placeholder="NOTES_DIR=/Users/me/notes"
                        className="min-h-24 font-mono text-xs md:text-xs"
                        spellCheck={false}
                    />
                )}
            </Field>

            {packageRunner && !versionPinned && (
                <Notice tone="amber" className="sm:col-span-2">
                    This command may download new code on startup. Pin the package to a version you trust before granting access to files or
                    credentials.
                </Notice>
            )}

            {allowNewSecret ? (
                <SecretPicker
                    value={values.secret}
                    onChange={(secret) => set("secret", secret)}
                    credentials={credentials}
                    errors={errors}
                    label="Secret to inject (optional)"
                    hint="Stored encrypted as a new credential and handed to the command in the environment variable below."
                    className="sm:col-span-2"
                />
            ) : (
                <Field label="Inject credential (optional)" error={errors.credentialId}>
                    {(id) => (
                        <CredentialSelect
                            id={id}
                            value={values.credentialId}
                            onChange={(credentialId) => set("credentialId", credentialId)}
                            credentials={credentials}
                            noneLabel="No credential"
                        />
                    )}
                </Field>
            )}

            <Field
                label="As environment variable"
                hint="The bridge downloads the secret at start and passes it to the command."
                error={errors.secretEnv}
            >
                {(id) => (
                    <Input
                        id={id}
                        value={values.secretEnv}
                        onChange={(event) => set("secretEnv", event.target.value)}
                        placeholder="NOTES_API_KEY"
                        className="font-mono"
                    />
                )}
            </Field>

            <Field label="Working directory (optional)" error={errors.cwd} className="sm:col-span-2">
                {(id) => (
                    <Input
                        id={id}
                        value={values.cwd}
                        onChange={(event) => set("cwd", event.target.value)}
                        placeholder="/Users/me/projects/notes"
                        className="font-mono"
                    />
                )}
            </Field>

            <label
                htmlFor={localOnlyId}
                className="flex cursor-pointer items-start gap-2.5 rounded-lg border bg-muted/50 px-3.5 py-3 sm:col-span-2"
            >
                <Checkbox
                    id={localOnlyId}
                    checked={values.localOnly}
                    onCheckedChange={(checked) => set("localOnly", checked === true)}
                    className="mt-0.5 bg-background"
                />
                <span>
                    <span className="block text-sm font-medium">Local only: keep tools and calls on the machine</span>
                    <span className="mt-0.5 block text-xs text-muted-foreground">
                        The bridge passes this server's tools straight to the agent and sends nothing about them here: no tool definitions,
                        no call arguments, no results. Per-tool toggles and the activity log are not available for it. It still only runs
                        where you add it, and its enable switch still applies.
                    </span>
                </span>
            </label>
        </>
    );
}
