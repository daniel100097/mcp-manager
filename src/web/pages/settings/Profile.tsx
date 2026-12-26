import { useMutation, useQuery } from "@tanstack/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import { X } from "lucide-react";
import { type FormEvent, useState } from "react";
import { useSearchParams } from "react-router";
import { ConfirmDialog } from "@/components/app/confirm-dialog";
import { Field } from "@/components/app/field";
import { PageHeader } from "@/components/app/page-header";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { useActionHandlers } from "@/lib/actions";
import { fieldErrors, useTRPC } from "@/lib/trpc";
import type { AppRouter } from "../../../server/router";

type Settings = inferRouterOutputs<AppRouter>["settings"]["profile"];
type Identity = Settings["identities"][number];

/** What a single sign-on redirect came back with, e.g. that an account was linked. */
function StatusNotice() {
    const [searchParams, setSearchParams] = useSearchParams();
    const status = searchParams.get("status");
    if (!status) return null;

    const dismiss = () => {
        const next = new URLSearchParams(searchParams);
        next.delete("status");
        setSearchParams(next, { replace: true });
    };

    return (
        <div role="status" className="flex items-center justify-between gap-3 rounded-lg border bg-card px-4 py-2.5 text-sm">
            <span className="min-w-0 break-words">{status}</span>
            <Button variant="ghost" size="icon-xs" aria-label="Dismiss notification" onClick={dismiss}>
                <X />
            </Button>
        </div>
    );
}

function ProfileCard({ profile }: { profile: Settings["profile"] }) {
    const trpc = useTRPC();
    const [name, setName] = useState(profile.name);
    const update = useMutation(trpc.settings.updateProfile.mutationOptions(useActionHandlers()));
    const errors = fieldErrors(update.error);

    const submit = (event: FormEvent) => {
        event.preventDefault();
        update.mutate({ name });
    };

    return (
        <Card>
            <CardHeader>
                <CardTitle className="text-sm">Profile</CardTitle>
            </CardHeader>
            <CardContent>
                <form onSubmit={submit} className="flex max-w-md flex-col gap-4">
                    <Field label="Name" error={errors.name} required>
                        {(id) => <Input id={id} value={name} onChange={(event) => setName(event.target.value)} required />}
                    </Field>
                    <Field label="Email" hint="Email addresses are managed by your identity provider.">
                        {(id) => <Input id={id} type="email" value={profile.email} readOnly disabled />}
                    </Field>
                    <div>
                        <Button type="submit" disabled={update.isPending}>
                            {update.isPending ? "Saving…" : "Save profile"}
                        </Button>
                    </div>
                </form>
            </CardContent>
        </Card>
    );
}

function PasswordCard({ hasPassword }: { hasPassword: boolean }) {
    const trpc = useTRPC();
    const [currentPassword, setCurrentPassword] = useState("");
    const [password, setPassword] = useState("");
    const [passwordConfirmation, setPasswordConfirmation] = useState("");

    const clear = () => {
        setCurrentPassword("");
        setPassword("");
        setPasswordConfirmation("");
    };
    const update = useMutation(trpc.settings.updatePassword.mutationOptions(useActionHandlers({ onSuccess: clear })));
    const errors = fieldErrors(update.error);

    const submit = (event: FormEvent) => {
        event.preventDefault();
        update.mutate({ currentPassword: hasPassword ? currentPassword : null, password, passwordConfirmation });
    };

    return (
        <Card>
            <CardHeader>
                <CardTitle className="text-sm">{hasPassword ? "Change password" : "Set a password"}</CardTitle>
                <CardDescription>Updating your password signs out other browser sessions.</CardDescription>
            </CardHeader>
            <CardContent>
                <form onSubmit={submit} className="flex max-w-md flex-col gap-4">
                    {hasPassword && (
                        <Field label="Current password" error={errors.currentPassword} required>
                            {(id) => (
                                <Input
                                    id={id}
                                    type="password"
                                    autoComplete="current-password"
                                    value={currentPassword}
                                    onChange={(event) => setCurrentPassword(event.target.value)}
                                    required
                                />
                            )}
                        </Field>
                    )}
                    <Field label="New password" error={errors.password} required>
                        {(id) => (
                            <Input
                                id={id}
                                type="password"
                                autoComplete="new-password"
                                value={password}
                                onChange={(event) => setPassword(event.target.value)}
                                required
                            />
                        )}
                    </Field>
                    <Field label="Confirm new password" error={errors.passwordConfirmation} required>
                        {(id) => (
                            <Input
                                id={id}
                                type="password"
                                autoComplete="new-password"
                                value={passwordConfirmation}
                                onChange={(event) => setPasswordConfirmation(event.target.value)}
                                required
                            />
                        )}
                    </Field>
                    <div>
                        <Button type="submit" disabled={update.isPending}>
                            {update.isPending ? "Updating…" : "Update password"}
                        </Button>
                    </div>
                </form>
            </CardContent>
        </Card>
    );
}

