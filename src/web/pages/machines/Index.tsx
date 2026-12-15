import { useMutation, useQuery } from "@tanstack/react-query";
import { Laptop, Plus } from "lucide-react";
import { type FormEvent, useState } from "react";
import { Link, useNavigate } from "react-router";
import { Field } from "@/components/app/field";
import { PageHeader } from "@/components/app/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { useActionHandlers } from "@/lib/actions";
import { formatRelativeTime } from "@/lib/format";
import { fieldErrors, useTRPC } from "@/lib/trpc";

export function MachinesIndex() {
    const trpc = useTRPC();
    const navigate = useNavigate();
    const list = useQuery(trpc.machines.list.queryOptions());
    const machines = list.data?.machines;

    const [name, setName] = useState("");
    const [description, setDescription] = useState("");
    const create = useMutation(
        trpc.machines.create.mutationOptions({
            ...useActionHandlers<{ id: number }>({ onSuccess: (machine) => navigate(`/machines/${machine.id}`) }),
        }),
    );
    const update = useMutation(trpc.machines.update.mutationOptions({ ...useActionHandlers() }));
    const errors = fieldErrors(create.error);

    const submit = (event: FormEvent) => {
        event.preventDefault();
        create.mutate({ name, description });
    };

    return (
        <>
            <PageHeader title="Machines" subtitle="Each workstation or server authenticates with its own machine tokens." />

            <Card>
                <CardHeader>
                    <CardTitle>Add a machine</CardTitle>
                    <CardDescription>Register a laptop, devbox, or CI runner.</CardDescription>
                </CardHeader>
                <CardContent>
                    <form onSubmit={submit} className="grid grid-cols-1 gap-4 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
                        <Field label="Machine name" error={errors.name}>
                            {(id) => (
                                <Input
                                    id={id}
                                    value={name}
                                    onChange={(event) => setName(event.target.value)}
                                    placeholder="MacBook Pro"
                                    required
                                />
                            )}
                        </Field>
                        <Field label="Notes (optional)" error={errors.description}>
                            {(id) => (
                                <Input
                                    id={id}
                                    value={description}
                                    onChange={(event) => setDescription(event.target.value)}
                                    placeholder="Primary work laptop"
                                />
                            )}
                        </Field>
                        <Button type="submit" disabled={create.isPending}>
                            <Plus />
                            {create.isPending ? "Adding…" : "Add machine"}
                        </Button>
                    </form>
                </CardContent>
            </Card>

            <Card>
                <CardHeader>
                    <CardTitle>Your machines{machines && ` (${machines.length})`}</CardTitle>
                </CardHeader>
                <CardContent>
                    {!machines ? (
                        <Skeleton className="h-16 w-full" />
                    ) : machines.length === 0 ? (
                        <p className="text-sm text-muted-foreground">
                            No machines yet. Create one above to generate your first machine token.
                        </p>
                    ) : (
                        <div className="divide-y rounded-lg border">
                            {machines.map((machine) => (
                                <div key={machine.id} className="flex flex-wrap items-center justify-between gap-4 px-4 py-3">
                                    <div className="flex min-w-0 items-center gap-3">
                                        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border bg-muted text-muted-foreground">
                                            <Laptop className="size-4" />
                                        </span>
                                        <div className="min-w-0">
                                            <div className="flex items-center gap-2">
                                                <Link
                                                    to={`/machines/${machine.id}`}
                                                    className="truncate text-sm font-semibold hover:underline"
                                                >
                                                    {machine.name}
                                                </Link>
                                                {!machine.isEnabled && <Badge variant="destructive">Disabled</Badge>}
                                            </div>
                                            <div className="mt-0.5 text-xs text-muted-foreground">
                                                {machine.tokensCount} tokens · Last seen {formatRelativeTime(machine.lastSeenAt)}
                                            </div>
                                        </div>
                                    </div>

                                    <div className="flex items-center gap-3">
                                        <Button variant="secondary" size="sm" asChild>
                                            <Link to={`/machines/${machine.id}/connect`}>Connect</Link>
                                        </Button>
                                        <Switch
                                            checked={machine.isEnabled}
                                            onCheckedChange={(next) => update.mutate({ id: machine.id, isEnabled: next })}
                                            aria-label={`Enable ${machine.name}`}
                                        />
                                    </div>
                                </div>
                            ))}
                        </div>
                    )}
                </CardContent>
            </Card>
        </>
    );
}
