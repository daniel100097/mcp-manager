import { Head, Link, router } from '@inertiajs/react';
import { FolderKanban, Laptop, Pause, Play, Plug, Plus } from 'lucide-react';
import { useMemo } from 'react';
import ActivityFlowChart from '../components/ActivityFlowChart';
import { Badge, Button, Card, ToggleSwitch, formatRelativeTime } from '../components/ui';
import AppLayout from '../layouts/AppLayout';
import type { ActivityFlowData, ActivityLog, Machine, McpServer, Project } from '../types';

interface Props {
    first_name: string;
    gateway_paused: boolean;
    window: '24h' | '7d' | string;
    pivot: 'agent' | 'machine' | 'project' | string;
    flow: ActivityFlowData;
    recent_activity: ActivityLog[];
    machines: Machine[];
    projects: Project[];
    mcp_servers: McpServer[];
}

interface CollapsedActivityItem {
    key: string;
    lead: ActivityLog;
    count: number;
}

interface ActivityDayGroup {
    dayLabel: string;
    items: CollapsedActivityItem[];
}

function greetingPrefix() {
    const hour = new Date().getHours();
    if (hour < 12) return 'Good morning';
    if (hour < 18) return 'Good afternoon';
    return 'Good evening';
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

function formatTime(iso: string): string {
    return new Date(iso).toLocaleTimeString(undefined, {
        hour: 'numeric',
        minute: '2-digit',
    });
}

function formatAgent(slug: string | null): string {
    switch (slug) {
        case 'claude-code':
            return 'Claude Code';
        case 'codex':
            return 'Codex';
        case 'cursor':
            return 'Cursor';
        case 'opencode':
            return 'OpenCode';
        case 'antigravity':
            return 'Antigravity';
        case 't3-code':
            return 'T3 Code';
        case 'web-playground':
            return 'Web Tester';
        default:
            return slug ?? 'Unknown';
    }
}

function groupActivityByLocalDay(logs: ActivityLog[]): ActivityDayGroup[] {
    const groups: ActivityDayGroup[] = [];
    for (const log of logs) {
        const dayLabel = formatDayHeading(log.created_at);
        let group = groups.find((g) => g.dayLabel === dayLabel);
        if (!group) {
            group = { dayLabel, items: [] };
            groups.push(group);
        }

        const last = group.items[group.items.length - 1];
        const canCollapse =
            last &&
            last.lead.status === 'ok' &&
            log.status === 'ok' &&
            last.lead.agent_slug === log.agent_slug &&
            last.lead.tool_name === log.tool_name &&
            last.lead.project_key === log.project_key;

        if (canCollapse) {
            last.count += 1;
        } else {
            group.items.push({ key: String(log.id), lead: log, count: 1 });
        }
    }
    return groups;
}

export default function Dashboard({
    first_name,
    gateway_paused,
    window: activeWindow,
    pivot: activePivot,
    flow,
    recent_activity,
    machines,
    projects,
    mcp_servers,
}: Props) {
    const groupedActivity = useMemo(
        () => groupActivityByLocalDay(recent_activity),
        [recent_activity],
    );

    const togglePause = () => {
        if (gateway_paused) {
            router.delete('/gateway/pause', { preserveScroll: true });
        } else {
            router.post('/gateway/pause', {}, { preserveScroll: true });
        }
    };

    const toggleMachine = (machine: Machine, next: boolean) => {
        router.patch(
            `/machines/${machine.id}`,
            { is_enabled: next },
            { preserveScroll: true },
        );
    };

    const toggleServer = (server: McpServer, next: boolean) => {
        router.patch(
            `/mcp-servers/${server.id}`,
            { is_enabled: next },
            { preserveScroll: true },
        );
    };

    const setFlowQuery = (nextWindow: string, nextPivot: string) => {
        router.get(
            '/',
            { window: nextWindow, pivot: nextPivot },
            { preserveScroll: true, preserveState: true, replace: true },
        );
    };

    return (
        <AppLayout wide>
            <Head title="Home" />

            <header className="flex flex-wrap items-center justify-between gap-4">
                <div className="flex items-center gap-3">
                    <h1 className="text-[26px] leading-8 font-semibold tracking-[-0.02em] text-zinc-950">
                        {greetingPrefix()}, {first_name}
                    </h1>
                    {gateway_paused && <Badge tone="red">Gateway paused</Badge>}
                </div>

                <Button
                    variant={gateway_paused ? 'primary' : 'default'}
                    size="md"
                    onClick={togglePause}
                >
                    {gateway_paused ? (
                        <>
                            <Play className="size-3.5" />
                            Resume
                        </>
                    ) : (
                        <>
                            <Pause className="size-3.5" />
                            Pause
                        </>
                    )}
                </Button>
            </header>

            <Card
                title="Who did what"
                action={
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                        <span className="inline-flex rounded-lg bg-[#f7f7f8] p-0.5 shadow-[inset_0_0_0_1px_rgb(0_0_0/0.06)]">
                            {(
                                [
                                    ['24h', '24 hours'],
                                    ['7d', '7 days'],
                                ] as const
                            ).map(([key, label]) => (
                                <button
                                    key={key}
                                    type="button"
                                    onClick={() => setFlowQuery(key, activePivot)}
                                    className={`cursor-pointer rounded-md px-2.5 py-1 font-medium transition-colors ${
                                        activeWindow === key
                                            ? 'bg-white text-zinc-950 shadow-xs'
                                            : 'text-zinc-500 hover:text-zinc-900'
                                    }`}
                                >
                                    {label}
                                </button>
                            ))}
                        </span>
                        <span className="inline-flex rounded-lg bg-[#f7f7f8] p-0.5 shadow-[inset_0_0_0_1px_rgb(0_0_0/0.06)]">
                            {(
                                [
                                    ['agent', 'By agent'],
                                    ['machine', 'By machine'],
                                    ['project', 'By project'],
                                ] as const
                            ).map(([key, label]) => (
                                <button
                                    key={key}
                                    type="button"
                                    onClick={() => setFlowQuery(activeWindow, key)}
                                    className={`cursor-pointer rounded-md px-2.5 py-1 font-medium transition-colors ${
                                        activePivot === key
                                            ? 'bg-white text-zinc-950 shadow-xs'
                                            : 'text-zinc-500 hover:text-zinc-900'
                                    }`}
                                >
                                    {label}
                                </button>
                            ))}
                        </span>
                    </div>
                }
            >
                <ActivityFlowChart flow={flow} />
            </Card>

            <div className="grid grid-cols-1 gap-6 lg:grid-cols-[2fr_1fr]">
                <Card
                    title="Recent activity"
                    action={
                        <Link
                            href="/activity"
                            className="text-[13px] font-medium text-zinc-500 hover:text-zinc-950"
                        >
                            See all
                        </Link>
                    }
                >
                    {groupedActivity.length === 0 ? (
                        <div className="flex flex-col items-center justify-center px-6 py-12 text-center">
                            <p className="text-[13.5px] font-medium text-zinc-900">
                                No agent activity yet
                            </p>
                            <p className="mt-1 max-w-sm text-[13px] text-zinc-500">
                                Every tool call made through the unified remote MCP endpoint will
                                appear here grouped by day.
                            </p>
                        </div>
                    ) : (
                        <div className="flex flex-col gap-4 px-5 pb-5">
                            {groupedActivity.map((group) => (
                                <div key={group.dayLabel}>
                                    <div className="mb-2 text-xs font-medium text-zinc-400">
                                        {group.dayLabel}
                                    </div>
                                    <div className="divide-y divide-black/[0.05]">
                                        {group.items.map(({ key, lead, count }) => {
                                            const errorText =
                                                lead.response_summary &&
                                                typeof lead.response_summary.error === 'string'
                                                    ? lead.response_summary.error
                                                    : null;
                                            return (
                                                <Link
                                                    key={key}
                                                    href={`/activity/${lead.id}`}
                                                    className="flex items-start gap-3 py-2.5 transition-colors hover:bg-zinc-50/70"
                                                >
                                                    <span className="w-16 shrink-0 pt-0.5 text-xs text-zinc-400 tabular-nums">
                                                        {formatTime(lead.created_at)}
                                                    </span>
                                                    <div className="min-w-0 flex-1">
                                                        <div className="text-[13.5px] text-zinc-800">
                                                            <span className="font-medium text-zinc-950">
                                                                {formatAgent(lead.agent_slug)}
                                                            </span>{' '}
                                                            called{' '}
                                                            <span className="font-mono text-xs font-medium text-zinc-900">
                                                                {lead.tool_name ?? lead.mcp_method}
                                                            </span>
                                                            {lead.project_key && (
                                                                <>
                                                                    {' '}
                                                                    on{' '}
                                                                    <span className="text-zinc-600">
                                                                        {lead.project_key}
                                                                    </span>
                                                                </>
                                                            )}
                                                        </div>
                                                        {errorText && (
                                                            <div className="mt-0.5 line-clamp-2 text-xs text-zinc-500">
                                                                {errorText}
                                                            </div>
                                                        )}
                                                    </div>
                                                    <div className="shrink-0 text-right text-xs">
                                                        {lead.status === 'denied' ? (
                                                            <span className="font-medium text-red-600">
                                                                Denied
                                                            </span>
                                                        ) : lead.status !== 'ok' ? (
                                                            <span className="font-medium text-red-600">
                                                                Failed
                                                            </span>
                                                        ) : count > 1 ? (
                                                            <span className="text-zinc-400">
                                                                {count} times
                                                            </span>
                                                        ) : (
                                                            <span className="text-zinc-400 tabular-nums">
                                                                {lead.duration_ms} ms
                                                            </span>
                                                        )}
                                                    </div>
                                                </Link>
                                            );
                                        })}
                                    </div>
                                </div>
                            ))}
                        </div>
                    )}
                </Card>

                <div className="flex flex-col gap-6">
                    <Card
                        title="Machines"
                        action={
                            <Link
                                href="/machines"
                                className="text-[13px] font-medium text-zinc-500 hover:text-zinc-950"
                            >
                                Manage
                            </Link>
                        }
                    >
                        <div className="flex flex-col gap-3 px-5 pb-5">
                            {machines.length === 0 ? (
                                <p className="text-[13px] text-zinc-500">
                                    Register your first machine to issue device tokens.
                                </p>
                            ) : (
                                <ul className="flex flex-col gap-2.5">
                                    {machines.map((machine) => (
                                        <li
                                            key={machine.id}
                                            className="flex items-center justify-between gap-3"
                                        >
                                            <Link
                                                href={`/machines/${machine.id}`}
                                                className="flex min-w-0 items-center gap-2.5 text-[13.5px] font-medium text-zinc-900 hover:underline"
                                            >
                                                <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-[#f7f7f8] text-zinc-600 shadow-[0_0_0_1px_rgb(0_0_0/0.06)]">
                                                    <Laptop className="size-3.5" />
                                                </span>
                                                <span className="truncate">{machine.name}</span>
                                            </Link>
                                            <ToggleSwitch
                                                checked={machine.is_enabled}
                                                onChange={(next) => toggleMachine(machine, next)}
                                                label={`Toggle ${machine.name}`}
                                            />
                                        </li>
                                    ))}
                                </ul>
                            )}

                            <Link
                                href="/machines"
                                className="mt-1 inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-xl bg-[#f7f7f8] text-[13px] font-medium text-zinc-800 transition-colors hover:bg-zinc-200/70"
                            >
                                <Plus className="size-3.5" />
                                Add machine
                            </Link>
                        </div>
                    </Card>

                    <Card
                        title="MCP Servers"
                        action={
                            <Link
                                href="/mcp-servers"
                                className="text-[13px] font-medium text-zinc-500 hover:text-zinc-950"
                            >
                                Manage
                            </Link>
                        }
                    >
                        <div className="flex flex-col gap-3 px-5 pb-5">
                            {mcp_servers.length === 0 ? (
                                <p className="text-[13px] text-zinc-500">
                                    Connect remote MCP providers to proxy their tools cleanly.
                                </p>
                            ) : (
                                <ul className="flex flex-col gap-2.5">
                                    {mcp_servers.map((server) => (
                                        <li
                                            key={server.id}
                                            className="flex items-center justify-between gap-3"
                                        >
                                            <Link
                                                href={`/mcp-servers/${server.id}`}
                                                className="flex min-w-0 items-center gap-2.5 text-[13.5px] font-medium text-zinc-900 hover:underline"
                                            >
                                                <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-[#f7f7f8] text-zinc-600 shadow-[0_0_0_1px_rgb(0_0_0/0.06)]">
                                                    <Plug className="size-3.5" />
                                                </span>
                                                <span className="truncate">{server.name}</span>
                                            </Link>
                                            <ToggleSwitch
                                                checked={server.is_enabled}
                                                onChange={(next) => toggleServer(server, next)}
                                                label={`Toggle ${server.name}`}
                                            />
                                        </li>
                                    ))}
                                </ul>
                            )}

                            <Link
                                href="/mcp-servers/create"
                                className="mt-1 inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-xl bg-[#f7f7f8] text-[13px] font-medium text-zinc-800 transition-colors hover:bg-zinc-200/70"
                            >
                                <Plus className="size-3.5" />
                                Add MCP server
                            </Link>
                        </div>
                    </Card>

                    <Card
                        title="Projects"
                        action={
                            <Link
                                href="/projects"
                                className="text-[13px] font-medium text-zinc-500 hover:text-zinc-950"
                            >
                                Manage
                            </Link>
                        }
                    >
                        <div className="flex flex-col gap-3 px-5 pb-5">
                            {projects.length === 0 ? (
                                <p className="text-[13px] text-zinc-500">
                                    Create projects manually or let them auto-discover on first use.
                                </p>
                            ) : (
                                <ul className="flex flex-col gap-2.5">
                                    {projects.map((project) => (
                                        <li
                                            key={project.id}
                                            className="flex items-center justify-between gap-3"
                                        >
                                            <Link
                                                href={`/projects/${project.id}`}
                                                className="flex min-w-0 items-center gap-2.5 text-[13.5px] font-medium text-zinc-900 hover:underline"
                                            >
                                                <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-[#f7f7f8] text-zinc-600 shadow-[0_0_0_1px_rgb(0_0_0/0.06)]">
                                                    <FolderKanban className="size-3.5" />
                                                </span>
                                                <span className="truncate">{project.name}</span>
                                            </Link>
                                            <span className="shrink-0 text-xs text-zinc-400">
                                                {formatRelativeTime(project.last_seen_at)}
                                            </span>
                                        </li>
                                    ))}
                                </ul>
                            )}

                            <Link
                                href="/projects"
                                className="mt-1 inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-xl bg-[#f7f7f8] text-[13px] font-medium text-zinc-800 transition-colors hover:bg-zinc-200/70"
                            >
                                <Plus className="size-3.5" />
                                Add project
                            </Link>
                        </div>
                    </Card>
                </div>
            </div>
        </AppLayout>
    );
}
