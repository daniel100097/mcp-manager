import { Form, Head, router } from '@inertiajs/react';
import { PlugZap } from 'lucide-react';
import { useState } from 'react';
import { ConnectDialog } from '../../components/ConnectDialog';
import ScopePolicyPanel from '../../components/ScopePolicyPanel';
import { Badge, Button, Card, ConfirmDialog, DangerZone, Field, Input, PageHeader, Select } from '../../components/ui';
import AppLayout from '../../layouts/AppLayout';
import type { CustomToolSummary, EffectiveTool, Machine, McpAssignment, McpServer, Project } from '../../types';

interface Props {
    project: Project;
    machines: Machine[];
    assignments: McpAssignment[];
    mcp_servers: McpServer[];
    custom_tools: CustomToolSummary[];
    effective_tools: EffectiveTool[];
    preview_machine_id: number | null;
    mcp_url: string;
}

export default function ProjectsShow({
    project,
    machines,
    assignments,
    mcp_servers,
    custom_tools,
    effective_tools,
    preview_machine_id,
    mcp_url,
}: Props) {
    const [showConnect, setShowConnect] = useState(false);
    const [confirmDelete, setConfirmDelete] = useState(false);

    return (
        <AppLayout>
            <Head title={project.name} />

            <PageHeader
                backHref="/projects"
                backLabel="Projects"
                title={project.name}
                badges={
                    <>
                        <code className="rounded-lg bg-white px-2 py-0.5 font-mono text-xs text-zinc-700 shadow-[0_0_0_1px_rgb(0_0_0/0.08)]">
                            {project.project_key}
                        </code>
                        <Badge tone="neutral">{project.auto_discovered ? 'Auto-discovered' : 'Manual'}</Badge>
                    </>
                }
                actions={
                    <Button variant="primary" onClick={() => setShowConnect(true)}>
                        <PlugZap className="size-3.5" />
                        Connect agent
                    </Button>
                }
            />

            <ConnectDialog
                open={showConnect}
                onClose={() => setShowConnect(false)}
                title={`Connect an agent to ${project.name}`}
                mcpUrl={mcp_url}
                projectKey={project.project_key}
            />

            <Card title="Project details">
                <Form
                    action={`/projects/${project.id}`}
                    method="patch"
                    className="grid grid-cols-1 gap-4 px-5 pb-5 sm:grid-cols-[1fr_1fr_auto] sm:items-end"
                >
                    {({ errors, processing }) => (
                        <>
                            <Field label="Display name" error={errors.name} required>
                                <Input name="name" defaultValue={project.name} required />
                            </Field>
                            <Field label="Path hint (optional)" error={errors.path_hint}>
                                <Input
                                    name="path_hint"
                                    defaultValue={project.path_hint ?? ''}
                                    placeholder="/projects/acme-api"
                                />
                            </Field>
                            <Button type="submit" variant="default" disabled={processing}>
                                {processing ? 'Saving…' : 'Save'}
                            </Button>
                        </>
                    )}
                </Form>
            </Card>

            {machines.length > 0 && (
                <div className="flex items-center justify-end gap-2 text-xs text-zinc-500">
                    <span>Preview machine:</span>
                    <Select
                        aria-label="Preview machine"
                        value={preview_machine_id ?? ''}
                        onChange={(e) =>
                            router.get(
                                `/projects/${project.id}`,
                                { machine_id: e.target.value },
                                { preserveScroll: true, preserveState: true, replace: true },
                            )
                        }
                        className="w-48"
                    >
                        {machines.map((m) => (
                            <option key={m.id} value={m.id}>
                                {m.name}
                            </option>
                        ))}
                    </Select>
                </div>
            )}

            <ScopePolicyPanel
                scopeKind="project"
                scopeId={project.id}
                assignments={assignments}
                mcpServers={mcp_servers}
                customTools={custom_tools}
                effectiveTools={effective_tools}
            />

            <DangerZone
                description={`Deleting "${project.name}" removes its project-level assignments and revokes any machine tokens locked exclusively to this project.`}
                buttonLabel="Delete project"
                onAction={() => setConfirmDelete(true)}
            />

            <ConfirmDialog
                open={confirmDelete}
                title={`Delete "${project.name}"?`}
                description="Everything added to this project will be removed from it, and any tokens locked to this project will be revoked immediately."
                confirmLabel="Delete project"
                onConfirm={() => {
                    router.delete(`/projects/${project.id}`, {
                        onFinish: () => setConfirmDelete(false),
                    });
                }}
                onCancel={() => setConfirmDelete(false)}
            />
        </AppLayout>
    );
}
