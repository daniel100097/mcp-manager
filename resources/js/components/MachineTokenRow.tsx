import { Link } from '@inertiajs/react';
import { Check, Copy, Eye, EyeOff } from 'lucide-react';
import { useState } from 'react';
import type { MachineToken } from '../types';
import { formatAgent } from './ConnectSnippets';
import { Badge, Button, formatRelativeTime } from './ui';

type SecretState = { status: 'hidden' | 'loading' | 'unavailable' | 'error' } | { status: 'shown'; plaintext: string };

export function MachineTokenRow({
    token,
    showMachine = false,
    onRevoke,
}: {
    token: MachineToken;
    showMachine?: boolean;
    onRevoke: () => void;
}) {
    const [secret, setSecret] = useState<SecretState>({ status: 'hidden' });
    const [copied, setCopied] = useState(false);

    const isRevoked = token.revoked_at !== null;
    const isExpired = !isRevoked && token.expires_at !== null && new Date(token.expires_at).getTime() <= Date.now();

    const toggleSecret = async () => {
        if (secret.status === 'shown') {
            setSecret({ status: 'hidden' });
            return;
        }

        setSecret({ status: 'loading' });
        try {
            const response = await fetch(`/machine-tokens/${token.id}/secret`, {
                headers: { Accept: 'application/json' },
            });
            if (response.status === 404) {
                setSecret({ status: 'unavailable' });
                return;
            }
            if (!response.ok) {
                throw new Error(`Unexpected status ${response.status}`);
            }
            const { plaintext } = (await response.json()) as { plaintext: string };
            setSecret({ status: 'shown', plaintext });
        } catch {
            setSecret({ status: 'error' });
        }
    };

    const copySecret = async (plaintext: string) => {
        await navigator.clipboard.writeText(plaintext);
        setCopied(true);
        setTimeout(() => setCopied(false), 1800);
    };

    return (
        <div className="px-5 py-3.5">
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-zinc-950">{token.name}</span>
                        <code className="rounded bg-canvas px-1.5 py-0.5 font-mono text-xs text-zinc-600">
                            {token.token_prefix}…
                        </code>
                        {isRevoked && <Badge tone="red">Revoked</Badge>}
                        {isExpired && <Badge tone="amber">Expired</Badge>}
                        {token.bound_agent_slug && (
                            <Badge tone="neutral">Agent: {formatAgent(token.bound_agent_slug)}</Badge>
                        )}
                        {token.bound_project && (
                            <Badge tone="neutral">Project: {token.bound_project.project_key}</Badge>
                        )}
                    </div>
                    <div className="mt-0.5 text-xs text-zinc-500">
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
                    <div className="-mx-2 flex shrink-0 items-center gap-1 sm:mx-0">
                        <Button
                            size="sm"
                            variant="ghost"
                            disabled={secret.status === 'loading'}
                            aria-expanded={secret.status === 'shown'}
                            onClick={toggleSecret}
                        >
                            {secret.status === 'shown' ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                            {secret.status === 'shown'
                                ? 'Hide token'
                                : secret.status === 'loading'
                                  ? 'Loading…'
                                  : 'Show token'}
                        </Button>
                        <Button size="sm" variant="ghost-danger" onClick={onRevoke}>
                            Revoke
                        </Button>
                    </div>
                )}
            </div>

            {!isRevoked && secret.status === 'shown' && (
                <div className="mt-3 flex flex-wrap items-center gap-2 rounded-xl bg-zinc-950 px-3.5 py-2.5 text-white">
                    <code className="min-w-0 flex-1 font-mono text-[13px] break-all">{secret.plaintext}</code>
                    <Button size="sm" variant="default" onClick={() => copySecret(secret.plaintext)}>
                        {copied ? <Check className="size-3.5 text-emerald-600" /> : <Copy className="size-3.5" />}
                        {copied ? 'Copied' : 'Copy token'}
                    </Button>
                </div>
            )}

            {!isRevoked && secret.status === 'unavailable' && (
                <p role="status" className="mt-2 text-xs text-zinc-500">
                    This token was issued before secrets could be shown again. Issue a new token to view its secret
                    later.
                </p>
            )}

            {!isRevoked && secret.status === 'error' && (
                <p role="alert" className="mt-2 text-xs text-danger">
                    Couldn't load the token. Try again.
                </p>
            )}
        </div>
    );
}
