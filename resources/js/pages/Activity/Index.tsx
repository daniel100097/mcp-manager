import { Head, Link, router } from '@inertiajs/react';
import { Badge, Button, Card, Input, Select, formatRelativeTime } from '../../components/ui';
import AppLayout from '../../layouts/AppLayout';
import type { ActivityLog, Machine, McpServer, Project } from '../../types';

interface Props {
    logs: ActivityLog[];
    machines: Machine[];
    projects: Project[];
    servers: McpServer[];
    filters: {
        source?: string | null;
        status?: string | null;
        agent?: string | null;
        machine_id?: number | null;
        project_id?: number | null;
        server?: string | null;
        tool?: string | null;
        days?: number | null;
    };
}

function statusTone(status: string): 'green' | 'red' | 'amber' | 'neutral' {
    if (status === 'ok') return 'green';
    if (status === 'denied' || status === 'error' || status === 'auth_error') return 'red';
    if (status === 'timeout') return 'amber';
    return 'neutral';
}

export default function ActivityIndex({ logs, machines, projects, servers, filters }: Props) {
    const updateFilter = (key: string, value: string) => {
        const next: Record<string, string> = {};
        for (const [k, v] of Object.entries(filters)) {
            if (v !== null && v !== undefined && String(v) !== '') {
                next[k] = String(v);
            }
        }
        if (value) {
            next[key] = value;
        } else {
            delete next[key];
        }
        router.get('/activity', next, { preserveScroll: true, replace: true });
    };

    const hasFilters = Object.values(filters).some(
        (v) => v !== null && v !== undefined && String(v) !== '',
    );

    return (
        <AppLayout wide>
            <Head title="Activity" />

            <header className="flex flex-wrap items-center justify-between gap-4">
                <div>
                    <h1 className="text-2xl font-semibold tracking-[-0.02em] text-zinc-950">
                        Activity
                    </h1>
                    <p className="mt-0.5 text-[13px] text-zinc-500">
                        Complete audit trail of every MCP gateway call, denial, and Web Tester run.
                    </p>
                </div>
                {hasFilters && (
                    <Button size="sm" onClick={() => router.get('/activity')}>
                        Clear filters
                    </Button>
                )}
            </header>

            <Card>
                <div className="grid gap-3 p-4 sm:grid-cols-2 lg:grid-cols-4">
                    <Select
                        value={filters.days ? String(filters.days) : ''}
                        onChange={(e) => updateFilter('days', e.target.value)}
                    >
                        <option value="">Any time</option>
                        <option value="1">Last 24 hours</option>
                        <option value="7">Last 7 days</option>
                        <option value="30">Last 30 days</option>
                    </Select>

                    <Select
                        value={filters.source ?? ''}
                        onChange={(e) => updateFilter('source', e.target.value)}
                    >
                        <option value="">All sources</option>
                        <option value="mcp_gateway">MCP Gateway</option>
                        <option value="web_playground">Web Tester</option>
                        <option value="staged_upload">Staged Upload</option>
                    </Select>

                    <Select
                        value={filters.status ?? ''}
                        onChange={(e) => updateFilter('status', e.target.value)}
                    >
                        <option value="">All statuses</option>
                        <option value="ok">OK</option>
                        <option value="denied">Denied</option>
                        <option value="error">Error</option>
                        <option value="timeout">Timeout</option>
                        <option value="auth_error">Auth error</option>
                    </Select>

                    <Select
                        value={filters.machine_id ? String(filters.machine_id) : ''}
                        onChange={(e) => updateFilter('machine_id', e.target.value)}
                    >
                        <option value="">All machines</option>
                        {machines.map((m) => (
                            <option key={m.id} value={m.id}>
                                {m.name}
                            </option>
                        ))}
                    </Select>

                    <Select
                        value={filters.project_id ? String(filters.project_id) : ''}
                        onChange={(e) => updateFilter('project_id', e.target.value)}
                    >
                        <option value="">All projects</option>
                        {projects.map((p) => (
                            <option key={p.id} value={p.id}>
                                {p.name}
                            </option>
                        ))}
                    </Select>

                    <Select
                        value={filters.server ?? ''}
                        onChange={(e) => updateFilter('server', e.target.value)}
                    >
                        <option value="">All MCP servers</option>
                        {servers.map((s) => (
                            <option key={s.id} value={s.slug}>
                                {s.name}
                            </option>
                        ))}
                    </Select>

                    <Input
                        placeholder="Agent slug (e.g. codex)"
                        defaultValue={filters.agent ?? ''}
                        onBlur={(e) => updateFilter('agent', e.target.value.trim())}
                        onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                                updateFilter('agent', e.currentTarget.value.trim());
                            }
                        }}
                    />

                    <Input
                        placeholder="Tool name (exact)"
                        defaultValue={filters.tool ?? ''}
                        onBlur={(e) => updateFilter('tool', e.target.value.trim())}
                        onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                                updateFilter('tool', e.currentTarget.value.trim());
                            }
                        }}
                    />
                </div>
            </Card>

            <Card title={`Events (${logs.length})`}>
                {logs.length === 0 ? (
                    <div className="px-6 py-12 text-center">
                        <p className="text-[13.5px] font-medium text-zinc-900">
                            No matching activity logs
                        </p>
                        <p className="mt-1 text-[13px] text-zinc-500">
                            Tool calls and gateway requests will show up here with redacted payloads
                            and latency.
                        </p>
                    </div>
                ) : (
                    <div className="divide-y divide-black/[0.06]">
                        {logs.map((log) => (
                            <Link
                                key={log.id}
                                href={`/activity/${log.id}`}
                                className="flex flex-wrap items-center justify-between gap-4 px-5 py-3.5 transition-colors hover:bg-zinc-50/70"
                            >
                                <div className="min-w-0 flex-1">
                                    <div className="flex flex-wrap items-center gap-2">
                                        <Badge tone={statusTone(log.status)}>{log.status}</Badge>
                                        <span className="font-mono text-[13px] font-medium text-zinc-950">
                                            {log.tool_name ?? log.mcp_method}
                                        </span>
                                        {log.server_slug && (
                                            <Badge tone="neutral">{log.server_slug}</Badge>
                                        )}
                                        <span className="text-xs text-zinc-400">
                                            {log.source.replace('_', ' ')}
                                        </span>
                                    </div>
                                    <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-0.5 text-xs text-zinc-500">
                                        <span>Agent: {log.agent_slug ?? 'unknown'}</span>
                                        {log.machine_name && <span>Machine: {log.machine_name}</span>}
                                        {log.project_key && <span>Project: {log.project_key}</span>}
                                        <span>Method: {log.mcp_method}</span>
                                    </div>
                                </div>

                                <div className="flex items-center gap-4 text-right text-xs text-zinc-400 tabular-nums">
                                    <span>{log.duration_ms} ms</span>
                                    <span>{formatRelativeTime(log.created_at)}</span>
                                </div>
                            </Link>
                        ))}
                    </div>
                )}
            </Card>
        </AppLayout>
    );
}
