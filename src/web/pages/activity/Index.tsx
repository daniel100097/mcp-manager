import { keepPreviousData, useInfiniteQuery } from "@tanstack/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import { ChevronDown, Download } from "lucide-react";
import { useState } from "react";
import { Link, useLocation, useSearchParams } from "react-router";
import {
    ERROR_LABELS,
    formatAgent,
    formatServer,
    formatSource,
    formatTimeOfDay,
    groupByDay,
    KNOWN_AGENTS,
} from "@/components/app/activity-format";
import { PageHeader } from "@/components/app/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { formatRelativeTime } from "@/lib/format";
import { errorMessage, useTRPC } from "@/lib/trpc";
import type { AppRouter } from "../../../server/router";

type ActivityList = inferRouterOutputs<AppRouter>["activity"]["list"];
type ActivityEntry = ActivityList["logs"][number];

interface Option {
    value: string;
    label: string;
}

const SECONDARY_FILTER_PARAMS = ["source", "project_id", "server", "tool", "tokenId", "errorKind", "from", "to"] as const;
const FILTER_PARAMS = ["days", "status", "agent", "machine_id", "method", ...SECONDARY_FILTER_PARAMS] as const;

const METHOD_OPTIONS: Option[] = [
    { value: "tools/call", label: "Tool calls" },
    { value: "tools/list", label: "Tool listings" },
    { value: "prompts/get", label: "Prompt requests" },
    { value: "prompts/list", label: "Prompt listings" },
    { value: "resources/read", label: "Resource reads" },
    { value: "resources/list", label: "Resource listings" },
    { value: "resources/templates/list", label: "Resource template listings" },
    { value: "upload_put", label: "File uploads" },
];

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

function numberParam(value: string): number | null {
    const parsed = Number(value);
    return value && Number.isSafeInteger(parsed) ? parsed : null;
}

/** Interpret the two ends of a date range in the same time zone as the day headings. */
function dateParam(value: string, endOfDay = false): Date | null {
    if (!value) return null;
    const date = new Date(`${value}T${endOfDay ? "23:59:59.999" : "00:00:00"}`);
    return Number.isNaN(date.getTime()) ? null : date;
}

