import { Form, Head, Link } from '@inertiajs/react';
import { BrandMark } from '../../layouts/AppLayout';
import { Button, FieldError, Input, cardClass } from '../../components/ui';

export default function ForgotPassword({ status }: { status?: string | null }) {
    return (
        <div className="flex min-h-dvh flex-col items-center justify-center bg-canvas px-4 py-12">
            <Head title="Reset password" />
            <div className="w-full max-w-[400px]">
                <div className="mb-6 flex flex-col items-center gap-3 text-center">
                    <BrandMark />
                    <div>
                        <h1 className="text-xl font-semibold tracking-[-0.02em] text-zinc-950">
                            Reset your password
                        </h1>
                        <p className="mt-1 text-[13px] text-zinc-500">
                            Enter your email and we&apos;ll send a reset link.
                        </p>
                    </div>
                </div>

                {status && (
                    <div className="mb-4 rounded-xl bg-white px-4 py-2.5 text-[13px] text-zinc-800 shadow-[0_0_0_1px_rgb(0_0_0/0.08)]">
                        {status}
                    </div>
                )}

                <div className={`${cardClass} p-6`}>
                    <Form action="/forgot-password" method="post" className="flex flex-col gap-4">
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

                                <Button
                                    type="submit"
                                    variant="primary"
                                    size="lg"
                                    className="w-full"
                                    disabled={processing}
                                >
                                    {processing ? 'Sending…' : 'Send reset link'}
                                </Button>
                            </>
                        )}
                    </Form>
                </div>

                <p className="mt-5 text-center text-[13px] text-zinc-500">
                    <Link href="/login" className="font-medium text-zinc-950 hover:underline">
                        Back to sign in
                    </Link>
                </p>
            </div>
        </div>
    );
}
