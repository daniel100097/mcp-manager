import { Form, Head, Link, router } from '@inertiajs/react';
import { ArrowLeft, ExternalLink, Play, RefreshCw, Settings2, Trash2 } from 'lucide-react';
import { useState } from 'react';
import ToolTesterDrawer, { type TestableTool } from '../../components/ToolTesterDrawer';
import {
    Badge,
    Button,
    Card,
    FieldError,
    Input,
    Select,
    Textarea,
    ToggleSwitch,
    formatRelativeTime,
} from '../../components/ui';
import AppLayout from '../../layouts/AppLayout';
import type { Credential, McpServer, McpTool } from '../../types';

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
}

export default function McpServersShow({
    server,
    tools,
    credentials,
    attached_credential,
}: Props) {
    const [showConfig, setShowConfig] = useState(false);
    const [authMode, setAuthMode] = useState(server.auth_mode);
    const [testingTool, setTestingTool] = useState<TestableTool | null>(null);

    const toggleServer = (next: boolean) => {
        router.patch(`/mcp-servers/${server.id}`, { is_enabled: next }, { preserveScroll: true });
    };

    const toggleTool = (tool: McpTool, next: boolean) => {
        router.patch(`/mcp-tools/${tool.id}`, { is_enabled: next }, { preserveScroll: true });
    };

    const syncNow = () => {
        router.post(`/mcp-servers/${server.id}/sync`, {}, { preserveScroll: true });
    };

    const deleteServer = () => {
        if (!window.confirm(`Delete MCP server "${server.name}" and its synced tools?`)) return;
        router.delete(`/mcp-servers/${server.id}`);
    };

    const activeTools = tools.filter((t) => !t.is_removed_upstream);
    const removedTools = tools.filter((t) => t.is_removed_upstream);
    const needsStaticCredential = ['bearer_token', 'custom_header', 'query_param'].includes(
        authMode,
    );

    return (
        <AppLayout>
            <Head title={server.name} />

            <header className="flex flex-wrap items-start justify-between gap-4">
                <div className="min-w-0">
                    <Link
                        href="/mcp-servers"
                        className="mb-1.5 inline-flex items-center gap-1.5 text-xs font-medium text-zinc-500 hover:text-zinc-950"
                    >
                        <ArrowLeft className="size-3.5" />
                        MCP Servers
                    </Link>
                    <div className="flex flex-wrap items-center gap-2.5">
                        <h1 className="text-2xl font-semibold tracking-[-0.02em] text-zinc-950">
                            {server.name}
                        </h1>
                        <span className="font-mono text-xs text-zinc-400">{server.slug}</span>
                        <Badge
                            tone={
                                server.sync_status === 'ok'
                                    ? 'green'
                                    : server.sync_status === 'error'
                                      ? 'red'
                                      : 'amber'
                            }
                        >
                            {server.sync_status.replace('_', ' ')}
                        </Badge>
                        {server.detected_protocol_version && (
                            <Badge tone="neutral">MCP {server.detected_protocol_version}</Badge>
                        )}
                    </div>
                    <p className="mt-1 truncate font-mono text-xs text-zinc-500">
                        {server.endpoint_url}
                    </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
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
                    <Button onClick={syncNow}>
                        <RefreshCw className="size-3.5" />
                        Sync tools
                    </Button>
                    <Button onClick={() => setShowConfig((v) => !v)}>
                        <Settings2 className="size-3.5" />
                        {showConfig ? 'Hide settings' : 'Settings'}
                    </Button>
                    <ToggleSwitch
                        checked={server.is_enabled}
                        onChange={toggleServer}
                        label={`Enable ${server.name}`}
                    />
                </div>
            </header>

            {server.last_sync_error && (
                <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-[13px] text-red-700">
                    <span className="font-medium">Last sync error:</span> {server.last_sync_error}
                </div>
            )}

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                <div className="rounded-2xl bg-white px-5 py-4 shadow-[0_0_0_1px_rgb(0_0_0/0.06),0_1px_2px_rgb(0_0_0/0.04)]">
                    <div className="text-xs text-zinc-400">Authentication</div>
                    <div className="mt-1 flex items-center gap-2 text-sm font-medium text-zinc-950">
                        <span>{server.auth_mode.replace('_', ' ')}</span>
                        {attached_credential?.oauth_status && (
                            <Badge
                                tone={
                                    attached_credential.oauth_status === 'connected'
                                        ? 'green'
                                        : 'amber'
                                }
                            >
                                {attached_credential.oauth_status}
                            </Badge>
                        )}
                    </div>
                    {attached_credential && (
                        <div className="mt-0.5 text-xs text-zinc-500">
                            {attached_credential.name}
                        </div>
                    )}
                </div>

                <div className="rounded-2xl bg-white px-5 py-4 shadow-[0_0_0_1px_rgb(0_0_0/0.06),0_1px_2px_rgb(0_0_0/0.04)]">
                    <div className="text-xs text-zinc-400">Discovered tools</div>
                    <div className="mt-1 text-sm font-medium text-zinc-950">
                        {activeTools.filter((t) => t.is_enabled).length} enabled of{' '}
                        {activeTools.length}
                    </div>
                    <div className="mt-0.5 text-xs text-zinc-500">
                        {removedTools.length > 0
                            ? `${removedTools.length} removed upstream`
                            : 'All synced tools active upstream'}
                    </div>
                </div>

                <div className="rounded-2xl bg-white px-5 py-4 shadow-[0_0_0_1px_rgb(0_0_0/0.06),0_1px_2px_rgb(0_0_0/0.04)]">
                    <div className="text-xs text-zinc-400">Last synced</div>
                    <div className="mt-1 text-sm font-medium text-zinc-950">
                        {formatRelativeTime(server.last_synced_at)}
                    </div>
                    <div className="mt-0.5 text-xs text-zinc-500">
                        Timeout: {server.timeout_ms ?? 30000} ms
                    </div>
                </div>
            </div>

            {showConfig && (
                <Card
                    title="Server settings"
                    action={
                        <Button size="sm" variant="danger" onClick={deleteServer}>
                            <Trash2 className="size-3.5" />
                            Delete server
                        </Button>
                    }
                >
                    <Form
                        action={`/mcp-servers/${server.id}`}
                        method="patch"
                        onSuccess={() => setShowConfig(false)}
                        className="grid gap-4 px-5 pb-5 sm:grid-cols-2"
                    >
                        {({ errors, processing }) => (
                            <>
                                <div>
                                    <label className="mb-1.5 block text-[13px] font-medium text-zinc-800">
                                        Display name
                                    </label>
                                    <Input name="name" defaultValue={server.name} required />
                                    <FieldError message={errors.name} />
                                </div>

                                <div>
                                    <label className="mb-1.5 block text-[13px] font-medium text-zinc-800">
                                        Timeout (ms)
                                    </label>
                                    <Input
                                        name="timeout_ms"
                                        type="number"
                                        min={1000}
                                        max={60000}
                                        defaultValue={server.timeout_ms ?? 30000}
                                    />
                                    <FieldError message={errors.timeout_ms} />
                                </div>

                                <div className="sm:col-span-2">
                                    <label className="mb-1.5 block text-[13px] font-medium text-zinc-800">
                                        Endpoint URL
                                    </label>
                                    <Input
                                        name="endpoint_url"
                                        type="url"
                                        defaultValue={server.endpoint_url}
                                        className="font-mono"
                                        required
                                    />
                                    <FieldError message={errors.endpoint_url} />
                                </div>

                                <div>
                                    <label className="mb-1.5 block text-[13px] font-medium text-zinc-800">
                                        Authentication mode
                                    </label>
                                    <Select
                                        name="auth_mode"
                                        value={authMode}
                                        onChange={(e) => setAuthMode(e.target.value)}
                                    >
                                        <option value="none">None</option>
                                        <option value="bearer_token">Bearer token</option>
                                        <option value="custom_header">Custom HTTP header</option>
                                        <option value="query_param">Query parameter</option>
                                        <option value="oauth2">OAuth 2.1</option>
                                    </Select>
                                    <FieldError message={errors.auth_mode} />
                                </div>

                                <div>
                                    <label className="mb-1.5 block text-[13px] font-medium text-zinc-800">
                                        Newly synced tools default
                                    </label>
                                    <Select
                                        name="default_new_tools_mode"
                                        defaultValue={server.default_new_tools_mode ?? 'enable_all'}
                                    >
                                        <option value="enable_all">Enable all</option>
                                        <option value="read_only_hint_only">
                                            Read-only hinted only
                                        </option>
                                        <option value="disable_all">Disable all</option>
                                    </Select>
                                </div>

                                {needsStaticCredential && (
                                    <div className="sm:col-span-2">
                                        <label className="mb-1.5 block text-[13px] font-medium text-zinc-800">
                                            Static secret credential
                                        </label>
                                        <Select
                                            name="credential_id"
                                            defaultValue={server.credential_id ?? ''}
                                            required
                                        >
                                            <option value="">Select a credential…</option>
                                            {credentials.map((cred) => (
                                                <option key={cred.id} value={cred.id}>
                                                    {cred.name}
                                                </option>
                                            ))}
                                        </Select>
                                        <FieldError message={errors.credential_id} />
                                    </div>
                                )}

                                {authMode === 'custom_header' && (
                                    <>
                                        <div>
                                            <label className="mb-1.5 block text-[13px] font-medium text-zinc-800">
                                                Header name
                                            </label>
                                            <Input
                                                name="header_name"
                                                defaultValue={
                                                    server.auth_injection_config?.header_name ?? ''
                                                }
                                                required
                                            />
                                            <FieldError message={errors.header_name} />
                                        </div>
                                        <div>
                                            <label className="mb-1.5 block text-[13px] font-medium text-zinc-800">
                                                Scheme prefix (optional)
                                            </label>
                                            <Input
                                                name="scheme"
                                                defaultValue={
                                                    server.auth_injection_config?.scheme ?? ''
                                                }
                                            />
                                        </div>
                                    </>
                                )}

                                {authMode === 'query_param' && (
                                    <div className="sm:col-span-2">
                                        <label className="mb-1.5 block text-[13px] font-medium text-zinc-800">
                                            Query parameter name
                                        </label>
                                        <Input
                                            name="query_param"
                                            defaultValue={
                                                server.auth_injection_config?.query_param ?? ''
                                            }
                                            required
                                        />
                                        <FieldError message={errors.query_param} />
                                    </div>
                                )}

                                {authMode === 'oauth2' && (
                                    <>
                                        <div>
                                            <label className="mb-1.5 block text-[13px] font-medium text-zinc-800">
                                                Pre-registered Client ID (optional)
                                            </label>
                                            <Input
                                                name="oauth_client_id"
                                                placeholder="Leave blank for CIMD / DCR"
                                            />
                                            <FieldError message={errors.oauth_client_id} />
                                        </div>
                                        <div>
                                            <label className="mb-1.5 block text-[13px] font-medium text-zinc-800">
                                                Pre-registered Client Secret (optional)
                                            </label>
                                            <Input
                                                name="oauth_client_secret"
                                                type="password"
                                                placeholder="Leave blank to keep existing"
                                            />
                                            <FieldError message={errors.oauth_client_secret} />
                                        </div>
                                    </>
                                )}

                                <div className="sm:col-span-2">
                                    <label className="mb-1.5 block text-[13px] font-medium text-zinc-800">
                                        Extra static headers JSON (optional)
                                    </label>
                                    <Textarea
                                        name="extra_headers_json"
                                        rows={2}
                                        defaultValue={
                                            server.auth_injection_config?.extra_headers &&
                                            Object.keys(server.auth_injection_config.extra_headers)
                                                .length > 0
                                                ? JSON.stringify(
                                                      server.auth_injection_config.extra_headers,
                                                  )
                                                : ''
                                        }
                                        placeholder='{"X-Workspace-Id": "acme"}'
                                        className="font-mono text-xs"
                                    />
                                    <FieldError message={errors.extra_headers_json} />
                                </div>

                                <div className="sm:col-span-2">
                                    <Button type="submit" variant="primary" disabled={processing}>
                                        Save changes
                                    </Button>
                                </div>
                            </>
                        )}
                    </Form>
                </Card>
            )}

            <Card
                title={`Tools (${activeTools.length})`}
                description="Toggle server-level default availability or test any tool interactively."
            >
                {tools.length === 0 ? (
                    <div className="px-6 py-12 text-center">
                        <p className="text-[13.5px] font-medium text-zinc-900">
                            No tools synced yet
                        </p>
                        <p className="mt-1 text-[13px] text-zinc-500">
                            Click <strong>Sync tools</strong> to discover tools from this upstream
                            MCP server.
                        </p>
                    </div>
                ) : (
                    <div className="divide-y divide-black/[0.06]">
                        {tools.map((tool) => (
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
                                        <span className="font-mono text-[11px] text-zinc-400">
                                            ({tool.upstream_name})
                                        </span>
                                        {tool.read_only_hint && (
                                            <Badge tone="neutral">read-only hint</Badge>
                                        )}
                                        {tool.is_removed_upstream && (
                                            <Badge tone="red">Removed upstream</Badge>
                                        )}
                                    </div>
                                    {tool.description && (
                                        <p className="mt-0.5 line-clamp-2 text-xs text-zinc-500">
                                            {tool.description}
                                        </p>
                                    )}
                                </div>

                                <div className="flex items-center gap-2.5">
                                    {!tool.is_removed_upstream && (
                                        <Button
                                            size="sm"
                                            onClick={() =>
                                                setTestingTool({
                                                    targetKind: 'mcp_tool',
                                                    targetId: tool.id,
                                                    name: tool.exposed_name,
                                                    description: tool.description,
                                                    inputSchema: tool.input_schema,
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
                        ))}
                    </div>
                )}
            </Card>

            <ToolTesterDrawer tool={testingTool} onClose={() => setTestingTool(null)} />
        </AppLayout>
    );
}
