import { Form, Head, Link, router } from '@inertiajs/react';
import { Laptop, Plus } from 'lucide-react';
import AppLayout from '../../layouts/AppLayout';
import {
    Badge,
    Button,
    Card,
    FieldError,
    Input,
    ToggleSwitch,
    formatRelativeTime,
} from '../../components/ui';
import type { Machine } from '../../types';

export default function MachinesIndex({ machines }: { machines: Machine[] }) {
    return (
        <AppLayout>
            <Head title="Machines" />

            <header className="flex flex-wrap items-center justify-between gap-4">
                <div>
                    <h1 className="text-2xl font-semibold tracking-[-0.02em] text-zinc-950">
                        Machines
                    </h1>
                    <p className="mt-0.5 text-[13px] text-zinc-500">
                        Each workstation or server authenticates with its own machine tokens.
                    </p>
                </div>
            </header>

            <Card title="Add a machine" description="Register a laptop, devbox, or CI runner.">
                <Form
                    action="/machines"
                    method="post"
                    resetOnSuccess
                    className="grid grid-cols-1 gap-4 px-5 pb-5 sm:grid-cols-[1fr_1fr_auto] sm:items-end"
                >
                    {({ errors, processing }) => (
                        <>
                            <div>
                                <label
                                    htmlFor="name"
                                    className="mb-1.5 block text-[13px] font-medium text-zinc-800"
                                >
                                    Machine name
                                </label>
                                <Input
                                    id="name"
                                    name="name"
                                    placeholder="MacBook Pro"
                                    required
                                />
                                <FieldError message={errors.name} />
                            </div>
                            <div>
                                <label
                                    htmlFor="description"
                                    className="mb-1.5 block text-[13px] font-medium text-zinc-800"
                                >
                                    Notes (optional)
                                </label>
                                <Input
                                    id="description"
                                    name="description"
                                    placeholder="Primary work laptop"
                                />
                                <FieldError message={errors.description} />
                            </div>
                            <Button type="submit" variant="primary" disabled={processing}>
                                <Plus className="size-4" />
                                {processing ? 'Adding…' : 'Add machine'}
                            </Button>
                        </>
                    )}
                </Form>
            </Card>

            <Card title={`Your machines (${machines.length})`}>
                {machines.length === 0 ? (
                    <p className="px-5 pb-5 text-[13px] text-zinc-500">
                        No machines yet. Create one above to generate your first machine token.
                    </p>
                ) : (
                    <div className="divide-y divide-black/[0.06]">
                        {machines.map((machine) => (
                            <div
                                key={machine.id}
                                className="flex flex-wrap items-center justify-between gap-4 px-5 py-3.5"
                            >
                                <div className="flex min-w-0 items-center gap-3">
                                    <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-[#f7f7f8] text-zinc-700 shadow-[0_0_0_1px_rgb(0_0_0/0.06)]">
                                        <Laptop className="size-4" />
                                    </span>
                                    <div className="min-w-0">
                                        <div className="flex items-center gap-2">
                                            <Link
                                                href={`/machines/${machine.id}`}
                                                className="truncate font-semibold text-zinc-950 hover:underline"
                                            >
                                                {machine.name}
                                            </Link>
                                            {!machine.is_enabled && (
                                                <Badge tone="red">Disabled</Badge>
                                            )}
                                        </div>
                                        <div className="mt-0.5 text-xs text-zinc-500">
                                            {machine.tokens_count ?? 0} tokens · Last seen{' '}
                                            {formatRelativeTime(machine.last_seen_at)}
                                        </div>
                                    </div>
                                </div>

                                <div className="flex items-center gap-3">
                                    <Link
                                        href={`/machines/${machine.id}/connect`}
                                        className="rounded-lg bg-[#f7f7f8] px-3 py-1.5 text-xs font-medium text-zinc-800 hover:bg-zinc-200/70"
                                    >
                                        Connect
                                    </Link>
                                    <ToggleSwitch
                                        checked={machine.is_enabled}
                                        onChange={(next) =>
                                            router.patch(
                                                `/machines/${machine.id}`,
                                                { is_enabled: next },
                                                { preserveScroll: true },
                                            )
                                        }
                                        label={`Enable ${machine.name}`}
                                    />
                                </div>
                            </div>
                        ))}
                    </div>
                )}
            </Card>
        </AppLayout>
    );
}
