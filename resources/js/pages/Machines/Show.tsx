import { Form, Head, Link, router } from '@inertiajs/react';
import { KeyRound, PlugZap, Trash2 } from 'lucide-react';
import AppLayout from '../../layouts/AppLayout';
import { CreatedTokenBanner } from '../../components/CreatedTokenBanner';
import { KNOWN_AGENTS } from '../../components/ConnectSnippets';
import ScopePolicyPanel from '../../components/ScopePolicyPanel';
import {
    Badge,
    Button,
    Card,
    FieldError,
    Input,
    ToggleSwitch,
    formatRelativeTime,
} from '../../components/ui';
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
    const mcpUrl =
        typeof window !== 'undefined' ? `${window.location.origin}/mcp` : 'http://localhost:8000/mcp';

    return (
        <AppLayout>
            <Head title={machine.name} />

            <header className="flex flex-wrap items-center justify-between gap-4">
                <div>
                    <p className="text-[13px] text-zinc-500">
                        <Link href="/machines" className="hover:text-zinc-950">
                            Machines
                        </Link>{' '}
                        / {machine.name}
                    </p>
                    <div className="mt-0.5 flex items-center gap-2.5">
                        <h1 className="text-2xl font-semibold tracking-[-0.02em] text-zinc-950">
                            {machine.name}
                        </h1>
                        {machine.is_enabled ? (
                            <Badge tone="green">Active</Badge>
                        ) : (
                            <Badge tone="red">Disabled</Badge>
                        )}
                    </div>
                </div>

                <div className="flex items-center gap-2">
                    <Link
                        href={`/machines/${machine.id}/connect`}
                        className="inline-flex h-9 items-center gap-1.5 rounded-[10px] bg-ink px-3.5 text-sm font-medium text-white hover:bg-ink-2"
                    >
                        <PlugZap className="size-4" />
                        Connect agent
                    </Link>
                    <Button
                        variant="danger"
                        onClick={() => {
                            if (window.confirm(`Delete machine "${machine.name}" and its tokens?`)) {
                                router.delete(`/machines/${machine.id}`);
                            }
                        }}
                    >
                        <Trash2 className="size-4" />
                        Delete
                    </Button>
                </div>
            </header>

            <CreatedTokenBanner mcpUrl={mcpUrl} />

            <Card
                title="Machine settings"
                description="Control whether this machine can execute MCP tools and auto-discover new project keys."
            >
                <div className="flex flex-col gap-5 px-5 pb-5">
                    <div className="flex items-center justify-between gap-4 rounded-xl bg-[#f7f7f8] px-4 py-3">
                        <div>
                            <div className="text-[13.5px] font-medium text-zinc-950">
                                Machine enabled
                            </div>
                            <div className="text-xs text-zinc-500">
                                Turning this off immediately blocks all MCP tool calls from this
                                machine.
                            </div>
                        </div>
                        <ToggleSwitch
                            checked={machine.is_enabled}
                            onChange={(next) =>
                                router.patch(
                                    `/machines/${machine.id}`,
                                    { is_enabled: next },
                                    { preserveScroll: true },
                                )
                            }
                            label="Toggle machine enabled"
                        />
                    </div>

                    <div className="flex items-center justify-between gap-4 rounded-xl bg-[#f7f7f8] px-4 py-3">
                        <div>
                            <div className="text-[13.5px] font-medium text-zinc-950">
                                Auto-discover project keys
                            </div>
                            <div className="text-xs text-zinc-500">
                                Automatically register new project keys the first time an agent on
                                this machine sends them.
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

                    <Form
                        action={`/machines/${machine.id}`}
                        method="patch"
                        className="grid grid-cols-1 gap-4 sm:grid-cols-[1fr_1fr_auto] sm:items-end"
                    >
                        {({ errors, processing }) => (
                            <>
                                <div>
                                    <label
                                        htmlFor="edit-name"
                                        className="mb-1.5 block text-[13px] font-medium text-zinc-800"
                                    >
                                        Name
                                    </label>
                                    <Input
                                        id="edit-name"
                                        name="name"
                                        defaultValue={machine.name}
                                        required
                                    />
                                    <FieldError message={errors.name} />
                                </div>
                                <div>
                                    <label
                                        htmlFor="edit-description"
                                        className="mb-1.5 block text-[13px] font-medium text-zinc-800"
                                    >
                                        Notes
                                    </label>
                                    <Input
                                        id="edit-description"
                                        name="description"
                                        defaultValue={machine.description ?? ''}
                                    />
                                    <FieldError message={errors.description} />
                                </div>
                                <Button type="submit" variant="default" disabled={processing}>
                                    Save
                                </Button>
                            </>
                        )}
                    </Form>
                </div>
            </Card>

            <Card
                title="Issue machine token"
                description="Create multiple tokens per machine, optionally locked to a specific agent or project."
            >
                <Form
                    action={`/machines/${machine.id}/tokens`}
                    method="post"
                    resetOnSuccess
                    className="grid grid-cols-1 gap-4 px-5 pb-5 sm:grid-cols-2 lg:grid-cols-[1.2fr_1fr_1fr_auto] lg:items-end"
                >
                    {({ errors, processing }) => (
                        <>
                            <div>
                                <label
                                    htmlFor="token-name"
                                    className="mb-1.5 block text-[13px] font-medium text-zinc-800"
                                >
                                    Token label
                                </label>
                                <Input
                                    id="token-name"
                                    name="name"
                                    placeholder="Claude Code"
                                    required
                                />
                                <FieldError message={errors.name} />
                            </div>

                            <div>
                                <label
                                    htmlFor="bound-agent"
                                    className="mb-1.5 block text-[13px] font-medium text-zinc-800"
                                >
                                    Lock to agent (optional)
                                </label>
                                <select
                                    id="bound-agent"
                                    name="bound_agent_slug"
                                    defaultValue=""
                                    className="h-9 w-full rounded-[10px] bg-white px-3 text-sm text-zinc-950 shadow-[0_0_0_1px_rgb(0_0_0/0.1)] outline-none"
                                >
                                    <option value="">Any agent</option>
                                    {KNOWN_AGENTS.filter((a) => a.slug !== 'generic').map((a) => (
                                        <option key={a.slug} value={a.slug}>
                                            {a.label}
                                        </option>
                                    ))}
                                </select>
                                <FieldError message={errors.bound_agent_slug} />
                            </div>

                            <div>
                                <label
                                    htmlFor="bound-project"
                                    className="mb-1.5 block text-[13px] font-medium text-zinc-800"
                                >
                                    Lock to project (optional)
                                </label>
                                <select
                                    id="bound-project"
                                    name="bound_project_id"
                                    defaultValue=""
                                    className="h-9 w-full rounded-[10px] bg-white px-3 text-sm text-zinc-950 shadow-[0_0_0_1px_rgb(0_0_0/0.1)] outline-none"
                                >
                                    <option value="">Any project</option>
                                    {projects.map((p) => (
                                        <option key={p.id} value={p.id}>
                                            {p.name} ({p.project_key})
                                        </option>
                                    ))}
                                </select>
                                <FieldError message={errors.bound_project_id} />
                            </div>

                            <Button type="submit" variant="primary" disabled={processing}>
                                <KeyRound className="size-4" />
                                {processing ? 'Creating…' : 'Create token'}
                            </Button>
                        </>
                    )}
                </Form>
            </Card>

            <Card title={`Tokens (${tokens.length})`}>
                {tokens.length === 0 ? (
                    <p className="px-5 pb-5 text-[13px] text-zinc-500">
                        No tokens created for this machine yet.
                    </p>
                ) : (
                    <div className="divide-y divide-black/[0.06]">
                        {tokens.map((token) => (
                            <div
                                key={token.id}
                                className="flex flex-wrap items-center justify-between gap-4 px-5 py-3.5"
                            >
                                <div className="min-w-0">
                                    <div className="flex flex-wrap items-center gap-2">
                                        <span className="font-semibold text-zinc-950">
                                            {token.name}
                                        </span>
                                        <code className="rounded bg-[#f7f7f8] px-1.5 py-0.5 font-mono text-xs text-zinc-600">
                                            {token.token_prefix}…
                                        </code>
                                        {token.revoked_at ? (
                                            <Badge tone="red">Revoked</Badge>
                                        ) : token.expires_at &&
                                          new Date(token.expires_at).getTime() <= Date.now() ? (
                                            <Badge tone="amber">Expired</Badge>
                                        ) : (
                                            <Badge tone="green">Active</Badge>
                                        )}
                                        {token.bound_agent_slug && (
                                            <Badge tone="blue">
                                                Agent: {token.bound_agent_slug}
                                            </Badge>
                                        )}
                                        {token.bound_project && (
                                            <Badge tone="amber">
                                                Project: {token.bound_project.project_key}
                                            </Badge>
                                        )}
                                    </div>
                                    <div className="mt-0.5 text-xs text-zinc-500">
                                        Last used {formatRelativeTime(token.last_used_at)}
                                    </div>
                                </div>

                                {!token.revoked_at && (
                                    <Button
                                        size="sm"
                                        variant="danger"
                                        onClick={() =>
                                            router.delete(`/machine-tokens/${token.id}`, {
                                                preserveScroll: true,
                                            })
                                        }
                                    >
                                        Revoke
                                    </Button>
                                )}
                            </div>
                        ))}
                    </div>
                )}
            </Card>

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
        </AppLayout>
    );
}
