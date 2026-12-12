import { Head, Link, router } from '@inertiajs/react';
import { FolderKanban, Laptop, Pause, Play, Plug, Plus } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import ActivityFlowChart from '../components/ActivityFlowChart';
import { formatAgent } from '../components/ConnectSnippets';
import { Button, Card, SegmentedControl, ToggleSwitch, formatAbsoluteTime, formatRelativeTime } from '../components/ui';
import AppLayout from '../layouts/AppLayout';
import type { ActivityFlowData, ActivityLog, Machine, McpServer, Project } from '../types';

interface Props {
    first_name: string;
    gateway_paused: boolean;
    window: string;
    pivot: string;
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

function agentMonogram(slug: string | null): string {
    const label = formatAgent(slug);
    const words = label.split(/\s+/).filter(Boolean);
    if (words.length >= 2) {
        return `${words[0][0]}${words[1][0]}`.toUpperCase();
    }
    return label.slice(0, 2).toUpperCase();
}

function splitToolName(toolName: string | null, fallback: string): { prefix: string | null; name: string } {
    if (!toolName) return { prefix: null, name: fallback };
    const idx = toolName.indexOf('__');
    if (idx > 0 && idx < toolName.length - 2) {
        return { prefix: toolName.slice(0, idx), name: toolName.slice(idx + 2) };
    }
    return { prefix: null, name: toolName };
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

function RailCard({
    title,
    manageHref,
    emptyText,
    addHref,
    addLabel,
    children,
    isEmpty,
}: {
    title: string;
    manageHref: string;
    emptyText: string;
    addHref: string;
    addLabel: string;
    children: ReactNode;
    isEmpty: boolean;
}) {
    return (
        <Card
            title={title}
            action={
                <Link
                    href={manageHref}
                    className="text-[13px] font-medium text-zinc-500 transition-colors hover:text-zinc-950"
                >
                    Manage
                </Link>
            }
        >
            <div className="flex flex-col gap-3 px-5 pb-5">
                {isEmpty ? <p className="text-[13px] text-zinc-500">{emptyText}</p> : children}
                <Link
                    href={addHref}
                    className="mt-1 inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-xl bg-canvas text-[13px] font-medium text-zinc-800 transition-colors hover:bg-zinc-200/70"
                >
                    <Plus className="size-3.5" />
                    {addLabel}
                </Link>
            </div>
        </Card>
    );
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
    const [pendingKey, setPendingKey] = useState<string | null>(null);
    const groupedActivity = useMemo(() => groupActivityByLocalDay(recent_activity), [recent_activity]);
    const serverNames = useMemo(() => Object.fromEntries(mcp_servers.map((s) => [s.slug, s.name])), [mcp_servers]);

    const togglePause = () => {
        setPendingKey('pause');
        const opts = { preserveScroll: true, onFinish: () => setPendingKey(null) };
        if (gateway_paused) {
            router.delete('/gateway/pause', opts);
        } else {
            router.post('/gateway/pause', {}, opts);
        }
    };

    const toggleMachine = (machine: Machine, next: boolean) => {
        const key = `machine:${machine.id}`;
        setPendingKey(key);
        router.patch(
            `/machines/${machine.id}`,
            { is_enabled: next },
            { preserveScroll: true, onFinish: () => setPendingKey(null) },
        );
    };

    const toggleServer = (server: McpServer, next: boolean) => {
        const key = `server:${server.id}`;
        setPendingKey(key);
        router.patch(
            `/mcp-servers/${server.id}`,
            { is_enabled: next },
            { preserveScroll: true, onFinish: () => setPendingKey(null) },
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
        <AppLayout>
            <Head title="Home" />

            <header className="flex flex-wrap items-center justify-between gap-4">
                <h1 className="text-[22px] leading-7 font-semibold tracking-[-0.02em] text-zinc-950">
                    {greetingPrefix()}, {first_name}
                </h1>

                <Button
                    variant={gateway_paused ? 'primary' : 'default'}
                    size="md"
                    disabled={pendingKey === 'pause'}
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
                    <div className="flex flex-wrap items-center gap-2">
                        <SegmentedControl
                            ariaLabel="Time window"
                            value={activeWindow}
                            onChange={(next) => setFlowQuery(next, activePivot)}
                            options={[
                                { value: '24h', label: '24 hours' },
                                { value: '7d', label: '7 days' },
                            ]}
                        />
                        <SegmentedControl
                            ariaLabel="Group flow by"
                            value={activePivot}
                            onChange={(next) => setFlowQuery(activeWindow, next)}
                            options={[
                                { value: 'agent', label: 'By agent' },
                                { value: 'machine', label: 'By machine' },
                                { value: 'project', label: 'By project' },
                            ]}
                        />
                    </div>
                }
            >
                <ActivityFlowChart flow={flow} serverNames={serverNames} />
            </Card>

            <div className="grid grid-cols-1 gap-6 lg:grid-cols-[2fr_1fr]">
                <Card
                    title="Recent activity"
                    action={
                        <Link
                            href="/activity"
                            className="text-[13px] font-medium text-zinc-500 transition-colors hover:text-zinc-950"
                        >
                            See all
                        </Link>
                    }
                >
                    {groupedActivity.length === 0 ? (
                        <div className="flex flex-col items-center justify-center px-6 py-12 text-center">
                            <p className="text-[13px] font-medium text-zinc-900">No agent activity yet</p>
                            <p className="mt-1 max-w-sm text-[13px] text-zinc-500">
                                Every tool call made through the unified remote MCP endpoint will appear here grouped by
                                day.
                            </p>
                        </div>
                    ) : (
                        <div className="flex flex-col pb-3">
                            {groupedActivity.map((group) => (
                                <div key={group.dayLabel}>
                                    <div className="px-5 pt-2 pb-1.5 text-xs font-medium text-zinc-500">
                                        {group.dayLabel}
                                    </div>
                                    <div className="divide-y divide-black/[0.05]">
                                        {group.items.map(({ key, lead, count }) => {
                                            const isFailure = lead.status !== 'ok';
                                            const errorText =
                                                lead.response_summary && typeof lead.response_summary.error === 'string'
                                                    ? lead.response_summary.error
                                                    : null;
                                            const { prefix, name } = splitToolName(lead.tool_name, lead.mcp_method);
                                            const serverSlug = lead.server_slug ?? prefix;
                                            const serverLabel = serverSlug
                                                ? (serverNames[serverSlug] ??
                                                  (serverSlug === 'custom' ? 'Custom' : serverSlug))
                                                : null;

                                            return (
                                                <Link
                                                    key={key}
                                                    href={`/activity/${lead.id}`}
                                                    className="flex items-start gap-3 px-5 py-2.5 transition-colors hover:bg-zinc-50/80"
                                                >
                                                    <span
                                                        title={formatRelativeTime(lead.created_at)}
                                                        className="w-16 shrink-0 pt-0.5 text-xs text-zinc-500 tabular-nums"
                                                    >
                                                        {formatAbsoluteTime(lead.created_at)}
                                                    </span>
                                                    <span
                                                        aria-hidden="true"
                                                        className="flex size-6 shrink-0 items-center justify-center rounded-md bg-canvas text-[10px] font-semibold text-zinc-600 shadow-[0_0_0_1px_rgb(0_0_0/0.06)]"
                                                    >
                                                        {agentMonogram(lead.agent_slug)}
                                                    </span>
                                                    <div className="min-w-0 flex-1">
                                                        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[13px] text-zinc-700">
                                                            <span className="font-medium text-zinc-950">
                                                                {formatAgent(lead.agent_slug)}
                                                            </span>
                                                            <span>{isFailure ? 'tried to call' : 'called'}</span>
                                                            {serverLabel && (
                                                                <span className="rounded-md bg-zinc-100 px-1.5 py-0.5 text-[11px] font-medium text-zinc-700">
                                                                    {serverLabel}
                                                                </span>
                                                            )}
                                                            <span className="font-mono text-xs font-medium text-zinc-900">
                                                                {name}
                                                            </span>
                                                            {lead.project_key && (
                                                                <span className="text-zinc-500">
                                                                    on {lead.project_key}
                                                                </span>
                                                            )}
                                                        </div>
                                                        {errorText && (
                                                            <div className="mt-0.5 line-clamp-2 text-xs text-zinc-500">
                                                                {errorText}
                                                            </div>
                                                        )}
                                                    </div>
                                                    <div className="w-16 shrink-0 pt-0.5 text-right text-xs">
                                                        {lead.status === 'denied' ? (
                                                            <span className="font-medium text-danger">Denied</span>
                                                        ) : lead.status !== 'ok' ? (
                                                            <span className="font-medium text-danger">Failed</span>
                                                        ) : count > 1 ? (
                                                            <span className="text-zinc-500">{count} times</span>
                                                        ) : (
                                                            <span className="text-zinc-500 tabular-nums">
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
                    <RailCard
                        title="Machines"
                        manageHref="/machines"
                        emptyText="Register your first machine to issue device tokens."
                        addHref="/machines"
                        addLabel="Add machine"
                        isEmpty={machines.length === 0}
                    >
                        <ul className="flex flex-col gap-2.5">
                            {machines.map((machine) => (
                                <li key={machine.id} className="flex items-center justify-between gap-3">
                                    <Link
                                        href={`/machines/${machine.id}`}
                                        className={`flex min-w-0 items-center gap-2.5 text-[13px] font-medium hover:underline ${
                                            machine.is_enabled ? 'text-zinc-900' : 'text-zinc-400'
                                        }`}
                                    >
                                        <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-canvas text-zinc-600 shadow-[0_0_0_1px_rgb(0_0_0/0.06)]">
                                            <Laptop className="size-3.5" />
                                        </span>
                                        <span className="truncate">{machine.name}</span>
                                    </Link>
                                    <ToggleSwitch
                                        checked={machine.is_enabled}
                                        disabled={pendingKey === `machine:${machine.id}`}
                                        onChange={(next) => toggleMachine(machine, next)}
                                        label={`Toggle ${machine.name}`}
                                    />
                                </li>
                            ))}
                        </ul>
                    </RailCard>

                    <RailCard
                        title="MCP Servers"
                        manageHref="/mcp-servers"
                        emptyText="Connect remote MCP providers to proxy their tools cleanly."
                        addHref="/mcp-servers/create"
                        addLabel="Add MCP server"
                        isEmpty={mcp_servers.length === 0}
                    >
                        <ul className="flex flex-col gap-2.5">
                            {mcp_servers.map((server) => (
                                <li key={server.id} className="flex items-center justify-between gap-3">
                                    <Link
                                        href={`/mcp-servers/${server.id}`}
                                        className={`flex min-w-0 items-center gap-2.5 text-[13px] font-medium hover:underline ${
                                            server.is_enabled ? 'text-zinc-900' : 'text-zinc-400'
                                        }`}
                                    >
                                        <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-canvas text-zinc-600 shadow-[0_0_0_1px_rgb(0_0_0/0.06)]">
                                            <Plug className="size-3.5" />
                                        </span>
                                        <span className="truncate">{server.name}</span>
                                    </Link>
                                    <ToggleSwitch
                                        checked={server.is_enabled}
                                        disabled={pendingKey === `server:${server.id}`}
                                        onChange={(next) => toggleServer(server, next)}
                                        label={`Toggle ${server.name}`}
                                    />
                                </li>
                            ))}
                        </ul>
                    </RailCard>

                    <RailCard
                        title="Projects"
                        manageHref="/projects"
                        emptyText="Create projects manually or let them auto-discover on first use."
                        addHref="/projects"
                        addLabel="Add project"
                        isEmpty={projects.length === 0}
                    >
                        <ul className="flex flex-col gap-2.5">
                            {projects.map((project) => (
                                <li key={project.id} className="flex items-center justify-between gap-3">
                                    <Link
                                        href={`/projects/${project.id}`}
                                        className="flex min-w-0 items-center gap-2.5 text-[13px] font-medium text-zinc-900 hover:underline"
                                    >
                                        <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-canvas text-zinc-600 shadow-[0_0_0_1px_rgb(0_0_0/0.06)]">
                                            <FolderKanban className="size-3.5" />
                                        </span>
                                        <span className="truncate">{project.name}</span>
                                    </Link>
                                    <span className="shrink-0 text-xs text-zinc-500">
                                        {formatRelativeTime(project.last_seen_at)}
                                    </span>
                                </li>
                            ))}
                        </ul>
                    </RailCard>
                </div>
            </div>
        </AppLayout>
    );
}
