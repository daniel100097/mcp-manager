import { keepPreviousData, useMutation, useQuery } from "@tanstack/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import { FolderKanban, Laptop, type LucideIcon, Pause, Play, Plug, Plus } from "lucide-react";
import type { ReactNode } from "react";
import { Link, useSearchParams } from "react-router";
import { ActivityFlowChart } from "@/components/app/activity-flow-chart";
import { formatAgent, formatDayHeading, formatServer, formatTimeOfDay } from "@/components/app/activity-format";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { useActionHandlers } from "@/lib/actions";
import { formatRelativeTime } from "@/lib/format";
import { useTRPC } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import type { AppRouter } from "../../server/router";

type DashboardData = inferRouterOutputs<AppRouter>["dashboard"]["show"];
type ActivityEntry = DashboardData["recentActivity"][number];

/** A call, or a run of identical successful calls shown as one row. */
interface ActivityRow {
    lead: ActivityEntry;
    count: number;
}

const WINDOWS = [
    { value: "24h", label: "24 hours" },
    { value: "7d", label: "7 days" },
];

const PIVOTS = [
    { value: "agent", label: "By agent" },
    { value: "machine", label: "By machine" },
    { value: "project", label: "By project" },
];

const quietLinkClass = "text-sm font-medium text-muted-foreground transition-colors hover:text-foreground";

function greeting(): string {
    const hour = new Date().getHours();
    if (hour < 12) return "Good morning";
    if (hour < 18) return "Good afternoon";
    return "Good evening";
}

function agentMonogram(slug: string | null): string {
    const label = formatAgent(slug);
    const [first, second] = label.split(/\s+/).filter(Boolean);
    return (first && second ? `${first.charAt(0)}${second.charAt(0)}` : label.slice(0, 2)).toUpperCase();
}

/** "github__create_issue" is the tool "create_issue" of the server "github". */
function splitToolName(toolName: string | null, fallback: string): { prefix: string | null; name: string } {
    if (!toolName) return { prefix: null, name: fallback };
    const separator = toolName.indexOf("__");
    if (separator > 0 && separator < toolName.length - 2) {
        return { prefix: toolName.slice(0, separator), name: toolName.slice(separator + 2) };
    }
    return { prefix: null, name: toolName };
}

function groupActivityByDay(entries: ActivityEntry[]): { day: string; rows: ActivityRow[] }[] {
    const groups: { day: string; rows: ActivityRow[] }[] = [];
    for (const entry of entries) {
        const day = formatDayHeading(entry.createdAt);
        let group = groups.find((candidate) => candidate.day === day);
        if (!group) {
            group = { day, rows: [] };
            groups.push(group);
        }

        const last = group.rows.at(-1);
        const repeatsLast =
            last !== undefined &&
            last.lead.status === "ok" &&
            entry.status === "ok" &&
            last.lead.agentSlug === entry.agentSlug &&
            last.lead.toolName === entry.toolName &&
            last.lead.projectKey === entry.projectKey;

        if (repeatsLast) last.count += 1;
        else group.rows.push({ lead: entry, count: 1 });
    }
    return groups;
}

function SegmentedControl({
    label,
    value,
    options,
    onChange,
}: {
    label: string;
    value: string;
    options: { value: string; label: string }[];
    onChange: (value: string) => void;
}) {
    return (
        <ToggleGroup
            type="single"
            variant="outline"
            size="sm"
            aria-label={label}
            value={value}
            // Radix reports "" when the pressed item is pressed again; one option always stays chosen.
            onValueChange={(next) => next && onChange(next)}
        >
            {options.map((option) => (
                <ToggleGroupItem key={option.value} value={option.value}>
                    {option.label}
                </ToggleGroupItem>
            ))}
        </ToggleGroup>
    );
}

function ActivityOutcome({ row }: { row: ActivityRow }) {
    const { lead, count } = row;
    if (lead.status === "denied") return <span className="font-medium text-destructive">Denied</span>;
    if (lead.status === "error") return <span className="font-medium text-destructive">Failed</span>;
    if (lead.status === "pending") return <span className="text-muted-foreground">Pending</span>;
    if (count > 1) return <span className="text-muted-foreground">{count} times</span>;
    return <span className="text-muted-foreground tabular-nums">{lead.durationMs} ms</span>;
}