function AgentManagementCard({ enabled }: { enabled: boolean }) {
    const trpc = useTRPC();
    const setAgentManagement = useMutation(trpc.settings.setAgentManagement.mutationOptions(useActionHandlers()));

    return (
        <Card>
            <CardHeader>
                <CardTitle className="text-sm">Agent management</CardTitle>
                <CardDescription>
                    Lets agents change this mcp-manager setup through the gateway, with tools named mcp_manager__…
                </CardDescription>
                <CardAction>
                    <Switch
                        aria-label="Let agents manage mcp-manager"
                        checked={enabled}
                        disabled={setAgentManagement.isPending}
                        onCheckedChange={(next) => setAgentManagement.mutate({ enabled: next })}
                    />
                </CardAction>
            </CardHeader>
            <CardContent className="flex flex-col gap-2 text-sm text-muted-foreground">
                <p>
                    When on, every agent connected with one of your machine tokens can view your setup, switch servers and tools on or off,
                    add or remove them on machines and projects, create new MCP servers, and store or replace credentials. They can also add
                    a server again after temporary access to it has ended.
                </p>
                <p>
                    Agents can never read a stored secret, delete anything, or change the URL or command of an existing server. Local
                    servers they create can only be added to the machine they run on. Leave this off unless you trust every agent that holds
                    one of your tokens.
                </p>
            </CardContent>
        </Card>
    );
}

function IdentitiesCard({ identities, ssoProviders }: { identities: Identity[]; ssoProviders: { id: string; label: string }[] }) {
    const trpc = useTRPC();
    const [unlinking, setUnlinking] = useState<Identity | null>(null);
    const unlink = useMutation(
        trpc.settings.unlinkIdentity.mutationOptions({ ...useActionHandlers(), onSettled: () => setUnlinking(null) }),
    );

    return (
        <Card>
            <CardHeader>
                <CardTitle className="text-sm">Linked SSO accounts</CardTitle>
                <CardDescription>Sign in to the web platform with external identity providers.</CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
                {identities.length === 0 ? (
                    <p className="text-sm text-muted-foreground">No SSO accounts linked yet.</p>
                ) : (
                    <div className="divide-y rounded-xl border">
                        {identities.map((identity) => (
                            <div key={identity.id} className="flex items-center justify-between gap-4 px-4 py-3">
                                <div className="min-w-0">
                                    <div className="text-sm font-medium">{identity.provider}</div>
                                    <div className="truncate text-xs text-muted-foreground">
                                        {identity.providerEmail ?? identity.providerSubject}
                                    </div>
                                </div>
                                <Button
                                    size="sm"
                                    variant="ghost"
                                    className="text-destructive hover:text-destructive"
                                    onClick={() => setUnlinking(identity)}
                                >
                                    Unlink
                                </Button>
                            </div>
                        ))}
                    </div>
                )}

                {ssoProviders.length > 0 && (
                    <div className="flex flex-wrap gap-2">
                        {ssoProviders.map((provider) => (
                            <Button key={provider.id} variant="outline" asChild>
                                {/* A full page load: the server starts the provider's sign-in from here. */}
                                <a href={`/auth/${provider.id}/redirect?link=1`}>{`Link ${provider.label}`}</a>
                            </Button>
                        ))}
                    </div>
                )}
            </CardContent>

            <ConfirmDialog
                open={unlinking !== null}
                title={`Unlink ${unlinking?.provider ?? "SSO"}?`}
                description="You will no longer be able to sign in with this identity provider unless you re-link it later."
                confirmLabel="Unlink account"
                pending={unlink.isPending}
                onConfirm={() => unlinking && unlink.mutate({ id: unlinking.id })}
                onCancel={() => setUnlinking(null)}
            />
        </Card>
    );
}

export function SettingsProfile() {
    const trpc = useTRPC();
    const settings = useQuery(trpc.settings.profile.queryOptions());
    const session = useQuery(trpc.auth.session.queryOptions());

    return (
        <>
            <PageHeader title="Account settings" subtitle="Manage your profile, password, and linked web SSO identities." />
            <StatusNotice />

            {settings.data ? (
                <>
                    <ProfileCard profile={settings.data.profile} />
                    <PasswordCard hasPassword={settings.data.profile.hasPassword} />
                    <AgentManagementCard enabled={session.data?.user?.agentManagementEnabled ?? false} />
                    <IdentitiesCard identities={settings.data.identities} ssoProviders={session.data?.ssoProviders ?? []} />
                </>
            ) : (
                settings.isPending && <Skeleton className="h-96 rounded-xl" />
            )}
        </>
    );
}
