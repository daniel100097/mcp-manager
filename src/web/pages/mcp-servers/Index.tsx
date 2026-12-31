import { useMutation, useQuery } from "@tanstack/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import { Copy, Plug, Plus, RefreshCw } from "lucide-react";
import type { ReactNode } from "react";
import { Link, useNavigate } from "react-router";
import { TimeLeft } from "@/components/app/access-time";
import { PageHeader } from "@/components/app/page-header";
import { SectionCard } from "@/components/app/section-card";
import { type Tone, ToneBadge } from "@/components/app/tone";
import { PlaceLinks } from "@/components/app/used-in-card";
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

function RowIcon() {
    return (
        <span className="flex size-7 shrink-0 items-center justify-center rounded-lg border bg-muted/50 text-muted-foreground">
            <Plug className="size-3.5" />
        </span>
    );
}

/** The user a shared server comes from. */
function Owner({ name }: { name: string | null }) {
    return (
        <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
            <span
                aria-hidden="true"
                className="flex size-5 items-center justify-center rounded-full bg-muted text-[10px] font-medium text-foreground"
            >
                {name?.trim().charAt(0).toUpperCase() || "?"}
            </span>
            from {name ?? "another user"}
        </span>
    );
}

/** A titled part of a card's list. Renders nothing without rows. */
function RowGroup({ title, note, children }: { title: string; note: string; children: ReactNode[] }) {
    if (children.length === 0) return null;
    return (
        <section className="border-t">
            <div className="flex flex-wrap items-baseline gap-x-2 border-b bg-muted/40 px-5 py-2 text-xs">
                <h3 className="font-medium">
                    {title} ({children.length})
                </h3>
                <span className="text-muted-foreground">{note}</span>
            </div>
            <ul className="divide-y">{children}</ul>
        </section>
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
                    <RowIcon />
                    <Link to={serverPage} className="font-medium hover:underline">
                        {server.name}
                    </Link>
                    <span className="font-mono text-xs text-muted-foreground">{server.slug}</span>
                    {server.sharedFrom && <Owner name={server.sharedFrom.ownerName} />}
                    {isLocal && <ToneBadge tone="blue">{isLocalOnly ? "Local only" : "Local"}</ToneBadge>}
                    {server.sharedFrom && !server.sharedFrom.isAvailable && <ToneBadge tone="red">No longer shared</ToneBadge>}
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
                    {server.shareMode === "with_credentials" && (
                        <span>
                            {server.linkedUserCount === 0
                                ? "No other user added it yet"
                                : `Added by ${server.linkedUserCount} other ${server.linkedUserCount === 1 ? "user" : "users"}`}
                        </span>
                    )}
                </div>

                <div className="mt-1 flex flex-wrap items-center gap-x-4 text-xs">
                    {server.usedIn.length === 0 ? (
                        <Link to={serverPage} className="py-1 font-medium text-amber-700 hover:underline dark:text-amber-400">
                            Not added to any machine or project yet
                        </Link>
                    ) : (
                        <span className="text-muted-foreground">{server.isEnabled ? "Available on" : "Added to"}</span>
                    )}
                    {server.usedIn.map((place) => (
                        <span key={place.assignmentId} className="inline-flex max-w-full items-center gap-1.5">
                            <PlaceLinks place={place} />
                            {place.expiresAt && <TimeLeft expiresAt={place.expiresAt} />}
                        </span>
                    ))}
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
                    <RowIcon />
                    <span className="font-medium">{offer.name}</span>
                    <Owner name={offer.ownerName} />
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
    const offers = list.data?.sharedServers ?? [];

    const rowsOf = (shown: Server[]) => shown.map((server) => <ServerRow key={server.id} server={server} />);
    const offersOf = (shown: SharedOffer[]) => shown.map((offer) => <SharedOfferRow key={offer.id} offer={offer} />);

    const unshared = servers.filter((server) => !server.sharedFrom && server.shareMode === "off");
    const sharedByYou = servers.filter((server) => server.shareMode !== "off");
    const added = servers.filter((server) => server.sharedFrom);
    const sharedWithYouCount = added.length + offers.length;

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
            ) : servers.length === 0 ? (
                <SectionCard title="Your servers (0)">
                    <div className="px-6 py-8 text-center">
                        <p className="text-sm font-medium">No MCP servers yet</p>
                        <p className="mt-1 text-sm text-muted-foreground">
                            Add a remote or local MCP server, then add it to a machine or project so agents there get its tools.
                        </p>
                    </div>
                </SectionCard>
            ) : (
                unshared.length > 0 && (
                    <SectionCard title={`Your servers (${unshared.length})`} className="pb-0">
                        <ul className="divide-y border-t">{rowsOf(unshared)}</ul>
                    </SectionCard>
                )
            )}

            {sharedByYou.length > 0 && (
                <SectionCard
                    title={`Shared by you (${sharedByYou.length})`}
                    description="Your servers that every other user can add. Change how on the server's page."
                    className="gap-0 pb-0 *:data-[slot=card-header]:mb-4"
                >
                    <RowGroup title="With your credentials" note="Calls of other users use them, but nobody else sees them.">
                        {rowsOf(sharedByYou.filter((server) => server.shareMode === "with_credentials"))}
                    </RowGroup>
                    <RowGroup title="As template" note="Others copy the settings and bring their own credentials.">
                        {rowsOf(sharedByYou.filter((server) => server.shareMode === "template"))}
                    </RowGroup>
                </SectionCard>
            )}

            {sharedWithYouCount > 0 && (
                <SectionCard
                    title={`Shared with you (${sharedWithYouCount})`}
                    description="Servers of other users."
                    className="gap-0 pb-0 *:data-[slot=card-header]:mb-4"
                >
                    <RowGroup title="Added" note="Calls use the owner's credentials, which you never see.">
                        {rowsOf(added)}
                    </RowGroup>
                    <RowGroup title="Ready to add" note="Works right away with the owner's credentials.">
                        {offersOf(offers.filter((offer) => offer.shareMode === "with_credentials"))}
                    </RowGroup>
                    <RowGroup title="Templates" note="Settings to copy. You bring your own credentials.">
                        {offersOf(offers.filter((offer) => offer.shareMode === "template"))}
                    </RowGroup>
                </SectionCard>
            )}
        </>
    );
}
