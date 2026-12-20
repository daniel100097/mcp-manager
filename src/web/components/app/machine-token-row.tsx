import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Eye, EyeOff } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/app/confirm-dialog";
import { formatAgent } from "@/components/app/connect-snippets";
import { CopyButton } from "@/components/app/copy-button";
import type { CreatedToken } from "@/components/app/created-token-banner";
import { Field } from "@/components/app/field";
import { OptionalSelect } from "@/components/app/optional-select";
import { TokenExpiry } from "@/components/app/token-expiry";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useActionHandlers } from "@/lib/actions";
import { formatRelativeTime } from "@/lib/format";
import { errorMessage, useTRPC } from "@/lib/trpc";

/** The fields of a token the row shows. `machine` and `boundProject` come with some lists only. */
export interface TokenRowToken {
    id: number;
    name: string;
    tokenPrefix: string;
    boundAgentSlug: string | null;
    lastUsedAt: Date | null;
    lastUsedIp: string | null;
    rotatedAt: Date | null;
    bridgeVersion: string | null;
    expiresAt: Date | null;
    revokedAt: Date | null;
    machine?: { id: number; name: string } | null;
    boundProject?: { id: number; name: string } | null;
}

/**
 * Fetches one token in full when it is to be shown or copied. Tokens are fetched
 * on demand and not kept in the query cache, so a secret exists in the page only while its row shows it.
 */
function useMachineTokenSecrets() {
    const trpc = useTRPC();
    const queryClient = useQueryClient();

    return async (id: number) => {
        try {
            const { secrets } = await queryClient.fetchQuery(trpc.tokens.secrets.queryOptions({ id }, { staleTime: 0, gcTime: 0 }));
            return secrets;
        } catch (error) {
            toast.error(errorMessage(error));
            return undefined;
        }
    };
}

type TokenAction = "revoke" | "rotate" | "delete";

export function MachineTokenList({
    tokens,
    showMachine = false,
    onCreated,
}: {
    tokens: TokenRowToken[];
    showMachine?: boolean;
    onCreated: (token: CreatedToken | null) => void;
}) {
    const trpc = useTRPC();
    const [action, setAction] = useState<{ kind: TokenAction; token: TokenRowToken } | null>(null);
    const close = () => setAction(null);
    const handlers = useActionHandlers({ onSuccess: () => onCreated(null) });
    const revoke = useMutation(trpc.tokens.revoke.mutationOptions({ ...handlers, onSettled: close }));
    const remove = useMutation(trpc.tokens.delete.mutationOptions({ ...handlers, onSettled: close }));
    const deleting = action?.kind === "delete";

    return (
        <div className="divide-y rounded-lg border">
            {tokens.map((token) => (
                <MachineTokenRow key={token.id} token={token} showMachine={showMachine} onAction={(kind) => setAction({ kind, token })} />
            ))}
            {action?.kind === "rotate" ? (
                <RotateDialog token={action.token} onCreated={onCreated} onClose={close} />
            ) : (
                action && (
                    <ConfirmDialog
                        open
                        title={`${deleting ? "Delete" : "Revoke"} "${action.token.name}"?`}
                        description={
                            deleting
                                ? "This removes the token from the list. Existing activity records are kept."
                                : "Any agent configured with this token will immediately lose access to the MCP gateway."
                        }
                        confirmLabel={deleting ? "Delete token" : "Revoke token"}
                        pending={remove.isPending || revoke.isPending}
                        onConfirm={() => (deleting ? remove : revoke).mutate({ id: action.token.id })}
                        onCancel={close}
                    />
                )
            )}
        </div>
    );
}

