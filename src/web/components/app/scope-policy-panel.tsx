import { useMutation } from "@tanstack/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import { ArrowRight, ChevronRight, Play, Plus, Power, Trash2 } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router";
import { DurationPicker, TimeLeft, TimeLimitPicker } from "@/components/app/access-time";
import { ConfirmDialog } from "@/components/app/confirm-dialog";
import { FieldError } from "@/components/app/field";
import { type Tone, ToneBadge } from "@/components/app/tone";
import { type TestableTool, ToolTesterDrawer } from "@/components/app/tool-tester-drawer";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useActionHandlers } from "@/lib/actions";
import { formatEnd } from "@/lib/format";
import { isLocalServer } from "@/lib/servers";
import { fieldErrors, useTRPC } from "@/lib/trpc";
import type { AppRouter } from "../../../server/router";

type ProjectPage = inferRouterOutputs<AppRouter>["projects"]["get"];
type Assignment = ProjectPage["assignments"][number];
type McpServer = ProjectPage["mcpServers"][number];
type CustomToolSummary = ProjectPage["customTools"][number];
type EffectiveTool = ProjectPage["effectiveTools"][number];
type Problem = NonNullable<McpServer["problem"]>;

/** What keeps something from working for agents, though it is added. */
const PROBLEMS: Record<Problem, { label: string; tone: Tone; detail: string }> = {
    disabled: { label: "Disabled", tone: "red", detail: "Switched off for every machine and project. Agents cannot use it." },
    no_longer_shared: { label: "No longer shared", tone: "red", detail: "Its owner stopped sharing or disabled it. Agents cannot use it." },
    auth_required: { label: "Auth required", tone: "amber", detail: "Its sign-in or credential was refused, so calls are likely to fail." },
    sync_error: { label: "Sync error", tone: "red", detail: "Its last sync failed, so calls are likely to fail too." },
};

const customToolProblem = (tool: CustomToolSummary | undefined): Problem | null => (tool && !tool.isEnabled ? "disabled" : null);

/** Something that can be added to a machine or project: an MCP server or a custom tool. */
interface Addable {
    key: string;
    label: string;
    detail: string;
    problem: Problem | null;
    target: { mcpServerId: number } | { customToolId: number };
}

/** A server or custom tool added to a machine or project, with the page it links to. */
interface Entry {
    assignment: Assignment;
    label: string;
    href: string | null;
    isCustom: boolean;
    isLocal: boolean;
    problem: Problem | null;
}

function LocalBadge() {
    return (
        <Badge variant="outline" className="border-blue-500/30 bg-blue-500/10 text-blue-700 dark:text-blue-300">
            Local
        </Badge>
    );
}

function ProblemBadge({ problem }: { problem: Problem | null }) {
    return problem && <ToneBadge tone={PROBLEMS[problem].tone}>{PROBLEMS[problem].label}</ToneBadge>;
}

function EntryBadges({ entry }: { entry: Entry }) {
    return (
        <>
            {entry.isCustom && <Badge variant="secondary">Custom tool</Badge>}
            {entry.isLocal && <LocalBadge />}
            <ProblemBadge problem={entry.problem} />
        </>
    );
}

function ProblemDetail({ problem }: { problem: Problem | null }) {
    return problem && <span className="w-full text-xs text-muted-foreground">{PROBLEMS[problem].detail}</span>;
}

/** Switches a disabled server or custom tool back on, everywhere it is added. */
function EnableButton({ entry }: { entry: Entry }) {
    const trpc = useTRPC();
    const handlers = useActionHandlers();
    const enableServer = useMutation(trpc.mcpServers.setEnabled.mutationOptions({ ...handlers }));
    const enableCustomTool = useMutation(trpc.customTools.update.mutationOptions({ ...handlers }));
    if (entry.problem !== "disabled") return null;

    const { mcpServerId, customToolId } = entry.assignment;
    return (
        <Button
            type="button"
            size="sm"
            variant="outline"
            aria-label={`Enable ${entry.label}`}
            disabled={enableServer.isPending || enableCustomTool.isPending}
            onClick={() => {
                if (mcpServerId) enableServer.mutate({ id: mcpServerId, isEnabled: true });
                else if (customToolId) enableCustomTool.mutate({ id: customToolId, isEnabled: true });
            }}
        >
            <Power />
            Enable
        </Button>
    );
}

