import type { inferRouterOutputs } from "@trpc/server";
import { KeyRound, X } from "lucide-react";
import { useId, useState } from "react";
import { AgentPicker, type ConnectMode, ConnectSnippets } from "@/components/app/connect-snippets";
import { CopyButton } from "@/components/app/copy-button";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import type { AppRouter } from "../../../server/router";

/** A token as `tokens.create` returns it: the one time the server hands out its plaintext unasked. */
export type CreatedToken = inferRouterOutputs<AppRouter>["tokens"]["create"];

/**
 * Shows a token that was just created, with snippets to connect an agent with it. The page keeps `created`
 * in component state only, so the plaintext never reaches the URL or browser storage.
 */
export function CreatedTokenBanner({
    created,
    mcpUrl,
    mode = "remote",
    agent,
    projectKey,
    onDismiss,
}: {
    created: CreatedToken | null;
    mcpUrl: string;
    mode?: ConnectMode;
    agent?: string;
    projectKey?: string;
    onDismiss: () => void;
}) {
    const [inlineToken, setInlineToken] = useState(false);
    const [chosenAgent, setChosenAgent] = useState("claude-code");
    const inlineId = useId();

    if (!created) return null;

    return (
        <Card className="ring-1 ring-blue-500/30">
            <CardHeader>
                <CardTitle className="flex items-center gap-2">
                    <KeyRound className="size-4 shrink-0 text-blue-600 dark:text-blue-400" />
                    <span className="min-w-0 break-words">New token created: {created.name}</span>
                </CardTitle>
                <CardDescription>
                    {created.machineName} · {created.expiresAt ? `Expires ${created.expiresAt.toLocaleString()}` : "Never expires"}
                </CardDescription>
                <CardAction>
                    <Button type="button" variant="ghost" size="icon-sm" aria-label="Dismiss" onClick={onDismiss}>
                        <X />
                    </Button>
                </CardAction>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
                <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted px-3 py-2">
                    <code className="min-w-0 flex-1 font-mono text-sm break-all">{created.plaintext}</code>
                    <CopyButton text={created.plaintext} label="Copy token" />
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                    <span>Quick connect snippet</span>
                    <div className="flex items-center gap-1.5">
                        <Checkbox id={inlineId} checked={inlineToken} onCheckedChange={(checked) => setInlineToken(checked === true)} />
                        <Label htmlFor={inlineId} className="cursor-pointer text-xs font-normal">
                            Inline token (for GUI apps)
                        </Label>
                    </div>
                </div>

                {!created.boundAgentSlug && !agent && <AgentPicker value={chosenAgent} onChange={setChosenAgent} />}
                <ConnectSnippets
                    mcpUrl={mcpUrl}
                    agent={created.boundAgentSlug ?? agent ?? chosenAgent}
                    projectKey={created.boundProjectKey ?? projectKey}
                    plaintextToken={created.plaintext}
                    useEnvVar={!inlineToken}
                    mode={mode}
                />
            </CardContent>
        </Card>
    );
}