function ActivityFeedRow({ row, serverNames }: { row: ActivityRow; serverNames: Record<string, string> }) {
    const { lead } = row;
    const failed = lead.status === "error" || lead.status === "denied";
    const { prefix, name } = splitToolName(lead.toolName, lead.mcpMethod);
    const serverLabel = formatServer(lead.serverSlug ?? prefix, serverNames);

    return (
        <Link to={`/activity/${lead.id}`} className="flex items-start gap-3 px-6 py-2.5 transition-colors hover:bg-accent/50">
            <span title={formatRelativeTime(lead.createdAt)} className="w-16 shrink-0 pt-0.5 text-xs text-muted-foreground tabular-nums">
                {formatTimeOfDay(lead.createdAt)}
            </span>
            <span
                aria-hidden="true"
                className="flex size-6 shrink-0 items-center justify-center rounded-md border bg-muted text-[10px] font-semibold text-muted-foreground"
            >
                {agentMonogram(lead.agentSlug)}
            </span>
            <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-sm text-muted-foreground">
                    <span className="font-medium text-foreground">{formatAgent(lead.agentSlug)}</span>
                    <span>{failed ? "tried to call" : "called"}</span>
                    {serverLabel && (
                        <span className="rounded-md bg-muted px-1.5 py-0.5 text-[11px] font-medium text-foreground">{serverLabel}</span>
                    )}
                    <span className="font-mono text-xs font-medium break-all text-foreground">{name}</span>
                    {lead.projectKey && <span>on {lead.projectKey}</span>}
                </div>
                {lead.error && <div className="mt-0.5 line-clamp-2 text-xs break-words text-muted-foreground">{lead.error}</div>}
            </div>
            <div className="w-16 shrink-0 pt-0.5 text-right text-xs">
                <ActivityOutcome row={row} />
            </div>
        </Link>
    );
}

function RecentActivity({ entries, serverNames }: { entries: ActivityEntry[]; serverNames: Record<string, string> }) {
    const groups = groupActivityByDay(entries);

    if (groups.length === 0) {
        return (
            <div className="flex flex-col items-center justify-center px-6 py-12 text-center">
                <p className="text-sm font-medium">No agent activity yet</p>
                <p className="mt-1 max-w-sm text-sm text-muted-foreground">
                    Every tool call made through the unified remote MCP endpoint will appear here grouped by day.
                </p>
            </div>
        );
    }

    return (
        <div className="flex flex-col">
            {groups.map((group) => (
                <div key={group.day}>
                    <div className="px-6 pt-2 pb-1.5 text-xs font-medium text-muted-foreground">{group.day}</div>
                    <div className="divide-y">
                        {group.rows.map((row) => (
                            <ActivityFeedRow key={row.lead.id} row={row} serverNames={serverNames} />
                        ))}
                    </div>
                </div>
            ))}
        </div>
    );
}

/** One of the short lists beside the activity feed, with its way to the full list and to adding one. */
function RailCard({
    title,
    manageTo,
    emptyText,
    addTo,
    addLabel,
    isEmpty,
    children,
}: {
    title: string;
    manageTo: string;
    emptyText: string;
    addTo: string;
    addLabel: string;
    isEmpty: boolean;
    children: ReactNode;
}) {
    return (
        <Card className="gap-4 py-5">
            <CardHeader className="flex items-center justify-between gap-3 px-5">
                <CardTitle className="text-sm">{title}</CardTitle>
                <Link to={manageTo} className={quietLinkClass}>
                    Manage
                </Link>
            </CardHeader>
            <CardContent className="flex flex-col gap-3 px-5">
                {isEmpty ? (
                    <p className="text-sm text-muted-foreground">{emptyText}</p>
                ) : (
                    <ul className="flex flex-col gap-2.5">{children}</ul>
                )}
                <Button variant="secondary" className="mt-1 w-full" asChild>
                    <Link to={addTo}>
                        <Plus className="size-3.5" />
                        {addLabel}
                    </Link>
                </Button>
            </CardContent>
        </Card>
    );
}

function RailItem({
    to,
    icon: Icon,
    dimmed = false,
    trailing,
    children,
}: {
    to: string;
    icon: LucideIcon;
    dimmed?: boolean;
    trailing: ReactNode;
    children: ReactNode;
}) {
    return (
        <li className="flex items-center justify-between gap-3">
            <Link
                to={to}
                className={cn("flex min-w-0 items-center gap-2.5 text-sm font-medium hover:underline", dimmed && "text-muted-foreground")}
            >
                <span className="flex size-7 shrink-0 items-center justify-center rounded-lg border bg-muted text-muted-foreground">
                    <Icon className="size-3.5" />
                </span>
                <span className="truncate">{children}</span>
            </Link>
            {trailing}
        </li>
    );
}

function DashboardSkeleton() {
    return (
        <>
            <Skeleton className="h-9 w-64" />
            <Skeleton className="h-64 w-full rounded-xl" />
            <div className="grid grid-cols-1 gap-6 lg:grid-cols-[2fr_1fr]">
                <Skeleton className="h-96 rounded-xl" />
                <Skeleton className="h-96 rounded-xl" />
            </div>
        </>
    );
}

