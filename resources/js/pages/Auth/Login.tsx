import { Form, Head, Link } from '@inertiajs/react';
import { BrandMark } from '../../layouts/AppLayout';
import { Button, FieldError, Input, cardClass } from '../../components/ui';
import type { SsoProviderOption } from '../../types';

interface Props {
    allow_registration: boolean;
    sso_providers: SsoProviderOption[];
    status?: string | null;
}

export default function Login({ allow_registration, sso_providers, status }: Props) {
    return (
        <div className="flex min-h-dvh flex-col items-center justify-center bg-canvas px-4 py-12">
            <Head title="Sign in" />
            <div className="w-full max-w-[400px]">
                <div className="mb-6 flex flex-col items-center gap-3 text-center">
                    <BrandMark />
                    <div>
                        <h1 className="text-xl font-semibold tracking-[-0.02em] text-zinc-950">
                            Sign in to mcp-manager
                        </h1>
                        <p className="mt-1 text-[13px] text-zinc-500">
                            Manage machines, MCP providers, and custom tools.
                        </p>
                    </div>
                </div>

                {status && (
                    <div className="mb-4 rounded-xl bg-white px-4 py-2.5 text-[13px] text-zinc-800 shadow-[0_0_0_1px_rgb(0_0_0/0.08)]">
                        {status}
                    </div>
                )}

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

                    <Form action="/login" method="post" className="flex flex-col gap-4">
                        {({ errors, processing }) => (
                            <>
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
                                    <div className="mb-1.5 flex items-center justify-between">
                                        <label
                                            htmlFor="password"
                                            className="text-[13px] font-medium text-zinc-800"
                                        >
                                            Password
                                        </label>
                                        <Link
                                            href="/forgot-password"
                                            className="text-xs text-zinc-500 hover:text-zinc-950"
                                        >
                                            Forgot password?
                                        </Link>
                                    </div>
                                    <Input
                                        id="password"
                                        name="password"
                                        type="password"
                                        autoComplete="current-password"
                                        required
                                    />
                                    <FieldError message={errors.password} />
                                </div>

                                <label className="flex items-center gap-2 text-[13px] text-zinc-600">
                                    <input
                                        type="checkbox"
                                        name="remember"
                                        value="1"
                                        className="size-3.5 rounded accent-ink"
                                    />
                                    Remember me
                                </label>

                                <Button
                                    type="submit"
                                    variant="primary"
                                    size="lg"
                                    className="w-full"
                                    disabled={processing}
                                >
                                    {processing ? 'Signing in…' : 'Sign in'}
                                </Button>
                            </>
                        )}
                    </Form>
                </div>

                {allow_registration && (
                    <p className="mt-5 text-center text-[13px] text-zinc-500">
                        Don&apos;t have an account?{' '}
                        <Link href="/register" className="font-medium text-zinc-950 hover:underline">
                            Create one
                        </Link>
                    </p>
                )}
            </div>
        </div>
    );
}
