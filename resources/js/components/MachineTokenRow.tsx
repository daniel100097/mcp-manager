import { Link } from '@inertiajs/react';
import { Check, Copy } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { MachineToken } from '../types';
import { formatAgent } from './ConnectSnippets';
import { Badge, Button, formatRelativeTime } from './ui';

/**
 * Loads the user's tokens in full, keyed by token id. They are fetched instead of sent as page props,
 * which the browser would keep in its history state.
 */
export function useMachineTokenSecrets(tokens: MachineToken[]): Record<number, string> {
    const [secrets, setSecrets] = useState<Record<number, string>>({});
    const tokenIds = tokens.map((token) => token.id).join(',');

    useEffect(() => {
        let cancelled = false;

        fetch('/machine-token-secrets', { headers: { Accept: 'application/json' } })
            .then((response) => (response.ok ? response.json() : { secrets: {} }))
            .then((data: { secrets: Record<number, string> }) => {
                if (!cancelled) setSecrets(data.secrets);
            })
            .catch(() => {
                if (!cancelled) setSecrets({});
            });

        return () => {
            cancelled = true;
        };
    }, [tokenIds]);

    return secrets;
}

export function MachineTokenRow({
    token,
    secret,
    showMachine = false,
    onRevoke,
}: {
    token: MachineToken;
    /** The full token. Missing for revoked tokens and for tokens issued before they were stored. */
    secret?: string;
    showMachine?: boolean;
    onRevoke: () => void;
}) {
    const [copied, setCopied] = useState(false);

    const isRevoked = token.revoked_at !== null;
    const isExpired = !isRevoked && token.expires_at !== null && new Date(token.expires_at).getTime() <= Date.now();
    const shownSecret = isRevoked ? undefined : secret;

    const copySecret = async (plaintext: string) => {
        await navigator.clipboard.writeText(plaintext);
        setCopied(true);
        setTimeout(() => setCopied(false), 1800);
    };

    return (
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-5 py-3.5">
            <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-zinc-950">{token.name}</span>
                    {isRevoked && <Badge tone="red">Revoked</Badge>}
                    {isExpired && <Badge tone="amber">Expired</Badge>}
                    {token.bound_agent_slug && (
                        <Badge tone="neutral">Agent: {formatAgent(token.bound_agent_slug)}</Badge>
                    )}
                    {token.bound_project && <Badge tone="neutral">Project: {token.bound_project.project_key}</Badge>}
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-1.5">
                    <code className="rounded bg-canvas px-1.5 py-0.5 font-mono text-xs break-all text-zinc-700">
                        {shownSecret ?? `${token.token_prefix}…`}
                    </code>
                    {shownSecret && (
                        <button
                            type="button"
                            onClick={() => copySecret(shownSecret)}
                            aria-label={`Copy token ${token.name}`}
                            className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-zinc-500 transition-colors outline-none hover:bg-zinc-100 hover:text-zinc-950 focus-visible:ring-2 focus-visible:ring-blue-500/50"
                        >
                            {copied ? <Check className="size-3.5 text-emerald-600" /> : <Copy className="size-3.5" />}
                            {copied ? 'Copied' : 'Copy'}
                        </button>
                    )}
                </div>
                <div className="mt-1 text-xs text-zinc-500">
                    {showMachine && token.machine && (
                        <>
                            <Link href={`/machines/${token.machine.id}`} className="hover:underline">
                                {token.machine.name}
                            </Link>{' '}
                            ·{' '}
                        </>
                    )}
                    Last used {formatRelativeTime(token.last_used_at)}
                </div>
            </div>

            {!isRevoked && (
                <Button size="sm" variant="ghost-danger" onClick={onRevoke}>
                    Revoke
                </Button>
            )}
        </div>
    );
}