function exportUrl(filters: Record<string, string | number | Date | null>, format: "csv" | "ndjson"): string {
    const params = new URLSearchParams({ format });
    for (const [key, value] of Object.entries(filters)) {
        if (value !== null && value !== "") params.set(key, value instanceof Date ? value.toISOString() : String(value));
    }
    return `/activity/export?${params}`;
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
    const { search } = useLocation();

    return (
        <Link
            to={`/activity/${log.id}${search}`}
            className={`grid grid-cols-1 items-center gap-y-1.5 px-6 py-3 transition-colors hover:bg-accent/50 ${ROW_GRID}`}
        >
            <span title={formatRelativeTime(log.createdAt)} className="text-xs text-muted-foreground tabular-nums">
                {formatTimeOfDay(log.createdAt)}
            </span>

            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <StatusBadge status={log.status} />
                {log.errorKind && <Badge variant="outline">{ERROR_LABELS[log.errorKind]}</Badge>}
                <span className="truncate font-mono text-sm font-medium">{log.toolName ?? log.mcpMethod}</span>
                {serverLabel && <Badge variant="secondary">{serverLabel}</Badge>}
                {log.toolName && log.mcpMethod !== "tools/call" && <Badge variant="secondary">{log.mcpMethod}</Badge>}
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

function Events({ pages, loading, onLoadMore }: { pages: ActivityList[]; loading: boolean; onLoadMore: () => void }) {
    const logs = pages.flatMap((page) => page.logs);
    const hasMore = pages.at(-1)?.hasMore;
    const serverNames = Object.fromEntries(pages[0]!.servers.map((server) => [server.slug, server.name]));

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

                    {hasMore && (
                        <div className="flex justify-center border-t px-6 py-3.5">
                            <Button size="sm" variant="outline" disabled={loading} onClick={onLoadMore}>
                                {loading ? "Loading…" : "Load more"}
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

    const method = param("method") === "all" ? "" : param("method") || "tools/call";
    const filters = {
        source: param("source") || null,
        status: param("status") || null,
        errorKind: param("errorKind") || null,
        agent: param("agent") || null,
        machineId: numberParam(param("machine_id")),
        projectId: numberParam(param("project_id")),
        tokenId: numberParam(param("tokenId")),
        server: param("server") || null,
        tool: param("tool") || null,
        days: numberParam(param("days")),
        from: dateParam(param("from")),
        to: dateParam(param("to"), true),
        method,
    };
    const activity = useInfiniteQuery(
        trpc.activity.list.infiniteQueryOptions(filters, {
            getNextPageParam: (page) => page.nextCursor,
            placeholderData: keepPreviousData,
        }),
    );
    const first = activity.data?.pages[0];

    const hasFilters = FILTER_PARAMS.some((name) => searchParams.has(name));
    const [moreFiltersOpen, setMoreFiltersOpen] = useState(() => SECONDARY_FILTER_PARAMS.some((name) => searchParams.has(name)));

    const setFilter = (name: (typeof FILTER_PARAMS)[number], value: string) => {
        const next = new URLSearchParams(searchParams);
        if (name === "method" && !value) next.set(name, "all");
        else if (value && !(name === "method" && value === "tools/call")) next.set(name, value);
        else next.delete(name);
        if (name === "days") {
            next.delete("from");
            next.delete("to");
        } else if (name === "from" || name === "to") next.delete("days");
        next.delete("limit");
        setSearchParams(next, { replace: true, preventScrollReset: true });
    };

    const machines = first?.machines ?? [];
    const machineNames = new Map(machines.map((machine) => [machine.id, machine.name]));
    const projectOptions = (first?.projects ?? []).map((project) => {
        const machineName = machineNames.get(project.machineId);
        return { value: String(project.id), label: machineName ? `${project.name} on ${machineName}` : project.name };
    });
    const serverOptions = [
        ...(first?.servers ?? []).map((server) => ({ value: server.slug, label: server.name })),
        { value: "custom", label: "Custom tools" },
    ];
    const tokenOptions = (first?.tokens ?? []).map((token) => ({
        value: String(token.id),
        label: `${token.name} · ${machineNames.get(token.machineId) ?? "Machine"}${token.revokedAt ? " (revoked)" : ""}`,
    }));
    const agent = param("agent");
    const agentOptions =
        agent && !AGENT_OPTIONS.some((option) => option.value === agent)
            ? [...AGENT_OPTIONS, { value: agent, label: formatAgent(agent) }]
            : AGENT_OPTIONS;

    return (
        <>
            <PageHeader
                title="Activity"
                subtitle="Review tool calls, gateway requests and denials. Downloads include all matching event summaries."
                actions={(["csv", "ndjson"] as const).map((format) => (
                    <Button key={format} asChild size="sm" variant="outline">
                        <a href={exportUrl(filters, format)} download>
                            <Download className="size-3.5" />
                            {format.toUpperCase()}
                        </a>
                    </Button>
                ))}
            />

            <Card className="py-4">
                <CardContent className="flex flex-col gap-3 px-4">
                    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-[1fr_1fr_1fr_1fr_1fr_auto] xl:items-center">
                        <FilterSelect
                            label="Filter by method"
                            allLabel="All methods"
                            value={method}
                            options={METHOD_OPTIONS}
                            onChange={(value) => setFilter("method", value)}
                        />
                        <FilterSelect
                            label="Filter by time window"
                            allLabel={filters.from || filters.to ? "Custom dates" : "Any time"}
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
                                Reset filters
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
                            <FilterSelect
                                label="Filter by token"
                                allLabel="All tokens"
                                value={param("tokenId")}
                                options={tokenOptions}
                                onChange={(value) => setFilter("tokenId", value)}
                            />
                            <FilterSelect
                                label="Filter by failure type"
                                allLabel="All failure types"
                                value={param("errorKind")}
                                options={toOptions(ERROR_LABELS)}
                                onChange={(value) => setFilter("errorKind", value)}
                            />
                            {(["from", "to"] as const).map((field) => (
                                <label
                                    key={field}
                                    htmlFor={`activity-${field}`}
                                    className="flex items-center gap-2 text-sm text-muted-foreground"
                                >
                                    {field === "from" ? "From" : "To"}
                                    <Input
                                        id={`activity-${field}`}
                                        type="date"
                                        value={param(field)}
                                        min={field === "to" ? param("from") : undefined}
                                        max={field === "from" ? param("to") : undefined}
                                        onChange={(event) => setFilter(field, event.target.value)}
                                    />
                                </label>
                            ))}
                        </CollapsibleContent>
                    </Collapsible>
                </CardContent>
            </Card>

            {activity.error && (
                <div role="alert" className="flex items-center gap-3 text-sm text-destructive">
                    {errorMessage(activity.error)}
                    <Button variant="outline" size="sm" onClick={() => activity.refetch()}>
                        Retry
                    </Button>
                </div>
            )}
            {activity.data ? (
                <Events pages={activity.data.pages} loading={activity.isFetching} onLoadMore={() => activity.fetchNextPage()} />
            ) : (
                activity.isPending && <Skeleton className="h-96 rounded-xl" />
            )}
        </>
    );
}
