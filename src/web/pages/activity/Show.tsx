import { useQuery } from "@tanstack/react-query";
import { TRPCClientError } from "@trpc/client";
import { ArrowLeft } from "lucide-react";
import type { ReactNode } from "react";
import { Link, useLocation, useParams } from "react-router";
import { ERROR_LABELS, formatSource } from "@/components/app/activity-format";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { errorMessage, useTRPC } from "@/lib/trpc";
import { NotFound } from "@/pages/NotFound";

/** Links to what the log names while it still exists; the log outlives its machine, project and server. */
function MaybeLink({ to, children }: { to: string | null; children: ReactNode }) {
    if (!to) return children;
    return (
        <Link to={to} className="underline decoration-muted-foreground/50 underline-offset-2 hover:decoration-foreground">
            {children}
        </Link>
    );
}

function StatusBadge({ status }: { status: string }) {
    if (status === "ok") {
        return <Badge className="bg-emerald-600/15 text-emerald-700 dark:bg-emerald-400/15 dark:text-emerald-400">{status}</Badge>;
    }
    return (
        <Badge variant="outline" className={status === "pending" ? undefined : "border-destructive/30 bg-destructive/10 text-destructive"}>
            {status}
        </Badge>
    );
}

function ContextItem({ label, mono = false, children }: { label: string; mono?: boolean; children: ReactNode }) {
    return (
        <div className="min-w-0">
            <dt className="text-xs text-muted-foreground">{label}</dt>
            <dd className={mono ? "mt-0.5 font-mono text-xs break-words" : "mt-0.5 text-sm font-medium break-words"}>{children}</dd>
        </div>
    );
}

function JsonCard({ title, value, emptyText }: { title: string; value: unknown; emptyText: string }) {
    return (
        <Card className="gap-4">
            <CardHeader>
                <CardTitle className="text-sm">{title}</CardTitle>
            </CardHeader>
            <CardContent>
                {value ? (
                    <pre className="max-h-96 overflow-auto rounded-xl bg-muted p-4 font-mono text-xs">{JSON.stringify(value, null, 2)}</pre>
                ) : (
                    <p className="text-sm text-muted-foreground">{emptyText}</p>
                )}
            </CardContent>
        </Card>
    );
}

export function ActivityShow() {
    const trpc = useTRPC();
    const id = Number(useParams().id);
    const { search } = useLocation();
    const isId = Number.isInteger(id) && id > 0;
    const activity = useQuery(trpc.activity.get.queryOptions({ id }, { enabled: isId }));

    const missing = activity.error instanceof TRPCClientError && activity.error.data?.code === "NOT_FOUND";
    if (!isId || missing) return <NotFound />;
    if (!activity.data)
        return activity.isPending ? <Skeleton className="h-96 rounded-xl" /> : <p role="alert">{errorMessage(activity.error)}</p>;

    const { log, links, token } = activity.data;
    const targetTo = links.mcpServerId
        ? `/mcp-servers/${links.mcpServerId}`
        : links.customToolId
          ? `/custom-tools/${links.customToolId}`
          : null;

    return (
        <>
            <header className="flex flex-col gap-2">
                <Link
                    to={`/activity${search}`}
                    className="inline-flex w-fit items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
                >
                    <ArrowLeft className="size-3.5" />
                    Back to Activity
                </Link>
                <div className="flex flex-wrap items-center gap-2.5">
                    <h1 className="min-w-0 font-mono text-xl font-semibold break-all">{log.toolName ?? log.mcpMethod}</h1>
                    <StatusBadge status={log.status} />
                    {log.errorKind && <Badge variant="outline">{ERROR_LABELS[log.errorKind]}</Badge>}
                    <Badge variant="secondary">{formatSource(log.source)}</Badge>
                </div>
                <p className="text-xs text-muted-foreground">
                    {log.createdAt.toLocaleString()} · {log.durationMs} ms
                </p>
            </header>

            <Card className="gap-4">
                <CardHeader>
                    <CardTitle className="text-sm">Context</CardTitle>
                </CardHeader>
                <CardContent>
                    <dl className="grid gap-4 sm:grid-cols-2">
                        <ContextItem label="Agent">
                            {log.agentSlug ?? "unknown"}
                            {log.agentRaw && <span className="ml-1.5 text-xs font-normal text-muted-foreground">({log.agentRaw})</span>}
                        </ContextItem>
                        <ContextItem label="Machine">
                            <MaybeLink to={links.machineId ? `/machines/${links.machineId}` : null}>{log.machineName ?? "—"}</MaybeLink>
                        </ContextItem>
                        <ContextItem label="Project" mono>
                            <MaybeLink to={links.projectId ? `/projects/${links.projectId}` : null}>
                                {log.projectKey ?? "Machine-wide"}
                            </MaybeLink>
                        </ContextItem>
                        <ContextItem label="MCP Method / Target" mono>
                            {log.mcpMethod}
                            {log.serverSlug && (
                                <>
                                    {" · "}
                                    <MaybeLink to={targetTo}>{log.serverSlug}</MaybeLink>
                                </>
                            )}
                        </ContextItem>
                        {log.machineTokenId !== null && (
                            <ContextItem label="Machine token">
                                <MaybeLink to={`/activity?tokenId=${log.machineTokenId}&method=all`}>
                                    {token?.name ?? `Token #${log.machineTokenId}`}
                                </MaybeLink>
                                {token?.revokedAt && (
                                    <Badge className="ml-2" variant="outline">
                                        Revoked
                                    </Badge>
                                )}
                            </ContextItem>
                        )}
                        <ContextItem label="Client IP" mono>
                            {log.clientIp ?? "—"}
                        </ContextItem>
                    </dl>
                </CardContent>
            </Card>

            <JsonCard title="Redacted Request Summary" value={log.requestSummary} emptyText="No request arguments recorded." />
            <JsonCard title="Response Summary" value={log.responseSummary} emptyText="No response summary recorded." />

            {log.consoleOutput && (
                <Card className="gap-4">
                    <CardHeader>
                        <CardTitle className="text-sm">Console Output</CardTitle>
                    </CardHeader>
                    <CardContent>
                        <pre className="max-h-80 overflow-auto rounded-xl bg-zinc-950 p-4 font-mono text-xs text-zinc-100">
                            {log.consoleOutput}
                        </pre>
                    </CardContent>
                </Card>
            )}
        </>
    );
}
