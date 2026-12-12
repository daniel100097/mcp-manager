import { Form, Head, Link, router } from '@inertiajs/react';
import { KeyRound } from 'lucide-react';
import { useState } from 'react';
import { KNOWN_AGENTS } from '../../components/ConnectSnippets';
import { CreatedTokenBanner } from '../../components/CreatedTokenBanner';
import { MachineTokenRow, useMachineTokenSecrets } from '../../components/MachineTokenRow';
import { Button, Card, ConfirmDialog, Field, Input, PageHeader, Select } from '../../components/ui';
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
    const secrets = useMachineTokenSecrets(tokens);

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
                        {tokens.map((token) => (
                            <MachineTokenRow
                                key={token.id}
                                token={token}
                                secret={secrets[token.id]}
                                showMachine
                                onRevoke={() => setRevokingToken(token)}
                            />
                        ))}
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
