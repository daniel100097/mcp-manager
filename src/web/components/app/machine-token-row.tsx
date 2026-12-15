import { useQueryClient } from "@tanstack/react-query";
import { Check, Copy, Eye, EyeOff } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router";
import { toast } from "sonner";
import { formatAgent } from "@/components/app/connect-snippets";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatRelativeTime } from "@/lib/format";
import { errorMessage, useTRPC } from "@/lib/trpc";

/** The fields of a token the row shows. `machine` and `boundProject` come with some lists only. */
export interface TokenRowToken {
    id: number;
    name: string;
    tokenPrefix: string;
    boundAgentSlug: string | null;
    lastUsedAt: Date | null;
    expiresAt: Date | null;
    revokedAt: Date | null;
    machine?: { id: number; name: string } | null;
    boundProject?: { id: number; name: string } | null;
}

/**
 * Fetches the user's tokens in full, keyed by token id, when one is to be shown or copied. They are fetched
 * on demand and not kept in the query cache, so a secret exists in the page only while its row shows it.
 */
function useMachineTokenSecrets(): () => Promise<Record<number, string> | undefined> {
    const trpc = useTRPC();
    const queryClient = useQueryClient();

    return async () => {
        try {
            const { secrets } = await queryClient.fetchQuery(trpc.tokens.secrets.queryOptions(undefined, { staleTime: 0, gcTime: 0 }));
            return secrets;
        } catch (error) {
            toast.error(errorMessage(error));
            return undefined;
        }
    };
}

/** One token in a list: masked until the user asks to see or copy it. */
export function MachineTokenRow({
    token,
    showMachine = false,
    onRevoke,
}: {
    token: TokenRowToken;
    showMachine?: boolean;
    onRevoke: () => void;
}) {
    const loadSecrets = useMachineTokenSecrets();
    const [shownSecret, setShownSecret] = useState<string | null>(null);
    const [copied, setCopied] = useState(false);
    const [unavailable, setUnavailable] = useState(false);

    const isRevoked = token.revokedAt !== null;
    const isExpired = !isRevoked && token.expiresAt !== null && new Date(token.expiresAt).getTime() <= Date.now();
    const masked = `${token.tokenPrefix}${"•".repeat(20)}`;

    /** The full token, or undefined for tokens issued before they were stored. */
    const fetchSecret = async () => {
        const secrets = await loadSecrets();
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

    const copySecret = async () => {
        const secret = await fetchSecret();
        if (!secret) return;
        await navigator.clipboard.writeText(secret);
        setCopied(true);
        setTimeout(() => setCopied(false), 1800);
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
                    {token.boundAgentSlug && <Badge variant="secondary">Agent: {formatAgent(token.boundAgentSlug)}</Badge>}
                    {token.boundProject && (
                        <Badge variant="secondary" asChild>
                            <Link to={`/projects/${token.boundProject.id}`}>Project: {token.boundProject.name}</Link>
                        </Badge>
                    )}
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-1.5">
                    <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs break-all">
                        {isRevoked ? masked : (shownSecret ?? masked)}
                    </code>
                    {!isRevoked && !unavailable && (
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
                            <Button
                                type="button"
                                variant="ghost"
                                size="xs"
                                className="text-muted-foreground"
                                onClick={copySecret}
                                aria-label={`Copy token ${token.name}`}
                            >
                                {copied ? <Check className="text-emerald-600" /> : <Copy />}
                                {copied ? "Copied" : "Copy"}
                            </Button>
                        </>
                    )}
                    {unavailable && (
                        <span className="text-xs text-muted-foreground">Issued before tokens were stored; reissue to copy.</span>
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
                    Last used {formatRelativeTime(token.lastUsedAt)}
                </div>
            </div>

            {!isRevoked && (
                <Button type="button" size="sm" variant="ghost" className="text-destructive hover:text-destructive" onClick={onRevoke}>
                    Revoke
                </Button>
            )}
        </div>
    );
}
