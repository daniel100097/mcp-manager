import { Head, Link, router } from '@inertiajs/react';
import { Plug, Plus, RefreshCw } from 'lucide-react';
import { formatLocalCommand, isLocalServer } from '../../components/LocalServerFields';
import { Badge, Button, Card, ToggleSwitch, formatRelativeTime } from '../../components/ui';
import AppLayout from '../../layouts/AppLayout';
import type { McpServer } from '../../types';

interface Props {
    servers: McpServer[];
}

function syncBadgeTone(status: string): 'green' | 'amber' | 'red' | 'neutral' {
    if (status === 'ok') return 'green';
    if (status === 'auth_required' || status === 'pending') return 'amber';
    if (status === 'error') return 'red';
    return 'neutral';
}

export default function McpServersIndex({ servers }: Props) {
    const toggleServer = (server: McpServer, next: boolean) => {
        router.patch(`/mcp-servers/${server.id}`, { is_enabled: next }, { preserveScroll: true });
    };

    const syncServer = (server: McpServer) => {
        router.post(`/mcp-servers/${server.id}/sync`, {}, { preserveScroll: true });
    };

    return (
        <AppLayout>
            <Head title="MCP Servers" />

            <header className="flex flex-wrap items-center justify-between gap-4">
                <div>
                    <h1 className="text-2xl font-semibold tracking-[-0.02em] text-zinc-950">MCP Servers</h1>
                    <p className="mt-0.5 text-[13px] text-zinc-500">
                        Connect remote MCP servers over Streamable HTTP, or local stdio servers through the bridge, and
                        control their tools.
                    </p>
                </div>

                <Link
                    href="/mcp-servers/create"
                    className="inline-flex h-9 items-center gap-1.5 rounded-[10px] bg-ink px-3.5 text-[13.5px] font-medium text-white shadow-xs transition-colors hover:bg-zinc-800"
                >
                    <Plus className="size-3.5" />
                    Add MCP server
                </Link>
            </header>

            <Card title={`Connected servers (${servers.length})`}>
                {servers.length === 0 ? (
                    <div className="px-6 py-12 text-center">
                        <p className="text-[13.5px] font-medium text-zinc-900">No upstream MCP servers yet</p>
                        <p className="mt-1 text-[13px] text-zinc-500">
                            Add a remote MCP endpoint to sync its tools and proxy them securely through your unified
                            gateway.
                        </p>
                    </div>
                ) : (
                    <div className="divide-y divide-black/[0.06]">
                        {servers.map((server) => (
                            <div
                                key={server.id}
                                className="flex flex-wrap items-center justify-between gap-4 px-5 py-4"
                            >
                                <div className="min-w-0 flex-1">
                                    <div className="flex flex-wrap items-center gap-2">
                                        <span className="flex size-7 items-center justify-center rounded-lg bg-canvas text-zinc-600 shadow-[0_0_0_1px_rgb(0_0_0/0.06)]">
                                            <Plug className="size-3.5" />
                                        </span>
                                        <Link
                                            href={`/mcp-servers/${server.id}`}
                                            className="font-medium text-zinc-950 hover:underline"
                                        >
                                            {server.name}
                                        </Link>
                                        <span className="font-mono text-xs text-zinc-400">{server.slug}</span>
                                        {isLocalServer(server) && <Badge tone="blue">Local</Badge>}
                                        <Badge tone={syncBadgeTone(server.sync_status)}>
                                            {server.sync_status.replace('_', ' ')}
                                        </Badge>
                                        {server.detected_protocol_version && (
                                            <Badge tone="neutral">MCP {server.detected_protocol_version}</Badge>
                                        )}
                                    </div>

                                    <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-zinc-500">
                                        <span className="truncate font-mono">
                                            {isLocalServer(server)
                                                ? formatLocalCommand(server.local_config)
                                                : server.endpoint_url}
                                        </span>
                                        <span>
                                            {server.enabled_tool_count ?? 0}/{server.tool_count ?? 0} tools enabled
                                        </span>
                                        {!isLocalServer(server) && (
                                            <span>Auth: {server.auth_mode.replace('_', ' ')}</span>
                                        )}
                                        <span>Synced {formatRelativeTime(server.last_synced_at)}</span>
                                    </div>

                                    {server.last_sync_error && (
                                        <p className="mt-1.5 text-xs text-red-600">{server.last_sync_error}</p>
                                    )}
                                </div>

                                <div className="flex items-center gap-2.5">
                                    {!isLocalServer(server) && (
                                        <Button size="sm" onClick={() => syncServer(server)}>
                                            <RefreshCw className="size-3.5" />
                                            Sync
                                        </Button>
                                    )}
                                    <ToggleSwitch
                                        checked={server.is_enabled}
                                        onChange={(next) => toggleServer(server, next)}
                                        label={`Toggle ${server.name}`}
                                    />
                                </div>
                            </div>
                        ))}
                    </div>
                )}
            </Card>
        </AppLayout>
    );
}
