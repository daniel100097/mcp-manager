import { useMutation, useQuery } from "@tanstack/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import { Copy, Plug, Plus, RefreshCw, Users } from "lucide-react";
import { Link, useNavigate } from "react-router";
import { PageHeader } from "@/components/app/page-header";
import { SectionCard } from "@/components/app/section-card";
import { type Tone, ToneBadge } from "@/components/app/tone";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { useActionHandlers } from "@/lib/actions";
import { formatRelativeTime } from "@/lib/format";
import { formatLocalCommand, isLocalOnlyServer, isLocalServer } from "@/lib/servers";
import { useTRPC } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import type { AppRouter } from "../../../server/router";
import { useOAuthOutcomeToast } from "./oauth-outcome";
import { useSyncServer } from "./sync";

type ServerList = inferRouterOutputs<AppRouter>["mcpServers"]["list"];
type Server = ServerList["servers"][number];
type SharedOffer = ServerList["sharedServers"][number];

function syncBadgeTone(status: string): Tone {
    if (status === "ok") return "green";
    if (status === "auth_required" || status === "pending") return "amber";
    if (status === "error") return "red";
    return "neutral";
}

function RowIcon({ icon: Icon }: { icon: typeof Plug }) {
    return (
        <span className="flex size-7 shrink-0 items-center justify-center rounded-lg border bg-muted/50 text-muted-foreground">
            <Icon className="size-3.5" />
        </span>
    );
}

function ServerRow({ server }: { server: Server }) {
    const trpc = useTRPC();
    const setEnabled = useMutation(trpc.mcpServers.setEnabled.mutationOptions({ ...useActionHandlers() }));
    const sync = useSyncServer();

    const isLocal = isLocalServer(server);
    const isLocalOnly = isLocalOnlyServer(server);
    const serverPage = `/mcp-servers/${server.id}`;

    return (
        <li className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
            <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                    <RowIcon icon={Plug} />
                    <Link to={serverPage} className="font-medium hover:underline">
                        {server.name}
                    </Link>
                    <span className="font-mono text-xs text-muted-foreground">{server.slug}</span>
                    {isLocal && <ToneBadge tone="blue">{isLocalOnly ? "Local only" : "Local"}</ToneBadge>}
                    {server.shareMode === "with_credentials" && <ToneBadge tone="blue">Shared with your credentials</ToneBadge>}
                    {server.shareMode === "template" && <ToneBadge tone="blue">Shared as template</ToneBadge>}
                    {server.sharedFrom && (
                        <ToneBadge tone={server.sharedFrom.isAvailable ? "blue" : "red"}>
                            {server.sharedFrom.isAvailable
                                ? `Shared by ${server.sharedFrom.ownerName ?? "another user"}`
                                : "No longer shared"}
                        </ToneBadge>
                    )}
                    {!isLocalOnly && <ToneBadge tone={syncBadgeTone(server.syncStatus)}>{server.syncStatus.replace("_", " ")}</ToneBadge>}
                    {server.detectedProtocolVersion && <ToneBadge>MCP {server.detectedProtocolVersion}</ToneBadge>}
                </div>

                <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                    <span className="max-w-full truncate font-mono">
                        {isLocal
                            ? formatLocalCommand(server.localConfig)
                            : server.sharedFrom
                              ? (server.sharedFrom.endpointHost ?? "Shared server")
                              : server.endpointUrl}
                    </span>
                    {isLocalOnly ? (
                        <span>Tools and calls stay on the machine</span>
                    ) : (
                        <span>
                            {server.enabledToolCount}/{server.toolCount} tools enabled
                        </span>
                    )}
                    {!isLocal && !server.sharedFrom && <span>Auth: {server.authMode.replace("_", " ")}</span>}
                    {!isLocalOnly && <span>Synced {formatRelativeTime(server.lastSyncedAt)}</span>}
                    <Link
                        to={serverPage}
                        className={cn("hover:underline", server.usedInCount === 0 && "font-medium text-amber-700 dark:text-amber-400")}
                    >
                        {server.usedInCount > 0
                            ? `Used in ${server.usedInCount} ${server.usedInCount === 1 ? "place" : "places"}`
                            : "Not added to any machine or project yet"}
                    </Link>
                </div>

                {server.lastSyncError && <p className="mt-1.5 text-xs break-words text-destructive">{server.lastSyncError}</p>}
            </div>

            <div className="flex items-center gap-2.5">
                {!isLocal && (
                    <Button variant="outline" size="sm" disabled={sync.isPending} onClick={() => sync.mutate({ id: server.id })}>
                        <RefreshCw className={cn("size-3.5", sync.isPending && "animate-spin")} />
                        Sync
                    </Button>
                )}
                <Switch
                    checked={server.isEnabled}
                    onCheckedChange={(isEnabled) => setEnabled.mutate({ id: server.id, isEnabled })}
                    aria-label={`Toggle ${server.name}`}
                />
            </div>
        </li>
    );
}

