import { X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { ConnectSnippets, KNOWN_AGENTS, type ConnectMode } from './ConnectSnippets';
import { SegmentedControl } from './ui';

/** Modal with the per-agent snippets for connecting to the gateway, for one project when given. */
export function ConnectDialog({
    open,
    onClose,
    title,
    mcpUrl,
    projectKey,
}: {
    open: boolean;
    onClose: () => void;
    title: string;
    mcpUrl: string;
    projectKey?: string | null;
}) {
    const dialogRef = useRef<HTMLDialogElement>(null);
    const [agent, setAgent] = useState<string>('claude-code');
    const [mode, setMode] = useState<ConnectMode>('remote');

    useEffect(() => {
        const dialog = dialogRef.current;
        if (!dialog) return;
        if (open && !dialog.open) {
            dialog.showModal();
        } else if (!open && dialog.open) {
            dialog.close();
        }
    }, [open]);

    return (
        <dialog
            ref={dialogRef}
            data-scroll-lock
            aria-label={title}
            onClose={onClose}
            onClick={(e) => {
                if (e.target === dialogRef.current) onClose();
            }}
            className="m-auto max-h-[calc(100dvh-2rem)] w-[min(720px,calc(100vw-2rem))] overflow-y-auto rounded-xl bg-white p-0 text-left shadow-2xl"
        >
            <div className="flex items-start justify-between gap-4 px-6 pt-5">
                <div className="min-w-0">
                    <h2 className="text-[15px] font-semibold text-zinc-950">{title}</h2>
                    <p className="mt-1 text-[13px] text-zinc-500">
                        Any of your machines can connect with its own machine token.
                    </p>
                </div>
                <button
                    type="button"
                    onClick={onClose}
                    aria-label="Close"
                    className="cursor-pointer rounded-lg p-1.5 text-zinc-500 transition-colors outline-none hover:bg-zinc-100 hover:text-zinc-950 focus-visible:ring-2 focus-visible:ring-blue-500/50"
                >
                    <X className="size-4" />
                </button>
            </div>

            <div className="flex flex-col gap-4 px-6 pt-4 pb-6">
                <div className="flex flex-wrap gap-1.5" role="group" aria-label="Target agent">
                    {KNOWN_AGENTS.map((item) => (
                        <button
                            key={item.slug}
                            type="button"
                            aria-pressed={agent === item.slug}
                            onClick={() => setAgent(item.slug)}
                            className={`cursor-pointer rounded-xl px-3 py-1.5 text-[13px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-blue-500/50 ${
                                agent === item.slug
                                    ? 'bg-ink text-white'
                                    : 'bg-canvas text-zinc-700 hover:bg-zinc-200/70'
                            }`}
                        >
                            {item.label}
                        </button>
                    ))}
                </div>

                <div>
                    <SegmentedControl
                        ariaLabel="How the agent connects"
                        value={mode}
                        onChange={setMode}
                        options={[
                            { value: 'remote', label: 'Remote endpoint' },
                            { value: 'bridge', label: 'Local bridge' },
                        ]}
                    />
                </div>

                <ConnectSnippets mcpUrl={mcpUrl} agent={agent} projectKey={projectKey} mode={mode} />
            </div>
        </dialog>
    );
}
