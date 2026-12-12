import { Form, Head, router } from '@inertiajs/react';
import { useState } from 'react';
import { ConnectSnippets, KNOWN_AGENTS } from '../../components/ConnectSnippets';
import ScopePolicyPanel from '../../components/ScopePolicyPanel';
import { Badge, Button, Card, ConfirmDialog, DangerZone, Field, Input, PageHeader, Select } from '../../components/ui';
import AppLayout from '../../layouts/AppLayout';
import type {
    CustomToolSummary,
    EffectiveTool,
    Machine,
    McpAssignment,
    McpServer,
    McpTool,
    Project,
    ToolOverride,
} from '../../types';

interface Props {
    project: Project;
    machines: Machine[];
    assignments: McpAssignment[];
    mcp_servers: McpServer[];
    custom_tools: CustomToolSummary[];
    mcp_tools: McpTool[];
    tool_overrides: ToolOverride[];
    effective_tools: EffectiveTool[];
    preview_agent: string;
    preview_machine_id: number | null;
    mcp_url: string;
}

export default function ProjectsShow({
    project,
    machines,
    assignments,
    mcp_servers,
    custom_tools,
    mcp_tools,
    tool_overrides,
    effective_tools,
    preview_agent,
    preview_machine_id,
    mcp_url,
}: Props) {
    const [agent, setAgent] = useState<string>('claude-code');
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

            <Card
                title="Connect snippet for this project"
                description="Use this config inside the repository—any of your machines can connect with its own MCP_MANAGER_TOKEN."
            >
                <div className="flex flex-col gap-4 px-5 pb-5">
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

                    <ConnectSnippets mcpUrl={mcp_url} agent={agent} projectKey={project.project_key} />
                </div>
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
                                { machine_id: e.target.value, agent: preview_agent },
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
                mcpTools={mcp_tools}
                toolOverrides={tool_overrides}
                effectiveTools={effective_tools}
                previewAgent={preview_agent}
                onPreviewAgentChange={(nextAgent) =>
                    router.get(
                        `/projects/${project.id}`,
                        {
                            machine_id: preview_machine_id ?? undefined,
                            agent: nextAgent,
                        },
                        { preserveScroll: true, preserveState: true, replace: true },
                    )
                }
            />

            <DangerZone
                description={`Deleting "${project.name}" removes its project-level assignments and revokes any machine tokens locked exclusively to this project.`}
                buttonLabel="Delete project"
                onAction={() => setConfirmDelete(true)}
            />

            <ConfirmDialog
                open={confirmDelete}
                title={`Delete "${project.name}"?`}
                description="All project assignments and per-tool overrides will be deleted, and any tokens locked to this project will be revoked immediately."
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
