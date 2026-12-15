import { useMutation, useQuery } from "@tanstack/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import { KeyRound } from "lucide-react";
import { useState } from "react";
import { useParams, useSearchParams } from "react-router";
import { toast } from "sonner";
import { AgentPicker, type ConnectMode, ConnectModeToggle, ConnectSnippets, formatAgent } from "@/components/app/connect-snippets";
import { type CreatedToken, CreatedTokenBanner } from "@/components/app/created-token-banner";
import { Field } from "@/components/app/field";
import { PageHeader } from "@/components/app/page-header";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useActionHandlers } from "@/lib/actions";
import { errorMessage, fieldErrors, useTRPC } from "@/lib/trpc";
import { NotFound } from "@/pages/NotFound";
import type { AppRouter } from "../../../server/router";

type ConnectPage = inferRouterOutputs<AppRouter>["machines"]["connect"];

export function MachinesConnect() {
    const trpc = useTRPC();
    const id = Number(useParams().id);
    const validId = Number.isInteger(id) && id > 0;
    const [searchParams] = useSearchParams();
    const project = searchParams.get("project") ?? undefined;
    const page = useQuery(trpc.machines.connect.queryOptions({ id, project }, { enabled: validId }));

    if (!page.data) {
        if (validId && page.isPending) return <Skeleton className="h-64 w-full" />;
        if (validId && page.error?.data?.code !== "NOT_FOUND") {
            return <p className="text-sm text-destructive">{errorMessage(page.error)}</p>;
        }
        return <NotFound />;
    }
    return <Connect key={page.data.machine.id} page={page.data} />;
}

function Connect({ page }: { page: ConnectPage }) {
    const { machine, tokens, projects, mcpUrl } = page;
    const trpc = useTRPC();
    const [agent, setAgent] = useState<string>("claude-code");
    const [projectKey, setProjectKey] = useState(page.initialProjectKey ?? "");
    const [mode, setMode] = useState<ConnectMode>("remote");
    const [createdToken, setCreatedToken] = useState<CreatedToken | null>(null);

    const create = useMutation(
        trpc.tokens.create.mutationOptions({
            ...useActionHandlers<CreatedToken>({ onSuccess: setCreatedToken }),
            // This page has no form fields to show a refusal beside, so every refusal is a toast.
            onError: (error) => toast.error(Object.values(fieldErrors(error))[0] ?? errorMessage(error)),
        }),
    );

    const createTokenForAgent = () => {
        const boundProject = projects.find((candidate) => candidate.projectKey === projectKey.trim().toLowerCase());
        create.mutate({
            machineId: machine.id,
            name: `${formatAgent(agent)} on ${machine.name}`,
            boundAgentSlug: agent === "generic" ? null : agent,
            boundProjectId: boundProject?.id ?? null,
        });
    };

    return (
        <>
            <PageHeader
                backTo={`/machines/${machine.id}`}
                backLabel={machine.name}
                title={`Connect agents on ${machine.name}`}
                subtitle="Point your agent at the unified remote MCP endpoint. Any new project key automatically appears under Projects on first connection."
                actions={
                    <Button disabled={create.isPending} onClick={createTokenForAgent}>
                        <KeyRound />
                        {create.isPending ? "Creating token…" : `Create token for ${formatAgent(agent)}`}
                    </Button>
                }
            />

            <CreatedTokenBanner created={createdToken} mcpUrl={mcpUrl} mode={mode} onDismiss={() => setCreatedToken(null)} />

            <Card>
                <CardHeader>
                    <CardTitle>Choose agent and optional project</CardTitle>
                    <CardDescription>
                        {tokens.length === 0
                            ? 'No active tokens on this machine yet—click "Create token" above to generate one and fill in the snippets.'
                            : `${tokens.length} active ${tokens.length === 1 ? "token" : "tokens"} ready on this machine.`}
                    </CardDescription>
                </CardHeader>
                <CardContent className="flex flex-col gap-5">
                    <AgentPicker value={agent} onChange={setAgent} />

                    <Field
                        label="Project key (optional)"
                        hint="Leave blank for machine-wide access only, pick an existing project, or type any new key to auto-discover on first call."
                    >
                        {(id) => (
                            <>
                                <Input
                                    id={id}
                                    list="known-project-keys"
                                    value={projectKey}
                                    onChange={(event) => setProjectKey(event.target.value)}
                                    placeholder="acme-api"
                                />
                                <datalist id="known-project-keys">
                                    {projects.map((project) => (
                                        <option key={project.id} value={project.projectKey}>
                                            {project.name}
                                        </option>
                                    ))}
                                </datalist>
                            </>
                        )}
                    </Field>

                    <div className="flex flex-col gap-2">
                        <ConnectModeToggle value={mode} onChange={setMode} />
                        <p className="text-xs text-muted-foreground">
                            {mode === "remote"
                                ? "The agent talks to the remote gateway directly. Local MCP servers are not available this way."
                                : "The agent starts mcp-manager-bridge on this machine. It proxies the gateway and also runs the local MCP servers assigned to this machine."}
                        </p>
                    </div>

                    <ConnectSnippets mcpUrl={mcpUrl} agent={agent} projectKey={projectKey} mode={mode} />
                </CardContent>
            </Card>
        </>
    );
}
