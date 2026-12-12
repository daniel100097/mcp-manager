import { Form, Head } from '@inertiajs/react';
import { BrandMark } from '../../layouts/AppLayout';
import { Button, FieldError, Input, cardClass } from '../../components/ui';

export default function ResetPassword({ token, email }: { token: string; email: string }) {
    return (
        <div className="flex min-h-dvh flex-col items-center justify-center bg-canvas px-4 py-12">
            <Head title="Choose a new password" />
            <div className="w-full max-w-[400px]">
                <div className="mb-6 flex flex-col items-center gap-3 text-center">
                    <BrandMark />
                    <h1 className="text-xl font-semibold tracking-[-0.02em] text-zinc-950">
                        Choose a new password
                    </h1>
                </div>

                <div className={`${cardClass} p-6`}>
                    <Form action="/reset-password" method="post" className="flex flex-col gap-4">
                        {({ errors, processing }) => (
                            <>
                                <input type="hidden" name="token" value={token} />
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
                                        defaultValue={email}
                                        readOnly
                                        autoComplete="username"
                                    />
                                    <FieldError message={errors.email} />
                                </div>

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
                                    {processing ? 'Saving…' : 'Reset password'}
                                </Button>
                            </>
                        )}
                    </Form>
                </div>
            </div>
        </div>
    );
}
