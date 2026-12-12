import { Form, Head } from '@inertiajs/react';
import AppLayout from '../../layouts/AppLayout';
import { Button, Card } from '../../components/ui';

export default function VerifyEmail({ email }: { email: string }) {
    return (
        <AppLayout>
            <Head title="Verify email" />
            <Card
                title="Verify your email address"
                description={`We sent a verification link to ${email}.`}
            >
                <div className="px-5 pb-5">
                    <Form action="/verify-email" method="post">
                        {({ processing }) => (
                            <Button type="submit" variant="primary" disabled={processing}>
                                {processing ? 'Sending…' : 'Resend verification email'}
                            </Button>
                        )}
                    </Form>
                </div>
            </Card>
        </AppLayout>
    );
}
