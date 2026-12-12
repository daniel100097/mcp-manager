import { Form, router } from '@inertiajs/react';
import { Play, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import type { EffectiveTool, McpAssignment, McpServer, McpTool, ToolOverride } from '../types';
import { KNOWN_AGENTS } from './ConnectSnippets';
import ToolTesterDrawer, { type TestableTool } from './ToolTesterDrawer';
import { Badge, Button, Card, FieldError, Input, Select, ToggleSwitch } from './ui';

export default function ScopePolicyPanel({
    scopeKind,
    scopeId,
    assignments,
    mcpServers,
    mcpTools,
    toolOverrides,
    effectiveTools,
    previewAgent,
    onPreviewAgentChange,
}: {
    scopeKind: 'machine' | 'project';
    scopeId: number;
    assignments: McpAssignment[];
    mcpServers: McpServer[];
    mcpTools: McpTool[];
    toolOverrides: ToolOverride[];
    effectiveTools: EffectiveTool[];
    previewAgent: string;
    onPreviewAgentChange: (agent: string) => void;
}) {
    const [testingTool, setTestingTool] = useState<TestableTool | null>(null);
    const [filterMode, setFilterMode] = useState('all');

    const assignedServerIds = new Set(
        assignments.map((a) => a.mcp_server_id).filter((id): id is number => id !== null),
    );
    const unassignedServers = mcpServers.filter((s) => !assignedServerIds.has(s.id));

    const serverById = new Map(mcpServers.map((s) => [s.id, s]));
    const overrideByToolId = new Map(toolOverrides.map((ov) => [ov.mcp_tool_id, ov]));

    const setToolOverride = (tool: McpTool, next: boolean) => {
        router.put(
            '/tool-overrides',
            {
                machine_id: scopeKind === 'machine' ? scopeId : null,
                project_id: scopeKind === 'project' ? scopeId : null,
                mcp_tool_id: tool.id,
                is_enabled: next,
            },
            { preserveScroll: true },
        );
    };

    const resetToolOverride = (tool: McpTool) => {
        router.delete('/tool-overrides', {
            data: {
                machine_id: scopeKind === 'machine' ? scopeId : null,
                project_id: scopeKind === 'project' ? scopeId : null,
                mcp_tool_id: tool.id,
            },
            preserveScroll: true,
        });
    };

    return (
        <div className="flex flex-col gap-6">
            <Card
                title={
                    scopeKind === 'machine'
                        ? 'Machine-wide MCP assignments'
                        : 'Project MCP assignments'
                }
                description={
                    scopeKind === 'machine'
                        ? 'MCP servers attached here are available across all projects on this machine unless suppressed per project.'
                        : 'Attach MCP servers to this project (across any machine), or suppress a machine-wide MCP server.'
                }
            >
                <div className="flex flex-col gap-5 px-5 pb-5">
                    {assignments.length === 0 ? (
                        <p className="text-[13px] text-zinc-500">
                            No MCP servers assigned to this {scopeKind} yet.
                        </p>
                    ) : (
                        <div className="divide-y divide-black/[0.06] rounded-xl border border-black/[0.06]">
                            {assignments.map((assignment) => {
                                const server = assignment.mcp_server_id
                                    ? serverById.get(assignment.mcp_server_id)
                                    : null;
                                return (
                                    <div
                                        key={assignment.id}
                                        className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                                    >
                                        <div className="min-w-0">
                                            <div className="flex flex-wrap items-center gap-2">
                                                <span className="font-medium text-zinc-950">
                                                    {server?.name ?? `Server #${assignment.mcp_server_id}`}
                                                </span>
                                                <Badge
                                                    tone={assignment.is_enabled ? 'green' : 'red'}
                                                >
                                                    {assignment.is_enabled
                                                        ? 'Enabled'
                                                        : 'Suppressed'}
                                                </Badge>
                                                <Badge tone="neutral">
                                                    {assignment.agent_filter_mode === 'all'
                                                        ? 'All agents'
                                                        : `${assignment.agent_filter_mode.replace('_', ' ')}: ${assignment.agent_filter_list.join(', ') || 'none'}`}
                                                </Badge>
                                            </div>
                                        </div>

                                        <div className="flex items-center gap-2">
                                            {scopeKind === 'project' && (
                                                <ToggleSwitch
                                                    checked={assignment.is_enabled}
                                                    onChange={(next) =>
                                                        router.patch(
                                                            `/assignments/${assignment.id}`,
                                                            { is_enabled: next },
                                                            { preserveScroll: true },
                                                        )
                                                    }
                                                    label={`Toggle ${server?.name ?? 'assignment'}`}
                                                />
                                            )}
                                            <Button
                                                size="sm"
                                                variant="danger"
                                                onClick={() =>
                                                    router.delete(`/assignments/${assignment.id}`, {
                                                        preserveScroll: true,
                                                    })
                                                }
                                            >
                                                <Trash2 className="size-3.5" />
                                                Remove
                                            </Button>
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    )}

                    {unassignedServers.length > 0 && (
                        <Form
                            action="/assignments"
                            method="post"
                            resetOnSuccess
                            onSuccess={() => setFilterMode('all')}
                            className="grid gap-3 rounded-xl bg-[#f7f7f8] p-4 sm:grid-cols-3"
                        >
                            {({ errors, processing }) => (
                                <>
                                    <input
                                        type="hidden"
                                        name={scopeKind === 'machine' ? 'machine_id' : 'project_id'}
                                        value={scopeId}
                                    />
                                    <div>
                                        <label className="mb-1 block text-xs font-medium text-zinc-700">
                                            MCP Server
                                        </label>
                                        <Select name="mcp_server_id" required>
                                            <option value="">Select server…</option>
                                            {unassignedServers.map((s) => (
                                                <option key={s.id} value={s.id}>
                                                    {s.name}
                                                </option>
                                            ))}
                                        </Select>
                                        <FieldError message={errors.mcp_server_id} />
                                    </div>

                                    {scopeKind === 'project' && (
                                        <div>
                                            <label className="mb-1 block text-xs font-medium text-zinc-700">
                                                Rule
                                            </label>
                                            <Select name="is_enabled" defaultValue="1">
                                                <option value="1">Enable for this project</option>
                                                <option value="0">
                                                    Suppress (disable for this project)
                                                </option>
                                            </Select>
                                        </div>
                                    )}

                                    <div>
                                        <label className="mb-1 block text-xs font-medium text-zinc-700">
                                            Agent filter
                                        </label>
                                        <Select
                                            name="agent_filter_mode"
                                            value={filterMode}
                                            onChange={(e) => setFilterMode(e.target.value)}
                                        >
                                            <option value="all">All agents</option>
                                            <option value="allow_only">Allow only…</option>
                                            <option value="deny_only">Deny only…</option>
                                        </Select>
                                    </div>

                                    <div>
                                        <label className="mb-1 block text-xs font-medium text-zinc-700">
                                            Agent slugs (comma-separated)
                                        </label>
                                        <Input
                                            name="agent_filter_list"
                                            placeholder="claude-code, cursor"
                                            disabled={filterMode === 'all'}
                                        />
                                        <FieldError message={errors.agent_filter_list} />
                                    </div>

                                    <div className="sm:col-span-3">
                                        <Button
                                            type="submit"
                                            size="sm"
                                            variant="primary"
                                            disabled={processing}
                                        >
                                            <Plus className="size-3.5" />
                                            Assign server
                                        </Button>
                                    </div>
                                </>
                            )}
                        </Form>
                    )}
                </div>
            </Card>

            {mcpTools.length > 0 && (
                <Card
                    title="Per-tool overrides"
                    description={`Override individual tool availability for this ${scopeKind} without modifying server defaults.`}
                >
                    <div className="divide-y divide-black/[0.06]">
                        {mcpTools.map((tool) => {
                            const ov = overrideByToolId.get(tool.id);
                            const effectiveEnabled = ov ? ov.is_enabled : tool.is_enabled;
                            return (
                                <div
                                    key={tool.id}
                                    className="flex flex-wrap items-center justify-between gap-3 px-5 py-3"
                                >
                                    <div className="min-w-0">
                                        <div className="flex flex-wrap items-center gap-2">
                                            <span className="font-mono text-[13px] font-medium text-zinc-950">
                                                {tool.exposed_name}
                                            </span>
                                            {ov ? (
                                                <Badge tone="blue">Overridden</Badge>
                                            ) : (
                                                <Badge tone="neutral">Inherited</Badge>
                                            )}
                                        </div>
                                    </div>

                                    <div className="flex items-center gap-2.5">
                                        {ov && (
                                            <Button
                                                size="sm"
                                                onClick={() => resetToolOverride(tool)}
                                            >
                                                Reset
                                            </Button>
                                        )}
                                        <ToggleSwitch
                                            checked={effectiveEnabled}
                                            onChange={(next) => setToolOverride(tool, next)}
                                            label={`Override ${tool.exposed_name}`}
                                        />
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                </Card>
            )}

            <Card
                title={`Effective tools preview (${effectiveTools.length})`}
                description="Exact tools exposed by POST /mcp for the selected agent."
                action={
                    <Select
                        value={previewAgent}
                        onChange={(e) => onPreviewAgentChange(e.target.value)}
                        className="w-40"
                    >
                        {KNOWN_AGENTS.map((agent) => (
                            <option key={agent.slug} value={agent.slug}>
                                {agent.label}
                            </option>
                        ))}
                        <option value="unknown">Unknown</option>
                    </Select>
                }
            >
                {effectiveTools.length === 0 ? (
                    <div className="px-6 py-8 text-center text-[13px] text-zinc-500">
                        No tools are currently exposed for{' '}
                        <span className="font-mono">{previewAgent}</span> in this scope.
                    </div>
                ) : (
                    <div className="divide-y divide-black/[0.06]">
                        {effectiveTools.map((tool) => (
                            <div
                                key={tool.exposed_name}
                                className="flex flex-wrap items-center justify-between gap-3 px-5 py-3"
                            >
                                <div className="min-w-0">
                                    <div className="flex flex-wrap items-center gap-2">
                                        <span className="font-mono text-[13px] font-medium text-zinc-950">
                                            {tool.exposed_name}
                                        </span>
                                        <Badge tone="neutral">{tool.server_name}</Badge>
                                        <Badge tone="blue">{tool.source_scope}</Badge>
                                    </div>
                                    {tool.description && (
                                        <p className="mt-0.5 line-clamp-1 text-xs text-zinc-500">
                                            {tool.description}
                                        </p>
                                    )}
                                </div>
                                <Button
                                    size="sm"
                                    onClick={() =>
                                        setTestingTool({
                                            targetKind: 'mcp_tool',
                                            targetId: tool.mcp_tool_id,
                                            name: tool.exposed_name,
                                            description: tool.description,
                                            inputSchema: tool.input_schema,
                                        })
                                    }
                                >
                                    <Play className="size-3" />
                                    Test
                                </Button>
                            </div>
                        ))}
                    </div>
                )}
            </Card>

            <ToolTesterDrawer tool={testingTool} onClose={() => setTestingTool(null)} />
        </div>
    );
}
