import { Form, Head, Link, router } from '@inertiajs/react';
import { KeyRound } from 'lucide-react';
import { useState } from 'react';
import AppLayout from '../../layouts/AppLayout';
import { CreatedTokenBanner } from '../../components/CreatedTokenBanner';
import { KNOWN_AGENTS } from '../../components/ConnectSnippets';
import { Badge, Button, Card, FieldError, Input, formatRelativeTime } from '../../components/ui';
import type { Machine, MachineToken, Project } from '../../types';

interface Props {
    tokens: MachineToken[];
    machines: Machine[];
    projects: Project[];
    mcp_url: string;
}

export default function TokensIndex({ tokens, machines, projects, mcp_url }: Props) {
    const [selectedMachineId, setSelectedMachineId] = useState<string>(
        machines[0] ? String(machines[0].id) : '',
    );

    return (
        <AppLayout>
            <Head title="Tokens" />

            <header>
                <h1 className="text-2xl font-semibold tracking-[-0.02em] text-zinc-950">
                    Machine tokens
                </h1>
                <p className="mt-0.5 text-[13px] text-zinc-500">
                    Manage bearer tokens across all your machines. Revoke or rotate anytime without
                    touching upstream provider credentials.
                </p>
            </header>

            <CreatedTokenBanner mcpUrl={mcp_url} />

            {machines.length === 0 ? (
                <Card title="No machines yet">
                    <div className="px-5 pb-5 text-[13px] text-zinc-500">
                        Create a{' '}
                        <Link href="/machines" className="font-medium text-zinc-950 underline">
                            machine
                        </Link>{' '}
                        first before issuing tokens.
                    </div>
                </Card>
            ) : (
                <Card title="Create token">
                    <Form
                        action={`/machines/${selectedMachineId}/tokens`}
                        method="post"
                        resetOnSuccess
                        className="grid grid-cols-1 gap-4 px-5 pb-5 sm:grid-cols-2 lg:grid-cols-[1fr_1fr_1fr_1fr_auto] lg:items-end"
                    >
                        {({ errors, processing }) => (
                            <>
                                <div>
                                    <label
                                        htmlFor="token-machine"
                                        className="mb-1.5 block text-[13px] font-medium text-zinc-800"
                                    >
                                        Machine
                                    </label>
                                    <select
                                        id="token-machine"
                                        value={selectedMachineId}
                                        onChange={(e) => setSelectedMachineId(e.target.value)}
                                        className="h-9 w-full rounded-[10px] bg-white px-3 text-sm text-zinc-950 shadow-[0_0_0_1px_rgb(0_0_0/0.1)] outline-none"
                                    >
                                        {machines.map((m) => (
                                            <option key={m.id} value={m.id}>
                                                {m.name}
                                            </option>
                                        ))}
                                    </select>
                                </div>

                                <div>
                                    <label
                                        htmlFor="label"
                                        className="mb-1.5 block text-[13px] font-medium text-zinc-800"
                                    >
                                        Label
                                    </label>
                                    <Input
                                        id="label"
                                        name="name"
                                        placeholder="Codex CLI"
                                        required
                                    />
                                    <FieldError message={errors.name} />
                                </div>

                                <div>
                                    <label
                                        htmlFor="agent-lock"
                                        className="mb-1.5 block text-[13px] font-medium text-zinc-800"
                                    >
                                        Lock agent
                                    </label>
                                    <select
                                        id="agent-lock"
                                        name="bound_agent_slug"
                                        defaultValue=""
                                        className="h-9 w-full rounded-[10px] bg-white px-3 text-sm text-zinc-950 shadow-[0_0_0_1px_rgb(0_0_0/0.1)] outline-none"
                                    >
                                        <option value="">Any agent</option>
                                        {KNOWN_AGENTS.filter((a) => a.slug !== 'generic').map(
                                            (a) => (
                                                <option key={a.slug} value={a.slug}>
                                                    {a.label}
                                                </option>
                                            ),
                                        )}
                                    </select>
                                </div>

                                <div>
                                    <label
                                        htmlFor="project-lock"
                                        className="mb-1.5 block text-[13px] font-medium text-zinc-800"
                                    >
                                        Lock project
                                    </label>
                                    <select
                                        id="project-lock"
                                        name="bound_project_id"
                                        defaultValue=""
                                        className="h-9 w-full rounded-[10px] bg-white px-3 text-sm text-zinc-950 shadow-[0_0_0_1px_rgb(0_0_0/0.1)] outline-none"
                                    >
                                        <option value="">Any project</option>
                                        {projects.map((p) => (
                                            <option key={p.id} value={p.id}>
                                                {p.name}
                                            </option>
                                        ))}
                                    </select>
                                </div>

                                <Button type="submit" variant="primary" disabled={processing}>
                                    <KeyRound className="size-4" />
                                    Issue
                                </Button>
                            </>
                        )}
                    </Form>
                </Card>
            )}

            <Card title={`All tokens (${tokens.length})`}>
                {tokens.length === 0 ? (
                    <p className="px-5 pb-5 text-[13px] text-zinc-500">No tokens issued yet.</p>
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
                                            <Badge tone="blue">{token.bound_agent_slug}</Badge>
                                        )}
                                        {token.bound_project && (
                                            <Badge tone="amber">
                                                {token.bound_project.project_key}
                                            </Badge>
                                        )}
                                    </div>
                                    <div className="mt-0.5 text-xs text-zinc-500">
                                        {token.machine && (
                                            <>
                                                <Link
                                                    href={`/machines/${token.machine.id}`}
                                                    className="hover:underline"
                                                >
                                                    {token.machine.name}
                                                </Link>{' '}
                                                ·{' '}
                                            </>
                                        )}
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
        </AppLayout>
    );
}
