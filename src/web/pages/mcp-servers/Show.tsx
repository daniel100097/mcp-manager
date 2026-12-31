import { useMutation, useQuery } from "@tanstack/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import { CircleCheck, Copy, ExternalLink, Lock, type LucideIcon, Play, RefreshCw, Search, Settings2, Trash2, Users } from "lucide-react";
import { type FormEvent, type ReactNode, useMemo, useState } from "react";
import { useNavigate, useParams } from "react-router";
import { ConfirmDialog } from "@/components/app/confirm-dialog";
import { DangerZone } from "@/components/app/danger-zone";
import { FieldError } from "@/components/app/field";
import { PageHeader } from "@/components/app/page-header";
import { SectionCard } from "@/components/app/section-card";
import { Notice, type Tone, ToneBadge } from "@/components/app/tone";
import { type TestableTool, ToolTesterDrawer } from "@/components/app/tool-tester-drawer";
import { UsedInCard } from "@/components/app/used-in-card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { useActionHandlers } from "@/lib/actions";
import { formatRelativeTime } from "@/lib/format";
import { formatLocalCommand, isLocalOnlyServer, isLocalServer } from "@/lib/servers";
import { fieldErrors, useTRPC } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import { NotFound } from "@/pages/NotFound";
import type { AppRouter } from "../../../server/router";
import { useOAuthOutcomeToast } from "./oauth-outcome";
import { LocalServerSettings, RemoteServerSettings } from "./server-settings";
import { useSyncServer } from "./sync";

type ServerPage = inferRouterOutputs<AppRouter>["mcpServers"]["get"];
type Server = ServerPage["server"];
type Tool = ServerPage["tools"][number];
type ShareMode = Server["shareMode"];

function formatSyncStatus(status: string): { label: string; tone: Tone } {
    switch (status) {
        case "ok":
            return { label: "Synced", tone: "green" };
        case "auth_required":
            return { label: "Auth required", tone: "amber" };
        case "error":
            return { label: "Sync error", tone: "red" };
        default:
            return { label: "Pending sync", tone: "amber" };
    }
}

function formatAuthMode(mode: string): string {
    switch (mode) {
        case "none":
            return "No authentication";
        case "bearer_token":
            return "Bearer token";
        case "custom_header":
            return "Custom HTTP header";
        case "query_param":
            return "Query parameter";
        case "oauth2":
            return "OAuth 2.1";
        default:
            return mode.replace("_", " ");
    }
}

function Stat({ label, value, children }: { label: string; value: ReactNode; children?: ReactNode }) {
    return (
        <div className="rounded-xl border bg-card px-5 py-4 shadow-sm">
            <div className="text-xs text-muted-foreground">{label}</div>
            <div className="mt-1 flex flex-wrap items-center gap-2 text-sm font-medium">{value}</div>
            {children}
        </div>
    );
}

const statNote = "mt-0.5 text-xs text-muted-foreground";

function ToolPrefixCard({ server }: { server: Server }) {
    const trpc = useTRPC();
    const [toolPrefix, setToolPrefix] = useState(server.toolPrefix);
    const save = useMutation(trpc.mcpServers.setToolPrefix.mutationOptions({ ...useActionHandlers() }));
    const error = fieldErrors(save.error).toolPrefix;

    const submit = (event: FormEvent) => {
        event.preventDefault();
        save.mutate({ id: server.id, toolPrefix });
    };

    return (
        <SectionCard
            title="Tool name prefix"
            description="Optional. With a prefix, this server's tools are named prefix__tool, for example pw__browser_navigate. Without one they keep their own names."
        >
            <form onSubmit={submit} className="flex flex-wrap items-start gap-3 px-5">
                <div className="grid min-w-0 flex-1 gap-1.5 sm:max-w-xs">
                    <Input
                        aria-label="Tool name prefix"
                        value={toolPrefix}
                        onChange={(event) => setToolPrefix(event.target.value)}
                        placeholder="none"
                        className="font-mono"
                    />
                    <FieldError message={error} />
                </div>
                <Button type="submit" variant="outline" disabled={save.isPending}>
                    {save.isPending ? "Saving…" : "Save prefix"}
                </Button>
            </form>
        </SectionCard>
    );
}

