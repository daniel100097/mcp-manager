import { router } from '@inertiajs/react';
import { Play, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import type { CustomToolSummary, EffectiveTool, McpAssignment, McpServer } from '../types';
import { isLocalServer } from './LocalServerFields';
import ToolTesterDrawer, { type TestableTool } from './ToolTesterDrawer';
import { Badge, Button, Card, ConfirmDialog, ToggleSwitch } from './ui';

/** Something that can be added to a machine or project: an MCP server or a custom tool. */
interface Addable {
    key: string;
    label: string;
    detail: string;
    target: { mcp_server_id: number } | { custom_tool_id: number };
}

export default function ScopePolicyPanel({
    scopeKind,
    scopeId,
    assignments,
    mcpServers,
    customTools = [],
    effectiveTools,
}: {
    scopeKind: 'machine' | 'project';
    scopeId: number;
    assignments: McpAssignment[];
    mcpServers: McpServer[];
    customTools?: CustomToolSummary[];
    effectiveTools: EffectiveTool[];
}) {
    const [testingTool, setTestingTool] = useState<TestableTool | null>(null);
    const [removingAssignment, setRemovingAssignment] = useState<{ id: number; label: string } | null>(null);
    const [addingKey, setAddingKey] = useState<string | null>(null);
    const [addError, setAddError] = useState<string | null>(null);

    const assignedServerIds = new Set(assignments.map((a) => a.mcp_server_id));
    const assignedCustomIds = new Set(assignments.map((a) => a.custom_tool_id));
    const serverById = new Map(mcpServers.map((s) => [s.id, s]));
    const customToolById = new Map(customTools.map((t) => [t.id, t]));

    const addable: Addable[] = [
        ...mcpServers
            .filter((server) => !assignedServerIds.has(server.id))
            .map((server) => ({
                key: `server:${server.id}`,
                label: server.name,
                detail: isLocalServer(server) ? 'Local MCP server' : 'MCP server',
                target: { mcp_server_id: server.id },
            })),
        ...customTools
            .filter((tool) => !assignedCustomIds.has(tool.id))
            .map((tool) => ({
                key: `custom:${tool.id}`,
                label: tool.name,
                detail: 'Custom tool',
                target: { custom_tool_id: tool.id },
            })),
    ];

    const add = (item: Addable) => {
        setAddingKey(item.key);
        setAddError(null);
        router.post(
            '/assignments',
            { ...item.target, [scopeKind === 'machine' ? 'machine_id' : 'project_id']: scopeId },
            {
                preserveScroll: true,
                onError: (errors) => setAddError(Object.values(errors)[0] ?? `Could not add ${item.label}.`),
                onFinish: () => setAddingKey(null),
            },
        );
    };

    const confirmRemoveAssignment = () => {
        if (!removingAssignment) return;
        router.delete(`/assignments/${removingAssignment.id}`, {
            preserveScroll: true,
            onFinish: () => setRemovingAssignment(null),
        });
    };

    return (
        <div className="flex flex-col gap-6">
            <Card
                title={
                    scopeKind === 'machine'
                        ? 'MCP servers & tools on this machine'
                        : 'MCP servers & tools in this project'
                }
                description={
                    scopeKind === 'machine'
                        ? 'Available to agents on this machine in every project, unless switched off in a project.'
                        : 'Available to agents working on this project on any machine. Switch one off to keep a machine-wide server out of this project.'
                }
            >
                <div className="flex flex-col gap-4 px-5 pb-5">
                    {assignments.length === 0 ? (
                        <p className="text-[13px] text-zinc-500">
                            Nothing added to this {scopeKind} yet.
                            {addable.length > 0 && ' Pick from the list below.'}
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
                                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                                            <span className="font-medium text-zinc-950">{label}</span>
                                            {assignment.custom_tool_id && <Badge tone="neutral">Custom tool</Badge>}
                                            {server && isLocalServer(server) && <Badge tone="blue">Local</Badge>}
                                            {!assignment.is_enabled && <Badge tone="red">Off in this project</Badge>}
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
                                                    label={`Use ${label} in this project`}
                                                />
                                            )}
                                            <Button
                                                size="sm"
                                                variant="ghost-danger"
                                                onClick={() => setRemovingAssignment({ id: assignment.id, label })}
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

                    {addable.length > 0 && (
                        <div>
                            <div className="mb-2 text-xs font-medium text-zinc-500">Available to add</div>
                            <div className="divide-y divide-black/[0.06] rounded-xl bg-canvas">
                                {addable.map((item) => (
                                    <div
                                        key={item.key}
                                        className="flex items-center justify-between gap-3 py-1.5 pr-2 pl-4"
                                    >
                                        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                                            <span className="truncate text-[13px] font-medium text-zinc-900">
                                                {item.label}
                                            </span>
                                            <span className="text-xs text-zinc-500">{item.detail}</span>
                                        </div>
                                        <Button
                                            size="sm"
                                            variant="ghost"
                                            aria-label={`Add ${item.label}`}
                                            disabled={addingKey !== null}
                                            onClick={() => add(item)}
                                        >
                                            <Plus className="size-4" />
                                            Add
                                        </Button>
                                    </div>
                                ))}
                            </div>
                            {addError && (
                                <p role="alert" className="mt-2 text-xs text-danger">
                                    {addError}
                                </p>
                            )}
                        </div>
                    )}
                </div>
            </Card>

            <Card
                title={`Tools agents get here (${effectiveTools.length})`}
                description="Tools switched on at their MCP server, from everything added above. Local tools are only offered through mcp-manager bridge."
            >
                {effectiveTools.length === 0 ? (
                    <div className="px-6 py-8 text-center text-[13px] text-zinc-500">
                        No tools reach agents in this scope yet.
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
                                            <Badge tone="neutral">{tool.source_scope}</Badge>
                                            {tool.is_local && <Badge tone="blue">Local</Badge>}
                                            {tool.upload_fields.length > 0 && <Badge tone="neutral">File upload</Badge>}
                                        </div>
                                        {tool.description && (
                                            <p className="mt-0.5 line-clamp-1 text-xs text-zinc-500">
                                                {tool.description}
                                            </p>
                                        )}
                                    </div>
                                    {targetId !== null && !tool.is_local && (
                                        <Button
                                            size="sm"
                                            variant="ghost"
                                            onClick={() =>
                                                setTestingTool({
                                                    targetKind: isCustom ? 'custom_tool' : 'mcp_tool',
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

            <ConfirmDialog
                open={removingAssignment !== null}
                title={`Remove ${removingAssignment?.label ?? 'assignment'}?`}
                description={`Agents on this ${scopeKind} will immediately lose access to its tools.`}
                confirmLabel="Remove"
                onConfirm={confirmRemoveAssignment}
                onCancel={() => setRemovingAssignment(null)}
            />

            <ToolTesterDrawer tool={testingTool} onClose={() => setTestingTool(null)} />
        </div>
    );
}
