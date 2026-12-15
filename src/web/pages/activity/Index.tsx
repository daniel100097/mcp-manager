import { keepPreviousData, useQuery } from "@tanstack/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import { ChevronDown } from "lucide-react";
import { useState } from "react";
import { Link, useSearchParams } from "react-router";
import { formatAgent, formatServer, formatSource, formatTimeOfDay, groupByDay, KNOWN_AGENTS } from "@/components/app/activity-format";
import { PageHeader } from "@/components/app/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { formatRelativeTime } from "@/lib/format";
import { useTRPC } from "@/lib/trpc";
import type { AppRouter } from "../../../server/router";

type ActivityList = inferRouterOutputs<AppRouter>["activity"]["list"];
type ActivityEntry = ActivityList["logs"][number];

interface Option {
    value: string;
    label: string;
}

/** The query string parameters that narrow the list. `limit` only says how much of it to show. */
const FILTER_PARAMS = ["days", "status", "agent", "machine_id", "source", "project_id", "server", "tool"] as const;
const SECONDARY_FILTER_PARAMS = ["source", "project_id", "server", "tool"] as const;

const MAX_LIMIT = 500;

const DAY_OPTIONS: Option[] = [
    { value: "1", label: "Last 24 hours" },
    { value: "7", label: "Last 7 days" },
    { value: "30", label: "Last 30 days" },
];

const STATUS_LABELS: Record<ActivityEntry["status"], string> = {
    ok: "OK",
    denied: "Denied",
    error: "Error",
    pending: "Pending",
};

const SOURCE_LABELS: Record<ActivityEntry["source"], string> = {
    gateway: "MCP Gateway",
    bridge: "Local Bridge",
    web_playground: "Tool Tester",
};

const AGENT_OPTIONS: Option[] = [
    ...KNOWN_AGENTS.map((agent) => ({ value: agent.slug, label: agent.label })),
    { value: "web-playground", label: "Tool Tester" },
    { value: "unknown", label: "Unknown agent" },
];

const ROW_GRID = "md:grid-cols-[72px_minmax(0,1.6fr)_minmax(0,1fr)_minmax(0,1.2fr)_72px] md:gap-x-3";

const toOptions = (labels: Record<string, string>): Option[] => Object.entries(labels).map(([value, label]) => ({ value, label }));

function numberParam(value: string | null): number | null {
    const parsed = value ? Number.parseInt(value, 10) : Number.NaN;
    return Number.isNaN(parsed) ? null : parsed;
}

/** A filter with an "all" choice. The empty value means no filter. */
function FilterSelect({
    label,
    allLabel,
    value,
    options,
    onChange,
}: {
    label: string;
    allLabel: string;
    value: string;
    options: Option[];
    onChange: (value: string) => void;
}) {
    // A filter can arrive by link for something the list no longer offers, such as a deleted machine.
    const shown = value && !options.some((option) => option.value === value) ? [...options, { value, label: value }] : options;

    return (
        // Radix reserves the empty value for "nothing chosen", so "all" stands in for it.
        <Select value={value || "all"} onValueChange={(next) => onChange(next === "all" ? "" : next)}>
            <SelectTrigger aria-label={label} className="w-full">
                <SelectValue />
            </SelectTrigger>
            <SelectContent>
                <SelectItem value="all">{allLabel}</SelectItem>
                {shown.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                        {option.label}
                    </SelectItem>
                ))}
            </SelectContent>
        </Select>
    );
}

function StatusBadge({ status }: { status: ActivityEntry["status"] }) {
    if (status === "ok") return null;
    return (
        <Badge variant="outline" className={status === "pending" ? undefined : "border-destructive/30 bg-destructive/10 text-destructive"}>
            {STATUS_LABELS[status]}
        </Badge>
    );
}

