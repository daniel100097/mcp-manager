import type { Credential, LocalServerConfig } from '../types';
import { Field, Input, Select, Textarea } from './ui';

export function isLocalServer(server: { transport_mode?: string }): boolean {
    return server.transport_mode === 'local_stdio';
}

export function formatLocalCommand(config: LocalServerConfig | null | undefined): string {
    if (!config) return 'No command configured';
    return [config.command, ...config.args].join(' ');
}

export function LocalServerFields({
    config,
    credentialId,
    credentials,
    errors,
}: {
    config?: LocalServerConfig | null;
    credentialId?: number | null;
    credentials: Credential[];
    errors: Record<string, string>;
}) {
    const env = Object.entries(config?.env ?? {})
        .map(([name, value]) => `${name}=${value}`)
        .join('\n');

    return (
        <>
            <Field
                label="Command"
                hint="Executable on the developer machine, resolved through its PATH."
                error={errors.command}
                required
                className="sm:col-span-2"
            >
                <Input
                    name="command"
                    defaultValue={config?.command ?? ''}
                    placeholder="npx"
                    className="font-mono"
                    required
                />
            </Field>

            <Field label="Arguments" hint="One argument per line." error={errors.args_text}>
                <Textarea
                    name="args_text"
                    rows={4}
                    defaultValue={config?.args.join('\n') ?? ''}
                    placeholder={'-y\n@acme/notes-mcp'}
                    className="font-mono text-xs"
                />
            </Field>

            <Field
                label="Environment variables"
                hint="NAME=value, one per line. Stored as plain text; inject secrets from a credential instead."
                error={errors.env_text}
            >
                <Textarea
                    name="env_text"
                    rows={4}
                    defaultValue={env}
                    placeholder={'NOTES_DIR=/Users/me/notes'}
                    className="font-mono text-xs"
                />
            </Field>

            <Field label="Inject credential (optional)" error={errors.credential_id}>
                <Select name="credential_id" defaultValue={credentialId ?? ''}>
                    <option value="">No credential</option>
                    {credentials.map((credential) => (
                        <option key={credential.id} value={credential.id}>
                            {credential.name}
                        </option>
                    ))}
                </Select>
            </Field>

            <Field
                label="As environment variable"
                hint="The bridge downloads the secret at start and passes it to the command."
                error={errors.secret_env}
            >
                <Input
                    name="secret_env"
                    defaultValue={config?.secret_env ?? ''}
                    placeholder="NOTES_API_KEY"
                    className="font-mono"
                />
            </Field>

            <Field label="Working directory (optional)" error={errors.cwd} className="sm:col-span-2">
                <Input
                    name="cwd"
                    defaultValue={config?.cwd ?? ''}
                    placeholder="/Users/me/projects/notes"
                    className="font-mono"
                />
            </Field>
        </>
    );
}
