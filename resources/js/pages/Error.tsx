import { Head, Link } from '@inertiajs/react';
import { BrandMark } from '../layouts/AppLayout';
import { cardClass } from '../components/ui';

interface Props {
    error: {
        status: number;
        message: string;
    };
}

export default function Error({ error }: Props) {
    return (
        <div className="flex min-h-dvh flex-col items-center justify-center bg-canvas px-4">
            <Head title={`${error.status} — mcp-manager`} />
            <div className={`${cardClass} flex w-full max-w-md flex-col items-center p-8 text-center`}>
                <BrandMark />
                <div className="mt-4 font-mono text-2xl font-semibold text-zinc-950">{error.status}</div>
                <p className="mt-1.5 text-[13px] text-zinc-600">{error.message}</p>
                <Link
                    href="/"
                    className="mt-6 inline-flex h-9 items-center rounded-[10px] bg-ink px-4 text-sm font-medium text-white transition-colors hover:bg-ink-2"
                >
                    Back to dashboard
                </Link>
            </div>
        </div>
    );
}