function ActivityRow({ log, serverNames }: { log: ActivityEntry; serverNames: Record<string, string> }) {
    const serverLabel = formatServer(log.serverSlug, serverNames);

    return (
        <Link
            to={`/activity/${log.id}`}
            className={`grid grid-cols-1 items-center gap-y-1.5 px-6 py-3 transition-colors hover:bg-accent/50 ${ROW_GRID}`}
        >
            <span title={formatRelativeTime(log.createdAt)} className="text-xs text-muted-foreground tabular-nums">
                {formatTimeOfDay(log.createdAt)}
            </span>

            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <StatusBadge status={log.status} />
                <span className="truncate font-mono text-sm font-medium">{log.toolName ?? log.mcpMethod}</span>
                {serverLabel && <Badge variant="secondary">{serverLabel}</Badge>}
                {log.mcpMethod !== "tools/call" && <Badge variant="secondary">{log.mcpMethod}</Badge>}
                {log.source !== "gateway" && <span className="text-xs text-muted-foreground">{formatSource(log.source)}</span>}
            </div>

            <span className="truncate text-sm">{formatAgent(log.agentSlug)}</span>

            <span className="truncate text-xs text-muted-foreground">
                {[log.machineName, log.projectKey].filter(Boolean).join(" · ") || "—"}
            </span>

            <span className="text-xs text-muted-foreground tabular-nums md:text-right">{log.durationMs} ms</span>
        </Link>
    );
}

function Events({ data, onLoadMore }: { data: ActivityList; onLoadMore: () => void }) {
    const { logs, hasMore, limit } = data;
    const serverNames = Object.fromEntries(data.servers.map((server) => [server.slug, server.name]));

    return (
        <Card className="gap-0 pb-0">
            <CardHeader className="pb-4">
                <CardTitle className="text-sm">Events ({logs.length})</CardTitle>
                {hasMore && <CardDescription>Showing latest {logs.length} matching events.</CardDescription>}
            </CardHeader>

            {logs.length === 0 ? (
                <div className="border-t px-6 py-12 text-center">
                    <p className="text-sm font-medium">No matching activity logs</p>
                    <p className="mt-1 text-sm text-muted-foreground">
                        Tool calls and gateway requests will show up here with redacted payloads and latency.
                    </p>
                </div>
            ) : (
                <div>
                    <div
                        className={`hidden items-center border-y bg-muted/50 px-6 py-2 text-[11px] font-medium tracking-wide text-muted-foreground uppercase md:grid ${ROW_GRID}`}
                    >
                        <span>Time</span>
                        <span>Tool</span>
                        <span>Agent</span>
                        <span>Machine & project</span>
                        <span className="text-right">Duration</span>
                    </div>

                    {groupByDay(logs).map((group) => (
                        <div key={group.day}>
                            <div className="border-b bg-muted/30 px-6 py-1.5 text-xs font-medium text-muted-foreground">{group.day}</div>
                            <div className="divide-y">
                                {group.entries.map((log) => (
                                    <ActivityRow key={log.id} log={log} serverNames={serverNames} />
                                ))}
                            </div>
                        </div>
                    ))}

                    {hasMore && limit < MAX_LIMIT && (
                        <div className="flex justify-center border-t px-6 py-3.5">
                            <Button size="sm" variant="outline" onClick={onLoadMore}>
                                Load more
                            </Button>
                        </div>
                    )}
                </div>
            )}
        </Card>
    );
}

