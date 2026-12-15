import { useMutation, useQuery } from "@tanstack/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import { KeyRound, Plus, Shield, Trash2 } from "lucide-react";
import { type FormEvent, useState } from "react";
import { Link } from "react-router";
import { ConfirmDialog } from "@/components/app/confirm-dialog";
import { Field } from "@/components/app/field";
import { PageHeader } from "@/components/app/page-header";
import { SectionCard } from "@/components/app/section-card";
import { Notice, type Tone, ToneBadge } from "@/components/app/tone";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useActionHandlers } from "@/lib/actions";
import { formatRelativeTime } from "@/lib/format";
import { fieldErrors, useTRPC } from "@/lib/trpc";
import type { AppRouter } from "../../../server/router";

type Credential = inferRouterOutputs<AppRouter>["credentials"]["list"]["credentials"][number];

function oauthStatusTone(status: string): Tone {
    if (status === "connected") return "green";
    if (status === "expired" || status === "error") return "red";
    return "amber";
}

function AddSecretForm({ onClose }: { onClose: () => void }) {
    const trpc = useTRPC();
    const [name, setName] = useState("");
    const [secretValue, setSecretValue] = useState("");
    const [allowedHosts, setAllowedHosts] = useState("");

    const create = useMutation(trpc.credentials.create.mutationOptions({ ...useActionHandlers({ onSuccess: onClose }) }));
    const errors = fieldErrors(create.error);

    const submit = (event: FormEvent) => {
        event.preventDefault();
        create.mutate({ name, secretValue, allowedHosts });
    };

    return (
        <SectionCard
            title="Add static secret"
            description="Secrets are encrypted at rest with AES-256 and never rendered again after saving."
        >
            <form onSubmit={submit} className="grid gap-4 px-5 sm:grid-cols-2">
                <Field label="Name" error={errors.name} required>
                    {(id) => (
                        <Input
                            id={id}
                            value={name}
                            onChange={(event) => setName(event.target.value)}
                            placeholder="YouTrack Permanent Token"
                            required
                        />
                    )}
                </Field>

                <Field label="Secret value" error={errors.secretValue} required>
                    {(id) => (
                        <Input
                            id={id}
                            type="password"
                            autoComplete="off"
                            value={secretValue}
                            onChange={(event) => setSecretValue(event.target.value)}
                            placeholder="perm:..."
                            required
                        />
                    )}
                </Field>

                <Field
                    label="Allowed hosts (comma-separated, required for Custom JS Tools)"
                    hint="Exact lowercase hostnames with optional port. No wildcards or schemes."
                    error={errors.allowedHosts}
                    className="sm:col-span-2"
                >
                    {(id) => (
                        <Input
                            id={id}
                            value={allowedHosts}
                            onChange={(event) => setAllowedHosts(event.target.value)}
                            placeholder="tickets.example.com, api.example.com:8443"
                        />
                    )}
                </Field>

                <div className="flex items-center gap-2 sm:col-span-2">
                    <Button type="submit" disabled={create.isPending}>
                        {create.isPending ? "Saving…" : "Save credential"}
                    </Button>
                    <Button type="button" variant="outline" onClick={onClose}>
                        Cancel
                    </Button>
                </div>
            </form>
        </SectionCard>
    );
}

function EditCredentialForm({ credential, onSaved }: { credential: Credential; onSaved: () => void }) {
    const trpc = useTRPC();
    const [name, setName] = useState(credential.name);
    const [secretValue, setSecretValue] = useState("");
    const [allowedHosts, setAllowedHosts] = useState(credential.allowedHosts.join(", "));
    const isStatic = credential.kind === "static_secret";

    const update = useMutation(trpc.credentials.update.mutationOptions({ ...useActionHandlers({ onSuccess: onSaved }) }));
    const errors = fieldErrors(update.error);

    const submit = (event: FormEvent) => {
        event.preventDefault();
        update.mutate({ id: credential.id, name, allowedHosts, ...(isStatic ? { secretValue } : {}) });
    };

    return (
        <form onSubmit={submit} className="mt-4 grid gap-3 rounded-lg border bg-muted/50 p-4 sm:grid-cols-2">
            <Field label="Name" error={errors.name} required>
                {(id) => (
                    <Input id={id} value={name} onChange={(event) => setName(event.target.value)} className="bg-background" required />
                )}
            </Field>

            {isStatic && (
                <Field label="Rotate secret (leave blank to keep current)" error={errors.secretValue}>
                    {(id) => (
                        <Input
                            id={id}
                            type="password"
                            autoComplete="off"
                            value={secretValue}
                            onChange={(event) => setSecretValue(event.target.value)}
                            placeholder="••••••••••••"
                            className="bg-background"
                        />
                    )}
                </Field>
            )}

            <Field label="Allowed hosts" error={errors.allowedHosts} className="sm:col-span-2">
                {(id) => (
                    <Input
                        id={id}
                        value={allowedHosts}
                        onChange={(event) => setAllowedHosts(event.target.value)}
                        placeholder="tickets.example.com"
                        className="bg-background"
                    />
                )}
            </Field>

            <div className="sm:col-span-2">
                <Button type="submit" size="sm" disabled={update.isPending}>
                    {update.isPending ? "Saving…" : "Save changes"}
                </Button>
            </div>
        </form>
    );
}