/** How a server can be shared, and what each way gives other users. */
function shareOptions(isLocal: boolean): { mode: ShareMode; icon: LucideIcon; label: string; text: string; disabled?: boolean }[] {
    return [
        { mode: "off", icon: Lock, label: "Not shared", text: "Only you see and use this server." },
        {
            mode: "with_credentials",
            icon: Users,
            label: "With my credentials",
            text: isLocal
                ? "Not possible for a local server, because it would run other users' calls on your machines."
                : "Others add it as it is and call the tools you have enabled. They never see your credentials.",
            disabled: isLocal,
        },
        {
            mode: "template",
            icon: Copy,
            label: "As template",
            text: `Others copy the ${isLocal ? "command, arguments and environment variable names" : "endpoint URL, authentication mode and header names"} and bring their own credentials. ${isLocal ? "Environment values" : "Header values"} stay with you.`,
        },
    ];
}

function ShareCard({ server, linkedUserCount }: { server: Server; linkedUserCount: number }) {
    const trpc = useTRPC();
    const setShareMode = useMutation(trpc.mcpServers.setShareMode.mutationOptions({ ...useActionHandlers() }));

    return (
        <SectionCard
            title="Share with all users"
            description="Choose what every other user of this instance gets from this server."
            action={
                server.shareMode === "with_credentials" && (
                    <ToneBadge tone={linkedUserCount > 0 ? "blue" : "neutral"}>
                        Added by {linkedUserCount} {linkedUserCount === 1 ? "user" : "users"}
                    </ToneBadge>
                )
            }
        >
            <div className="px-5">
                <ToggleGroup
                    type="single"
                    variant="outline"
                    spacing={3}
                    aria-label={`How ${server.name} is shared`}
                    value={server.shareMode}
                    // Clicking the selected option would deselect it; one option always stays selected.
                    onValueChange={(mode) => mode && setShareMode.mutate({ id: server.id, mode: mode as ShareMode })}
                    className="grid w-full items-stretch md:grid-cols-3"
                >
                    {shareOptions(isLocalServer(server)).map(({ mode, icon: Icon, label, text, disabled }) => (
                        <ToggleGroupItem
                            key={mode}
                            value={mode}
                            disabled={disabled}
                            className="group h-auto w-full flex-col items-start justify-start gap-1.5 p-4 text-left whitespace-normal data-[state=on]:border-primary data-[state=on]:bg-accent/50 data-[state=on]:ring-1 data-[state=on]:ring-primary"
                        >
                            <span className="flex w-full items-center gap-2 text-sm font-medium">
                                <Icon className="size-4 text-muted-foreground" />
                                {label}
                                <CircleCheck className="ml-auto size-4 opacity-0 group-data-[state=on]:opacity-100" />
                            </span>
                            <span className="text-xs font-normal text-muted-foreground">{text}</span>
                        </ToggleGroupItem>
                    ))}
                </ToggleGroup>
                <FieldError message={fieldErrors(setShareMode.error).mode} />
            </div>
        </SectionCard>
    );
}

