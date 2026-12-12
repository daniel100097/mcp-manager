import { Form, Head, Link, router } from '@inertiajs/react';
import { Trash2 } from 'lucide-react';
import { useState } from 'react';
import AppLayout from '../../layouts/AppLayout';
import { ConnectSnippets, KNOWN_AGENTS } from '../../components/ConnectSnippets';
import ScopePolicyPanel from '../../components/ScopePolicyPanel';
import { Badge, Button, Card, FieldError, Input, Select } from '../../components/ui';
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

    return (
        <AppLayout>
            <Head title={project.name} />

            <header className="flex flex-wrap items-center justify-between gap-4">
                <div>
                    <p className="text-[13px] text-zinc-500">
                        <Link href="/projects" className="hover:text-zinc-950">
                            Projects
                        </Link>{' '}
                        / {project.name}
                    </p>
                    <div className="mt-0.5 flex items-center gap-2.5">
                        <h1 className="text-2xl font-semibold tracking-[-0.02em] text-zinc-950">
                            {project.name}
                        </h1>
                        <code className="rounded-lg bg-white px-2 py-0.5 font-mono text-xs text-zinc-700 shadow-[0_0_0_1px_rgb(0_0_0/0.08)]">
                            {project.project_key}
                        </code>
                        <Badge tone={project.auto_discovered ? 'blue' : 'neutral'}>
                            {project.auto_discovered ? 'Auto-discovered' : 'Manual'}
                        </Badge>
                    </div>
                </div>

                <Button
                    variant="danger"
                    onClick={() => {
                        if (window.confirm(`Delete project "${project.name}"?`)) {
                            router.delete(`/projects/${project.id}`);
                        }
                    }}
                >
                    <Trash2 className="size-4" />
                    Delete
                </Button>
            </header>

            <Card title="Project details">
                <Form
                    action={`/projects/${project.id}`}
                    method="patch"
                    className="grid grid-cols-1 gap-4 px-5 pb-5 sm:grid-cols-[1fr_1fr_auto] sm:items-end"
                >
                    {({ errors, processing }) => (
                        <>
                            <div>
                                <label
                                    htmlFor="proj-name"
                                    className="mb-1.5 block text-[13px] font-medium text-zinc-800"
                                >
                                    Display name
                                </label>
                                <Input
                                    id="proj-name"
                                    name="name"
                                    defaultValue={project.name}
                                    required
                                />
                                <FieldError message={errors.name} />
                            </div>
                            <div>
                                <label
                                    htmlFor="proj-path"
                                    className="mb-1.5 block text-[13px] font-medium text-zinc-800"
                                >
                                    Path hint (optional)
                                </label>
                                <Input
                                    id="proj-path"
                                    name="path_hint"
                                    defaultValue={project.path_hint ?? ''}
                                    placeholder="/projects/acme-api"
                                />
                                <FieldError message={errors.path_hint} />
                            </div>
                            <Button type="submit" variant="default" disabled={processing}>
                                Save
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
                    <div className="flex flex-wrap gap-1.5">
                        {KNOWN_AGENTS.map((item) => (
                            <button
                                key={item.slug}
                                type="button"
                                onClick={() => setAgent(item.slug)}
                                className={`cursor-pointer rounded-xl px-3 py-1.5 text-[13px] font-medium transition-colors ${
                                    agent === item.slug
                                        ? 'bg-ink text-white'
                                        : 'bg-[#f7f7f8] text-zinc-700 hover:bg-zinc-200/70'
                                }`}
                            >
                                {item.label}
                            </button>
                        ))}
                    </div>

                    <ConnectSnippets
                        mcpUrl={mcp_url}
                        agent={agent}
                        projectKey={project.project_key}
                    />
                </div>
            </Card>

            {machines.length > 0 && (
                <div className="flex items-center justify-end gap-2 text-xs text-zinc-500">
                    <span>Preview machine:</span>
                    <Select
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
        </AppLayout>
    );
}