function SharedOfferRow({ offer }: { offer: SharedOffer }) {
    const trpc = useTRPC();
    const navigate = useNavigate();
    const link = useMutation(
        trpc.mcpServers.link.mutationOptions({
            ...useActionHandlers<{ id: number }>({ onSuccess: ({ id }) => navigate(`/mcp-servers/${id}`) }),
        }),
    );

    return (
        <li className="flex flex-wrap items-center justify-between gap-4 px-5 py-3.5">
            <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                    <RowIcon icon={Users} />
                    <span className="font-medium">{offer.name}</span>
                    <ToneBadge>Shared by {offer.ownerName ?? "another user"}</ToneBadge>
                    {offer.shareMode === "template" ? (
                        <ToneBadge tone="amber">Template: bring your own credentials</ToneBadge>
                    ) : (
                        <ToneBadge tone="blue">Uses the owner's credentials</ToneBadge>
                    )}
                    {offer.isLocal && <ToneBadge tone="blue">Local</ToneBadge>}
                </div>
                <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                    {offer.endpointHost && <span className="max-w-full truncate font-mono">{offer.endpointHost}</span>}
                    {offer.toolCount > 0 && (
                        <span>
                            {offer.toolCount} {offer.toolCount === 1 ? "tool" : "tools"}
                        </span>
                    )}
                </div>
            </div>

            {offer.shareMode === "template" ? (
                <Button asChild variant="outline" size="sm">
                    <Link to={`/mcp-servers/create?template=${offer.id}`}>
                        <Copy className="size-3.5" />
                        Use template
                    </Link>
                </Button>
            ) : (
                <Button variant="outline" size="sm" disabled={link.isPending} onClick={() => link.mutate({ id: offer.id })}>
                    <Plus className="size-3.5" />
                    Add to my servers
                </Button>
            )}
        </li>
    );
}

export function McpServersIndex() {
    const trpc = useTRPC();
    const list = useQuery(trpc.mcpServers.list.queryOptions());
    useOAuthOutcomeToast();

    const servers = list.data?.servers ?? [];
    const sharedServers = list.data?.sharedServers ?? [];

    return (
        <>
            <PageHeader
                title="MCP Servers"
                subtitle="Connect remote MCP servers over Streamable HTTP, or local stdio servers through the bridge, and control their tools."
                actions={
                    <Button asChild>
                        <Link to="/mcp-servers/create">
                            <Plus className="size-3.5" />
                            Add MCP server
                        </Link>
                    </Button>
                }
            />

            {list.isPending ? (
                <Skeleton className="h-48 rounded-xl" />
            ) : (
                <SectionCard title={`Your servers (${servers.length})`} className={servers.length > 0 ? "pb-0" : undefined}>
                    {servers.length === 0 ? (
                        <div className="px-6 py-8 text-center">
                            <p className="text-sm font-medium">No MCP servers yet</p>
                            <p className="mt-1 text-sm text-muted-foreground">
                                Add a remote or local MCP server, then add it to a machine or project so agents there get its tools.
                            </p>
                        </div>
                    ) : (
                        <ul className="divide-y border-t">
                            {servers.map((server) => (
                                <ServerRow key={server.id} server={server} />
                            ))}
                        </ul>
                    )}
                </SectionCard>
            )}

            {sharedServers.length > 0 && (
                <SectionCard
                    title={`Shared with you (${sharedServers.length})`}
                    description="Servers other users offer. Some come with the owner's credentials, which you never see: add them as they are. Templates you set up with your own credentials."
                    className="pb-0"
                >
                    <ul className="divide-y border-t">
                        {sharedServers.map((offer) => (
                            <SharedOfferRow key={offer.id} offer={offer} />
                        ))}
                    </ul>
                </SectionCard>
            )}
        </>
    );
}