function AgentSettings({ server }: { server: Server }) {
    const trpc = useTRPC();
    const [agentHint, setAgentHint] = useState(server.agentHint ?? "");
    const [holdChanges, setHoldChanges] = useState(server.holdChanges);
    const [offerPrompts, setOfferPrompts] = useState(server.offerPrompts);
    const [offerResources, setOfferResources] = useState(server.offerResources);
    const save = useMutation(trpc.mcpServers.agentSettings.mutationOptions(useActionHandlers()));
    return (
        <SectionCard
            title="Agent access"
            description="Only assigned machines and projects receive this guidance. Leave out credentials and private information."
        >
            <form
                className="grid gap-4 px-5 text-sm"
                onSubmit={(event) => {
                    event.preventDefault();
                    save.mutate({ id: server.id, agentHint, holdChanges, offerPrompts, offerResources });
                }}
            >
                <label htmlFor="agent-hint" className="grid gap-1.5">
                    What agents are told about this server
                    <Textarea
                        id="agent-hint"
                        value={agentHint}
                        maxLength={500}
                        placeholder="Use this server to look up engineering tickets."
                        onChange={(event) => setAgentHint(event.target.value)}
                    />
                </label>
                <FieldError message={fieldErrors(save.error).agentHint} />
                {!isLocalOnlyServer(server) && (
                    <label htmlFor="holdChanges" className="flex items-start gap-3">
                        <Switch id="holdChanges" checked={holdChanges} onCheckedChange={setHoldChanges} />
                        <span>
                            Review changes to known tools before publishing
                            <span className="mt-1 block text-xs text-muted-foreground">
                                Agents keep seeing the approved description and schema. Calls still run the current implementation. Switch
                                off a tool to stop calls. {isLocalServer(server) && "Review each machine separately."}
                                {server.holdChanges && !holdChanges && " Changes will publish automatically on the next sync."}
                            </span>
                        </span>
                    </label>
                )}
                {server.linkedServerId === null && (
                    <>
                        <label htmlFor="offerPrompts" className="flex items-center gap-3">
                            <Switch id="offerPrompts" checked={offerPrompts} onCheckedChange={setOfferPrompts} />
                            Offer prompts to agents
                        </label>
                        <label htmlFor="offerResources" className="flex items-center gap-3">
                            <Switch id="offerResources" checked={offerResources} onCheckedChange={setOfferResources} />
                            Allow agents to read listed resources and matching URI templates
                        </label>
                    </>
                )}
                <Button className="justify-self-start" variant="outline" type="submit" disabled={save.isPending}>
                    Save agent settings
                </Button>
            </form>
        </SectionCard>
    );
}

