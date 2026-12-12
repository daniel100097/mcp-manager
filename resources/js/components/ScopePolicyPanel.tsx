import { router, useForm } from '@inertiajs/react';
import { Play, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import type {
    CustomToolSummary,
    EffectiveTool,
    McpAssignment,
    McpServer,
    McpTool,
    ToolOverride,
} from '../types';
import { KNOWN_AGENTS } from './ConnectSnippets';
import ToolTesterDrawer, { type TestableTool } from './ToolTesterDrawer';
import { Badge, Button, Card, FieldError, Input, Select, ToggleSwitch } from './ui';

export default function ScopePolicyPanel({
    scopeKind,
    scopeId,
    assignments,
    mcpServers,
    customTools = [],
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
    customTools?: CustomToolSummary[];
    mcpTools: McpTool[];
    toolOverrides: ToolOverride[];
    effectiveTools: EffectiveTool[];
    previewAgent: string;
    onPreviewAgentChange: (agent: string) => void;
}) {
    const [testingTool, setTestingTool] = useState<TestableTool | null>(null);
    const [selectedTarget, setSelectedTarget] = useState('');
    const [ruleEnabled, setRuleEnabled] = useState('1');
    const [filterMode, setFilterMode] = useState('all');
    const [filterList, setFilterList] = useState('');

    const assignForm = useForm<{
        mcp_server_id: number | null;
        custom_tool_id: number | null;
        machine_id: number | null;
        project_id: number | null;
        is_enabled: boolean;
        agent_filter_mode: string;
        agent_filter_list: string;
    }>({
        mcp_server_id: null,
        custom_tool_id: null,
        machine_id: scopeKind === 'machine' ? scopeId : null,
        project_id: scopeKind === 'project' ? scopeId : null,
        is_enabled: true,
        agent_filter_mode: 'all',
        agent_filter_list: '',
    });

    const assignedServerIds = new Set(
        assignments.map((a) => a.mcp_server_id).filter((id): id is number => id !== null),
    );
    const assignedCustomIds = new Set(
        assignments.map((a) => a.custom_tool_id).filter((id): id is number => id !== null),
    );
    const unassignedServers = mcpServers.filter((s) => !assignedServerIds.has(s.id));
    const unassignedCustomTools = customTools.filter((t) => !assignedCustomIds.has(t.id));

    const serverById = new Map(mcpServers.map((s) => [s.id, s]));
    const customToolById = new Map(customTools.map((t) => [t.id, t]));
    const overrideByToolId = new Map(toolOverrides.map((ov) => [ov.mcp_tool_id, ov]));

    const submitAssignment = (e: React.FormEvent) => {
        e.preventDefault();
        if (!selectedTarget) return;
        const [kind, rawId] = selectedTarget.split(':');
        const id = Number.parseInt(rawId, 10);
        if (Number.isNaN(id)) return;

        assignForm.transform(() => ({
            mcp_server_id: kind === 'server' ? id : null,
            custom_tool_id: kind === 'custom' ? id : null,
            machine_id: scopeKind === 'machine' ? scopeId : null,
            project_id: scopeKind === 'project' ? scopeId : null,
            is_enabled: scopeKind === 'machine' ? true : ruleEnabled === '1',
            agent_filter_mode: filterMode,
            agent_filter_list: filterMode === 'all' ? '' : filterList,
        }));
        assignForm.post('/assignments', {
            preserveScroll: true,
            onSuccess: () => {
                setSelectedTarget('');
                setRuleEnabled('1');
                setFilterMode('all');
                setFilterList('');
            },
        });
    };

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
                        ? 'Machine-wide MCP & tool assignments'
                        : 'Project MCP & tool assignments'
                }
                description={
                    scopeKind === 'machine'
                        ? 'MCP servers and custom tools attached here are available across all projects on this machine unless suppressed per project.'
                        : 'Attach MCP servers or custom tools to this project (across any machine), or suppress a machine-wide assignment.'
                }
            >
                <div className="flex flex-col gap-5 px-5 pb-5">
                    {assignments.length === 0 ? (
                        <p className="text-[13px] text-zinc-500">
                            No MCP servers or custom tools assigned to this {scopeKind} yet.
                        </p>
                    ) : (
                        <div className="divide-y divide-black/[0.06] rounded-xl border border-black/[0.06]">
                            {assignments.map((assignment) => {
                                const server = assignment.mcp_server_id
                                    ? serverById.get(assignment.mcp_server_id)
                                    : null;
                                const customTool = assignment.custom_tool_id
                                    ? customToolById.get(assignment.custom_tool_id)
                                    : null;
                                const label = server
                                    ? server.name
                                    : customTool
                                      ? customTool.name
                                      : assignment.custom_tool_id
                                        ? `Custom tool #${assignment.custom_tool_id}`
                                        : `Server #${assignment.mcp_server_id}`;
                                return (
                                    <div
                                        key={assignment.id}
                                        className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                                    >
                                        <div className="min-w-0">
                                            <div className="flex flex-wrap items-center gap-2">
                                                <span className="font-medium text-zinc-950">
                                                    {label}
                                                </span>
                                                {assignment.custom_tool_id && (
                                                    <Badge tone="blue">Custom tool</Badge>
                                                )}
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
                                                    label={`Toggle ${label}`}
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

                    {(unassignedServers.length > 0 || unassignedCustomTools.length > 0) && (
                        <form
                            onSubmit={submitAssignment}
                            className="grid gap-3 rounded-xl bg-[#f7f7f8] p-4 sm:grid-cols-3"
                        >
                            <div>
                                <label className="mb-1 block text-xs font-medium text-zinc-700">
                                    MCP Server or Custom Tool
                                </label>
                                <Select
                                    value={selectedTarget}
                                    onChange={(e) => setSelectedTarget(e.target.value)}
                                    required
                                >
                                    <option value="">Select target…</option>
                                    {unassignedServers.length > 0 && (
                                        <optgroup label="MCP Servers">
                                            {unassignedServers.map((s) => (
                                                <option key={`server:${s.id}`} value={`server:${s.id}`}>
                                                    {s.name}
                                                </option>
                                            ))}
                                        </optgroup>
                                    )}
                                    {unassignedCustomTools.length > 0 && (
                                        <optgroup label="Custom Tools">
                                            {unassignedCustomTools.map((t) => (
                                                <option key={`custom:${t.id}`} value={`custom:${t.id}`}>
                                                    {t.name} ({t.exposed_name})
                                                </option>
                                            ))}
                                        </optgroup>
                                    )}
                                </Select>
                                <FieldError
                                    message={
                                        assignForm.errors.mcp_server_id ||
                                        assignForm.errors.custom_tool_id
                                    }
                                />
                            </div>

                            {scopeKind === 'project' && (
                                <div>
                                    <label className="mb-1 block text-xs font-medium text-zinc-700">
                                        Rule
                                    </label>
                                    <Select
                                        value={ruleEnabled}
                                        onChange={(e) => setRuleEnabled(e.target.value)}
                                    >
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
                                    value={filterList}
                                    onChange={(e) => setFilterList(e.target.value)}
                                    placeholder="claude-code, cursor"
                                    disabled={filterMode === 'all'}
                                />
                                <FieldError message={assignForm.errors.agent_filter_list} />
                            </div>

                            <div className="sm:col-span-3">
                                <Button
                                    type="submit"
                                    size="sm"
                                    variant="primary"
                                    disabled={assignForm.processing || !selectedTarget}
                                >
                                    <Plus className="size-3.5" />
                                    Assign
                                </Button>
                            </div>
                        </form>
                    )}
                </div>
            </Card>

            {mcpTools.length > 0 && (
                <Card
                    title="Per-tool overrides"
                    description={`Override individual MCP tool availability for this ${scopeKind} without modifying server defaults.`}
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
                        {effectiveTools.map((tool) => {
                            const isCustom = tool.target_kind === 'custom_tool';
                            const targetId = isCustom ? tool.custom_tool_id : tool.mcp_tool_id;
                            return (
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
                                            {tool.upload_fields.length > 0 && (
                                                <Badge tone="amber">Staged upload</Badge>
                                            )}
                                        </div>
                                        {tool.description && (
                                            <p className="mt-0.5 line-clamp-1 text-xs text-zinc-500">
                                                {tool.description}
                                            </p>
                                        )}
                                    </div>
                                    {targetId !== null && (
                                        <Button
                                            size="sm"
                                            onClick={() =>
                                                setTestingTool({
                                                    targetKind: isCustom
                                                        ? 'custom_tool'
                                                        : 'mcp_tool',
                                                    targetId,
                                                    name: tool.exposed_name,
                                                    description: tool.description,
                                                    inputSchema: tool.input_schema,
                                                })
                                            }
                                        >
                                            <Play className="size-3" />
                                            Test
                                        </Button>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                )}
            </Card>

            <ToolTesterDrawer tool={testingTool} onClose={() => setTestingTool(null)} />
        </div>
    );
}
