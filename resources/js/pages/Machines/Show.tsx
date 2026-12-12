import { Form, Head, Link, router } from '@inertiajs/react';
import { KeyRound, PlugZap, Plus } from 'lucide-react';
import { useState } from 'react';
import { formatAgent, KNOWN_AGENTS } from '../../components/ConnectSnippets';
import { CreatedTokenBanner } from '../../components/CreatedTokenBanner';
import ScopePolicyPanel from '../../components/ScopePolicyPanel';
import {
    Badge,
    Button,
    Card,
    ConfirmDialog,
    DangerZone,
    Field,
    Input,
    PageHeader,
    Select,
    ToggleSwitch,
    formatRelativeTime,
} from '../../components/ui';
import AppLayout from '../../layouts/AppLayout';
import type {
    CustomToolSummary,
    EffectiveTool,
    Machine,
    MachineToken,
    McpAssignment,
    McpServer,
    McpTool,
    Project,
    ToolOverride,
} from '../../types';

interface Props {
    machine: Machine;
    tokens: MachineToken[];
    projects: Project[];
    assignments: McpAssignment[];
    mcp_servers: McpServer[];
    custom_tools: CustomToolSummary[];
    mcp_tools: McpTool[];
    tool_overrides: ToolOverride[];
    effective_tools: EffectiveTool[];
    preview_agent: string;
}