function DefinitionChange({ toolId, machineId, change }: { toolId: number; machineId?: number; change: Tool["change"] }) {
    const trpc = useTRPC();
    const approve = useMutation(trpc.mcpServers.approveDefinition.mutationOptions(useActionHandlers()));
    if (!change) return null;
    const { at, before, after, revision } = change;
    return (
        <details className="mt-2 text-sm">
            <summary className="cursor-pointer font-medium">
                {revision ? "Review pending change" : "Changed upstream"} · {formatRelativeTime(at)}
            </summary>
            <div className="mt-3 grid gap-2 md:grid-cols-2">
                {[before, after].map((definition, index) => (
                    <div className="min-w-0" key={index === 0 ? "before" : "after"}>
                        <p className="text-xs text-muted-foreground">
                            {index === 0 ? (revision ? "Approved" : "Previous") : revision ? "Proposed" : "Current"}
                        </p>
                        <pre className="mt-1 max-h-80 overflow-auto rounded-md bg-muted p-3 font-mono text-xs whitespace-pre-wrap break-all">
                            {JSON.stringify(definition, null, 2).replace(/\p{Cf}/gu, (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`)}
                        </pre>
                    </div>
                ))}
            </div>
            {revision && (
                <Button
                    className="mt-3"
                    size="sm"
                    disabled={approve.isPending}
                    onClick={() => approve.mutate({ toolId, machineId, revision })}
                >
                    Approve definition
                </Button>
            )}
        </details>
    );
}

function ToolRow({
    tool,
    canTest,
    onTest,
    onDelete,
}: {
    tool: Tool;
    canTest: boolean;
    onTest: (tool: TestableTool) => void;
    onDelete: () => void;
}) {
    const trpc = useTRPC();
    const setEnabled = useMutation(trpc.mcpServers.setToolEnabled.mutationOptions({ ...useActionHandlers() }));

    return (
        <li className="flex flex-wrap items-center justify-between gap-4 px-5 py-3.5">
            <div className={cn("min-w-0 flex-1", tool.isRemovedUpstream && "opacity-55")}>
                <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-sm font-medium break-all">{tool.exposedName}</span>
                    {tool.exposedName !== tool.upstreamName && (
                        <span className="font-mono text-xs break-all text-muted-foreground">({tool.upstreamName})</span>
                    )}
                    {!tool.reports.length && tool.readOnlyHint && <ToneBadge>Read-only</ToneBadge>}
                    {tool.isRemovedUpstream && <ToneBadge tone="red">Removed upstream</ToneBadge>}
                </div>
                {tool.reports.length === 0 && tool.description && (
                    <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{tool.description}</p>
                )}
                <DefinitionChange toolId={tool.id} change={tool.change} />
                {tool.reports.map((report) => (
                    <div className="mt-2 border-l-2 pl-3" key={report.machineId}>
                        <p className="flex items-center gap-2 text-xs font-medium">
                            {report.machineName}
                            {report.readOnlyHint && <ToneBadge>Read-only</ToneBadge>}
                        </p>
                        {report.description && <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{report.description}</p>}
                        <DefinitionChange toolId={tool.id} machineId={report.machineId} change={report.change} />
                    </div>
                ))}
            </div>

            <div className="flex items-center gap-2.5">
                {canTest && !tool.isRemovedUpstream && (
                    <Button
                        size="sm"
                        variant="ghost"
                        onClick={() =>
                            onTest({
                                targetKind: "mcp_tool",
                                targetId: tool.id,
                                name: tool.exposedName,
                                description: tool.description,
                                inputSchema: tool.inputSchema,
                                readOnlyHint: tool.readOnlyHint,
                            })
                        }
                    >
                        <Play className="size-3" />
                        Test
                    </Button>
                )}
                {tool.isRemovedUpstream ? (
                    <Button
                        size="sm"
                        variant="ghost"
                        className="text-destructive hover:text-destructive"
                        aria-label={`Delete ${tool.exposedName}`}
                        onClick={onDelete}
                    >
                        <Trash2 />
                        Delete
                    </Button>
                ) : (
                    <Switch
                        checked={tool.isEnabled}
                        onCheckedChange={(isEnabled) => setEnabled.mutate({ toolId: tool.id, isEnabled })}
                        aria-label={`Toggle ${tool.exposedName}`}
                    />
                )}
            </div>
        </li>
    );
}

function ToolsCard({ server, tools, onTest }: { server: Server; tools: Tool[]; onTest: (tool: TestableTool) => void }) {
    const trpc = useTRPC();
    const [search, setSearch] = useState("");
    /** The removed tool to confirm deleting, or all of them. */
    const [deleting, setDeleting] = useState<Tool | "all" | null>(null);
    const deleteRemoved = useMutation(
        trpc.mcpServers.deleteRemovedTools.mutationOptions({ ...useActionHandlers(), onSettled: () => setDeleting(null) }),
    );
    const isLocal = isLocalServer(server);
    const activeCount = tools.filter((tool) => !tool.isRemovedUpstream).length;
    const removedCount = tools.length - activeCount;

    const filteredTools = useMemo(() => {
        const query = search.trim().toLowerCase();
        if (!query) return tools;
        return tools.filter(
            (tool) =>
                tool.exposedName.toLowerCase().includes(query) ||
                tool.upstreamName.toLowerCase().includes(query) ||
                tool.description?.toLowerCase().includes(query) ||
                tool.reports.some(
                    (report) => report.machineName.toLowerCase().includes(query) || report.description?.toLowerCase().includes(query),
                ),
        );
    }, [tools, search]);

    return (
        <SectionCard
            title={`Tools (${activeCount})`}
            description={
                isLocal
                    ? "Switch tools on or off for every machine and project this server is added to. Local tools run on your machine, so they cannot be tested from here."
                    : server.shareMode === "with_credentials"
                      ? "Switch tools on or off for every machine and project this server is added to, or test one. Tools you switch off are not offered to other users either."
                      : "Switch tools on or off for every machine and project this server is added to, or test one."
            }
            action={
                removedCount > 0 && (
                    <Button size="sm" variant="outline" onClick={() => setDeleting("all")}>
                        <Trash2 />
                        Delete {removedCount} removed
                    </Button>
                )
            }
            className={filteredTools.length > 0 ? "pb-0" : undefined}
        >
            {tools.length > 4 && (
                <div className="relative px-5 sm:max-w-xs">
                    <Search
                        aria-hidden="true"
                        className="pointer-events-none absolute top-1/2 left-7.5 size-3.5 -translate-y-1/2 text-muted-foreground"
                    />
                    <Input
                        aria-label="Filter tools"
                        value={search}
                        onChange={(event) => setSearch(event.target.value)}
                        placeholder="Filter tools…"
                        className="h-8 pl-8 text-sm"
                    />
                </div>
            )}

            {tools.length === 0 ? (
                <div className="px-6 py-8 text-center">
                    <p className="text-sm font-medium">No tools synced yet</p>
                    <p className="mt-1 text-sm text-muted-foreground">
                        {isLocal ? (
                            <>
                                Add this server to a machine or project above and connect an agent there through{" "}
                                <code className="font-mono text-xs">mcp-manager-bridge</code>. The bridge starts the command and reports its
                                tools.
                            </>
                        ) : (
                            <>
                                Click <strong>Sync tools</strong> to discover tools from this upstream MCP server.
                            </>
                        )}
                    </p>
                </div>
            ) : filteredTools.length === 0 ? (
                <div className="px-6 py-4 text-center text-sm text-muted-foreground">No tools match "{search}".</div>
            ) : (
                <ul className="divide-y border-t">
                    {filteredTools.map((tool) => (
                        <ToolRow key={tool.id} tool={tool} canTest={!isLocal} onTest={onTest} onDelete={() => setDeleting(tool)} />
                    ))}
                </ul>
            )}

            <ConfirmDialog
                open={deleting !== null}
                title={deleting === "all" ? "Delete all removed tools?" : `Delete ${deleting?.exposedName ?? "tool"}?`}
                description="Agents cannot use tools the server no longer lists. One that comes back after you delete it counts as new: this server's setting for new tools decides whether it is switched on, not your earlier choice."
                pending={deleteRemoved.isPending}
                onConfirm={() => deleteRemoved.mutate({ id: server.id, toolId: deleting === "all" ? undefined : deleting?.id })}
                onCancel={() => setDeleting(null)}
            />
        </SectionCard>
    );
}

function ServerDetails({ page, deleting, onDelete }: { page: ServerPage; deleting: boolean; onDelete: () => void }) {
    const { server, tools, credentials, attachedCredential, sharedFrom, linkedUserCount, placements } = page;
    const trpc = useTRPC();
    const [showConfig, setShowConfig] = useState(false);
    const [testingTool, setTestingTool] = useState<TestableTool | null>(null);
    const [confirmDelete, setConfirmDelete] = useState(false);

    const actionHandlers = useActionHandlers();
    const setEnabled = useMutation(trpc.mcpServers.setEnabled.mutationOptions({ ...actionHandlers }));
    const sync = useSyncServer();
    const startOAuth = useMutation(
        trpc.mcpServers.startOAuth.mutationOptions({
            // The provider's sign-in page is on another site, and brings the browser back to this page.
            onSuccess: ({ url }) => window.location.assign(url),
            onError: actionHandlers.onError,
        }),
    );

    const isLocal = isLocalServer(server);
    const isLocalOnly = isLocalOnlyServer(server);
    const isLinked = sharedFrom !== null;
    const { shareMode } = server;
    const sharedByLabel = `Shared by ${sharedFrom?.ownerName ?? "another user"}`;
    const activeTools = tools.filter((tool) => !tool.isRemovedUpstream);
    const removedCount = tools.length - activeTools.length;
    const syncInfo = formatSyncStatus(server.syncStatus);

    return (
        <>
            <PageHeader
                backTo="/mcp-servers"
                backLabel="MCP Servers"
                title={server.name}
                subtitle={
                    isLocal
                        ? formatLocalCommand(server.localConfig)
                        : isLinked
                          ? (sharedFrom.endpointHost ?? undefined)
                          : server.endpointUrl
                }
                badges={
                    <>
                        {isLocal && <ToneBadge tone="blue">{isLocalOnly ? "Local only" : "Local"}</ToneBadge>}
                        {isLinked && <ToneBadge tone="blue">{sharedByLabel}</ToneBadge>}
                        {shareMode === "with_credentials" && <ToneBadge tone="blue">Shared with your credentials</ToneBadge>}
                        {shareMode === "template" && <ToneBadge tone="blue">Shared as template</ToneBadge>}
                        {!server.isEnabled && <ToneBadge tone="red">Disabled</ToneBadge>}
                        {!isLocalOnly && <ToneBadge tone={syncInfo.tone}>{syncInfo.label}</ToneBadge>}
                        {server.detectedProtocolVersion && <ToneBadge>MCP {server.detectedProtocolVersion}</ToneBadge>}
                    </>
                }
                actions={
                    <>
                        {server.authMode === "oauth2" && (
                            <Button
                                disabled={startOAuth.isPending || startOAuth.isSuccess}
                                onClick={() => startOAuth.mutate({ id: server.id })}
                            >
                                <ExternalLink className="size-3.5" />
                                {attachedCredential?.oauthStatus === "connected" ? "Reconnect OAuth" : "Connect OAuth"}
                            </Button>
                        )}
                        {!isLocal && (
                            <Button variant="outline" disabled={sync.isPending} onClick={() => sync.mutate({ id: server.id })}>
                                <RefreshCw className={cn("size-3.5", sync.isPending && "animate-spin")} />
                                {isLinked ? "Refresh tools" : "Sync tools"}
                            </Button>
                        )}
                        {!isLinked && (
                            <Button variant="outline" aria-expanded={showConfig} onClick={() => setShowConfig((shown) => !shown)}>
                                <Settings2 className="size-3.5" />
                                {showConfig ? "Hide settings" : "Settings"}
                            </Button>
                        )}
                        <div className="flex h-9 items-center gap-2 rounded-md border bg-card px-3 shadow-xs">
                            <span className="text-xs font-medium">Enabled</span>
                            <Switch
                                checked={server.isEnabled}
                                onCheckedChange={(isEnabled) => setEnabled.mutate({ id: server.id, isEnabled })}
                                aria-label={`Enable ${server.name}`}
                            />
                        </div>
                    </>
                }
            />

            {isLinked && !sharedFrom.isAvailable && (
                <Notice tone="amber">
                    <span className="font-medium">No longer shared.</span> The owner stopped sharing or disabled this server, so its tools
                    are unavailable until they share it again.
                </Notice>
            )}

            {server.lastSyncError && !isLinked && (
                <Notice tone="red" className="break-words">
                    <span className="font-medium">Last sync error:</span> {server.lastSyncError}
                </Notice>
            )}

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                <Stat
                    label={isLocal ? "Runs on" : isLinked ? "Connection" : "Authentication"}
                    value={
                        <>
                            <span>
                                {isLocal ? "Assigned machines, via bridge" : isLinked ? sharedByLabel : formatAuthMode(server.authMode)}
                            </span>
                            {attachedCredential?.oauthStatus && (
                                <ToneBadge tone={attachedCredential.oauthStatus === "connected" ? "green" : "amber"}>
                                    {attachedCredential.oauthStatus}
                                </ToneBadge>
                            )}
                        </>
                    }
                >
                    {isLinked && <div className={statNote}>Calls use the owner's credentials. You cannot view or change them.</div>}
                    {attachedCredential && (
                        <div className={cn(statNote, "break-words")}>
                            {isLocal && server.localConfig?.secretEnv
                                ? `${attachedCredential.name} → ${server.localConfig.secretEnv}`
                                : attachedCredential.name}
                        </div>
                    )}
                </Stat>

                <Stat
                    label="Discovered tools"
                    value={
                        isLocalOnly
                            ? "Not reported"
                            : `${activeTools.filter((tool) => tool.isEnabled).length} enabled of ${activeTools.length}`
                    }
                >
                    <div className={statNote}>
                        {isLocalOnly
                            ? "Tools stay on the machine"
                            : removedCount > 0
                              ? `${removedCount} removed upstream`
                              : "All synced tools active upstream"}
                    </div>
                </Stat>

                <Stat
                    label={isLocalOnly ? "Activity" : "Last synced"}
                    value={isLocalOnly ? "Not recorded" : formatRelativeTime(server.lastSyncedAt)}
                >
                    <div className={statNote}>Timeout: {server.timeoutMs} ms</div>
                </Stat>
            </div>

            <UsedInCard
                placements={placements}
                what="server"
                name={server.name}
                isEnabled={server.isEnabled}
                target={{ mcpServerId: server.id }}
            />

            {/* The server stores the prefix normalized, so the field starts over from what was saved. */}
            <ToolPrefixCard key={server.toolPrefix} server={server} />

            <AgentSettings server={server} />

            {!isLinked && <ShareCard server={server} linkedUserCount={linkedUserCount} />}

            {showConfig && isLocal && (
                <LocalServerSettings server={server} credentials={credentials} onSaved={() => setShowConfig(false)} />
            )}
            {showConfig && !isLocal && !isLinked && (
                <RemoteServerSettings server={server} credentials={credentials} onSaved={() => setShowConfig(false)} />
            )}

            {isLocalOnly ? (
                <SectionCard
                    title="Tools stay on the machine"
                    description="This server is local only. The bridge starts it on assigned machines and passes its tools straight to the agent under their own names."
                >
                    <p className="px-5 text-sm text-muted-foreground">
                        Nothing about its tools or calls is sent here, so there are no per-tool toggles and no activity log entries for it.
                        To see and control its tools, untick <strong>Local only</strong> in Settings.
                    </p>
                </SectionCard>
            ) : (
                <ToolsCard server={server} tools={tools} onTest={setTestingTool} />
            )}

            <DangerZone
                description={
                    isLinked
                        ? `Removing "${server.name}" from your servers unassigns it from your machines and projects. The owner's server is not affected.`
                        : `Deleting "${server.name}" removes all ${tools.length} synced tools and unassigns it from every machine and project.${
                              shareMode === "with_credentials" ? " It also disappears for every user who added it." : ""
                          }`
                }
                buttonLabel={isLinked ? "Remove server" : "Delete server"}
                onAction={() => setConfirmDelete(true)}
            />

            <ConfirmDialog
                open={confirmDelete}
                title={`${isLinked ? "Remove" : "Delete"} "${server.name}"?`}
                description="All synced tools and machine/project assignments for this MCP server will be permanently deleted."
                confirmLabel={isLinked ? "Remove server" : "Delete server"}
                pending={deleting}
                onConfirm={onDelete}
                onCancel={() => setConfirmDelete(false)}
            />

            <ToolTesterDrawer tool={testingTool} onClose={() => setTestingTool(null)} />
        </>
    );
}

export function McpServersShow() {
    const trpc = useTRPC();
    const navigate = useNavigate();
    const id = Number(useParams().id);
    const isId = Number.isInteger(id) && id > 0;
    useOAuthOutcomeToast();

    const page = useQuery(
        trpc.mcpServers.get.queryOptions(
            { id },
            {
                enabled: isId,
                refetchInterval: (query) => {
                    const server = query.state.data?.server;
                    return server?.isEnabled && !isLocalServer(server) && !server.linkedServerId && server.syncStatus === "pending"
                        ? 3000
                        : false;
                },
            },
        ),
    );
    const remove = useMutation(
        trpc.mcpServers.delete.mutationOptions({ ...useActionHandlers({ onSuccess: () => navigate("/mcp-servers") }) }),
    );
    // The deleted server is reloaded, and missing, a moment before the list takes over.
    const leaving = remove.isPending || remove.isSuccess;

    if (!isId || (page.error?.data?.code === "NOT_FOUND" && !leaving)) return <NotFound />;
    if (!page.data) return <Skeleton className="h-96 rounded-xl" />;

    return <ServerDetails key={id} page={page.data} deleting={leaving} onDelete={() => remove.mutate({ id })} />;
}