function RotateDialog({
    token,
    onCreated,
    onClose,
}: {
    token: TokenRowToken;
    onCreated: (token: CreatedToken) => void;
    onClose: () => void;
}) {
    const trpc = useTRPC();
    const [grace, setGrace] = useState("");
    const [expiry, setExpiry] = useState(token.expiresAt ? "keep" : "");
    const rotate = useMutation(
        trpc.tokens.rotate.mutationOptions({
            ...useActionHandlers<CreatedToken>({
                onSuccess: (replacement) => {
                    onCreated(replacement);
                    onClose();
                    window.scrollTo({ top: 0 });
                },
            }),
            gcTime: 0,
        }),
    );
    return (
        <Dialog open onOpenChange={(open) => !open && !rotate.isPending && onClose()}>
            <DialogContent>
                <DialogHeader>
                    <DialogTitle>Rotate "{token.name}"?</DialogTitle>
                    <DialogDescription>
                        The replacement keeps the same machine, agent and project access. Update your agents before the old token stops
                        working.
                    </DialogDescription>
                </DialogHeader>
                <Field
                    label="Old token stops working"
                    hint={token.expiresAt ? `At the latest on ${token.expiresAt.toLocaleString()}.` : undefined}
                >
                    {(id) => (
                        <OptionalSelect
                            id={id}
                            value={grace}
                            onChange={setGrace}
                            noneLabel="Immediately"
                            options={[
                                { value: "1", label: "After 1 hour" },
                                { value: "24", label: "After 24 hours" },
                                { value: "72", label: "After 3 days" },
                                { value: "168", label: "After 7 days" },
                            ]}
                        />
                    )}
                </Field>
                <TokenExpiry value={expiry} onChange={setExpiry} current={token.expiresAt} />
                <DialogFooter>
                    <Button type="button" variant="outline" onClick={onClose} disabled={rotate.isPending}>
                        Cancel
                    </Button>
                    <Button
                        type="button"
                        disabled={rotate.isPending}
                        onClick={() =>
                            rotate.mutate({
                                id: token.id,
                                graceHours: Number(grace),
                                expiresInDays: expiry === "keep" ? undefined : Number(expiry) || null,
                            })
                        }
                    >
                        Rotate token
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}

function expiryLabel(expiry: Date | null) {
    if (!expiry) return "Never expires";
    const milliseconds = expiry.getTime() - Date.now();
    if (milliseconds <= 0) return `Expired ${expiry.toLocaleString()}`;
    if (milliseconds < 86_400_000) return `Expires ${expiry.toLocaleString()}`;
    const days = Math.ceil(milliseconds / 86_400_000);
    return `Expires in ${days} ${days === 1 ? "day" : "days"} (${expiry.toLocaleDateString()})`;
}

function MachineTokenRow({
    token,
    showMachine,
    onAction,
}: {
    token: TokenRowToken;
    showMachine: boolean;
    onAction: (action: TokenAction) => void;
}) {
    const loadSecrets = useMachineTokenSecrets();
    const [shownSecret, setShownSecret] = useState<string | null>(null);
    const [unavailable, setUnavailable] = useState(false);

    const isRevoked = token.revokedAt !== null;
    const isExpired = !isRevoked && token.expiresAt !== null && new Date(token.expiresAt).getTime() <= Date.now();
    const active = !isRevoked && !isExpired;
    const revealable = active && !token.rotatedAt;
    const masked = `${token.tokenPrefix}${"•".repeat(20)}`;

    /** The full token, or undefined for tokens issued before they were stored. */
    const fetchSecret = async () => {
        const secrets = await loadSecrets(token.id);
        if (!secrets) return undefined;
        const secret = secrets[token.id];
        if (!secret) setUnavailable(true);
        return secret;
    };

    const toggleShown = async () => {
        if (shownSecret) {
            setShownSecret(null);
            return;
        }
        setShownSecret((await fetchSecret()) ?? null);
    };

    return (
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3">
            <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium break-words">{token.name}</span>
                    {isRevoked && <Badge variant="destructive">Revoked</Badge>}
                    {isExpired && (
                        <Badge variant="outline" className="border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300">
                            Expired
                        </Badge>
                    )}
                    {active && token.rotatedAt && <Badge variant="outline">Rotated</Badge>}
                    {token.boundAgentSlug && <Badge variant="secondary">Agent: {formatAgent(token.boundAgentSlug)}</Badge>}
                    {token.boundProject && (
                        <Badge variant="secondary" asChild>
                            <Link to={`/projects/${token.boundProject.id}`}>Project: {token.boundProject.name}</Link>
                        </Badge>
                    )}
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-1.5">
                    <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs break-all">
                        {revealable ? (shownSecret ?? masked) : masked}
                    </code>
                    {revealable && !unavailable && (
                        <>
                            <Button
                                type="button"
                                variant="ghost"
                                size="xs"
                                className="text-muted-foreground"
                                onClick={toggleShown}
                                aria-label={`${shownSecret ? "Hide" : "Show"} token ${token.name}`}
                            >
                                {shownSecret ? <EyeOff /> : <Eye />}
                                {shownSecret ? "Hide" : "Show"}
                            </Button>
                            <CopyButton getText={fetchSecret} ariaLabel={`Copy token ${token.name}`} />
                        </>
                    )}
                    {revealable && unavailable && (
                        <span className="text-xs text-muted-foreground">Secret unavailable. Rotate to issue a replacement.</span>
                    )}
                </div>
                <div className="mt-1 text-xs text-muted-foreground">
                    {showMachine && token.machine && (
                        <>
                            <Link to={`/machines/${token.machine.id}`} className="hover:underline">
                                {token.machine.name}
                            </Link>{" "}
                            ·{" "}
                        </>
                    )}
                    {token.lastUsedAt ? `Last used ${formatRelativeTime(token.lastUsedAt)}` : "Never used"}
                    {token.lastUsedIp && ` from ${token.lastUsedIp}`}
                    {token.bridgeVersion && ` via bridge ${token.bridgeVersion}`}
                    {!isRevoked && ` · ${expiryLabel(token.expiresAt)}`}
                </div>
            </div>

            <div className="flex flex-wrap items-center gap-1">
                <Button asChild size="sm" variant="ghost">
                    <Link to={`/activity?tokenId=${token.id}`}>View activity</Link>
                </Button>
                {active && !token.rotatedAt && (
                    <Button type="button" size="sm" variant="outline" onClick={() => onAction("rotate")}>
                        Rotate
                    </Button>
                )}
                <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="text-destructive hover:text-destructive"
                    onClick={() => onAction(active ? "revoke" : "delete")}
                >
                    {active ? "Revoke" : "Delete"}
                </Button>
            </div>
        </div>
    );
}