export default function MachinesShow({
    machine,
    tokens,
    projects,
    assignments,
    mcp_servers,
    custom_tools,
    mcp_tools,
    tool_overrides,
    effective_tools,
    preview_agent,
}: Props) {
    const [showNewToken, setShowNewToken] = useState(tokens.length === 0);
    const [revokingToken, setRevokingToken] = useState<MachineToken | null>(null);
    const [confirmDeleteMachine, setConfirmDeleteMachine] = useState(false);

    const mcpUrl = typeof window !== 'undefined' ? `${window.location.origin}/mcp` : 'http://localhost:8000/mcp';

    return (
        <AppLayout>
            <Head title={machine.name} />

            <PageHeader
                backHref="/machines"
                backLabel="Machines"
                title={machine.name}
                badges={!machine.is_enabled ? <Badge tone="red">Disabled</Badge> : undefined}
                actions={
                    <Link
                        href={`/machines/${machine.id}/connect`}
                        className="inline-flex h-9 items-center gap-1.5 rounded-[10px] bg-ink px-3.5 text-sm font-medium text-white transition-colors hover:bg-ink-2"
                    >
                        <PlugZap className="size-4" />
                        Connect agent
                    </Link>
                }
            />

            <CreatedTokenBanner mcpUrl={mcpUrl} />

            {/* 1. Tokens */}
            <Card
                title={`Tokens (${tokens.length})`}
                description="Create device bearer tokens, optionally locked to a specific agent or project."
                action={
                    <Button
                        size="sm"
                        variant={showNewToken ? 'ghost' : 'default'}
                        onClick={() => setShowNewToken((v) => !v)}
                    >
                        <Plus className="size-3.5" />
                        {showNewToken ? 'Close' : 'New token'}
                    </Button>
                }
            >
                {showNewToken && (
                    <div className="border-b border-black/[0.06] bg-canvas/70 px-5 py-4">
                        <Form
                            action={`/machines/${machine.id}/tokens`}
                            method="post"
                            resetOnSuccess
                            onSuccess={() => setShowNewToken(false)}
                            className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-[1.2fr_1fr_1fr_auto] lg:items-end"
                        >
                            {({ errors, processing }) => (
                                <>
                                    <Field label="Token label" error={errors.name} required>
                                        <Input name="name" placeholder="Claude Code" required />
                                    </Field>

                                    <Field label="Lock to agent (optional)" error={errors.bound_agent_slug}>
                                        <Select name="bound_agent_slug" defaultValue="">
                                            <option value="">Any agent</option>
                                            {KNOWN_AGENTS.filter((a) => a.slug !== 'generic').map((a) => (
                                                <option key={a.slug} value={a.slug}>
                                                    {a.label}
                                                </option>
                                            ))}
                                        </Select>
                                    </Field>

                                    <Field label="Lock to project (optional)" error={errors.bound_project_id}>
                                        <Select name="bound_project_id" defaultValue="">
                                            <option value="">Any project</option>
                                            {projects.map((p) => (
                                                <option key={p.id} value={p.id}>
                                                    {p.name} ({p.project_key})
                                                </option>
                                            ))}
                                        </Select>
                                    </Field>

                                    <Button type="submit" variant="primary" disabled={processing}>
                                        <KeyRound className="size-4" />
                                        {processing ? 'Creating…' : 'Create token'}
                                    </Button>
                                </>
                            )}
                        </Form>
                    </div>
                )}

                {tokens.length === 0 ? (
                    <p className="px-5 py-6 text-[13px] text-zinc-500">No tokens created for this machine yet.</p>
                ) : (
                    <div className="divide-y divide-black/[0.06]">
                        {tokens.map((token) => {
                            const isExpired =
                                !token.revoked_at &&
                                token.expires_at !== null &&
                                new Date(token.expires_at).getTime() <= Date.now();
                            return (
                                <div
                                    key={token.id}
                                    className="flex flex-wrap items-center justify-between gap-4 px-5 py-3.5"
                                >
                                    <div className="min-w-0">
                                        <div className="flex flex-wrap items-center gap-2">
                                            <span className="font-medium text-zinc-950">{token.name}</span>
                                            <code className="rounded bg-canvas px-1.5 py-0.5 font-mono text-xs text-zinc-600">
                                                {token.token_prefix}…
                                            </code>
                                            {token.revoked_at && <Badge tone="red">Revoked</Badge>}
                                            {isExpired && <Badge tone="amber">Expired</Badge>}
                                            {token.bound_agent_slug && (
                                                <Badge tone="neutral">
                                                    Agent: {formatAgent(token.bound_agent_slug)}
                                                </Badge>
                                            )}
                                            {token.bound_project && (
                                                <Badge tone="neutral">Project: {token.bound_project.project_key}</Badge>
                                            )}
                                        </div>
                                        <div className="mt-0.5 text-xs text-zinc-500">
                                            Last used {formatRelativeTime(token.last_used_at)}
                                        </div>
                                    </div>

                                    {!token.revoked_at && (
                                        <Button
                                            size="sm"
                                            variant="ghost-danger"
                                            onClick={() => setRevokingToken(token)}
                                        >
                                            Revoke
                                        </Button>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                )}
            </Card>

            {/* 2. Access Policy */}
            <ScopePolicyPanel
                scopeKind="machine"
                scopeId={machine.id}
                assignments={assignments}
                mcpServers={mcp_servers}
                customTools={custom_tools}
                mcpTools={mcp_tools}
                toolOverrides={tool_overrides}
                effectiveTools={effective_tools}
                previewAgent={preview_agent}
                onPreviewAgentChange={(nextAgent) =>
                    router.get(
                        `/machines/${machine.id}`,
                        { agent: nextAgent },
                        { preserveScroll: true, preserveState: true, replace: true },
                    )
                }
            />

            {/* 3. Settings (auto-saving toggles separated from Name/Notes form) */}
            <Card title="Machine behavior" description="Changes to these switches take effect immediately.">
                <div className="flex flex-col gap-3 px-5 pb-5">
                    <div className="flex items-center justify-between gap-4 rounded-xl bg-canvas px-4 py-3">
                        <div>
                            <div className="text-[13px] font-medium text-zinc-950">Machine enabled</div>
                            <div className="text-xs text-zinc-500">
                                Turning this off immediately blocks all MCP tool calls and staged uploads from this
                                machine.
                            </div>
                        </div>
                        <ToggleSwitch
                            checked={machine.is_enabled}
                            onChange={(next) =>
                                router.patch(`/machines/${machine.id}`, { is_enabled: next }, { preserveScroll: true })
                            }
                            label="Toggle machine enabled"
                        />
                    </div>

                    <div className="flex items-center justify-between gap-4 rounded-xl bg-canvas px-4 py-3">
                        <div>
                            <div className="text-[13px] font-medium text-zinc-950">Auto-discover project keys</div>
                            <div className="text-xs text-zinc-500">
                                Automatically register new project keys the first time an agent on this machine sends
                                them.
                            </div>
                        </div>
                        <ToggleSwitch
                            checked={machine.allow_project_auto_discovery}
                            onChange={(next) =>
                                router.patch(
                                    `/machines/${machine.id}`,
                                    { allow_project_auto_discovery: next },
                                    { preserveScroll: true },
                                )
                            }
                            label="Toggle project auto-discovery"
                        />
                    </div>
                </div>
            </Card>

            <Card title="Details">
                <Form
                    action={`/machines/${machine.id}`}
                    method="patch"
                    className="grid grid-cols-1 gap-4 px-5 pb-5 sm:grid-cols-[1fr_1fr_auto] sm:items-end"
                >
                    {({ errors, processing }) => (
                        <>
                            <Field label="Name" error={errors.name} required>
                                <Input name="name" defaultValue={machine.name} required />
                            </Field>
                            <Field label="Notes" error={errors.description}>
                                <Input name="description" defaultValue={machine.description ?? ''} />
                            </Field>
                            <Button type="submit" variant="default" disabled={processing}>
                                {processing ? 'Saving…' : 'Save'}
                            </Button>
                        </>
                    )}
                </Form>
            </Card>

            {/* 4. Danger Zone */}
            <DangerZone
                description={`Deleting "${machine.name}" revokes all ${tokens.length} associated tokens and removes all machine-level assignments.`}
                buttonLabel="Delete machine"
                onAction={() => setConfirmDeleteMachine(true)}
            />

            <ConfirmDialog
                open={revokingToken !== null}
                title={`Revoke "${revokingToken?.name ?? 'token'}"?`}
                description="Any agent using this bearer token will immediately receive 401 Unauthorized on its next MCP request."
                confirmLabel="Revoke token"
                onConfirm={() => {
                    if (!revokingToken) return;
                    router.delete(`/machine-tokens/${revokingToken.id}`, {
                        preserveScroll: true,
                        onFinish: () => setRevokingToken(null),
                    });
                }}
                onCancel={() => setRevokingToken(null)}
            />

            <ConfirmDialog
                open={confirmDeleteMachine}
                title={`Delete "${machine.name}"?`}
                description="This permanently removes the machine, revokes every token issued for it, and deletes its machine-wide assignments."
                confirmLabel="Delete machine"
                onConfirm={() => {
                    router.delete(`/machines/${machine.id}`, {
                        onFinish: () => setConfirmDeleteMachine(false),
                    });
                }}
                onCancel={() => setConfirmDeleteMachine(false)}
            />
        </AppLayout>
    );
}
