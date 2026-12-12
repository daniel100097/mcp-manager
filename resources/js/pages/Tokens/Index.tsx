import { Form, Head, Link, router } from '@inertiajs/react';
import { KeyRound } from 'lucide-react';
import { useState } from 'react';
import { formatAgent, KNOWN_AGENTS } from '../../components/ConnectSnippets';
import { CreatedTokenBanner } from '../../components/CreatedTokenBanner';
import {
    Badge,
    Button,
    Card,
    ConfirmDialog,
    Field,
    Input,
    PageHeader,
    Select,
    formatRelativeTime,
} from '../../components/ui';
import AppLayout from '../../layouts/AppLayout';
import type { Machine, MachineToken, Project } from '../../types';

interface Props {
    tokens: MachineToken[];
    machines: Machine[];
    projects: Project[];
    mcp_url: string;
}

export default function TokensIndex({ tokens, machines, projects, mcp_url }: Props) {
    const [selectedMachineId, setSelectedMachineId] = useState<string>(machines[0] ? String(machines[0].id) : '');
    const [revokingToken, setRevokingToken] = useState<MachineToken | null>(null);

    return (
        <AppLayout>
            <Head title="Tokens" />

            <PageHeader
                title="Machine tokens"
                subtitle="Manage bearer tokens across all your machines. Revoke or rotate anytime without touching upstream provider credentials."
            />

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
                                <Field label="Machine">
                                    <Select
                                        value={selectedMachineId}
                                        onChange={(e) => setSelectedMachineId(e.target.value)}
                                    >
                                        {machines.map((m) => (
                                            <option key={m.id} value={m.id}>
                                                {m.name}
                                            </option>
                                        ))}
                                    </Select>
                                </Field>

                                <Field label="Label" error={errors.name} required>
                                    <Input name="name" placeholder="Codex CLI" required />
                                </Field>

                                <Field label="Lock agent" error={errors.bound_agent_slug}>
                                    <Select name="bound_agent_slug" defaultValue="">
                                        <option value="">Any agent</option>
                                        {KNOWN_AGENTS.filter((a) => a.slug !== 'generic').map((a) => (
                                            <option key={a.slug} value={a.slug}>
                                                {a.label}
                                            </option>
                                        ))}
                                    </Select>
                                </Field>

                                <Field label="Lock project" error={errors.bound_project_id}>
                                    <Select name="bound_project_id" defaultValue="">
                                        <option value="">Any project</option>
                                        {projects.map((p) => (
                                            <option key={p.id} value={p.id}>
                                                {p.name}
                                            </option>
                                        ))}
                                    </Select>
                                </Field>

                                <Button type="submit" variant="primary" disabled={processing}>
                                    <KeyRound className="size-4" />
                                    {processing ? 'Issuing…' : 'Issue'}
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
                                                <Badge tone="neutral">{formatAgent(token.bound_agent_slug)}</Badge>
                                            )}
                                            {token.bound_project && (
                                                <Badge tone="neutral">{token.bound_project.project_key}</Badge>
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

            <ConfirmDialog
                open={revokingToken !== null}
                title={`Revoke "${revokingToken?.name ?? 'token'}"?`}
                description="Any agent configured with this token will immediately lose access to the MCP gateway."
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
        </AppLayout>
    );
}
