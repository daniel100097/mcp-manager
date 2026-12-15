import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import { FolderKanban, KeyRound, PlugZap, Plus } from "lucide-react";
import { type FormEvent, type ReactNode, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/app/confirm-dialog";
import { KNOWN_AGENTS } from "@/components/app/connect-snippets";
import { type CreatedToken, CreatedTokenBanner } from "@/components/app/created-token-banner";
import { DangerZone } from "@/components/app/danger-zone";
import { Field } from "@/components/app/field";
import { MachineTokenRow } from "@/components/app/machine-token-row";
import { OptionalSelect } from "@/components/app/optional-select";
import { PageHeader } from "@/components/app/page-header";
import { ScopePolicyPanel } from "@/components/app/scope-policy-panel";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { useActionHandlers } from "@/lib/actions";
import { errorMessage, fieldErrors, useTRPC } from "@/lib/trpc";
import { NotFound } from "@/pages/NotFound";
import type { AppRouter } from "../../../server/router";

type MachinePage = inferRouterOutputs<AppRouter>["machines"]["get"];

export function MachinesShow() {
    const trpc = useTRPC();
    const id = Number(useParams().id);
    const validId = Number.isInteger(id) && id > 0;
    const page = useQuery(trpc.machines.get.queryOptions({ id }, { enabled: validId }));

    if (!page.data) {
        if (validId && page.isPending) return <Skeleton className="h-64 w-full" />;
        if (validId && page.error?.data?.code !== "NOT_FOUND") {
            return <p className="text-sm text-destructive">{errorMessage(page.error)}</p>;
        }
        return <NotFound />;
    }
    return <Machine key={page.data.machine.id} page={page.data} />;
}

function Machine({ page }: { page: MachinePage }) {
    const { machine, tokens, projects } = page;
    const trpc = useTRPC();
    const navigate = useNavigate();
    const queryClient = useQueryClient();
    const [createdToken, setCreatedToken] = useState<CreatedToken | null>(null);
    const [confirmDelete, setConfirmDelete] = useState(false);

    const remove = useMutation(
        trpc.machines.delete.mutationOptions({
            onSuccess: async (result) => {
                toast.success(result.message);
                // Marked stale without refetching: this page's own query would only come back as not found.
                await queryClient.invalidateQueries({ refetchType: "none" });
                navigate("/machines");
            },
            onError: (error) => {
                toast.error(errorMessage(error));
                setConfirmDelete(false);
            },
        }),
    );

    return (
        <>
            <PageHeader
                backTo="/machines"
                backLabel="Machines"
                title={machine.name}
                badges={!machine.isEnabled ? <Badge variant="destructive">Disabled</Badge> : undefined}
                actions={
                    <Button asChild>
                        <Link to={`/machines/${machine.id}/connect`}>
                            <PlugZap />
                            Connect agent
                        </Link>
                    </Button>
                }
            />

            <CreatedTokenBanner created={createdToken} mcpUrl={`${window.location.origin}/mcp`} onDismiss={() => setCreatedToken(null)} />

            <TokensCard page={page} onCreated={setCreatedToken} />

            <Card>
                <CardHeader>
                    <CardTitle>Projects on this machine ({projects.length})</CardTitle>
                    <CardDescription>
                        Each project gets everything added to this machine below, plus what is added to the project itself.
                    </CardDescription>
                    <CardAction>
                        <Button variant="ghost" size="sm" asChild>
                            <Link to={`/projects?machine_id=${machine.id}`}>
                                <Plus />
                                New project
                            </Link>
                        </Button>
                    </CardAction>
                </CardHeader>
                <CardContent>
                    {projects.length === 0 ? (
                        <p className="text-sm text-muted-foreground">
                            No projects yet. They appear when an agent here connects with a project key
                            {machine.allowProjectAutoDiscovery ? "" : " (auto-discovery is off below)"}.
                        </p>
                    ) : (
                        <div className="flex flex-wrap gap-2">
                            {projects.map((project) => (
                                <Link
                                    key={project.id}
                                    to={`/projects/${project.id}`}
                                    className="inline-flex max-w-full items-center gap-1.5 rounded-lg border bg-muted/50 px-2.5 py-1.5 text-xs font-medium hover:bg-accent"
                                >
                                    <FolderKanban className="size-3.5 shrink-0 text-muted-foreground" />
                                    <span className="truncate">{project.name}</span>
                                    <code className="truncate font-mono font-normal text-muted-foreground">{project.projectKey}</code>
                                </Link>
                            ))}
                        </div>
                    )}
                </CardContent>
            </Card>

            <ScopePolicyPanel
                scopeKind="machine"
                scopeId={machine.id}
                assignments={page.assignments}
                mcpServers={page.mcpServers}
                customTools={page.customTools}
                effectiveTools={page.effectiveTools}
            />

            <BehaviorCard machine={machine} />
            <DetailsCard machine={machine} />

            <DangerZone
                description={`Deleting "${machine.name}" revokes all ${tokens.length} associated tokens and deletes its ${projects.length} projects and everything added to them.`}
                buttonLabel="Delete machine"
                onAction={() => setConfirmDelete(true)}
            />

            <ConfirmDialog
                open={confirmDelete}
                title={`Delete "${machine.name}"?`}
                description="This permanently removes the machine, revokes every token issued for it, and deletes its projects and everything added to the machine or its projects."
                confirmLabel="Delete machine"
                pending={remove.isPending}
                onConfirm={() => remove.mutate({ id: machine.id })}
                onCancel={() => setConfirmDelete(false)}
            />
        </>
    );
}

function TokensCard({ page, onCreated }: { page: MachinePage; onCreated: (token: CreatedToken) => void }) {
    const { machine, tokens, projects } = page;
    const trpc = useTRPC();
    const [showNewToken, setShowNewToken] = useState(tokens.length === 0);
    const [revokingToken, setRevokingToken] = useState<{ id: number; name: string } | null>(null);
    const [name, setName] = useState("");
    const [agent, setAgent] = useState("");
    const [projectId, setProjectId] = useState("");

    const create = useMutation(
        trpc.tokens.create.mutationOptions({
            ...useActionHandlers<CreatedToken>({
                onSuccess: (token) => {
                    onCreated(token);
                    setName("");
                    setAgent("");
                    setProjectId("");
                    setShowNewToken(false);
                },
            }),
        }),
    );
    const revoke = useMutation(trpc.tokens.revoke.mutationOptions({ ...useActionHandlers(), onSettled: () => setRevokingToken(null) }));
    const errors = fieldErrors(create.error);

    const submit = (event: FormEvent) => {
        event.preventDefault();
        create.mutate({
            machineId: machine.id,
            name,
            boundAgentSlug: agent || null,
            boundProjectId: projectId ? Number(projectId) : null,
        });
    };

    return (
        <Card>
            <CardHeader>
                <CardTitle>Tokens ({tokens.length})</CardTitle>
                <CardDescription>Create device bearer tokens, optionally locked to a specific agent or project.</CardDescription>
                <CardAction>
                    <Button
                        type="button"
                        size="sm"
                        variant={showNewToken ? "ghost" : "outline"}
                        onClick={() => setShowNewToken((shown) => !shown)}
                    >
                        <Plus />
                        {showNewToken ? "Close" : "New token"}
                    </Button>
                </CardAction>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
                {showNewToken && (
                    <form
                        onSubmit={submit}
                        className="grid grid-cols-1 gap-4 rounded-lg border bg-muted/40 p-4 sm:grid-cols-2 lg:grid-cols-[1.2fr_1fr_1fr_auto] lg:items-end"
                    >
                        <Field label="Token label" error={errors.name} required>
                            {(id) => (
                                <Input
                                    id={id}
                                    value={name}
                                    onChange={(event) => setName(event.target.value)}
                                    placeholder="Claude Code"
                                    required
                                />
                            )}
                        </Field>
                        <Field label="Lock to agent (optional)" error={errors.boundAgentSlug}>
                            {(id) => (
                                <OptionalSelect
                                    id={id}
                                    value={agent}
                                    onChange={setAgent}
                                    noneLabel="Any agent"
                                    options={KNOWN_AGENTS.filter((known) => known.slug !== "generic").map((known) => ({
                                        value: known.slug,
                                        label: known.label,
                                    }))}
                                />
                            )}
                        </Field>
                        <Field label="Lock to project (optional)" error={errors.boundProjectId}>
                            {(id) => (
                                <OptionalSelect
                                    id={id}
                                    value={projectId}
                                    onChange={setProjectId}
                                    noneLabel="Any project"
                                    options={projects.map((project) => ({
                                        value: String(project.id),
                                        label: `${project.name} (${project.projectKey})`,
                                    }))}
                                />
                            )}
                        </Field>
                        <Button type="submit" disabled={create.isPending}>
                            <KeyRound />
                            {create.isPending ? "Creating…" : "Create token"}
                        </Button>
                    </form>
                )}

                {tokens.length === 0 ? (
                    <p className="text-sm text-muted-foreground">No tokens created for this machine yet.</p>
                ) : (
                    <div className="divide-y rounded-lg border">
                        {tokens.map((token) => (
                            <MachineTokenRow key={token.id} token={token} onRevoke={() => setRevokingToken(token)} />
                        ))}
                    </div>
                )}
            </CardContent>

            <ConfirmDialog
                open={revokingToken !== null}
                title={`Revoke "${revokingToken?.name ?? "token"}"?`}
                description="Any agent using this bearer token will immediately receive 401 Unauthorized on its next MCP request."
                confirmLabel="Revoke token"
                pending={revoke.isPending}
                onConfirm={() => revokingToken && revoke.mutate({ id: revokingToken.id })}
                onCancel={() => setRevokingToken(null)}
            />
        </Card>
    );
}

function BehaviorSwitch({ title, description, children }: { title: string; description: string; children: ReactNode }) {
    return (
        <div className="flex items-center justify-between gap-4 rounded-lg bg-muted/50 px-4 py-3">
            <div>
                <div className="text-sm font-medium">{title}</div>
                <div className="text-xs text-muted-foreground">{description}</div>
            </div>
            {children}
        </div>
    );
}

function BehaviorCard({ machine }: { machine: MachinePage["machine"] }) {
    const trpc = useTRPC();
    const update = useMutation(trpc.machines.update.mutationOptions({ ...useActionHandlers() }));

    return (
        <Card>
            <CardHeader>
                <CardTitle>Machine behavior</CardTitle>
                <CardDescription>Changes to these switches take effect immediately.</CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
                <BehaviorSwitch
                    title="Machine enabled"
                    description="Turning this off immediately blocks all MCP tool calls and staged uploads from this machine."
                >
                    <Switch
                        checked={machine.isEnabled}
                        onCheckedChange={(next) => update.mutate({ id: machine.id, isEnabled: next })}
                        aria-label="Toggle machine enabled"
                    />
                </BehaviorSwitch>
                <BehaviorSwitch
                    title="Auto-discover project keys"
                    description="Automatically register new project keys the first time an agent on this machine sends them."
                >
                    <Switch
                        checked={machine.allowProjectAutoDiscovery}
                        onCheckedChange={(next) => update.mutate({ id: machine.id, allowProjectAutoDiscovery: next })}
                        aria-label="Toggle project auto-discovery"
                    />
                </BehaviorSwitch>
            </CardContent>
        </Card>
    );
}

function DetailsCard({ machine }: { machine: MachinePage["machine"] }) {
    const trpc = useTRPC();
    const [name, setName] = useState(machine.name);
    const [description, setDescription] = useState(machine.description ?? "");
    const update = useMutation(trpc.machines.update.mutationOptions({ ...useActionHandlers() }));
    const errors = fieldErrors(update.error);

    const submit = (event: FormEvent) => {
        event.preventDefault();
        update.mutate({ id: machine.id, name, description });
    };

    return (
        <Card>
            <CardHeader>
                <CardTitle>Details</CardTitle>
            </CardHeader>
            <CardContent>
                <form onSubmit={submit} className="grid grid-cols-1 gap-4 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
                    <Field label="Name" error={errors.name} required>
                        {(id) => <Input id={id} value={name} onChange={(event) => setName(event.target.value)} required />}
                    </Field>
                    <Field label="Notes" error={errors.description}>
                        {(id) => <Input id={id} value={description} onChange={(event) => setDescription(event.target.value)} />}
                    </Field>
                    <Button type="submit" variant="outline" disabled={update.isPending}>
                        {update.isPending ? "Saving…" : "Save"}
                    </Button>
                </form>
            </CardContent>
        </Card>
    );
}
