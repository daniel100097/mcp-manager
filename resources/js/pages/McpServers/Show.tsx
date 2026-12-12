import { Form, Head, router } from '@inertiajs/react';
import { ExternalLink, Play, RefreshCw, Search, Settings2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import {
    LocalServerFields,
    formatLocalCommand,
    isLocalOnlyServer,
    isLocalServer,
} from '../../components/LocalServerFields';
import ToolTesterDrawer, { type TestableTool } from '../../components/ToolTesterDrawer';
import {
    Badge,
    Button,
    Card,
    ConfirmDialog,
    DangerZone,
    Field,
    Input,
    PageHeader,
    Select,
    Textarea,
    ToggleSwitch,
    formatRelativeTime,
} from '../../components/ui';
import AppLayout from '../../layouts/AppLayout';
import type { Credential, McpServer, McpTool, SharedSource } from '../../types';

interface AttachedCredentialSummary {
    id: number;
    name: string;
    kind: string;
    oauth_status: string | null;
    oauth_expires_at: string | null;
    last_refreshed_at: string | null;
}

interface Props {
    server: McpServer;
    tools: McpTool[];
    credentials: Credential[];
    attached_credential: AttachedCredentialSummary | null;
    app_has_public_https: boolean;
    has_oauth_client_secret?: boolean;
    shared_from: SharedSource | null;
    linked_user_count: number;
}

function formatSyncStatus(status: string): { label: string; tone: 'green' | 'red' | 'amber' } {
    switch (status) {
        case 'ok':
            return { label: 'Synced', tone: 'green' };
        case 'auth_required':
            return { label: 'Auth required', tone: 'amber' };
        case 'error':
            return { label: 'Sync error', tone: 'red' };
        default:
            return { label: 'Pending sync', tone: 'amber' };
    }
}

function formatAuthMode(mode: string): string {
    switch (mode) {
        case 'none':
            return 'No authentication';
        case 'bearer_token':
            return 'Bearer token';
        case 'custom_header':
            return 'Custom HTTP header';
        case 'query_param':
            return 'Query parameter';
        case 'oauth2':
            return 'OAuth 2.1';
        default:
            return mode.replace('_', ' ');
    }
}

export default function McpServersShow({
    server,
    tools,
    credentials,
    attached_credential,
    shared_from,
    linked_user_count,
}: Props) {
    const [showConfig, setShowConfig] = useState(false);
    const [authMode, setAuthMode] = useState(server.auth_mode);
    const [toolSearch, setToolSearch] = useState('');
    const [testingTool, setTestingTool] = useState<TestableTool | null>(null);
    const [confirmDelete, setConfirmDelete] = useState(false);

    const toggleServer = (next: boolean) => {
        router.patch(`/mcp-servers/${server.id}`, { is_enabled: next }, { preserveScroll: true });
    };

    const toggleTool = (tool: McpTool, next: boolean) => {
        router.patch(`/mcp-tools/${tool.id}`, { is_enabled: next }, { preserveScroll: true });
    };

    const syncNow = () => {
        router.post(`/mcp-servers/${server.id}/sync`, {}, { preserveScroll: true });
    };

    const toggleSharing = (next: boolean) => {
        if (next) {
            router.post(`/mcp-servers/${server.id}/share`, {}, { preserveScroll: true });
        } else {
            router.delete(`/mcp-servers/${server.id}/share`, { preserveScroll: true });
        }
    };

    const isLocal = isLocalServer(server);
    const isLocalOnly = isLocalOnlyServer(server);
    const isLinked = shared_from !== null;
    const sharedByLabel = `Shared by ${shared_from?.owner_name ?? 'another user'}`;
    const activeTools = tools.filter((t) => !t.is_removed_upstream);
    const removedTools = tools.filter((t) => t.is_removed_upstream);
    const needsStaticCredential = ['bearer_token', 'custom_header', 'query_param'].includes(authMode);
    const syncInfo = formatSyncStatus(server.sync_status);

    const filteredTools = useMemo(() => {
        const q = toolSearch.trim().toLowerCase();
        if (!q) return tools;
        return tools.filter(
            (t) =>
                t.exposed_name.toLowerCase().includes(q) ||
                t.upstream_name.toLowerCase().includes(q) ||
                (t.description?.toLowerCase().includes(q) ?? false),
        );
    }, [tools, toolSearch]);

    return (
        <AppLayout>
            <Head title={server.name} />

            <PageHeader
                backHref="/mcp-servers"
                backLabel="MCP Servers"
                title={server.name}
                subtitle={
                    isLocal
                        ? formatLocalCommand(server.local_config)
                        : isLinked
                          ? (shared_from?.endpoint_host ?? undefined)
                          : server.endpoint_url
                }
                badges={
                    <>
                        {isLocal && <Badge tone="blue">{isLocalOnly ? 'Local only' : 'Local'}</Badge>}
                        {isLinked && <Badge tone="blue">{sharedByLabel}</Badge>}
                        {server.is_shared && <Badge tone="blue">Shared with all users</Badge>}
                        {!server.is_enabled && <Badge tone="red">Disabled</Badge>}
                        {!isLocalOnly && <Badge tone={syncInfo.tone}>{syncInfo.label}</Badge>}
                        {server.detected_protocol_version && (
                            <Badge tone="neutral">MCP {server.detected_protocol_version}</Badge>
                        )}
                    </>
                }
                actions={
                    <>
                        {server.auth_mode === 'oauth2' && (
                            <Button
                                variant="primary"
                                onClick={() => router.post(`/mcp-servers/${server.id}/oauth/redirect`)}
                            >
                                <ExternalLink className="size-3.5" />
                                {attached_credential?.oauth_status === 'connected'
                                    ? 'Reconnect OAuth'
                                    : 'Connect OAuth'}
                            </Button>
                        )}
                        {!isLocal && (
                            <Button onClick={syncNow}>
                                <RefreshCw className="size-3.5" />
                                {isLinked ? 'Refresh tools' : 'Sync tools'}
                            </Button>
                        )}
                        {!isLinked && (
                            <Button onClick={() => setShowConfig((v) => !v)}>
                                <Settings2 className="size-3.5" />
                                {showConfig ? 'Hide settings' : 'Settings'}
                            </Button>
                        )}
                        <div className="flex items-center gap-2 rounded-[10px] bg-white px-3 py-1.5 shadow-[0_0_0_1px_rgb(0_0_0/0.08)]">
                            <span className="text-xs font-medium text-zinc-700">Enabled</span>
                            <ToggleSwitch
                                checked={server.is_enabled}
                                onChange={toggleServer}
                                label={`Enable ${server.name}`}
                            />
                        </div>
                    </>
                }
            />

            {isLinked && !shared_from?.is_available && (
                <div
                    role="alert"
                    className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-[13px] text-amber-950"
                >
                    <span className="font-medium">No longer shared.</span> The owner stopped sharing or disabled this
                    server, so its tools are unavailable until they share it again.
                </div>
            )}

            {server.last_sync_error && !isLinked && (
                <div
                    role="alert"
                    className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-[13px] text-danger"
                >
                    <span className="font-medium">Last sync error:</span> {server.last_sync_error}
                </div>
            )}

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                <div className="rounded-xl bg-white px-5 py-4 shadow-[0_0_0_1px_rgb(0_0_0/0.06),0_1px_2px_rgb(0_0_0/0.04)]">
                    <div className="text-xs text-zinc-500">
                        {isLocal ? 'Runs on' : isLinked ? 'Connection' : 'Authentication'}
                    </div>
                    <div className="mt-1 flex items-center gap-2 text-sm font-medium text-zinc-950">
                        <span>
                            {isLocal
                                ? 'Assigned machines, via bridge'
                                : isLinked
                                  ? sharedByLabel
                                  : formatAuthMode(server.auth_mode)}
                        </span>
                        {attached_credential?.oauth_status && (
                            <Badge tone={attached_credential.oauth_status === 'connected' ? 'green' : 'amber'}>
                                {attached_credential.oauth_status}
                            </Badge>
                        )}
                    </div>
                    {isLinked && (
                        <div className="mt-0.5 text-xs text-zinc-500">
                            Calls use the owner's credentials. You cannot view or change them.
                        </div>
                    )}
                    {attached_credential && (
                        <div className="mt-0.5 text-xs text-zinc-500">
                            {isLocal && server.local_config?.secret_env
                                ? `${attached_credential.name} → ${server.local_config.secret_env}`
                                : attached_credential.name}
                        </div>
                    )}
                </div>

                <div className="rounded-xl bg-white px-5 py-4 shadow-[0_0_0_1px_rgb(0_0_0/0.06),0_1px_2px_rgb(0_0_0/0.04)]">
                    <div className="text-xs text-zinc-500">Discovered tools</div>
                    <div className="mt-1 text-sm font-medium text-zinc-950">
                        {isLocalOnly
                            ? 'Not reported'
                            : `${activeTools.filter((t) => t.is_enabled).length} enabled of ${activeTools.length}`}
                    </div>
                    <div className="mt-0.5 text-xs text-zinc-500">
                        {isLocalOnly
                            ? 'Tools stay on the machine'
                            : removedTools.length > 0
                              ? `${removedTools.length} removed upstream`
                              : 'All synced tools active upstream'}
                    </div>
                </div>

                <div className="rounded-xl bg-white px-5 py-4 shadow-[0_0_0_1px_rgb(0_0_0/0.06),0_1px_2px_rgb(0_0_0/0.04)]">
                    <div className="text-xs text-zinc-500">{isLocalOnly ? 'Activity' : 'Last synced'}</div>
                    <div className="mt-1 text-sm font-medium text-zinc-950">
                        {isLocalOnly ? 'Not recorded' : formatRelativeTime(server.last_synced_at)}
                    </div>
                    <div className="mt-0.5 text-xs text-zinc-500">Timeout: {server.timeout_ms ?? 30000} ms</div>
                </div>
            </div>

            <Card
                title="Tool name prefix"
                description="Optional. With a prefix, this server's tools are named prefix__tool, for example pw__browser_navigate. Without one they keep their own names."
            >
                <Form
                    action={`/mcp-servers/${server.id}/tool-prefix`}
                    method="put"
                    className="flex flex-wrap items-start gap-3 px-5 pb-5"
                >
                    {({ errors, processing }) => (
                        <>
                            <div className="min-w-0 flex-1 sm:max-w-xs">
                                <Input
                                    name="tool_prefix"
                                    aria-label="Tool name prefix"
                                    defaultValue={server.tool_prefix ?? ''}
                                    placeholder="none"
                                    className="font-mono"
                                />
                                {errors.tool_prefix && (
                                    <p role="alert" className="mt-1 text-xs text-danger">
                                        {errors.tool_prefix}
                                    </p>
                                )}
                            </div>
                            <Button type="submit" disabled={processing}>
                                {processing ? 'Saving…' : 'Save prefix'}
                            </Button>
                        </>
                    )}
                </Form>
            </Card>

            {!isLocal && !isLinked && (
                <div className="flex items-center justify-between gap-4 rounded-xl bg-white px-5 py-4 shadow-[0_0_0_1px_rgb(0_0_0/0.06),0_1px_2px_rgb(0_0_0/0.04)]">
                    <div className="min-w-0">
                        <div className="text-sm font-medium text-zinc-950">Share with all users</div>
                        <p className="mt-0.5 text-[13px] text-zinc-500">
                            Other users can add this server and call the tools you have enabled. Their calls use your
                            credentials, which they cannot view; only you can edit or delete the server.
                            {server.is_shared &&
                                ` Added by ${linked_user_count} ${linked_user_count === 1 ? 'user' : 'users'}.`}
                        </p>
                    </div>
                    <ToggleSwitch
                        checked={server.is_shared ?? false}
                        onChange={toggleSharing}
                        label={`Share ${server.name} with all users`}
                    />
                </div>
            )}

            {showConfig && isLocal && (
                <Card
                    title="Local server settings"
                    description="Changes apply the next time an agent lists tools through the bridge."
                >
                    <Form
                        action={`/local-mcp-servers/${server.id}`}
                        method="patch"
                        onSuccess={() => setShowConfig(false)}
                        className="grid gap-4 px-5 pb-5 sm:grid-cols-2"
                    >
                        {({ errors, processing }) => (
                            <>
                                <Field label="Display name" error={errors.name} required>
                                    <Input name="name" defaultValue={server.name} required />
                                </Field>

                                <Field label="Timeout (ms)" error={errors.timeout_ms}>
                                    <Input
                                        name="timeout_ms"
                                        type="number"
                                        min={1000}
                                        max={60000}
                                        defaultValue={server.timeout_ms ?? 30000}
                                    />
                                </Field>

                                <LocalServerFields
                                    config={server.local_config}
                                    credentialId={server.credential_id}
                                    credentials={credentials}
                                    errors={errors}
                                />

                                <Field label="Newly synced tools default" error={errors.default_new_tools_mode}>
                                    <Select
                                        name="default_new_tools_mode"
                                        defaultValue={server.default_new_tools_mode ?? 'enable_all'}
                                    >
                                        <option value="enable_all">Enable all</option>
                                        <option value="read_only_hint_only">Read-only hinted only</option>
                                        <option value="disable_all">Disable all</option>
                                    </Select>
                                </Field>

                                <div className="sm:col-span-2">
                                    <Button type="submit" variant="primary" disabled={processing}>
                                        {processing ? 'Saving…' : 'Save changes'}
                                    </Button>
                                </div>
                            </>
                        )}
                    </Form>
                </Card>
            )}

            {showConfig && !isLocal && !isLinked && (
                <Card title="Server settings">
                    <Form
                        action={`/mcp-servers/${server.id}`}
                        method="patch"
                        onSuccess={() => setShowConfig(false)}
                        className="grid gap-4 px-5 pb-5 sm:grid-cols-2"
                    >
                        {({ errors, processing }) => (
                            <>
                                <Field label="Display name" error={errors.name} required>
                                    <Input name="name" defaultValue={server.name} required />
                                </Field>

                                <Field label="Timeout (ms)" error={errors.timeout_ms}>
                                    <Input
                                        name="timeout_ms"
                                        type="number"
                                        min={1000}
                                        max={60000}
                                        defaultValue={server.timeout_ms ?? 30000}
                                    />
                                </Field>

                                <Field
                                    label="Endpoint URL"
                                    error={errors.endpoint_url}
                                    required
                                    className="sm:col-span-2"
                                >
                                    <Input
                                        name="endpoint_url"
                                        type="url"
                                        defaultValue={server.endpoint_url}
                                        className="font-mono"
                                        required
                                    />
                                </Field>

                                <Field label="Authentication mode" error={errors.auth_mode}>
                                    <Select
                                        name="auth_mode"
                                        value={authMode}
                                        onChange={(e) => setAuthMode(e.target.value)}
                                    >
                                        <option value="none">No authentication</option>
                                        <option value="bearer_token">Bearer token</option>
                                        <option value="custom_header">Custom HTTP header</option>
                                        <option value="query_param">Query parameter</option>
                                        <option value="oauth2">OAuth 2.1</option>
                                    </Select>
                                </Field>

                                <Field label="Newly synced tools default">
                                    <Select
                                        name="default_new_tools_mode"
                                        defaultValue={server.default_new_tools_mode ?? 'enable_all'}
                                    >
                                        <option value="enable_all">Enable all</option>
                                        <option value="read_only_hint_only">Read-only hinted only</option>
                                        <option value="disable_all">Disable all</option>
                                    </Select>
                                </Field>

                                {needsStaticCredential && (
                                    <Field
                                        label="Static secret credential"
                                        error={errors.credential_id}
                                        required
                                        className="sm:col-span-2"
                                    >
                                        <Select name="credential_id" defaultValue={server.credential_id ?? ''} required>
                                            <option value="">Select a credential…</option>
                                            {credentials.map((cred) => (
                                                <option key={cred.id} value={cred.id}>
                                                    {cred.name}
                                                </option>
                                            ))}
                                        </Select>
                                    </Field>
                                )}

                                {authMode === 'custom_header' && (
                                    <>
                                        <Field label="Header name" error={errors.header_name} required>
                                            <Input
                                                name="header_name"
                                                defaultValue={server.auth_injection_config?.header_name ?? ''}
                                                required
                                            />
                                        </Field>
                                        <Field label="Scheme prefix (optional)">
                                            <Input
                                                name="scheme"
                                                defaultValue={server.auth_injection_config?.scheme ?? ''}
                                            />
                                        </Field>
                                    </>
                                )}

                                {authMode === 'query_param' && (
                                    <Field
                                        label="Query parameter name"
                                        error={errors.query_param}
                                        required
                                        className="sm:col-span-2"
                                    >
                                        <Input
                                            name="query_param"
                                            defaultValue={server.auth_injection_config?.query_param ?? ''}
                                            required
                                        />
                                    </Field>
                                )}

                                {authMode === 'oauth2' && (
                                    <>
                                        <Field
                                            label="Pre-registered Client ID (optional)"
                                            error={errors.oauth_client_id}
                                        >
                                            <Input name="oauth_client_id" placeholder="Leave blank for CIMD / DCR" />
                                        </Field>
                                        <Field
                                            label="Pre-registered Client Secret (optional)"
                                            error={errors.oauth_client_secret}
                                        >
                                            <Input
                                                name="oauth_client_secret"
                                                type="password"
                                                placeholder="Leave blank to keep existing"
                                            />
                                        </Field>
                                    </>
                                )}

                                <Field
                                    label="Extra static headers JSON (optional)"
                                    error={errors.extra_headers_json}
                                    className="sm:col-span-2"
                                >
                                    <Textarea
                                        name="extra_headers_json"
                                        rows={2}
                                        defaultValue={
                                            server.auth_injection_config?.extra_headers &&
                                            Object.keys(server.auth_injection_config.extra_headers).length > 0
                                                ? JSON.stringify(server.auth_injection_config.extra_headers)
                                                : ''
                                        }
                                        placeholder='{"X-Workspace-Id": "acme"}'
                                        className="font-mono text-xs"
                                    />
                                </Field>

                                <div className="sm:col-span-2">
                                    <Button type="submit" variant="primary" disabled={processing}>
                                        {processing ? 'Saving…' : 'Save changes'}
                                    </Button>
                                </div>
                            </>
                        )}
                    </Form>
                </Card>
            )}

            {isLocalOnly && (
                <Card
                    title="Tools stay on the machine"
                    description="This server is local only. The bridge starts it on assigned machines and passes its tools straight to the agent under their own names."
                >
                    <p className="px-5 pb-5 text-[13px] text-zinc-500">
                        Nothing about its tools or calls is sent here, so there are no per-tool toggles and no activity
                        log entries for it. To see and control its tools, untick <strong>Local only</strong> in
                        Settings.
                    </p>
                </Card>
            )}

            <Card
                title={`Tools (${activeTools.length})`}
                className={isLocalOnly ? 'hidden' : ''}
                description={
                    isLocal
                        ? 'Switch tools on or off for every machine and project this server is added to. Local tools run on your machine, so they cannot be tested from here.'
                        : server.is_shared
                          ? 'Switch tools on or off for every machine and project this server is added to, or test one. Tools you switch off are not offered to other users either.'
                          : 'Switch tools on or off for every machine and project this server is added to, or test one.'
                }
                action={
                    tools.length > 4 ? (
                        <div className="relative w-52">
                            <Search
                                aria-hidden="true"
                                className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-zinc-400"
                            />
                            <Input
                                aria-label="Filter tools"
                                value={toolSearch}
                                onChange={(e) => setToolSearch(e.target.value)}
                                placeholder="Filter tools…"
                                className="h-8 pl-8 text-xs"
                            />
                        </div>
                    ) : undefined
                }
            >
                {tools.length === 0 ? (
                    <div className="px-6 py-12 text-center">
                        <p className="text-[13px] font-medium text-zinc-900">No tools synced yet</p>
                        <p className="mt-1 text-[13px] text-zinc-500">
                            {isLocal ? (
                                <>
                                    Assign this server to a machine and connect an agent there through{' '}
                                    <code className="font-mono text-xs">mcp-manager bridge</code>. The bridge starts the
                                    command and reports its tools.
                                </>
                            ) : (
                                <>
                                    Click <strong>Sync tools</strong> to discover tools from this upstream MCP server.
                                </>
                            )}
                        </p>
                    </div>
                ) : filteredTools.length === 0 ? (
                    <div className="px-6 py-8 text-center text-[13px] text-zinc-500">
                        No tools match "{toolSearch}".
                    </div>
                ) : (
                    <div className="divide-y divide-black/[0.06]">
                        {filteredTools.map((tool) => {
                            const showUpstreamName = tool.exposed_name !== tool.upstream_name;
                            return (
                                <div
                                    key={tool.id}
                                    className={`flex flex-wrap items-center justify-between gap-4 px-5 py-3.5 ${
                                        tool.is_removed_upstream ? 'opacity-55' : ''
                                    }`}
                                >
                                    <div className="min-w-0 flex-1">
                                        <div className="flex flex-wrap items-center gap-2">
                                            <span className="font-mono text-[13px] font-medium text-zinc-950">
                                                {tool.exposed_name}
                                            </span>
                                            {showUpstreamName && (
                                                <span className="font-mono text-xs text-zinc-500">
                                                    ({tool.upstream_name})
                                                </span>
                                            )}
                                            {tool.read_only_hint && <Badge tone="neutral">Read-only</Badge>}
                                            {tool.is_removed_upstream && <Badge tone="red">Removed upstream</Badge>}
                                        </div>
                                        {tool.description && (
                                            <p className="mt-0.5 line-clamp-2 text-xs text-zinc-500">
                                                {tool.description}
                                            </p>
                                        )}
                                    </div>

                                    <div className="flex items-center gap-2.5">
                                        {!tool.is_removed_upstream && !isLocal && (
                                            <Button
                                                size="sm"
                                                variant="ghost"
                                                onClick={() =>
                                                    setTestingTool({
                                                        targetKind: 'mcp_tool',
                                                        targetId: tool.id,
                                                        name: tool.exposed_name,
                                                        description: tool.description,
                                                        inputSchema: tool.input_schema,
                                                        readOnlyHint: tool.read_only_hint,
                                                    })
                                                }
                                            >
                                                <Play className="size-3" />
                                                Test
                                            </Button>
                                        )}
                                        <ToggleSwitch
                                            checked={tool.is_enabled}
                                            onChange={(next) => toggleTool(tool, next)}
                                            disabled={tool.is_removed_upstream}
                                            label={`Toggle ${tool.exposed_name}`}
                                        />
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                )}
            </Card>

            <DangerZone
                description={
                    isLinked
                        ? `Removing "${server.name}" from your servers unassigns it from your machines and projects. The owner's server is not affected.`
                        : `Deleting "${server.name}" removes all ${tools.length} synced tools and unassigns it from every machine and project.${
                              server.is_shared ? ' It also disappears for every user who added it.' : ''
                          }`
                }
                buttonLabel={isLinked ? 'Remove server' : 'Delete server'}
                onAction={() => setConfirmDelete(true)}
            />

            <ConfirmDialog
                open={confirmDelete}
                title={`${isLinked ? 'Remove' : 'Delete'} "${server.name}"?`}
                description="All synced tools and machine/project assignments for this MCP server will be permanently deleted."
                confirmLabel={isLinked ? 'Remove server' : 'Delete server'}
                onConfirm={() => {
                    router.delete(`/mcp-servers/${server.id}`, {
                        onFinish: () => setConfirmDelete(false),
                    });
                }}
                onCancel={() => setConfirmDelete(false)}
            />

            <ToolTesterDrawer tool={testingTool} onClose={() => setTestingTool(null)} />
        </AppLayout>
    );
}
