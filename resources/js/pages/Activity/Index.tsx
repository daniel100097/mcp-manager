import { Head, Link, router } from '@inertiajs/react';
import { ChevronDown } from 'lucide-react';
import { useMemo } from 'react';
import { formatAgent, KNOWN_AGENTS } from '../../components/ConnectSnippets';
import {
    Badge,
    Button,
    Card,
    Input,
    PageHeader,
    Select,
    formatAbsoluteTime,
    formatRelativeTime,
} from '../../components/ui';
import AppLayout from '../../layouts/AppLayout';
import type { ActivityLog, Machine, McpServer, Project } from '../../types';

interface Props {
    logs: ActivityLog[];
    machines: Machine[];
    projects: Project[];
    servers: McpServer[];
    limit?: number;
    has_more?: boolean;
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

function statusBadge(status: string): { label: string; tone: 'red' | 'amber' | 'neutral' } | null {
    switch (status) {
        case 'ok':
            return null;
        case 'denied':
            return { label: 'Denied', tone: 'red' };
        case 'error':
            return { label: 'Error', tone: 'red' };
        case 'auth_error':
            return { label: 'Auth error', tone: 'red' };
        case 'timeout':
            return { label: 'Timeout', tone: 'amber' };
        default:
            return { label: status, tone: 'neutral' };
    }
}

function formatDayHeading(iso: string): string {
    const date = new Date(iso);
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const startOfDate = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
    const diffDays = Math.round((startOfToday - startOfDate) / 86_400_000);
    if (diffDays === 0) return 'Today';
    if (diffDays === 1) return 'Yesterday';
    return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

export default function ActivityIndex({
    logs,
    machines,
    projects,
    servers,
    limit = 100,
    has_more = false,
    filters,
}: Props) {
    const buildQuery = (overrides: Record<string, string | null> = {}) => {
        const next: Record<string, string> = {};
        for (const [k, v] of Object.entries(filters)) {
            if (v !== null && v !== undefined && String(v) !== '') {
                next[k] = String(v);
            }
        }
        for (const [k, v] of Object.entries(overrides)) {
            if (v) next[k] = v;
            else delete next[k];
        }
        return next;
    };

    const updateFilter = (key: string, value: string) => {
        router.get('/activity', buildQuery({ [key]: value || null }), { preserveScroll: true, replace: true });
    };

    const loadMore = () => {
        const nextLimit = Math.min(500, limit + 100);
        router.get('/activity', buildQuery({ limit: String(nextLimit) }), {
            preserveScroll: true,
            replace: true,
        });
    };

    const hasFilters = Object.values(filters).some((v) => v !== null && v !== undefined && String(v) !== '');
    const hasSecondaryFilters = Boolean(filters.source || filters.project_id || filters.server || filters.tool);

    const serverNameBySlug = useMemo(() => Object.fromEntries(servers.map((s) => [s.slug, s.name])), [servers]);

    const groupedByDay = useMemo(() => {
        const groups: Array<{ day: string; items: ActivityLog[] }> = [];
        for (const log of logs) {
            const day = formatDayHeading(log.created_at);
            let group = groups.find((g) => g.day === day);
            if (!group) {
                group = { day, items: [] };
                groups.push(group);
            }
            group.items.push(log);
        }
        return groups;
    }, [logs]);

    return (
        <AppLayout>
            <Head title="Activity" />

            <PageHeader
                title="Activity"
                subtitle="Complete audit trail of every MCP gateway call, denial, and Tool Tester run."
            />

            <Card>
                <div className="flex flex-col gap-3 p-4">
                    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-[1fr_1fr_1fr_1fr_auto] lg:items-center">
                        <Select
                            aria-label="Filter by time window"
                            value={filters.days ? String(filters.days) : ''}
                            onChange={(e) => updateFilter('days', e.target.value)}
                        >
                            <option value="">Any time</option>
                            <option value="1">Last 24 hours</option>
                            <option value="7">Last 7 days</option>
                            <option value="30">Last 30 days</option>
                        </Select>

                        <Select
                            aria-label="Filter by status"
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
                            aria-label="Filter by agent"
                            value={filters.agent ?? ''}
                            onChange={(e) => updateFilter('agent', e.target.value)}
                        >
                            <option value="">All agents</option>
                            {KNOWN_AGENTS.filter((a) => a.slug !== 'generic').map((a) => (
                                <option key={a.slug} value={a.slug}>
                                    {a.label}
                                </option>
                            ))}
                            <option value="web-playground">Tool Tester</option>
                            <option value="unknown">Unknown agent</option>
                        </Select>

                        <Select
                            aria-label="Filter by machine"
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

                        {hasFilters && (
                            <Button size="md" variant="ghost" onClick={() => router.get('/activity')}>
                                Clear filters
                            </Button>
                        )}
                    </div>

                    <details open={hasSecondaryFilters} className="group">
                        <summary className="inline-flex cursor-pointer list-none items-center gap-1.5 text-xs font-medium text-zinc-500 transition-colors hover:text-zinc-900">
                            <ChevronDown className="size-3.5 transition-transform group-open:rotate-180" />
                            More filters
                        </summary>
                        <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                            <Select
                                aria-label="Filter by source"
                                value={filters.source ?? ''}
                                onChange={(e) => updateFilter('source', e.target.value)}
                            >
                                <option value="">All sources</option>
                                <option value="mcp_gateway">MCP Gateway</option>
                                <option value="local_bridge">Local Bridge</option>
                                <option value="web_playground">Tool Tester</option>
                                <option value="staged_upload">Staged Upload</option>
                            </Select>

                            <Select
                                aria-label="Filter by project"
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
                                aria-label="Filter by MCP server"
                                value={filters.server ?? ''}
                                onChange={(e) => updateFilter('server', e.target.value)}
                            >
                                <option value="">All MCP servers</option>
                                {servers.map((s) => (
                                    <option key={s.id} value={s.slug}>
                                        {s.name}
                                    </option>
                                ))}
                                <option value="custom">Custom tools</option>
                            </Select>

                            <Input
                                aria-label="Filter by exact tool name"
                                placeholder="Exact tool name"
                                defaultValue={filters.tool ?? ''}
                                onBlur={(e) => updateFilter('tool', e.target.value.trim())}
                                onKeyDown={(e) => {
                                    if (e.key === 'Enter') {
                                        updateFilter('tool', e.currentTarget.value.trim());
                                    }
                                }}
                            />
                        </div>
                    </details>
                </div>
            </Card>

            <Card
                title={`Events (${logs.length})`}
                description={has_more ? `Showing latest ${logs.length} matching events.` : undefined}
            >
                {logs.length === 0 ? (
                    <div className="px-6 py-12 text-center">
                        <p className="text-[13px] font-medium text-zinc-900">No matching activity logs</p>
                        <p className="mt-1 text-[13px] text-zinc-500">
                            Tool calls and gateway requests will show up here with redacted payloads and latency.
                        </p>
                    </div>
                ) : (
                    <div>
                        <div className="hidden grid-cols-[72px_minmax(0,1.6fr)_minmax(0,1fr)_minmax(0,1.2fr)_72px] items-center gap-3 border-y border-black/[0.06] bg-canvas/70 px-5 py-2 text-[11px] font-medium tracking-wide text-zinc-500 uppercase md:grid">
                            <span>Time</span>
                            <span>Tool</span>
                            <span>Agent</span>
                            <span>Machine & project</span>
                            <span className="text-right">Duration</span>
                        </div>

                        {groupedByDay.map((group) => (
                            <div key={group.day}>
                                <div className="border-b border-black/[0.05] bg-canvas/40 px-5 py-1.5 text-xs font-medium text-zinc-500">
                                    {group.day}
                                </div>
                                <div className="divide-y divide-black/[0.05]">
                                    {group.items.map((log) => {
                                        const badStatus = statusBadge(log.status);
                                        const serverLabel = log.server_slug
                                            ? (serverNameBySlug[log.server_slug] ??
                                              (log.server_slug === 'custom' ? 'Custom' : log.server_slug))
                                            : null;
                                        const showMethod = log.mcp_method !== 'tools/call';
                                        const showSource = log.source !== 'mcp_gateway';

                                        return (
                                            <Link
                                                key={log.id}
                                                href={`/activity/${log.id}`}
                                                className="grid grid-cols-1 items-center gap-y-1.5 px-5 py-3 transition-colors hover:bg-zinc-50/80 md:grid-cols-[72px_minmax(0,1.6fr)_minmax(0,1fr)_minmax(0,1.2fr)_72px] md:gap-x-3"
                                            >
                                                <span
                                                    title={formatRelativeTime(log.created_at)}
                                                    className="text-xs text-zinc-500 tabular-nums"
                                                >
                                                    {formatAbsoluteTime(log.created_at)}
                                                </span>

                                                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                                                    {badStatus && (
                                                        <Badge tone={badStatus.tone}>{badStatus.label}</Badge>
                                                    )}
                                                    <span className="truncate font-mono text-[13px] font-medium text-zinc-950">
                                                        {log.tool_name ?? log.mcp_method}
                                                    </span>
                                                    {serverLabel && <Badge tone="neutral">{serverLabel}</Badge>}
                                                    {showMethod && <Badge tone="neutral">{log.mcp_method}</Badge>}
                                                    {showSource && (
                                                        <span className="text-xs text-zinc-500">
                                                            {log.source.replace('_', ' ')}
                                                        </span>
                                                    )}
                                                </div>

                                                <span className="truncate text-[13px] text-zinc-700">
                                                    {formatAgent(log.agent_slug)}
                                                </span>

                                                <span className="truncate text-xs text-zinc-500">
                                                    {[log.machine_name, log.project_key].filter(Boolean).join(' · ') ||
                                                        '—'}
                                                </span>

                                                <span className="text-right text-xs text-zinc-500 tabular-nums">
                                                    {log.duration_ms} ms
                                                </span>
                                            </Link>
                                        );
                                    })}
                                </div>
                            </div>
                        ))}

                        {has_more && (
                            <div className="flex justify-center border-t border-black/[0.06] px-5 py-3.5">
                                <Button size="sm" variant="default" onClick={loadMore}>
                                    Load more
                                </Button>
                            </div>
                        )}
                    </div>
                )}
            </Card>
        </AppLayout>
    );
}
