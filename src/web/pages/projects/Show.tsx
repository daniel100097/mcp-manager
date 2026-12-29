import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import { KeyRound, Monitor, PlugZap } from "lucide-react";
import { type FormEvent, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/app/confirm-dialog";
import { ConnectDialog } from "@/components/app/connect-dialog";
import { formatAgent } from "@/components/app/connect-snippets";
import { DangerZone } from "@/components/app/danger-zone";
import { Field } from "@/components/app/field";
import { PageHeader } from "@/components/app/page-header";
import { ScopePolicyPanel } from "@/components/app/scope-policy-panel";
import { ToneBadge } from "@/components/app/tone";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useActionHandlers } from "@/lib/actions";
import { errorMessage, fieldErrors, useTRPC } from "@/lib/trpc";
import { NotFound } from "@/pages/NotFound";
import type { AppRouter } from "../../../server/router";

type ProjectPage = inferRouterOutputs<AppRouter>["projects"]["get"];

export function ProjectsShow() {
    const trpc = useTRPC();
    const id = Number(useParams().id);
    const validId = Number.isInteger(id) && id > 0;
    const page = useQuery(trpc.projects.get.queryOptions({ id }, { enabled: validId }));

    if (!page.data) {
        if (validId && page.isPending) return <Skeleton className="h-64 w-full" />;
        if (validId && page.error?.data?.code !== "NOT_FOUND") {
            return <p className="text-sm text-destructive">{errorMessage(page.error)}</p>;
        }
        return <NotFound />;
    }
    return <Project key={page.data.project.id} page={page.data} />;
}

function Project({ page }: { page: ProjectPage }) {
    const { project, machine, tokens } = page;
    const trpc = useTRPC();
    const navigate = useNavigate();
    const queryClient = useQueryClient();
    const [showConnect, setShowConnect] = useState(false);
    const [confirmDelete, setConfirmDelete] = useState(false);

    const remove = useMutation(
        trpc.projects.delete.mutationOptions({
            onSuccess: async (result) => {
                toast.success(result.message);
                // Marked stale without refetching: this page's own query would only come back as not found.
                await queryClient.invalidateQueries({ refetchType: "none" });
                navigate("/projects");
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
                backTo="/projects"
                backLabel="Projects"
                title={project.name}
                badges={
                    <>
                        <code className="rounded-md border bg-card px-2 py-0.5 font-mono text-xs break-all">{project.projectKey}</code>
                        <Badge variant="outline" className="bg-card" asChild>
                            <Link to={`/machines/${machine.id}`}>
                                <Monitor />
                                {machine.name}
                            </Link>
                        </Badge>
                        {!machine.isEnabled && <ToneBadge tone="red">Machine disabled</ToneBadge>}
                        <Badge variant="secondary">{project.autoDiscovered ? "Auto-discovered" : "Manual"}</Badge>
                    </>
                }
                actions={
                    <Button onClick={() => setShowConnect(true)}>
                        <PlugZap />
                        Connect agent
                    </Button>
                }
            />

            <ConnectDialog
                open={showConnect}
                onClose={() => setShowConnect(false)}
                title={`Connect an agent to ${project.name}`}
                mcpUrl={page.mcpUrl}
                projectKey={project.projectKey}
            />

            <ScopePolicyPanel
                scopeKind="project"
                scopeId={project.id}
                assignments={page.assignments}
                inheritedFrom={{ machine, assignments: page.machineAssignments }}
                mcpServers={page.mcpServers}
                customTools={page.customTools}
                effectiveTools={page.effectiveTools}
            />

            <Card>
                <CardHeader>
                    <CardTitle>Tokens locked to this project ({tokens.length})</CardTitle>
                    <CardDescription>Tokens of the machine that only ever work on this project.</CardDescription>
                    <CardAction>
                        <Button variant="ghost" size="sm" asChild>
                            <Link to={`/machines/${machine.id}`}>
                                <KeyRound />
                                Issue on machine
                            </Link>
                        </Button>
                    </CardAction>
                </CardHeader>
                <CardContent>
                    {tokens.length === 0 ? (
                        <p className="text-sm text-muted-foreground">
                            None. Agents on {machine.name} reach this project with any of the machine's tokens.
                        </p>
                    ) : (
                        <div className="divide-y rounded-lg border">
                            {tokens.map((token) => (
                                <div key={token.id} className="flex flex-wrap items-center gap-2 px-4 py-2.5 text-sm">
                                    <span className="font-medium break-words">{token.name}</span>
                                    {token.revokedAt && <Badge variant="destructive">Revoked</Badge>}
                                    {token.boundAgentSlug && <Badge variant="secondary">Agent: {formatAgent(token.boundAgentSlug)}</Badge>}
                                </div>
                            ))}
                        </div>
                    )}
                </CardContent>
            </Card>

            <DetailsCard project={project} />

            <DangerZone
                description={`Deleting "${project.name}" removes what was added only to this project and revokes any machine tokens locked to it.`}
                buttonLabel="Delete project"
                onAction={() => setConfirmDelete(true)}
            />

            <ConfirmDialog
                open={confirmDelete}
                title={`Delete "${project.name}"?`}
                description="Everything added to this project will be removed from it, and any tokens locked to this project will be revoked immediately."
                confirmLabel="Delete project"
                pending={remove.isPending}
                onConfirm={() => remove.mutate({ id: project.id })}
                onCancel={() => setConfirmDelete(false)}
            />
        </>
    );
}

function DetailsCard({ project }: { project: ProjectPage["project"] }) {
    const trpc = useTRPC();
    const [name, setName] = useState(project.name);
    const [pathHint, setPathHint] = useState(project.pathHint ?? "");
    const update = useMutation(trpc.projects.update.mutationOptions({ ...useActionHandlers() }));
    const errors = fieldErrors(update.error);

    const submit = (event: FormEvent) => {
        event.preventDefault();
        update.mutate({ id: project.id, name, pathHint });
    };

    return (
        <Card>
            <CardHeader>
                <CardTitle>Project details</CardTitle>
            </CardHeader>
            <CardContent>
                <form onSubmit={submit} className="grid grid-cols-1 gap-4 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
                    <Field label="Display name" error={errors.name} required>
                        {(id) => <Input id={id} value={name} onChange={(event) => setName(event.target.value)} required />}
                    </Field>
                    <Field label="Path hint (optional)" error={errors.pathHint}>
                        {(id) => (
                            <Input
                                id={id}
                                value={pathHint}
                                onChange={(event) => setPathHint(event.target.value)}
                                placeholder="/projects/acme-api"
                            />
                        )}
                    </Field>
                    <Button type="submit" variant="outline" disabled={update.isPending}>
                        {update.isPending ? "Saving…" : "Save"}
                    </Button>
                </form>
            </CardContent>
        </Card>
    );
}
