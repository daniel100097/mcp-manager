import { useMutation } from "@tanstack/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import { type FormEvent, useState } from "react";
import { Field } from "@/components/app/field";
import { LocalServerFields, localServerValues } from "@/components/app/local-server-fields";
import { type CredentialOption, CredentialSelect } from "@/components/app/secret-picker";
import { SectionCard } from "@/components/app/section-card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useActionHandlers } from "@/lib/actions";
import { fieldErrors, useTRPC } from "@/lib/trpc";
import type { AppRouter } from "../../../server/router";

type Server = inferRouterOutputs<AppRouter>["mcpServers"]["get"]["server"];
type AuthMode = Server["authMode"];
type NewToolsMode = Server["defaultNewToolsMode"];

interface SettingsProps {
    server: Server;
    credentials: CredentialOption[];
    onSaved: () => void;
}

/** A blank timeout keeps the stored one. */
const timeoutInput = (text: string) => (text.trim() === "" ? undefined : Number(text));

function TimeoutField({ value, onChange, error }: { value: string; onChange: (value: string) => void; error?: string }) {
    return (
        <Field label="Timeout (ms)" error={error}>
            {(id) => (
                <Input id={id} type="number" min={1000} max={60000} value={value} onChange={(event) => onChange(event.target.value)} />
            )}
        </Field>
    );
}

function NewToolsModeField({ value, onChange, error }: { value: NewToolsMode; onChange: (value: NewToolsMode) => void; error?: string }) {
    return (
        <Field label="Newly synced tools default" error={error}>
            {(id) => (
                <Select value={value} onValueChange={(next) => onChange(next as NewToolsMode)}>
                    <SelectTrigger id={id} className="w-full min-w-0">
                        <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                        <SelectItem value="enable_all">Enable all</SelectItem>
                        <SelectItem value="read_only_hint_only">Read-only hinted only</SelectItem>
                        <SelectItem value="disable_all">Disable all</SelectItem>
                    </SelectContent>
                </Select>
            )}
        </Field>
    );
}

function SaveButton({ pending }: { pending: boolean }) {
    return (
        <div className="sm:col-span-2">
            <Button type="submit" disabled={pending}>
                {pending ? "Saving…" : "Save changes"}
            </Button>
        </div>
    );
}

/** How the bridge launches a local server, and what it hands to it. */
export function LocalServerSettings({ server, credentials, onSaved }: SettingsProps) {
    const trpc = useTRPC();
    const [name, setName] = useState(server.name);
    const [timeoutMs, setTimeoutMs] = useState(String(server.timeoutMs));
    const [launch, setLaunch] = useState(() => localServerValues(server.localConfig, server.credentialId));
    const [defaultNewToolsMode, setDefaultNewToolsMode] = useState(server.defaultNewToolsMode);

    const update = useMutation(trpc.mcpServers.updateLocal.mutationOptions({ ...useActionHandlers({ onSuccess: onSaved }) }));
    const errors = fieldErrors(update.error);

    const submit = (event: FormEvent) => {
        event.preventDefault();
        update.mutate({
            id: server.id,
            name,
            command: launch.command,
            argsText: launch.argsText,
            envText: launch.envText,
            cwd: launch.cwd,
            credentialId: launch.credentialId,
            secretEnv: launch.secretEnv,
            localOnly: launch.localOnly,
            defaultNewToolsMode,
            timeoutMs: timeoutInput(timeoutMs),
        });
    };

    return (
        <SectionCard title="Local server settings" description="Changes apply the next time an agent lists tools through the bridge.">
            <form onSubmit={submit} className="grid gap-4 px-5 sm:grid-cols-2">
                <Field label="Display name" error={errors.name} required>
                    {(id) => <Input id={id} value={name} onChange={(event) => setName(event.target.value)} required />}
                </Field>
                <TimeoutField value={timeoutMs} onChange={setTimeoutMs} error={errors.timeoutMs} />

                <LocalServerFields values={launch} onChange={setLaunch} credentials={credentials} errors={errors} />

                <NewToolsModeField value={defaultNewToolsMode} onChange={setDefaultNewToolsMode} error={errors.defaultNewToolsMode} />
                <SaveButton pending={update.isPending} />
            </form>
        </SectionCard>
    );
}

