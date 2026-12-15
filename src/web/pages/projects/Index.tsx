import { useMutation, useQuery } from "@tanstack/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import { FolderKanban, Monitor, Plus } from "lucide-react";
import { type FormEvent, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { Field } from "@/components/app/field";
import { PageHeader } from "@/components/app/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { useActionHandlers } from "@/lib/actions";
import { formatRelativeTime } from "@/lib/format";
import { fieldErrors, useTRPC } from "@/lib/trpc";
import type { AppRouter } from "../../../server/router";

type ProjectsPage = inferRouterOutputs<AppRouter>["projects"]["list"];
type Machine = ProjectsPage["machines"][number];
type Project = ProjectsPage["projects"][number];

export function ProjectsIndex() {
    const trpc = useTRPC();
    const list = useQuery(trpc.projects.list.queryOptions());

    return (
        <>
            <PageHeader
                title="Projects"
                subtitle="A project is a code base on one machine. It gets everything added to its machine, plus what you add to the project itself. Create them here or let them appear when an agent first connects with a project key."
            />
            {list.data ? <Projects projects={list.data.projects} machines={list.data.machines} /> : <Skeleton className="h-40 w-full" />}
        </>
    );
}

function Projects({ projects, machines }: ProjectsPage) {
    return (
        <>
            <Card>
                <CardHeader>
                    <CardTitle>Create project</CardTitle>
                </CardHeader>
                <CardContent>
                    {machines.length === 0 ? (
                        <p className="text-sm text-muted-foreground">
                            Projects live on a machine.{" "}
                            <Link to="/machines" className="font-medium text-foreground underline">
                                Add a machine
                            </Link>{" "}
                            first.
                        </p>
                    ) : (
                        <CreateProjectForm machines={machines} />
                    )}
                </CardContent>
            </Card>

            {projects.length === 0 ? (
                <Card>
                    <CardHeader>
                        <CardTitle>Your projects (0)</CardTitle>
                    </CardHeader>
                    <CardContent>
                        <p className="text-sm text-muted-foreground">
                            No projects yet. Create one above or connect an agent with{" "}
                            <code className="font-mono text-xs">?project=your-repo</code>.
                        </p>
                    </CardContent>
                </Card>
            ) : (
                machines.map((machine) => {
                    const onMachine = projects.filter((project) => project.machineId === machine.id);
                    if (onMachine.length === 0) return null;
                    return (
                        <Card key={machine.id}>
                            <CardHeader>
                                <CardTitle>
                                    {machine.name} ({onMachine.length})
                                </CardTitle>
                                <CardAction>
                                    <Button variant="ghost" size="sm" asChild>
                                        <Link to={`/machines/${machine.id}`}>
                                            <Monitor />
                                            Open machine
                                        </Link>
                                    </Button>
                                </CardAction>
                            </CardHeader>
                            <CardContent>
                                <div className="divide-y rounded-lg border">
                                    {onMachine.map((project) => (
                                        <ProjectRow key={project.id} project={project} />
                                    ))}
                                </div>
                            </CardContent>
                        </Card>
                    );
                })
            )}
        </>
    );
}

function CreateProjectForm({ machines }: { machines: Machine[] }) {
    const trpc = useTRPC();
    const navigate = useNavigate();
    const [searchParams] = useSearchParams();
    // A machine page's "New project" link names the machine to preselect.
    const requestedMachine = machines.find((machine) => String(machine.id) === searchParams.get("machine_id"));
    const [machineId, setMachineId] = useState(String((requestedMachine ?? machines[0])?.id ?? ""));
    const [name, setName] = useState("");
    const [projectKey, setProjectKey] = useState("");

    const create = useMutation(
        trpc.projects.create.mutationOptions({
            ...useActionHandlers<{ id: number }>({ onSuccess: (project) => navigate(`/projects/${project.id}`) }),
        }),
    );
    const errors = fieldErrors(create.error);

    const submit = (event: FormEvent) => {
        event.preventDefault();
        create.mutate({ machineId: Number(machineId), name, projectKey });
    };

    return (
        <form onSubmit={submit} className="grid grid-cols-1 gap-4 sm:grid-cols-[1fr_1fr_1fr_auto] sm:items-end">
            <Field label="Machine" error={errors.machineId} required>
                {(id) => (
                    <Select value={machineId} onValueChange={setMachineId}>
                        <SelectTrigger id={id} className="w-full min-w-0">
                            <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                            {machines.map((machine) => (
                                <SelectItem key={machine.id} value={String(machine.id)}>
                                    {machine.name}
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                )}
            </Field>
            <Field label="Project name" error={errors.name} required>
                {(id) => <Input id={id} value={name} onChange={(event) => setName(event.target.value)} placeholder="Acme API" required />}
            </Field>
            <Field label="Project key" error={errors.projectKey} required>
                {(id) => (
                    <Input
                        id={id}
                        value={projectKey}
                        onChange={(event) => setProjectKey(event.target.value)}
                        placeholder="acme-api"
                        required
                    />
                )}
            </Field>
            <Button type="submit" disabled={create.isPending}>
                <Plus />
                {create.isPending ? "Creating…" : "Create project"}
            </Button>
        </form>
    );
}

function ProjectRow({ project }: { project: Project }) {
    return (
        <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-3">
            <div className="flex min-w-0 items-center gap-3">
                <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border bg-muted text-muted-foreground">
                    <FolderKanban className="size-4" />
                </span>
                <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                        <Link to={`/projects/${project.id}`} className="truncate text-sm font-semibold hover:underline">
                            {project.name}
                        </Link>
                        <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs break-all text-muted-foreground">
                            {project.projectKey}
                        </code>
                        <Badge variant={project.autoDiscovered ? "outline" : "secondary"}>
                            {project.autoDiscovered ? "Auto-discovered" : "Manual"}
                        </Badge>
                    </div>
                    <div className="mt-0.5 text-xs text-muted-foreground">Last seen {formatRelativeTime(project.lastSeenAt)}</div>
                </div>
            </div>

            <Button variant="secondary" size="sm" asChild>
                <Link to={`/projects/${project.id}`}>Configure</Link>
            </Button>
        </div>
    );
}