export function ActivityIndex() {
    const trpc = useTRPC();
    const [searchParams, setSearchParams] = useSearchParams();
    const param = (name: string) => searchParams.get(name) ?? "";

    const activity = useQuery(
        trpc.activity.list.queryOptions(
            {
                source: param("source") || null,
                status: param("status") || null,
                agent: param("agent") || null,
                machineId: numberParam(searchParams.get("machine_id")),
                projectId: numberParam(searchParams.get("project_id")),
                server: param("server") || null,
                tool: param("tool") || null,
                days: numberParam(searchParams.get("days")),
                limit: numberParam(searchParams.get("limit")),
            },
            { placeholderData: keepPreviousData },
        ),
    );

    const hasFilters = FILTER_PARAMS.some((name) => searchParams.has(name));
    const [moreFiltersOpen, setMoreFiltersOpen] = useState(() => SECONDARY_FILTER_PARAMS.some((name) => searchParams.has(name)));

    // Changing a filter starts again from the newest events: the next list is as long as the default.
    const setFilter = (name: (typeof FILTER_PARAMS)[number], value: string) => {
        const next = new URLSearchParams(searchParams);
        if (value) next.set(name, value);
        else next.delete(name);
        next.delete("limit");
        setSearchParams(next, { replace: true, preventScrollReset: true });
    };

    const loadMore = () => {
        const next = new URLSearchParams(searchParams);
        next.set("limit", String(Math.min(MAX_LIMIT, (activity.data?.limit ?? 100) + 100)));
        setSearchParams(next, { replace: true, preventScrollReset: true });
    };

    const machines = activity.data?.machines ?? [];
    const machineNames = new Map(machines.map((machine) => [machine.id, machine.name]));
    const projectOptions = (activity.data?.projects ?? []).map((project) => {
        const machineName = machineNames.get(project.machineId);
        return { value: String(project.id), label: machineName ? `${project.name} on ${machineName}` : project.name };
    });
    const serverOptions = [
        ...(activity.data?.servers ?? []).map((server) => ({ value: server.slug, label: server.name })),
        { value: "custom", label: "Custom tools" },
    ];
    const agent = param("agent");
    const agentOptions =
        agent && !AGENT_OPTIONS.some((option) => option.value === agent)
            ? [...AGENT_OPTIONS, { value: agent, label: formatAgent(agent) }]
            : AGENT_OPTIONS;

    return (
        <>
            <PageHeader title="Activity" subtitle="Complete audit trail of every MCP gateway call, denial, and Tool Tester run." />

            <Card className="py-4">
                <CardContent className="flex flex-col gap-3 px-4">
                    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-[1fr_1fr_1fr_1fr_auto] lg:items-center">
                        <FilterSelect
                            label="Filter by time window"
                            allLabel="Any time"
                            value={param("days")}
                            options={DAY_OPTIONS}
                            onChange={(value) => setFilter("days", value)}
                        />
                        <FilterSelect
                            label="Filter by status"
                            allLabel="All statuses"
                            value={param("status")}
                            options={toOptions(STATUS_LABELS)}
                            onChange={(value) => setFilter("status", value)}
                        />
                        <FilterSelect
                            label="Filter by agent"
                            allLabel="All agents"
                            value={agent}
                            options={agentOptions}
                            onChange={(value) => setFilter("agent", value)}
                        />
                        <FilterSelect
                            label="Filter by machine"
                            allLabel="All machines"
                            value={param("machine_id")}
                            options={machines.map((machine) => ({ value: String(machine.id), label: machine.name }))}
                            onChange={(value) => setFilter("machine_id", value)}
                        />
                        {hasFilters && (
                            <Button variant="ghost" onClick={() => setSearchParams({}, { replace: true })}>
                                Clear filters
                            </Button>
                        )}
                    </div>

                    <Collapsible open={moreFiltersOpen} onOpenChange={setMoreFiltersOpen}>
                        <CollapsibleTrigger className="group inline-flex cursor-pointer items-center gap-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground">
                            <ChevronDown className="size-3.5 transition-transform group-data-[state=open]:rotate-180" />
                            More filters
                        </CollapsibleTrigger>
                        <CollapsibleContent className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                            <FilterSelect
                                label="Filter by source"
                                allLabel="All sources"
                                value={param("source")}
                                options={toOptions(SOURCE_LABELS)}
                                onChange={(value) => setFilter("source", value)}
                            />
                            <FilterSelect
                                label="Filter by project"
                                allLabel="All projects"
                                value={param("project_id")}
                                options={projectOptions}
                                onChange={(value) => setFilter("project_id", value)}
                            />
                            <FilterSelect
                                label="Filter by MCP server"
                                allLabel="All MCP servers"
                                value={param("server")}
                                options={serverOptions}
                                onChange={(value) => setFilter("server", value)}
                            />
                            <Input
                                // Applied when the field is left. Remounts with the URL's value when the filter is cleared.
                                key={param("tool")}
                                aria-label="Filter by exact tool name"
                                placeholder="Exact tool name"
                                defaultValue={param("tool")}
                                onBlur={(event) => {
                                    const value = event.target.value.trim();
                                    if (value !== param("tool")) setFilter("tool", value);
                                }}
                                onKeyDown={(event) => {
                                    if (event.key === "Enter") event.currentTarget.blur();
                                }}
                            />
                        </CollapsibleContent>
                    </Collapsible>
                </CardContent>
            </Card>

            {activity.data ? (
                <Events data={activity.data} onLoadMore={loadMore} />
            ) : (
                activity.isPending && <Skeleton className="h-96 rounded-xl" />
            )}
        </>
    );
}