function CredentialRow({
    credential,
    isEditing,
    onToggleEdit,
    onDelete,
}: {
    credential: Credential;
    isEditing: boolean;
    onToggleEdit: () => void;
    onDelete: () => void;
}) {
    const Icon = credential.kind === "oauth2" ? Shield : KeyRound;

    return (
        <li className="px-5 py-4">
            <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                        <span className="flex size-7 shrink-0 items-center justify-center rounded-lg border bg-muted/50 text-muted-foreground">
                            <Icon className="size-3.5" />
                        </span>
                        <span className="font-medium">{credential.name}</span>
                        <ToneBadge>{credential.kind === "oauth2" ? "OAuth 2.1" : "Static secret"}</ToneBadge>
                        {credential.oauthStatus && (
                            <ToneBadge tone={oauthStatusTone(credential.oauthStatus)}>{credential.oauthStatus}</ToneBadge>
                        )}
                    </div>

                    <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                        <span className="break-all">
                            Allowed hosts: {credential.allowedHosts.length > 0 ? credential.allowedHosts.join(", ") : "None"}
                        </span>
                        {credential.referencedBy.length > 0 && (
                            <span>
                                Used by:{" "}
                                {credential.referencedBy.map((reference, index) => (
                                    <span key={`${reference.kind}-${reference.id}`}>
                                        {index > 0 && ", "}
                                        <Link
                                            to={
                                                reference.kind === "custom_tool"
                                                    ? `/custom-tools/${reference.id}`
                                                    : `/mcp-servers/${reference.id}`
                                            }
                                            className="font-medium text-foreground hover:underline"
                                        >
                                            {reference.name}
                                        </Link>
                                    </span>
                                ))}
                            </span>
                        )}
                        {credential.lastRefreshedAt && <span>Refreshed {formatRelativeTime(credential.lastRefreshedAt)}</span>}
                    </div>
                </div>

                <div className="flex items-center gap-2">
                    <Button variant="outline" size="sm" aria-expanded={isEditing} onClick={onToggleEdit}>
                        {isEditing ? "Cancel" : "Edit"}
                    </Button>
                    <Button
                        variant="ghost"
                        size="sm"
                        className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                        onClick={onDelete}
                    >
                        <Trash2 className="size-3.5" />
                        Delete
                    </Button>
                </div>
            </div>

            {isEditing && <EditCredentialForm credential={credential} onSaved={onToggleEdit} />}
        </li>
    );
}

function Vault({ credentials }: { credentials: Credential[] }) {
    const trpc = useTRPC();
    const [showForm, setShowForm] = useState(credentials.length === 0);
    const [editingId, setEditingId] = useState<number | null>(null);
    const [deleting, setDeleting] = useState<Credential | null>(null);

    const remove = useMutation(trpc.credentials.delete.mutationOptions({ ...useActionHandlers(), onSettled: () => setDeleting(null) }));
    // Deleting is refused while a server or custom tool still uses the credential.
    const deleteError = Object.values(fieldErrors(remove.error))[0];

    return (
        <>
            <PageHeader
                title="Credentials"
                subtitle="Encrypted API keys and OAuth tokens injected server-side—never exposed to agents."
                actions={
                    <Button aria-expanded={showForm} onClick={() => setShowForm((shown) => !shown)}>
                        <Plus className="size-3.5" />
                        {showForm ? "Close form" : "Add secret"}
                    </Button>
                }
            />

            {deleteError && <Notice tone="red">{deleteError}</Notice>}

            {showForm && <AddSecretForm onClose={() => setShowForm(false)} />}

            <SectionCard title={`Vault (${credentials.length})`} className={credentials.length > 0 ? "pb-0" : undefined}>
                {credentials.length === 0 ? (
                    <div className="px-6 py-8 text-center">
                        <p className="text-sm font-medium">No credentials yet</p>
                        <p className="mt-1 text-sm text-muted-foreground">
                            Store API tokens here to attach them to upstream MCP servers or Custom JS Tools.
                        </p>
                    </div>
                ) : (
                    <ul className="divide-y border-t">
                        {credentials.map((credential) => (
                            <CredentialRow
                                key={credential.id}
                                credential={credential}
                                isEditing={editingId === credential.id}
                                onToggleEdit={() => setEditingId(editingId === credential.id ? null : credential.id)}
                                onDelete={() => setDeleting(credential)}
                            />
                        ))}
                    </ul>
                )}
            </SectionCard>

            <ConfirmDialog
                open={deleting !== null}
                title={`Delete "${deleting?.name ?? "credential"}"?`}
                description="This permanently erases the encrypted secret from the vault. Deletion will be refused if any MCP server or custom tool still references it."
                confirmLabel="Delete credential"
                pending={remove.isPending}
                onConfirm={() => {
                    if (deleting) remove.mutate({ id: deleting.id });
                }}
                onCancel={() => setDeleting(null)}
            />
        </>
    );
}

export function CredentialsIndex() {
    const trpc = useTRPC();
    const list = useQuery(trpc.credentials.list.queryOptions());

    // The form starts open when there is nothing stored yet, so the page waits to know.
    if (!list.data) return <Skeleton className="h-64 rounded-xl" />;
    return <Vault credentials={list.data.credentials} />;
}
