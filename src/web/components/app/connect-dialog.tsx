import { useState } from "react";
import { AgentPicker, type ConnectMode, ConnectModeToggle, ConnectSnippets } from "@/components/app/connect-snippets";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";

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
    const [agent, setAgent] = useState<string>("claude-code");
    const [mode, setMode] = useState<ConnectMode>("remote");

    return (
        <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
            <DialogContent className="max-h-[calc(100dvh-2rem)] grid-cols-[minmax(0,1fr)] overflow-y-auto sm:max-w-2xl">
                <DialogHeader>
                    <DialogTitle>{title}</DialogTitle>
                    <DialogDescription>Any of your machines can connect with its own machine token.</DialogDescription>
                </DialogHeader>
                <AgentPicker value={agent} onChange={setAgent} />
                <ConnectModeToggle value={mode} onChange={setMode} />
                <ConnectSnippets mcpUrl={mcpUrl} agent={agent} projectKey={projectKey} mode={mode} />
            </DialogContent>
        </Dialog>
    );
}
