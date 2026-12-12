import { Form, Head, Link } from '@inertiajs/react';
import { FolderKanban, Plus } from 'lucide-react';
import AppLayout from '../../layouts/AppLayout';
import { Badge, Button, Card, FieldError, Input, formatRelativeTime } from '../../components/ui';
import type { Project } from '../../types';

export default function ProjectsIndex({ projects }: { projects: Project[] }) {
    return (
        <AppLayout>
            <Head title="Projects" />

            <header>
                <h1 className="text-2xl font-semibold tracking-[-0.02em] text-zinc-950">
                    Projects
                </h1>
                <p className="mt-0.5 text-[13px] text-zinc-500">
                    Project keys follow you across machines. Pre-create them here or let them
                    auto-appear on first MCP connection.
                </p>
            </header>

            <Card title="Create project">
                <Form
                    action="/projects"
                    method="post"
                    resetOnSuccess
                    className="grid grid-cols-1 gap-4 px-5 pb-5 sm:grid-cols-[1fr_1fr_auto] sm:items-end"
                >
                    {({ errors, processing }) => (
                        <>
                            <div>
                                <label
                                    htmlFor="project-name"
                                    className="mb-1.5 block text-[13px] font-medium text-zinc-800"
                                >
                                    Project name
                                </label>
                                <Input
                                    id="project-name"
                                    name="name"
                                    placeholder="Acme API"
                                    required
                                />
                                <FieldError message={errors.name} />
                            </div>
                            <div>
                                <label
                                    htmlFor="project-key"
                                    className="mb-1.5 block text-[13px] font-medium text-zinc-800"
                                >
                                    Project key
                                </label>
                                <Input
                                    id="project-key"
                                    name="project_key"
                                    placeholder="acme-api"
                                    required
                                />
                                <FieldError message={errors.project_key} />
                            </div>
                            <Button type="submit" variant="primary" disabled={processing}>
                                <Plus className="size-4" />
                                {processing ? 'Creating…' : 'Create project'}
                            </Button>
                        </>
                    )}
                </Form>
            </Card>

            <Card title={`Your projects (${projects.length})`}>
                {projects.length === 0 ? (
                    <p className="px-5 pb-5 text-[13px] text-zinc-500">
                        No projects yet. Create one above or connect an agent with{' '}
                        <code className="font-mono text-xs">?project=your-repo</code>.
                    </p>
                ) : (
                    <div className="divide-y divide-black/[0.06]">
                        {projects.map((project) => (
                            <div
                                key={project.id}
                                className="flex flex-wrap items-center justify-between gap-4 px-5 py-3.5"
                            >
                                <div className="flex min-w-0 items-center gap-3">
                                    <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-[#f7f7f8] text-zinc-700 shadow-[0_0_0_1px_rgb(0_0_0/0.06)]">
                                        <FolderKanban className="size-4" />
                                    </span>
                                    <div className="min-w-0">
                                        <div className="flex items-center gap-2">
                                            <Link
                                                href={`/projects/${project.id}`}
                                                className="truncate font-semibold text-zinc-950 hover:underline"
                                            >
                                                {project.name}
                                            </Link>
                                            <code className="rounded bg-[#f7f7f8] px-1.5 py-0.5 font-mono text-xs text-zinc-600">
                                                {project.project_key}
                                            </code>
                                            <Badge tone={project.auto_discovered ? 'blue' : 'neutral'}>
                                                {project.auto_discovered ? 'Auto-discovered' : 'Manual'}
                                            </Badge>
                                        </div>
                                        <div className="mt-0.5 text-xs text-zinc-500">
                                            Last seen {formatRelativeTime(project.last_seen_at)}
                                        </div>
                                    </div>
                                </div>

                                <Link
                                    href={`/projects/${project.id}`}
                                    className="rounded-lg bg-[#f7f7f8] px-3 py-1.5 text-xs font-medium text-zinc-800 hover:bg-zinc-200/70"
                                >
                                    Configure
                                </Link>
                            </div>
                        ))}
                    </div>
                )}
            </Card>
        </AppLayout>
    );
}
