import { usePage } from '@inertiajs/react';
import { Check, Copy, KeyRound } from 'lucide-react';
import { useState } from 'react';
import type { CreatedTokenFlash } from '../types';
import { ConnectSnippets, type ConnectMode } from './ConnectSnippets';
import { Button, Card } from './ui';

export function CreatedTokenBanner({ mcpUrl, mode = 'remote' }: { mcpUrl: string; mode?: ConnectMode }) {
    const flash = usePage().flash as Record<string, unknown>;
    const created = flash?.created_token as CreatedTokenFlash | undefined;
    const [copied, setCopied] = useState(false);
    const [inlineMode, setInlineMode] = useState(false);

    if (!created || typeof created.plaintext !== 'string') {
        return null;
    }

    const copyToken = async () => {
        await navigator.clipboard.writeText(created.plaintext);
        setCopied(true);
        setTimeout(() => setCopied(false), 1800);
    };

    return (
        <Card
            title={`New token created: ${created.name}`}
            description={`Machine: ${created.machine_name} — copy the secret now, or show it again later from the token list.`}
            className="ring-1 ring-blue-600/20"
            action={
                <span className="flex size-8 items-center justify-center rounded-lg bg-blue-50 text-blue-600">
                    <KeyRound className="size-4" />
                </span>
            }
        >
            <div className="flex flex-col gap-4 px-5 pb-5">
                <div className="flex flex-wrap items-center gap-2 rounded-xl bg-zinc-950 px-3.5 py-2.5 text-white">
                    <code className="min-w-0 flex-1 truncate font-mono text-[13px]">{created.plaintext}</code>
                    <Button size="sm" variant="default" onClick={copyToken}>
                        {copied ? <Check className="size-3.5 text-emerald-600" /> : <Copy className="size-3.5" />}
                        {copied ? 'Copied' : 'Copy token'}
                    </Button>
                </div>

                <div className="flex items-center justify-between text-xs text-zinc-500">
                    <span>Quick connect snippet</span>
                    <label className="flex cursor-pointer items-center gap-1.5">
                        <input
                            type="checkbox"
                            checked={inlineMode}
                            onChange={(e) => setInlineMode(e.target.checked)}
                            className="size-3.5 accent-ink"
                        />
                        Inline token (for GUI apps)
                    </label>
                </div>

                <ConnectSnippets
                    mcpUrl={mcpUrl}
                    agent={created.bound_agent_slug ?? 'claude-code'}
                    projectKey={created.bound_project_key}
                    plaintextToken={created.plaintext}
                    useEnvVar={!inlineMode}
                    mode={mode}
                />
            </div>
        </Card>
    );
}