/** Where a remote server is reached and how calls to it are authenticated. */
export function RemoteServerSettings({ server, credentials, onSaved }: SettingsProps) {
    const trpc = useTRPC();
    const auth = server.authInjectionConfig;
    const storedHeaders = auth.extraHeaders && Object.keys(auth.extraHeaders).length > 0 ? JSON.stringify(auth.extraHeaders) : "";

    const [values, setValues] = useState({
        name: server.name,
        timeoutMs: String(server.timeoutMs),
        endpointUrl: server.endpointUrl,
        headerName: auth.headerName ?? "",
        scheme: auth.scheme ?? "",
        queryParam: auth.queryParam ?? "",
        oauthClientId: server.oauthConfig?.clientId ?? "",
        oauthClientSecret: "",
        extraHeadersJson: storedHeaders,
    });
    const [authMode, setAuthMode] = useState<AuthMode>(server.authMode);
    const [defaultNewToolsMode, setDefaultNewToolsMode] = useState(server.defaultNewToolsMode);
    const [credentialId, setCredentialId] = useState(server.credentialId);
    const set = (field: keyof typeof values) => (event: { target: { value: string } }) =>
        setValues((current) => ({ ...current, [field]: event.target.value }));

    const update = useMutation(trpc.mcpServers.updateRemote.mutationOptions({ ...useActionHandlers({ onSuccess: onSaved }) }));
    const errors = fieldErrors(update.error);

    const needsStaticCredential = authMode === "bearer_token" || authMode === "custom_header" || authMode === "query_param";
    // The server's own OAuth credential is not one of the static secrets to pick from.
    const pickedCredentialId = credentials.some((credential) => credential.id === credentialId) ? credentialId : null;

    const submit = (event: FormEvent) => {
        event.preventDefault();
        // Fields of other authentication modes are left out, which keeps what is stored for them.
        update.mutate({
            id: server.id,
            name: values.name,
            timeoutMs: timeoutInput(values.timeoutMs),
            endpointUrl: values.endpointUrl,
            authMode,
            defaultNewToolsMode,
            ...(needsStaticCredential ? { credentialId: pickedCredentialId } : {}),
            ...(authMode === "custom_header" ? { headerName: values.headerName, scheme: values.scheme } : {}),
            ...(authMode === "query_param" ? { queryParam: values.queryParam } : {}),
            ...(authMode === "oauth2" ? { oauthClientId: values.oauthClientId, oauthClientSecret: values.oauthClientSecret } : {}),
            extraHeadersJson: values.extraHeadersJson,
        });
    };

    return (
        <SectionCard title="Server settings">
            <form onSubmit={submit} className="grid gap-4 px-5 sm:grid-cols-2">
                <Field label="Display name" error={errors.name} required>
                    {(id) => <Input id={id} value={values.name} onChange={set("name")} required />}
                </Field>
                <TimeoutField
                    value={values.timeoutMs}
                    onChange={(timeoutMs) => setValues((current) => ({ ...current, timeoutMs }))}
                    error={errors.timeoutMs}
                />

                <Field label="Endpoint URL" error={errors.endpointUrl} required className="sm:col-span-2">
                    {(id) => (
                        <Input id={id} type="url" value={values.endpointUrl} onChange={set("endpointUrl")} className="font-mono" required />
                    )}
                </Field>

                <Field label="Authentication mode" error={errors.authMode}>
                    {(id) => (
                        <Select value={authMode} onValueChange={(next) => setAuthMode(next as AuthMode)}>
                            <SelectTrigger id={id} className="w-full min-w-0">
                                <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                                <SelectItem value="none">No authentication</SelectItem>
                                <SelectItem value="bearer_token">Bearer token</SelectItem>
                                <SelectItem value="custom_header">Custom HTTP header</SelectItem>
                                <SelectItem value="query_param">Query parameter</SelectItem>
                                <SelectItem value="oauth2">OAuth 2.1</SelectItem>
                            </SelectContent>
                        </Select>
                    )}
                </Field>
                <NewToolsModeField value={defaultNewToolsMode} onChange={setDefaultNewToolsMode} error={errors.defaultNewToolsMode} />

                {needsStaticCredential && (
                    <Field label="Static secret credential" error={errors.credentialId} required className="sm:col-span-2">
                        {(id) => (
                            <CredentialSelect
                                id={id}
                                value={pickedCredentialId}
                                onChange={setCredentialId}
                                credentials={credentials}
                                required
                            />
                        )}
                    </Field>
                )}

                {authMode === "custom_header" && (
                    <>
                        <Field label="Header name" error={errors.headerName} required>
                            {(id) => <Input id={id} value={values.headerName} onChange={set("headerName")} required />}
                        </Field>
                        <Field label="Scheme prefix (optional)" error={errors.scheme}>
                            {(id) => <Input id={id} value={values.scheme} onChange={set("scheme")} />}
                        </Field>
                    </>
                )}

                {authMode === "query_param" && (
                    <Field label="Query parameter name" error={errors.queryParam} required className="sm:col-span-2">
                        {(id) => <Input id={id} value={values.queryParam} onChange={set("queryParam")} required />}
                    </Field>
                )}

                {authMode === "oauth2" && (
                    <>
                        <Field label="Pre-registered Client ID (optional)" error={errors.oauthClientId}>
                            {(id) => (
                                <Input
                                    id={id}
                                    value={values.oauthClientId}
                                    onChange={set("oauthClientId")}
                                    placeholder="Leave blank for CIMD / DCR"
                                />
                            )}
                        </Field>
                        <Field label="Pre-registered Client Secret (optional)" error={errors.oauthClientSecret}>
                            {(id) => (
                                <Input
                                    id={id}
                                    type="password"
                                    autoComplete="off"
                                    value={values.oauthClientSecret}
                                    onChange={set("oauthClientSecret")}
                                    placeholder="Leave blank to keep existing"
                                />
                            )}
                        </Field>
                    </>
                )}

                <Field label="Extra static headers JSON (optional)" error={errors.extraHeadersJson} className="sm:col-span-2">
                    {(id) => (
                        <Textarea
                            id={id}
                            rows={2}
                            value={values.extraHeadersJson}
                            onChange={set("extraHeadersJson")}
                            placeholder='{"X-Workspace-Id": "acme"}'
                            className="font-mono text-xs md:text-xs"
                            spellCheck={false}
                        />
                    )}
                </Field>

                <SaveButton pending={update.isPending} />
            </form>
        </SectionCard>
    );
}
