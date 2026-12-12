import { Form, Head, Link, router, usePage } from '@inertiajs/react';
import { useState } from 'react';
import { Button, Card, ConfirmDialog, Field, Input, PageHeader, ToggleSwitch } from '../../components/ui';
import AppLayout from '../../layouts/AppLayout';
import type { SharedProps, SsoProviderOption, UserIdentity } from '../../types';

interface Props {
    profile: {
        name: string;
        email: string;
        has_password: boolean;
    };
    identities: UserIdentity[];
    sso_providers: SsoProviderOption[];
}

export default function ProfileSettings({ profile, identities, sso_providers }: Props) {
    const [unlinkingIdentity, setUnlinkingIdentity] = useState<UserIdentity | null>(null);
    const agentManagementEnabled = usePage<SharedProps>().props.auth.user?.agent_management_enabled ?? false;

    const setAgentManagement = (enabled: boolean) => {
        if (enabled) {
            router.post('/settings/agent-management', {}, { preserveScroll: true });
        } else {
            router.delete('/settings/agent-management', { preserveScroll: true });
        }
    };

    return (
        <AppLayout>
            <Head title="Account settings" />

            <PageHeader
                title="Account settings"
                subtitle="Manage your profile, password, and linked web SSO identities."
            />

            <Card title="Profile">
                <Form action="/settings/profile" method="patch" className="flex max-w-md flex-col gap-4 px-5 pb-5">
                    {({ errors, processing }) => (
                        <>
                            <Field label="Name" error={errors.name} required>
                                <Input name="name" defaultValue={profile.name} required />
                            </Field>

                            <Field label="Email" hint="Email addresses are managed by your identity provider.">
                                <Input type="email" value={profile.email} readOnly disabled />
                            </Field>

                            <div>
                                <Button type="submit" variant="primary" disabled={processing}>
                                    {processing ? 'Saving…' : 'Save profile'}
                                </Button>
                            </div>
                        </>
                    )}
                </Form>
            </Card>

            <Card
                title={profile.has_password ? 'Change password' : 'Set a password'}
                description="Updating your password signs out other browser sessions."
            >
                <Form
                    action="/settings/password"
                    method="put"
                    resetOnSuccess
                    className="flex max-w-md flex-col gap-4 px-5 pb-5"
                >
                    {({ errors, processing }) => (
                        <>
                            {profile.has_password && (
                                <Field label="Current password" error={errors.current_password} required>
                                    <Input
                                        name="current_password"
                                        type="password"
                                        autoComplete="current-password"
                                        required
                                    />
                                </Field>
                            )}

                            <Field label="New password" error={errors.password} required>
                                <Input name="password" type="password" autoComplete="new-password" required />
                            </Field>

                            <Field label="Confirm new password" required>
                                <Input
                                    name="password_confirmation"
                                    type="password"
                                    autoComplete="new-password"
                                    required
                                />
                            </Field>

                            <div>
                                <Button type="submit" variant="primary" disabled={processing}>
                                    {processing ? 'Updating…' : 'Update password'}
                                </Button>
                            </div>
                        </>
                    )}
                </Form>
            </Card>

            <Card
                title="Agent management"
                description="Lets agents change this mcp-manager setup through the gateway, with tools named mcp_manager__…"
            >
                <div className="flex items-start justify-between gap-4 px-5 pb-5">
                    <div className="min-w-0 text-[13px] text-zinc-500">
                        <p>
                            When on, every agent connected with one of your machine tokens can view your setup, switch
                            servers and tools on or off, add or remove them on machines and projects, create new MCP
                            servers, and store or replace credentials.
                        </p>
                        <p className="mt-2">
                            Agents can never read a stored secret, delete anything, or change the URL or command of an
                            existing server. Local servers they create can only be added to the machine they run on.
                            Leave this off unless you trust every agent that holds one of your tokens.
                        </p>
                    </div>
                    <ToggleSwitch
                        checked={agentManagementEnabled}
                        onChange={setAgentManagement}
                        label="Let agents manage mcp-manager"
                    />
                </div>
            </Card>

            <Card
                title="Linked SSO accounts"
                description="Sign in to the web platform with external identity providers."
            >
                <div className="flex flex-col gap-4 px-5 pb-5">
                    {identities.length === 0 ? (
                        <p className="text-[13px] text-zinc-500">No SSO accounts linked yet.</p>
                    ) : (
                        <div className="divide-y divide-black/[0.06] rounded-xl border border-black/[0.06]">
                            {identities.map((identity) => (
                                <div key={identity.id} className="flex items-center justify-between gap-4 px-4 py-3">
                                    <div>
                                        <div className="font-medium text-zinc-950">{identity.provider}</div>
                                        <div className="text-xs text-zinc-500">
                                            {identity.provider_email ?? identity.provider_subject}
                                        </div>
                                    </div>
                                    <Button
                                        size="sm"
                                        variant="ghost-danger"
                                        onClick={() => setUnlinkingIdentity(identity)}
                                    >
                                        Unlink
                                    </Button>
                                </div>
                            ))}
                        </div>
                    )}

                    {sso_providers.length > 0 && (
                        <div className="flex flex-wrap gap-2">
                            {sso_providers.map((provider) => (
                                <Link
                                    key={provider.id}
                                    href={`/settings/identities/${provider.id}/redirect`}
                                    className="inline-flex h-9 items-center rounded-[10px] bg-white px-3.5 text-sm font-medium text-zinc-950 shadow-[0_0_0_1px_rgb(0_0_0/0.1)] hover:bg-zinc-50"
                                >
                                    Link {provider.label}
                                </Link>
                            ))}
                        </div>
                    )}
                </div>
            </Card>

            <ConfirmDialog
                open={unlinkingIdentity !== null}
                title={`Unlink ${unlinkingIdentity?.provider ?? 'SSO'}?`}
                description="You will no longer be able to sign in with this identity provider unless you re-link it later."
                confirmLabel="Unlink account"
                onConfirm={() => {
                    if (!unlinkingIdentity) return;
                    router.delete(`/settings/identities/${unlinkingIdentity.id}`, {
                        preserveScroll: true,
                        onFinish: () => setUnlinkingIdentity(null),
                    });
                }}
                onCancel={() => setUnlinkingIdentity(null)}
            />
        </AppLayout>
    );
}
