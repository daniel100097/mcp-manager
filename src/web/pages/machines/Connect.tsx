import { useMutation, useQuery } from "@tanstack/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import { KeyRound } from "lucide-react";
import { useState } from "react";
import { useParams, useSearchParams } from "react-router";
import { toast } from "sonner";
import { AgentPicker, type ConnectMode, ConnectModeToggle, ConnectSnippets, formatAgent } from "@/components/app/connect-snippets";
import { CopyableCode } from "@/components/app/copy-button";
import { type CreatedToken, CreatedTokenBanner } from "@/components/app/created-token-banner";
import { Field } from "@/components/app/field";
import { PageHeader } from "@/components/app/page-header";
import { TokenExpiry } from "@/components/app/token-expiry";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { useActionHandlers } from "@/lib/actions";
import { errorMessage, fieldErrors, useTRPC } from "@/lib/trpc";
import { NotFound } from "@/pages/NotFound";
import { version } from "../../../../package.json";
import { normalizeProjectKey } from "../../../server/domain/slugs";
import type { AppRouter } from "../../../server/router";

type ConnectPage = inferRouterOutputs<AppRouter>["machines"]["connect"];

export function MachinesConnect() {
    const trpc = useTRPC();
    const id = Number(useParams().id);
    const validId = Number.isInteger(id) && id > 0;
    const [searchParams] = useSearchParams();
    const project = searchParams.get("project") ?? undefined;
    const [watchId, setWatchId] = useState<number | null>(null);
    const page = useQuery(
        trpc.machines.connect.queryOptions(
            { id, project },
            {
                enabled: validId,
                refetchInterval: (query) =>
                    query.state.data?.tokens.some((token) => token.id === watchId && !token.lastUsedAt) ? 5_000 : false,
            },
        ),
    );

    if (!page.data) {
        if (validId && page.isPending) return <Skeleton className="h-64 w-full" />;
        if (validId && page.error?.data?.code !== "NOT_FOUND") {
            return <p className="text-sm text-destructive">{errorMessage(page.error)}</p>;
        }
        return <NotFound />;
    }
    return <Connect key={page.data.machine.id} page={page.data} watch={setWatchId} />;
}

function Connect({ page, watch }: { page: ConnectPage; watch: (id: number | null) => void }) {
    const { machine, tokens, projects, mcpUrl } = page;
    const trpc = useTRPC();
    const [agent, setAgent] = useState<string>("claude-code");
    const [projectKey, setProjectKey] = useState(page.initialProjectKey ?? "");
    const [expiry, setExpiry] = useState("");
    const [mode, setMode] = useState<ConnectMode>("remote");
    const [createdToken, setCreatedToken] = useState<CreatedToken | null>(null);

    const key = normalizeProjectKey(projectKey);
    const invalidKey = !!projectKey.trim() && !key;
    const boundProject = projects.find((project) => project.projectKey === key);
    const issued = tokens.find((candidate) => candidate.id === createdToken?.id);
    const create = useMutation(
        trpc.tokens.create.mutationOptions({
            ...useActionHandlers<CreatedToken>({
                onSuccess: (token) => {
                    setCreatedToken(token);
                    watch(token.id);
                },
            }),
            onError: (error) => toast.error(Object.values(fieldErrors(error))[0] ?? errorMessage(error)),
        }),
    );

    const createTokenForAgent = () => {
        create.mutate({
            machineId: machine.id,
            name: `${formatAgent(agent)} on ${machine.name}`,
            boundAgentSlug: agent === "generic" ? null : agent,
            boundProjectId: boundProject?.id ?? null,
            expiresInDays: Number(expiry) || null,
        });
    };

    return (
        <>
            <PageHeader
                backTo={`/machines/${machine.id}`}
                backLabel={machine.name}
                title={`Connect agents on ${machine.name}`}
                subtitle="Choose your agent and setup below, then create a token for it."
                actions={
                    <Button disabled={create.isPending || invalidKey} onClick={createTokenForAgent}>
                        <KeyRound />
                        {create.isPending ? "Creating token…" : `Create token for ${formatAgent(agent)}`}
                    </Button>
                }
            />

            <CreatedTokenBanner
                created={createdToken}
                mcpUrl={mcpUrl}
                mode={mode}
                agent={agent}
                projectKey={key ?? ""}
                onDismiss={() => {
                    setCreatedToken(null);
                    watch(null);
                }}
            />
            {createdToken && (
                <p role="status" className="text-sm text-muted-foreground">
                    {!issued
                        ? "This token is no longer active."
                        : issued.lastUsedAt
                          ? `First connection confirmed${issued.bridgeVersion ? ` via bridge ${issued.bridgeVersion}` : ""}.`
                          : "Waiting for the first connection. It can take up to 30 seconds to appear."}
                </p>
            )}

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
                        error={invalidKey ? "Use up to 128 letters, digits, dots, underscores or hyphens." : undefined}
                        hint={
                            key && !boundProject
                                ? `This key is new. The token will work across the machine. ${machine.allowProjectAutoDiscovery ? "The first connection creates the project." : "Automatic discovery is disabled."}`
                                : "Select an existing project to lock the token to it. Leave blank for access across the machine."
                        }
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

                    <TokenExpiry value={expiry} onChange={setExpiry} />

                    <div className="flex flex-col gap-2">
                        <ConnectModeToggle value={mode} onChange={setMode} />
                        <p className="text-xs text-muted-foreground">
                            {mode === "remote"
                                ? "The agent talks to the remote gateway directly. Local MCP servers are not available this way."
                                : "The agent starts mcp-manager-bridge on this machine. It proxies the gateway and also runs the local MCP servers assigned to this machine."}
                        </p>
                    </div>

                    {mode === "bridge" && <BridgeDownload />}
                    {!invalidKey && <ConnectSnippets mcpUrl={mcpUrl} agent={agent} projectKey={key} mode={mode} />}
                </CardContent>
            </Card>
        </>
    );
}

const targets = [
    ["linux-x64", "Linux x64"],
    ["linux-arm64", "Linux arm64"],
    ["darwin-arm64", "macOS Apple silicon"],
    ["darwin-x64", "macOS Intel"],
    ["windows-x64", "Windows x64"],
] as const;

function BridgeDownload() {
    const [target, setTarget] = useState("linux-x64");
    const windows = target === "windows-x64";
    const file = `mcp-manager-bridge-v${version}-${target}.${windows ? "zip" : "tar.gz"}`;
    const url = `https://github.com/daniel100097/mcp-manager/releases/download/v${version}/${file}`;
    const command = windows
        ? `Invoke-WebRequest -Uri "${url}" -OutFile "${file}"\nExpand-Archive -Path "${file}" -DestinationPath .`
        : `curl -fLO "${url}" && tar -xzf "${file}"`;
    return (
        <div className="grid gap-3">
            <Field label="Bridge download" className="max-w-xs">
                {(id) => (
                    <Select value={target} onValueChange={setTarget}>
                        <SelectTrigger id={id} className="w-full">
                            <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                            {targets.map(([value, name]) => (
                                <SelectItem key={value} value={value}>
                                    {name}
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                )}
            </Field>
            <CopyableCode label={windows ? "PowerShell" : "Terminal"} code={command} />
            <p className="text-xs text-muted-foreground">Move the extracted executable to a directory on your PATH.</p>
        </div>
    );
}
