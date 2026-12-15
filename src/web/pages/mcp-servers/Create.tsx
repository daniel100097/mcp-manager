import { useMutation, useQuery } from "@tanstack/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import { ArrowLeft, ChevronRight } from "lucide-react";
import { type FormEvent, type ReactNode, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { Field } from "@/components/app/field";
import { LocalServerFields, localServerValues } from "@/components/app/local-server-fields";
import { NO_SECRET, SecretPicker, secretInput } from "@/components/app/secret-picker";
import { SectionCard } from "@/components/app/section-card";
import { SegmentedControl } from "@/components/app/segmented-control";
import { Notice } from "@/components/app/tone";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { useActionHandlers } from "@/lib/actions";
import { fieldErrors, useTRPC } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import type { AppRouter } from "../../../server/router";

type CreateForm = inferRouterOutputs<AppRouter>["mcpServers"]["createForm"];
/** The settings of a server another user shares as a template, without any of its secrets. */
type ServerTemplate = NonNullable<CreateForm["template"]>;
type AuthMode = ServerTemplate["authMode"];
type NewToolsMode = ServerTemplate["defaultNewToolsMode"];

type Transport = "remote" | "local";

const ADVANCED_FIELDS = ["slug", "toolPrefix", "defaultNewToolsMode", "timeoutMs", "extraHeadersJson"];

/** The naming and limits every kind of server has, all under "Advanced options". */
interface NamingValues {
    slug: string;
    toolPrefix: string;
    defaultNewToolsMode: NewToolsMode;
    timeoutMs: string;
}

function namingValues(template: ServerTemplate | null): NamingValues {
    return {
        slug: template?.slug ?? "",
        toolPrefix: template?.toolPrefix ?? "",
        defaultNewToolsMode: template?.defaultNewToolsMode ?? "enable_all",
        timeoutMs: String(template?.timeoutMs ?? 30_000),
    };
}

/** A blank timeout falls back to the server's default. */
const timeoutInput = (text: string) => (text.trim() === "" ? undefined : Number(text));

/** Options most servers never need. Opens by itself when one of its fields failed validation. */
function AdvancedOptions({
    errors,
    initiallyOpen = false,
    children,
}: {
    errors: Record<string, string>;
    initiallyOpen?: boolean;
    children: ReactNode;
}) {
    const [open, setOpen] = useState(initiallyOpen);
    const hasError = ADVANCED_FIELDS.some((field) => errors[field]);
    const shown = open || hasError;

    return (
        <Collapsible open={shown} onOpenChange={setOpen} className="rounded-lg border bg-muted/40 sm:col-span-2">
            <CollapsibleTrigger className="flex w-full cursor-pointer flex-wrap items-center gap-1.5 rounded-lg px-3.5 py-2.5 text-left text-sm font-medium outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50">
                <ChevronRight className={cn("size-4 text-muted-foreground transition-transform", shown && "rotate-90")} />
                Advanced options
                <span className="font-normal text-muted-foreground">slug, tool name prefix, timeout</span>
            </CollapsibleTrigger>
            <CollapsibleContent className="grid gap-4 px-3.5 pb-3.5 sm:grid-cols-2">{children}</CollapsibleContent>
        </Collapsible>
    );
}

function NamingFields({
    values,
    onChange,
    errors,
}: {
    values: NamingValues;
    onChange: (values: NamingValues) => void;
    errors: Record<string, string>;
}) {
    return (
        <>
            <Field
                label="Slug"
                hint="Identifies the server, and goes in front of a tool's name only when two of your servers have a tool of the same name. Leave blank to derive it from the name."
                error={errors.slug}
            >
                {(id) => (
                    <Input
                        id={id}
                        value={values.slug}
                        onChange={(event) => onChange({ ...values, slug: event.target.value })}
                        placeholder="youtrack"
                        className="bg-background font-mono"
                    />
                )}
            </Field>

            <Field
                label="Tool name prefix"
                hint="With a prefix, this server's tools are named prefix__tool. Without one they keep their own names."
                error={errors.toolPrefix}
            >
                {(id) => (
                    <Input
                        id={id}
                        value={values.toolPrefix}
                        onChange={(event) => onChange({ ...values, toolPrefix: event.target.value })}
                        placeholder="none"
                        className="bg-background font-mono"
                    />
                )}
            </Field>

            <Field label="Newly found tools" error={errors.defaultNewToolsMode}>
                {(id) => (
                    <Select
                        value={values.defaultNewToolsMode}
                        onValueChange={(next) => onChange({ ...values, defaultNewToolsMode: next as NewToolsMode })}
                    >
                        <SelectTrigger id={id} className="w-full min-w-0 bg-background">
                            <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                            <SelectItem value="enable_all">Switch all on</SelectItem>
                            <SelectItem value="read_only_hint_only">Switch on only tools marked read-only</SelectItem>
                            <SelectItem value="disable_all">Leave off until reviewed</SelectItem>
                        </SelectContent>
                    </Select>
                )}
            </Field>

            <Field label="Call timeout (ms)" error={errors.timeoutMs}>
                {(id) => (
                    <Input
                        id={id}
                        type="number"
                        min={1000}
                        max={60000}
                        value={values.timeoutMs}
                        onChange={(event) => onChange({ ...values, timeoutMs: event.target.value })}
                        className="bg-background"
                    />
                )}
            </Field>
        </>
    );
}

function FormActions({ pending, label }: { pending: boolean; label: string }) {
    return (
        <div className="flex items-center gap-2 sm:col-span-2">
            <Button type="submit" disabled={pending}>
                {pending ? "Saving…" : label}
            </Button>
            <Button asChild variant="ghost">
                <Link to="/mcp-servers">Cancel</Link>
            </Button>
        </div>
    );
}

/** Opens the new server's page once it is added. */
function useOpenCreatedServer() {
    const navigate = useNavigate();
    return useActionHandlers<{ id: number }>({ onSuccess: ({ id }) => navigate(`/mcp-servers/${id}`) });
}

function LocalServerForm({ credentials, template }: CreateForm) {
    const trpc = useTRPC();
    const [name, setName] = useState(template?.name ?? "");
    const [launch, setLaunch] = useState(() => localServerValues(template?.localConfig));
    const [naming, setNaming] = useState(() => namingValues(template));

    const create = useMutation(trpc.mcpServers.createLocal.mutationOptions({ ...useOpenCreatedServer() }));
    const errors = fieldErrors(create.error);

    const submit = (event: FormEvent) => {
        event.preventDefault();
        create.mutate({
            name,
            slug: naming.slug,
            toolPrefix: naming.toolPrefix,
            command: launch.command,
            argsText: launch.argsText,
            envText: launch.envText,
            cwd: launch.cwd,
            ...secretInput(launch.secret),
            secretEnv: launch.secretEnv,
            localOnly: launch.localOnly,
            defaultNewToolsMode: naming.defaultNewToolsMode,
            timeoutMs: timeoutInput(naming.timeoutMs),
        });
    };

    return (
        <form onSubmit={submit} className="grid gap-4 px-5 sm:grid-cols-2">
            <Field label="Display name" error={errors.name} required className="sm:col-span-2">
                {(id) => (
                    <Input id={id} value={name} onChange={(event) => setName(event.target.value)} placeholder="Local Notes" required />
                )}
            </Field>

            <LocalServerFields values={launch} onChange={setLaunch} credentials={credentials} errors={errors} allowNewSecret />

            <AdvancedOptions errors={errors} initiallyOpen={Boolean(template?.toolPrefix)}>
                <NamingFields values={naming} onChange={setNaming} errors={errors} />
            </AdvancedOptions>

            <FormActions pending={create.isPending} label="Add local MCP server" />
        </form>
    );
}

const SECRET_LABELS: Partial<Record<AuthMode, string>> = {
    bearer_token: "Bearer token",
    custom_header: "Header value",
    query_param: "Query parameter value",
};

function RemoteServerForm({ credentials, template }: CreateForm) {
    const trpc = useTRPC();
    const templateHeaders = template && Object.keys(template.extraHeaders).length > 0 ? JSON.stringify(template.extraHeaders, null, 2) : "";

    const [values, setValues] = useState({
        name: template?.name ?? "",
        endpointUrl: template?.endpointUrl ?? "",
        authMode: template?.authMode ?? ("none" as AuthMode),
        headerName: template?.headerName ?? "",
        scheme: template?.scheme ?? "",
        queryParam: template?.queryParam ?? "",
        oauthClientId: "",
        oauthClientSecret: "",
        extraHeadersJson: templateHeaders,
    });
    const [secret, setSecret] = useState(NO_SECRET);
    const [naming, setNaming] = useState(() => namingValues(template));
    const set = (field: keyof typeof values) => (event: { target: { value: string } }) =>
        setValues((current) => ({ ...current, [field]: event.target.value }));

    const create = useMutation(trpc.mcpServers.createRemote.mutationOptions({ ...useOpenCreatedServer() }));
    const errors = fieldErrors(create.error);

    const { authMode } = values;
    const secretLabel = SECRET_LABELS[authMode];

    const submit = (event: FormEvent) => {
        event.preventDefault();
        // Only what the chosen authentication shows is sent, so nothing typed for another mode lingers.
        create.mutate({
            name: values.name,
            slug: naming.slug,
            toolPrefix: naming.toolPrefix,
            endpointUrl: values.endpointUrl,
            authMode,
            ...(secretLabel ? secretInput(secret) : {}),
            ...(authMode === "custom_header" ? { headerName: values.headerName, scheme: values.scheme } : {}),
            ...(authMode === "query_param" ? { queryParam: values.queryParam } : {}),
            ...(authMode === "oauth2" ? { oauthClientId: values.oauthClientId, oauthClientSecret: values.oauthClientSecret } : {}),
            extraHeadersJson: values.extraHeadersJson,
            defaultNewToolsMode: naming.defaultNewToolsMode,
            timeoutMs: timeoutInput(naming.timeoutMs),
        });
    };

    return (
        <form onSubmit={submit} className="grid gap-4 px-5 sm:grid-cols-2">
            <Field label="Display name" error={errors.name} required>
                {(id) => <Input id={id} value={values.name} onChange={set("name")} placeholder="YouTrack" required />}
            </Field>

            <Field label="Endpoint URL" error={errors.endpointUrl} required>
                {(id) => (
                    <Input
                        id={id}
                        type="url"
                        value={values.endpointUrl}
                        onChange={set("endpointUrl")}
                        placeholder="https://mcp.example.com/mcp"
                        className="font-mono"
                        required
                    />
                )}
            </Field>

            <Field label="Authentication" error={errors.authMode} className="sm:col-span-2">
                {(id) => (
                    <Select value={authMode} onValueChange={(next) => setValues((current) => ({ ...current, authMode: next as AuthMode }))}>
                        <SelectTrigger id={id} className="w-full min-w-0">
                            <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                            <SelectItem value="none">None (public endpoint)</SelectItem>
                            <SelectItem value="bearer_token">Bearer token</SelectItem>
                            <SelectItem value="custom_header">Custom HTTP header</SelectItem>
                            <SelectItem value="query_param">Query parameter</SelectItem>
                            <SelectItem value="oauth2">OAuth 2.1 (sign in after adding)</SelectItem>
                        </SelectContent>
                    </Select>
                )}
            </Field>

            {authMode === "custom_header" && (
                <>
                    <Field label="Header name" error={errors.headerName} required>
                        {(id) => <Input id={id} value={values.headerName} onChange={set("headerName")} placeholder="X-API-Key" required />}
                    </Field>
                    <Field label="Scheme prefix (optional)" error={errors.scheme}>
                        {(id) => (
                            <Input id={id} value={values.scheme} onChange={set("scheme")} placeholder="Bearer or Token (blank for raw)" />
                        )}
                    </Field>
                </>
            )}

            {authMode === "query_param" && (
                <Field label="Query parameter name" error={errors.queryParam} required className="sm:col-span-2">
                    {(id) => <Input id={id} value={values.queryParam} onChange={set("queryParam")} placeholder="api_key" required />}
                </Field>
            )}

            {secretLabel && (
                <SecretPicker
                    value={secret}
                    onChange={setSecret}
                    credentials={credentials}
                    errors={errors}
                    label={secretLabel}
                    required
                    className="sm:col-span-2"
                />
            )}

            {authMode === "oauth2" && (
                <>
                    <Notice tone="blue" className="text-xs sm:col-span-2">
                        After adding the server, sign in to the provider from its page. Leave the client ID and secret blank unless you
                        registered an OAuth app for this server yourself.
                    </Notice>
                    <Field label="Client ID (optional)" error={errors.oauthClientId}>
                        {(id) => (
                            <Input
                                id={id}
                                value={values.oauthClientId}
                                onChange={set("oauthClientId")}
                                placeholder="Registered automatically"
                            />
                        )}
                    </Field>
                    <Field label="Client secret (optional)" error={errors.oauthClientSecret}>
                        {(id) => (
                            <Input
                                id={id}
                                type="password"
                                autoComplete="off"
                                value={values.oauthClientSecret}
                                onChange={set("oauthClientSecret")}
                            />
                        )}
                    </Field>
                </>
            )}

            <AdvancedOptions errors={errors} initiallyOpen={Boolean(templateHeaders) || Boolean(template?.toolPrefix)}>
                <NamingFields values={naming} onChange={setNaming} errors={errors} />
                <Field
                    label="Extra static headers (JSON)"
                    hint="Sent with every call. Stored as plain text, so keep secrets in the credential."
                    error={errors.extraHeadersJson}
                    className="sm:col-span-2"
                >
                    {(id) => (
                        <Textarea
                            id={id}
                            rows={3}
                            value={values.extraHeadersJson}
                            onChange={set("extraHeadersJson")}
                            placeholder='{"X-Workspace-Id": "acme"}'
                            className="bg-background font-mono text-xs md:text-xs"
                            spellCheck={false}
                        />
                    )}
                </Field>
            </AdvancedOptions>

            <FormActions pending={create.isPending} label="Add MCP server" />
        </form>
    );
}

/** What someone setting a server up from a template still has to fill in themselves. */
function templateTodo(template: ServerTemplate): string {
    const isLocal = template.transportMode === "local_stdio";
    const blanks = Object.keys(isLocal ? (template.localConfig?.env ?? {}) : template.extraHeaders);
    const todo = [
        template.needsSecret ? "add your own secret" : null,
        blanks.length > 0
            ? `fill in the ${isLocal ? "environment" : "extra header"} ${blanks.length === 1 ? "value" : "values"} (${blanks.join(", ")})`
            : null,
        template.authMode === "oauth2" ? "sign in to the provider after adding it" : null,
    ].filter(Boolean);

    return todo.length > 0 ? ` To finish, ${todo.join(" and ")}.` : " Nothing else is needed.";
}

function CreateServer({ credentials, template }: CreateForm) {
    const [transport, setTransport] = useState<Transport>(template?.transportMode === "local_stdio" ? "local" : "remote");

    return (
        <>
            <header className="flex flex-col gap-2">
                <Link
                    to="/mcp-servers"
                    className="inline-flex w-fit items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
                >
                    <ArrowLeft className="size-3.5" />
                    Back to MCP Servers
                </Link>
                <h1 className="text-2xl font-semibold tracking-tight">Add MCP server</h1>
                {template ? (
                    <Notice tone="blue">
                        From the template <span className="font-medium">{template.name}</span>, shared by{" "}
                        {template.ownerName ?? "another user"}. Its settings are filled in below.
                        {templateTodo(template)}
                    </Notice>
                ) : (
                    <div className="mt-1">
                        <SegmentedControl<Transport>
                            ariaLabel="Where the server runs"
                            value={transport}
                            onChange={setTransport}
                            options={[
                                { value: "remote", label: "Remote (HTTP)" },
                                { value: "local", label: "Local (stdio via bridge)" },
                            ]}
                        />
                    </div>
                )}
                <p className="text-sm text-muted-foreground">
                    {transport === "remote"
                        ? "A server reached over Streamable HTTP. Calls go through mcp-manager, which adds the credentials."
                        : "A stdio server that only exists on your machine. The bridge starts its command there, under the same tool switches and activity log as remote servers."}{" "}
                    Once added, put it on a machine or project so agents there get its tools.
                </p>
            </header>

            {transport === "local" ? (
                <SectionCard title="Local server">
                    <LocalServerForm credentials={credentials} template={template} />
                </SectionCard>
            ) : (
                <SectionCard title="Remote server">
                    <RemoteServerForm credentials={credentials} template={template} />
                </SectionCard>
            )}
        </>
    );
}

export function McpServersCreate() {
    const trpc = useTRPC();
    const [searchParams] = useSearchParams();
    const templateId = Number(searchParams.get("template"));
    const form = useQuery(
        trpc.mcpServers.createForm.queryOptions({ templateId: Number.isInteger(templateId) && templateId > 0 ? templateId : null }),
    );

    // The forms take their first values from the template, so they wait for it.
    if (!form.data) return <Skeleton className="h-96 rounded-xl" />;
    return <CreateServer credentials={form.data.credentials} template={form.data.template} />;
}