export function Dashboard() {
    const trpc = useTRPC();
    const [searchParams, setSearchParams] = useSearchParams();
    const dashboard = useQuery(
        trpc.dashboard.show.queryOptions(
            { window: searchParams.get("window") ?? undefined, pivot: searchParams.get("pivot") ?? undefined },
            { placeholderData: keepPreviousData },
        ),
    );

    const handlers = useActionHandlers();
    const setGatewayPaused = useMutation(trpc.settings.setGatewayPaused.mutationOptions(handlers));
    const updateMachine = useMutation(trpc.machines.update.mutationOptions(handlers));
    const setServerEnabled = useMutation(trpc.mcpServers.setEnabled.mutationOptions(handlers));

    if (!dashboard.data) return dashboard.isPending ? <DashboardSkeleton /> : null;

    const { firstName, gatewayPaused, window: timeWindow, pivot, flow, recentActivity, machines, projects, mcpServers } = dashboard.data;
    const serverNames = Object.fromEntries(mcpServers.map((server) => [server.slug, server.name]));

    const showFlow = (nextWindow: string, nextPivot: string) =>
        setSearchParams({ window: nextWindow, pivot: nextPivot }, { replace: true, preventScrollReset: true });

    return (
        <>
            <header className="flex flex-wrap items-center justify-between gap-4">
                <h1 className="text-2xl font-semibold tracking-tight">
                    {greeting()}, {firstName}
                </h1>

                <Button
                    variant={gatewayPaused ? "default" : "outline"}
                    disabled={setGatewayPaused.isPending}
                    onClick={() => setGatewayPaused.mutate({ paused: !gatewayPaused })}
                >
                    {gatewayPaused ? <Play className="size-3.5" /> : <Pause className="size-3.5" />}
                    {gatewayPaused ? "Resume" : "Pause"}
                </Button>
            </header>

            <Card className="gap-2 pb-0">
                <CardHeader className="flex flex-wrap items-center justify-between gap-3">
                    <CardTitle className="text-sm">Who did what</CardTitle>
                    <div className="flex flex-wrap items-center gap-2">
                        <SegmentedControl
                            label="Time window"
                            value={timeWindow}
                            options={WINDOWS}
                            onChange={(next) => showFlow(next, pivot)}
                        />
                        <SegmentedControl
                            label="Group flow by"
                            value={pivot}
                            options={PIVOTS}
                            onChange={(next) => showFlow(timeWindow, next)}
                        />
                    </div>
                </CardHeader>
                <ActivityFlowChart flow={flow} serverNames={serverNames} />
            </Card>

            <div className="grid grid-cols-1 gap-6 lg:grid-cols-[2fr_1fr]">
                <Card className="min-w-0 gap-3 self-start pb-3">
                    <CardHeader className="flex items-center justify-between gap-3">
                        <CardTitle className="text-sm">Recent activity</CardTitle>
                        <Link to="/activity" className={quietLinkClass}>
                            See all
                        </Link>
                    </CardHeader>
                    <RecentActivity entries={recentActivity} serverNames={serverNames} />
                </Card>

                <div className="flex min-w-0 flex-col gap-6">
                    <RailCard
                        title="Machines"
                        manageTo="/machines"
                        emptyText="Register your first machine to issue device tokens."
                        addTo="/machines"
                        addLabel="Add machine"
                        isEmpty={machines.length === 0}
                    >
                        {machines.map((machine) => (
                            <RailItem
                                key={machine.id}
                                to={`/machines/${machine.id}`}
                                icon={Laptop}
                                dimmed={!machine.isEnabled}
                                trailing={
                                    <Switch
                                        aria-label={`Toggle ${machine.name}`}
                                        checked={machine.isEnabled}
                                        disabled={updateMachine.isPending && updateMachine.variables.id === machine.id}
                                        onCheckedChange={(isEnabled) => updateMachine.mutate({ id: machine.id, isEnabled })}
                                    />
                                }
                            >
                                {machine.name}
                            </RailItem>
                        ))}
                    </RailCard>

                    <RailCard
                        title="MCP Servers"
                        manageTo="/mcp-servers"
                        emptyText="Connect remote MCP providers to proxy their tools cleanly."
                        addTo="/mcp-servers/create"
                        addLabel="Add MCP server"
                        isEmpty={mcpServers.length === 0}
                    >
                        {mcpServers.map((server) => (
                            <RailItem
                                key={server.id}
                                to={`/mcp-servers/${server.id}`}
                                icon={Plug}
                                dimmed={!server.isEnabled}
                                trailing={
                                    <Switch
                                        aria-label={`Toggle ${server.name}`}
                                        checked={server.isEnabled}
                                        disabled={setServerEnabled.isPending && setServerEnabled.variables.id === server.id}
                                        onCheckedChange={(isEnabled) => setServerEnabled.mutate({ id: server.id, isEnabled })}
                                    />
                                }
                            >
                                {server.name}
                            </RailItem>
                        ))}
                    </RailCard>

                    <RailCard
                        title="Projects"
                        manageTo="/projects"
                        emptyText="Create projects manually or let them auto-discover on first use."
                        addTo="/projects"
                        addLabel="Add project"
                        isEmpty={projects.length === 0}
                    >
                        {projects.map((project) => (
                            <RailItem
                                key={project.id}
                                to={`/projects/${project.id}`}
                                icon={FolderKanban}
                                trailing={
                                    <span className="shrink-0 text-xs text-muted-foreground">{formatRelativeTime(project.lastSeenAt)}</span>
                                }
                            >
                                {project.name}
                                {project.machineName && (
                                    <span className="font-normal text-muted-foreground"> on {project.machineName}</span>
                                )}
                            </RailItem>
                        ))}
                    </RailCard>
                </div>
            </div>
        </>
    );
}