/**
 * What a machine or a project gives agents: the servers and custom tools added to it, the ones that can
 * still be added, and the tools agents end up with.
 */
export function ScopePolicyPanel({
    scopeKind,
    scopeId,
    assignments,
    inheritedFrom,
    mcpServers,
    customTools = [],
    effectiveTools,
}: {
    scopeKind: "machine" | "project";
    scopeId: number;
    assignments: Assignment[];
    /** For a project: its machine, and what is added to that machine, which the project gets too. */
    inheritedFrom?: { machine: { id: number; name: string }; assignments: Assignment[] };
    mcpServers: McpServer[];
    customTools?: CustomToolSummary[];
    effectiveTools: EffectiveTool[];
}) {
    const trpc = useTRPC();
    const [testingTool, setTestingTool] = useState<TestableTool | null>(null);
    const [removingAssignment, setRemovingAssignment] = useState<{ id: number; label: string } | null>(null);

    const add = useMutation(trpc.assignments.create.mutationOptions({ ...useActionHandlers() }));
    const remove = useMutation(
        trpc.assignments.delete.mutationOptions({ ...useActionHandlers(), onSettled: () => setRemovingAssignment(null) }),
    );
    const addError = Object.values(fieldErrors(add.error))[0];

    const inherited = inheritedFrom?.assignments ?? [];
    // What the machine has only for a while can still be added to the project for longer.
    const present = [...assignments, ...inherited.filter((assignment) => !assignment.expiresAt)];
    const assignedServerIds = new Set(present.map((assignment) => assignment.mcpServerId));
    const assignedCustomIds = new Set(present.map((assignment) => assignment.customToolId));
    const serverById = new Map(mcpServers.map((server) => [server.id, server]));
    const customToolById = new Map(customTools.map((tool) => [tool.id, tool]));

    const entryOf = (assignment: Assignment): Entry => {
        if (assignment.customToolId) {
            const tool = customToolById.get(assignment.customToolId);
            return {
                assignment,
                label: tool?.name ?? `Custom tool #${assignment.customToolId}`,
                href: `/custom-tools/${assignment.customToolId}`,
                isCustom: true,
                isLocal: false,
                problem: customToolProblem(tool),
            };
        }
        const server = assignment.mcpServerId ? serverById.get(assignment.mcpServerId) : undefined;
        return {
            assignment,
            label: server?.name ?? `Server #${assignment.mcpServerId}`,
            href: assignment.mcpServerId ? `/mcp-servers/${assignment.mcpServerId}` : null,
            isCustom: false,
            isLocal: server ? isLocalServer(server) : false,
            problem: server?.problem ?? null,
        };
    };

    const addable: Addable[] = [
        ...mcpServers
            .filter((server) => !assignedServerIds.has(server.id))
            .map((server) => ({
                key: `server:${server.id}`,
                label: server.name,
                detail: isLocalServer(server) ? "Local MCP server" : "MCP server",
                problem: server.problem,
                target: { mcpServerId: server.id },
            })),
        ...customTools
            .filter((tool) => !assignedCustomIds.has(tool.id))
            .map((tool) => ({
                key: `custom:${tool.id}`,
                label: tool.name,
                detail: "Custom tool",
                problem: customToolProblem(tool),
                target: { customToolId: tool.id },
            })),
    ];

    const scope = scopeKind === "machine" ? { machineId: scopeId } : { projectId: scopeId };

    return (
        <div className="flex flex-col gap-6">
            {inheritedFrom && (
                <Card>
                    <CardHeader>
                        <CardTitle>
                            From machine {inheritedFrom.machine.name} ({inherited.length})
                        </CardTitle>
                        <CardDescription>Everything on the project's machine is available in this project too.</CardDescription>
                        <CardAction>
                            <Button variant="ghost" size="sm" asChild>
                                <Link to={`/machines/${inheritedFrom.machine.id}`}>
                                    Manage on machine
                                    <ArrowRight />
                                </Link>
                            </Button>
                        </CardAction>
                    </CardHeader>
                    <CardContent>
                        {inherited.length === 0 ? (
                            <p className="text-sm text-muted-foreground">Nothing is added to this machine yet.</p>
                        ) : (
                            <div className="divide-y rounded-lg border">
                                {inherited.map(entryOf).map((entry) => (
                                    <div key={entry.assignment.id} className="group flex items-center hover:bg-accent/50 [&>button]:mr-3">
                                        <Link
                                            to={entry.href ?? `/machines/${inheritedFrom.machine.id}`}
                                            className="flex min-w-0 flex-1 items-center justify-between gap-2 px-4 py-2.5 text-sm"
                                        >
                                            <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                                                <span className="font-medium break-words group-hover:underline">{entry.label}</span>
                                                <EntryBadges entry={entry} />
                                                {entry.assignment.expiresAt && <TimeLeft expiresAt={entry.assignment.expiresAt} />}
                                                <ProblemDetail problem={entry.problem} />
                                            </span>
                                            {entry.problem !== "disabled" && (
                                                <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
                                            )}
                                        </Link>
                                        <EnableButton entry={entry} />
                                    </div>
                                ))}
                            </div>
                        )}
                    </CardContent>
                </Card>
            )}

            <Card>
                <CardHeader>
                    <CardTitle>
                        {scopeKind === "machine" ? "MCP servers & tools on this machine" : "MCP servers & tools only in this project"}
                    </CardTitle>
                    <CardDescription>
                        {scopeKind === "machine"
                            ? "Available to agents on this machine in every project."
                            : "Available only while an agent works on this project, on top of what the machine has."}
                    </CardDescription>
                </CardHeader>
                <CardContent className="flex flex-col gap-4">
                    {assignments.length === 0 ? (
                        <p className="text-sm text-muted-foreground">
                            {scopeKind === "machine" ? "Nothing added to this machine yet." : "Nothing added only to this project."}
                            {addable.length > 0 && " Pick from the list below."}
                            {addable.length === 0 && mcpServers.length === 0 && customTools.length === 0 && (
                                <>
                                    {" "}
                                    <Link to="/mcp-servers/create" className="font-medium text-foreground underline">
                                        Add an MCP server
                                    </Link>{" "}
                                    first.
                                </>
                            )}
                        </p>
                    ) : (
                        <div className="divide-y rounded-lg border">
                            {assignments.map(entryOf).map((entry) => (
                                <div key={entry.assignment.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5">
                                    <div className="flex min-w-0 flex-1 basis-60 flex-wrap items-center gap-x-2 gap-y-1 text-sm">
                                        {entry.href ? (
                                            <Link to={entry.href} className="font-medium break-words hover:underline">
                                                {entry.label}
                                            </Link>
                                        ) : (
                                            <span className="font-medium break-words">{entry.label}</span>
                                        )}
                                        <EntryBadges entry={entry} />
                                        {entry.assignment.expiresAt && (
                                            <span className="text-xs text-muted-foreground">
                                                until {formatEnd(entry.assignment.expiresAt)}
                                            </span>
                                        )}
                                        <ProblemDetail problem={entry.problem} />
                                    </div>
                                    <div className="flex flex-wrap items-center gap-1">
                                        <EnableButton entry={entry} />
                                        <TimeLimitPicker
                                            assignmentId={entry.assignment.id}
                                            name={entry.label}
                                            expiresAt={entry.assignment.expiresAt}
                                        />
                                        <Button
                                            type="button"
                                            size="sm"
                                            variant="ghost"
                                            className="text-destructive hover:text-destructive"
                                            onClick={() => setRemovingAssignment({ id: entry.assignment.id, label: entry.label })}
                                        >
                                            <Trash2 />
                                            Remove
                                        </Button>
                                    </div>
                                </div>
                            ))}
                        </div>
                    )}

                    {addable.length > 0 && (
                        <div>
                            <div className="mb-2 text-xs font-medium text-muted-foreground">Available to add</div>
                            <div className="divide-y rounded-lg bg-muted/50">
                                {addable.map((item) => (
                                    <div key={item.key} className="flex items-center justify-between gap-3 py-1.5 pr-2 pl-4">
                                        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                                            <span className="truncate text-sm font-medium">{item.label}</span>
                                            <span className="text-xs text-muted-foreground">{item.detail}</span>
                                            <ProblemBadge problem={item.problem} />
                                        </div>
                                        <div className="flex shrink-0 items-center gap-1">
                                            <DurationPicker
                                                label={`Add ${item.label} for a limited time`}
                                                heading="Add, and remove automatically after"
                                                placeholder="Add for…"
                                                disabled={add.isPending}
                                                onPick={(expiresInMinutes) => add.mutate({ ...item.target, ...scope, expiresInMinutes })}
                                            />
                                            <Button
                                                type="button"
                                                size="sm"
                                                variant="ghost"
                                                aria-label={`Add ${item.label}`}
                                                disabled={add.isPending}
                                                onClick={() => add.mutate({ ...item.target, ...scope })}
                                            >
                                                <Plus />
                                                Add
                                            </Button>
                                        </div>
                                    </div>
                                ))}
                            </div>
                            <div className="mt-2">
                                <FieldError message={addError} />
                            </div>
                        </div>
                    )}
                </CardContent>
            </Card>

            <Card>
                <CardHeader>
                    <CardTitle>Tools agents get here ({effectiveTools.length})</CardTitle>
                    <CardDescription>
                        Tools switched on at their MCP server, from everything listed above. Local tools are only offered through
                        mcp-manager-bridge.
                    </CardDescription>
                </CardHeader>
                <CardContent>
                    {effectiveTools.length === 0 ? (
                        <p className="py-4 text-center text-sm text-muted-foreground">No tools reach agents in this scope yet.</p>
                    ) : (
                        <div className="divide-y rounded-lg border">
                            {effectiveTools.map((tool) => {
                                const isCustom = tool.targetKind === "custom_tool";
                                const targetId = isCustom ? tool.customToolId : tool.mcpToolId;
                                return (
                                    <div key={tool.exposedName} className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5">
                                        <div className="min-w-0">
                                            <div className="flex flex-wrap items-center gap-2">
                                                <span className="font-mono text-sm font-medium break-all">{tool.exposedName}</span>
                                                <Badge variant="secondary" asChild>
                                                    <Link
                                                        to={
                                                            isCustom
                                                                ? `/custom-tools/${tool.customToolId}`
                                                                : `/mcp-servers/${tool.mcpServerId}`
                                                        }
                                                    >
                                                        {tool.serverName}
                                                    </Link>
                                                </Badge>
                                                {scopeKind === "project" && (
                                                    <Badge variant="outline">
                                                        {tool.sourceScope === "machine" ? "from machine" : "this project"}
                                                    </Badge>
                                                )}
                                                {tool.isLocal && <LocalBadge />}
                                                {tool.uploadFields.length > 0 && <Badge variant="secondary">File upload</Badge>}
                                            </div>
                                            {tool.description && (
                                                <p className="mt-0.5 line-clamp-1 text-xs text-muted-foreground">{tool.description}</p>
                                            )}
                                        </div>
                                        {targetId !== null && !tool.isLocal && (
                                            <Button
                                                type="button"
                                                size="sm"
                                                variant="ghost"
                                                onClick={() =>
                                                    setTestingTool({
                                                        targetKind: isCustom ? "custom_tool" : "mcp_tool",
                                                        targetId,
                                                        name: tool.exposedName,
                                                        description: tool.description,
                                                        inputSchema: tool.inputSchema,
                                                    })
                                                }
                                            >
                                                <Play />
                                                Test
                                            </Button>
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                    )}
                </CardContent>
            </Card>

            <ConfirmDialog
                open={removingAssignment !== null}
                title={`Remove ${removingAssignment?.label ?? "assignment"}?`}
                description={
                    scopeKind === "machine"
                        ? "Agents on this machine immediately lose its tools, in every project that doesn't add it itself."
                        : "Agents working on this project immediately lose its tools."
                }
                confirmLabel="Remove"
                pending={remove.isPending}
                onConfirm={() => removingAssignment && remove.mutate({ id: removingAssignment.id })}
                onCancel={() => setRemovingAssignment(null)}
            />

            <ToolTesterDrawer tool={testingTool} onClose={() => setTestingTool(null)} />
        </div>
    );
}
