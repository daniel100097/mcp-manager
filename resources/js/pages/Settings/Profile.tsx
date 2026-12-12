import { Form, Head, Link, router } from '@inertiajs/react';
import AppLayout from '../../layouts/AppLayout';
import { Badge, Button, Card, FieldError, Input } from '../../components/ui';
import type { SsoProviderOption, UserIdentity } from '../../types';

interface Props {
    profile: {
        name: string;
        email: string;
        email_verified_at: string | null;
        has_password: boolean;
    };
    identities: UserIdentity[];
    sso_providers: SsoProviderOption[];
}

export default function ProfileSettings({ profile, identities, sso_providers }: Props) {
    return (
        <AppLayout>
            <Head title="Account settings" />

            <header>
                <h1 className="text-2xl font-semibold tracking-[-0.02em] text-zinc-950">
                    Account settings
                </h1>
                <p className="mt-0.5 text-[13px] text-zinc-500">
                    Manage your profile, password, and linked web SSO identities.
                </p>
            </header>

            <Card title="Profile">
                <Form
                    action="/settings/profile"
                    method="patch"
                    className="flex max-w-md flex-col gap-4 px-5 pb-5"
                >
                    {({ errors, processing }) => (
                        <>
                            <div>
                                <label
                                    htmlFor="name"
                                    className="mb-1.5 block text-[13px] font-medium text-zinc-800"
                                >
                                    Name
                                </label>
                                <Input id="name" name="name" defaultValue={profile.name} required />
                                <FieldError message={errors.name} />
                            </div>

                            <div>
                                <div className="mb-1.5 flex items-center gap-2">
                                    <label
                                        htmlFor="email"
                                        className="text-[13px] font-medium text-zinc-800"
                                    >
                                        Email
                                    </label>
                                    {profile.email_verified_at ? (
                                        <Badge tone="green">Verified</Badge>
                                    ) : (
                                        <Badge tone="amber">Unverified</Badge>
                                    )}
                                </div>
                                <Input
                                    id="email"
                                    name="email"
                                    type="email"
                                    defaultValue={profile.email}
                                    required
                                />
                                <FieldError message={errors.email} />
                            </div>

                            {profile.has_password && (
                                <div>
                                    <label
                                        htmlFor="profile-current-password"
                                        className="mb-1.5 block text-[13px] font-medium text-zinc-800"
                                    >
                                        Current password (required only when changing email)
                                    </label>
                                    <Input
                                        id="profile-current-password"
                                        name="current_password"
                                        type="password"
                                        autoComplete="current-password"
                                    />
                                    <FieldError message={errors.current_password} />
                                </div>
                            )}

                            <div>
                                <Button type="submit" variant="primary" disabled={processing}>
                                    Save profile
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
                                <div>
                                    <label
                                        htmlFor="current_password"
                                        className="mb-1.5 block text-[13px] font-medium text-zinc-800"
                                    >
                                        Current password
                                    </label>
                                    <Input
                                        id="current_password"
                                        name="current_password"
                                        type="password"
                                        autoComplete="current-password"
                                        required
                                    />
                                    <FieldError message={errors.current_password} />
                                </div>
                            )}

                            <div>
                                <label
                                    htmlFor="password"
                                    className="mb-1.5 block text-[13px] font-medium text-zinc-800"
                                >
                                    New password
                                </label>
                                <Input
                                    id="password"
                                    name="password"
                                    type="password"
                                    autoComplete="new-password"
                                    required
                                />
                                <FieldError message={errors.password} />
                            </div>

                            <div>
                                <label
                                    htmlFor="password_confirmation"
                                    className="mb-1.5 block text-[13px] font-medium text-zinc-800"
                                >
                                    Confirm new password
                                </label>
                                <Input
                                    id="password_confirmation"
                                    name="password_confirmation"
                                    type="password"
                                    autoComplete="new-password"
                                    required
                                />
                            </div>

                            <div>
                                <Button type="submit" variant="primary" disabled={processing}>
                                    Update password
                                </Button>
                            </div>
                        </>
                    )}
                </Form>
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
                                <div
                                    key={identity.id}
                                    className="flex items-center justify-between gap-4 px-4 py-3"
                                >
                                    <div>
                                        <div className="font-medium text-zinc-950">
                                            {identity.provider}
                                        </div>
                                        <div className="text-xs text-zinc-500">
                                            {identity.provider_email ?? identity.provider_subject}
                                        </div>
                                    </div>
                                    <Button
                                        size="sm"
                                        variant="danger"
                                        onClick={() =>
                                            router.delete(`/settings/identities/${identity.id}`, {
                                                preserveScroll: true,
                                            })
                                        }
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
        </AppLayout>
    );
}
