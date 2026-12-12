import { Form, Head, Link } from '@inertiajs/react';
import { BrandMark } from '../../layouts/AppLayout';
import { Button, FieldError, Input, cardClass } from '../../components/ui';
import type { SsoProviderOption } from '../../types';

interface Props {
    sso_providers: SsoProviderOption[];
}

export default function Register({ sso_providers }: Props) {
    return (
        <div className="flex min-h-dvh flex-col items-center justify-center bg-canvas px-4 py-12">
            <Head title="Create account" />
            <div className="w-full max-w-[400px]">
                <div className="mb-6 flex flex-col items-center gap-3 text-center">
                    <BrandMark />
                    <div>
                        <h1 className="text-xl font-semibold tracking-[-0.02em] text-zinc-950">
                            Create your account
                        </h1>
                        <p className="mt-1 text-[13px] text-zinc-500">
                            One unified MCP gateway for all your machines and agents.
                        </p>
                    </div>
                </div>

                <div className={`${cardClass} p-6`}>
                    {sso_providers.length > 0 && (
                        <>
                            <div className="flex flex-col gap-2">
                                {sso_providers.map((provider) => (
                                    <Link
                                        key={provider.id}
                                        href={`/auth/${provider.id}/redirect`}
                                        className="inline-flex h-10 w-full items-center justify-center rounded-xl bg-white px-4 text-sm font-medium text-zinc-950 shadow-[0_0_0_1px_rgb(0_0_0/0.1),0_1px_2px_rgb(0_0_0/0.04)] transition-colors hover:bg-zinc-50"
                                    >
                                        Continue with {provider.label}
                                    </Link>
                                ))}
                            </div>
                            <div className="my-5 flex items-center gap-3 text-xs text-zinc-400">
                                <span className="h-px flex-1 bg-black/[0.08]" />
                                or
                                <span className="h-px flex-1 bg-black/[0.08]" />
                            </div>
                        </>
                    )}

                    <Form action="/register" method="post" className="flex flex-col gap-4">
                        {({ errors, processing }) => (
                            <>
                                <div>
                                    <label
                                        htmlFor="name"
                                        className="mb-1.5 block text-[13px] font-medium text-zinc-800"
                                    >
                                        Name
                                    </label>
                                    <Input
                                        id="name"
                                        name="name"
                                        type="text"
                                        autoComplete="name"
                                        required
                                    />
                                    <FieldError message={errors.name} />
                                </div>

                                <div>
                                    <label
                                        htmlFor="email"
                                        className="mb-1.5 block text-[13px] font-medium text-zinc-800"
                                    >
                                        Email
                                    </label>
                                    <Input
                                        id="email"
                                        name="email"
                                        type="email"
                                        autoComplete="username"
                                        required
                                    />
                                    <FieldError message={errors.email} />
                                </div>

                                <div>
                                    <label
                                        htmlFor="password"
                                        className="mb-1.5 block text-[13px] font-medium text-zinc-800"
                                    >
                                        Password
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
                                        Confirm password
                                    </label>
                                    <Input
                                        id="password_confirmation"
                                        name="password_confirmation"
                                        type="password"
                                        autoComplete="new-password"
                                        required
                                    />
                                </div>

                                <Button
                                    type="submit"
                                    variant="primary"
                                    size="lg"
                                    className="w-full"
                                    disabled={processing}
                                >
                                    {processing ? 'Creating account…' : 'Create account'}
                                </Button>
                            </>
                        )}
                    </Form>
                </div>

                <p className="mt-5 text-center text-[13px] text-zinc-500">
                    Already have an account?{' '}
                    <Link href="/login" className="font-medium text-zinc-950 hover:underline">
                        Sign in
                    </Link>
                </p>
            </div>
        </div>
    );
}
