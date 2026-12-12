import { Form, Head, Link, router } from '@inertiajs/react';
import { KeyRound, Plus, Shield, Trash2 } from 'lucide-react';
import { useState } from 'react';
import {
    Badge,
    Button,
    Card,
    FieldError,
    Input,
    formatRelativeTime,
} from '../../components/ui';
import AppLayout from '../../layouts/AppLayout';
import type { Credential } from '../../types';

interface Props {
    credentials: Credential[];
}

export default function CredentialsIndex({ credentials }: Props) {
    const [showForm, setShowForm] = useState(credentials.length === 0);
    const [editingId, setEditingId] = useState<number | null>(null);
    const [deleteError, setDeleteError] = useState<string | null>(null);

    const deleteCredential = (cred: Credential) => {
        setDeleteError(null);
        router.delete(`/credentials/${cred.id}`, {
            preserveScroll: true,
            onError: (errors) => {
                setDeleteError(errors.credential ?? Object.values(errors)[0] ?? 'Could not delete credential.');
            },
        });
    };

    return (
        <AppLayout>
            <Head title="Credentials" />

            <header className="flex flex-wrap items-center justify-between gap-4">
                <div>
                    <h1 className="text-2xl font-semibold tracking-[-0.02em] text-zinc-950">
                        Credentials
                    </h1>
                    <p className="mt-0.5 text-[13px] text-zinc-500">
                        Encrypted API keys and OAuth tokens injected server-side — never exposed to
                        agents.
                    </p>
                </div>

                <Button variant="primary" onClick={() => setShowForm((v) => !v)}>
                    <Plus className="size-3.5" />
                    {showForm ? 'Close form' : 'Add secret'}
                </Button>
            </header>

            {deleteError && (
                <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-[13px] text-red-700">
                    {deleteError}
                </div>
            )}

            {showForm && (
                <Card
                    title="Add static secret"
                    description="Secrets are encrypted at rest with AES-256 and never rendered again after saving."
                >
                    <Form
                        action="/credentials"
                        method="post"
                        resetOnSuccess
                        onSuccess={() => setShowForm(false)}
                        className="grid gap-4 px-5 pb-5 sm:grid-cols-2"
                    >
                        {({ errors, processing }) => (
                            <>
                                <div>
                                    <label
                                        htmlFor="cred-name"
                                        className="mb-1.5 block text-[13px] font-medium text-zinc-800"
                                    >
                                        Name
                                    </label>
                                    <Input
                                        id="cred-name"
                                        name="name"
                                        placeholder="YouTrack Permanent Token"
                                        required
                                    />
                                    <FieldError message={errors.name} />
                                </div>

                                <div>
                                    <label
                                        htmlFor="cred-secret"
                                        className="mb-1.5 block text-[13px] font-medium text-zinc-800"
                                    >
                                        Secret value
                                    </label>
                                    <Input
                                        id="cred-secret"
                                        name="secret_value"
                                        type="password"
                                        placeholder="perm:..."
                                        required
                                    />
                                    <FieldError message={errors.secret_value} />
                                </div>

                                <div className="sm:col-span-2">
                                    <label
                                        htmlFor="cred-hosts"
                                        className="mb-1.5 block text-[13px] font-medium text-zinc-800"
                                    >
                                        Allowed hosts (comma-separated, required for Custom JS Tools)
                                    </label>
                                    <Input
                                        id="cred-hosts"
                                        name="allowed_hosts"
                                        placeholder="tickets.example.com, api.example.com:8443"
                                    />
                                    <p className="mt-1 text-xs text-zinc-400">
                                        Exact lowercase hostnames with optional port. No wildcards or
                                        schemes.
                                    </p>
                                    <FieldError message={errors.allowed_hosts} />
                                </div>

                                <div className="flex items-center gap-2 sm:col-span-2">
                                    <Button type="submit" variant="primary" disabled={processing}>
                                        {processing ? 'Saving…' : 'Save credential'}
                                    </Button>
                                    <Button type="button" onClick={() => setShowForm(false)}>
                                        Cancel
                                    </Button>
                                </div>
                            </>
                        )}
                    </Form>
                </Card>
            )}

            <Card title={`Vault (${credentials.length})`}>
                {credentials.length === 0 ? (
                    <div className="px-6 py-12 text-center">
                        <p className="text-[13.5px] font-medium text-zinc-900">No credentials yet</p>
                        <p className="mt-1 text-[13px] text-zinc-500">
                            Store API tokens here to attach them to upstream MCP servers or Custom
                            JS Tools.
                        </p>
                    </div>
                ) : (
                    <div className="divide-y divide-black/[0.06]">
                        {credentials.map((cred) => {
                            const isEditing = editingId === cred.id;
                            const refs = cred.referenced_by ?? [];
                            return (
                                <div key={cred.id} className="px-5 py-4">
                                    <div className="flex flex-wrap items-start justify-between gap-4">
                                        <div className="min-w-0 flex-1">
                                            <div className="flex flex-wrap items-center gap-2">
                                                <span className="flex size-7 items-center justify-center rounded-lg bg-[#f7f7f8] text-zinc-600 shadow-[0_0_0_1px_rgb(0_0_0/0.06)]">
                                                    {cred.kind === 'oauth2' ? (
                                                        <Shield className="size-3.5" />
                                                    ) : (
                                                        <KeyRound className="size-3.5" />
                                                    )}
                                                </span>
                                                <span className="font-medium text-zinc-950">
                                                    {cred.name}
                                                </span>
                                                <Badge tone={cred.kind === 'oauth2' ? 'blue' : 'neutral'}>
                                                    {cred.kind === 'oauth2' ? 'OAuth 2.1' : 'Static secret'}
                                                </Badge>
                                                {cred.oauth_status && (
                                                    <Badge
                                                        tone={
                                                            cred.oauth_status === 'connected'
                                                                ? 'green'
                                                                : cred.oauth_status === 'expired' ||
                                                                    cred.oauth_status === 'error'
                                                                  ? 'red'
                                                                  : 'amber'
                                                        }
                                                    >
                                                        {cred.oauth_status}
                                                    </Badge>
                                                )}
                                            </div>

                                            <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-zinc-500">
                                                <span>
                                                    Allowed hosts:{' '}
                                                    {cred.allowed_hosts.length > 0
                                                        ? cred.allowed_hosts.join(', ')
                                                        : 'None'}
                                                </span>
                                                {refs.length > 0 && (
                                                    <span>
                                                        Used by:{' '}
                                                        {refs.map((srv, idx) => (
                                                            <span key={srv.id}>
                                                                {idx > 0 && ', '}
                                                                <Link
                                                                    href={`/mcp-servers/${srv.id}`}
                                                                    className="font-medium text-zinc-800 hover:underline"
                                                                >
                                                                    {srv.name}
                                                                </Link>
                                                            </span>
                                                        ))}
                                                    </span>
                                                )}
                                                {cred.last_refreshed_at && (
                                                    <span>
                                                        Refreshed{' '}
                                                        {formatRelativeTime(cred.last_refreshed_at)}
                                                    </span>
                                                )}
                                            </div>
                                        </div>

                                        <div className="flex items-center gap-2">
                                            <Button
                                                size="sm"
                                                onClick={() =>
                                                    setEditingId(isEditing ? null : cred.id)
                                                }
                                            >
                                                {isEditing ? 'Cancel' : 'Edit'}
                                            </Button>
                                            <Button
                                                size="sm"
                                                variant="danger"
                                                onClick={() => deleteCredential(cred)}
                                            >
                                                <Trash2 className="size-3.5" />
                                                Delete
                                            </Button>
                                        </div>
                                    </div>

                                    {isEditing && (
                                        <Form
                                            action={`/credentials/${cred.id}`}
                                            method="patch"
                                            onSuccess={() => setEditingId(null)}
                                            className="mt-4 grid gap-3 rounded-xl bg-[#f7f7f8] p-4 sm:grid-cols-2"
                                        >
                                            {({ errors, processing }) => (
                                                <>
                                                    <div>
                                                        <label className="mb-1 block text-xs font-medium text-zinc-700">
                                                            Name
                                                        </label>
                                                        <Input
                                                            name="name"
                                                            defaultValue={cred.name}
                                                            required
                                                        />
                                                        <FieldError message={errors.name} />
                                                    </div>

                                                    {cred.kind === 'static_secret' && (
                                                        <div>
                                                            <label className="mb-1 block text-xs font-medium text-zinc-700">
                                                                Rotate secret (leave blank to keep
                                                                current)
                                                            </label>
                                                            <Input
                                                                name="secret_value"
                                                                type="password"
                                                                placeholder="••••••••••••"
                                                            />
                                                            <FieldError
                                                                message={errors.secret_value}
                                                            />
                                                        </div>
                                                    )}

                                                    <div className="sm:col-span-2">
                                                        <label className="mb-1 block text-xs font-medium text-zinc-700">
                                                            Allowed hosts
                                                        </label>
                                                        <Input
                                                            name="allowed_hosts"
                                                            defaultValue={cred.allowed_hosts.join(
                                                                ', ',
                                                            )}
                                                            placeholder="tickets.example.com"
                                                        />
                                                        <FieldError message={errors.allowed_hosts} />
                                                    </div>

                                                    <div className="flex items-center gap-2 sm:col-span-2">
                                                        <Button
                                                            type="submit"
                                                            size="sm"
                                                            variant="primary"
                                                            disabled={processing}
                                                        >
                                                            Save changes
                                                        </Button>
                                                    </div>
                                                </>
                                            )}
                                        </Form>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                )}
            </Card>
        </AppLayout>
    );
}
