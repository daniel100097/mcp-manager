import { useMutation, useQuery } from "@tanstack/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import { KeyRound } from "lucide-react";
import { type FormEvent, useState } from "react";
import { Link } from "react-router";
import { ConfirmDialog } from "@/components/app/confirm-dialog";
import { KNOWN_AGENTS } from "@/components/app/connect-snippets";
import { type CreatedToken, CreatedTokenBanner } from "@/components/app/created-token-banner";
import { Field } from "@/components/app/field";
import { MachineTokenRow } from "@/components/app/machine-token-row";
import { OptionalSelect } from "@/components/app/optional-select";
import { PageHeader } from "@/components/app/page-header";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { useActionHandlers } from "@/lib/actions";
import { fieldErrors, useTRPC } from "@/lib/trpc";
import type { AppRouter } from "../../../server/router";

type TokensPage = inferRouterOutputs<AppRouter>["tokens"]["list"];

export function TokensIndex() {
    const trpc = useTRPC();
    const list = useQuery(trpc.tokens.list.queryOptions());

    return (
        <>
            <PageHeader
                title="Machine tokens"
                subtitle="Manage bearer tokens across all your machines. Revoke or rotate anytime without touching upstream provider credentials."
            />
            {list.data ? <Tokens page={list.data} /> : <Skeleton className="h-40 w-full" />}
        </>
    );
}

function Tokens({ page }: { page: TokensPage }) {
    const { tokens, machines } = page;
    const trpc = useTRPC();
    const [createdToken, setCreatedToken] = useState<CreatedToken | null>(null);
    const [revokingToken, setRevokingToken] = useState<{ id: number; name: string } | null>(null);
    const revoke = useMutation(trpc.tokens.revoke.mutationOptions({ ...useActionHandlers(), onSettled: () => setRevokingToken(null) }));

    return (
        <>
            <CreatedTokenBanner created={createdToken} mcpUrl={page.mcpUrl} onDismiss={() => setCreatedToken(null)} />

            {machines.length === 0 ? (
                <Card>
                    <CardHeader>
                        <CardTitle>No machines yet</CardTitle>
                    </CardHeader>
                    <CardContent>
                        <p className="text-sm text-muted-foreground">
                            Create a{" "}
                            <Link to="/machines" className="font-medium text-foreground underline">
                                machine
                            </Link>{" "}
                            first before issuing tokens.
                        </p>
                    </CardContent>
                </Card>
            ) : (
                <Card>
                    <CardHeader>
                        <CardTitle>Create token</CardTitle>
                    </CardHeader>
                    <CardContent>
                        <CreateTokenForm page={page} onCreated={setCreatedToken} />
                    </CardContent>
                </Card>
            )}

            <Card>
                <CardHeader>
                    <CardTitle>All tokens ({tokens.length})</CardTitle>
                </CardHeader>
                <CardContent>
                    {tokens.length === 0 ? (
                        <p className="text-sm text-muted-foreground">No tokens issued yet.</p>
                    ) : (
                        <div className="divide-y rounded-lg border">
                            {tokens.map((token) => (
                                <MachineTokenRow key={token.id} token={token} showMachine onRevoke={() => setRevokingToken(token)} />
                            ))}
                        </div>
                    )}
                </CardContent>
            </Card>

            <ConfirmDialog
                open={revokingToken !== null}
                title={`Revoke "${revokingToken?.name ?? "token"}"?`}
                description="Any agent configured with this token will immediately lose access to the MCP gateway."
                confirmLabel="Revoke token"
                pending={revoke.isPending}
                onConfirm={() => revokingToken && revoke.mutate({ id: revokingToken.id })}
                onCancel={() => setRevokingToken(null)}
            />
        </>
    );
}

function CreateTokenForm({ page, onCreated }: { page: TokensPage; onCreated: (token: CreatedToken) => void }) {
    const { machines, projects } = page;
    const trpc = useTRPC();
    const [machineId, setMachineId] = useState(String(machines[0]?.id ?? ""));
    const [name, setName] = useState("");
    const [agent, setAgent] = useState("");
    const [projectId, setProjectId] = useState("");
    // A token can only be locked to a project on its own machine.
    const machineProjects = projects.filter((project) => String(project.machineId) === machineId);

    const create = useMutation(
        trpc.tokens.create.mutationOptions({
            ...useActionHandlers<CreatedToken>({
                onSuccess: (token) => {
                    onCreated(token);
                    setName("");
                    setAgent("");
                    setProjectId("");
                },
            }),
        }),
    );
    const errors = fieldErrors(create.error);

    const selectMachine = (next: string) => {
        setMachineId(next);
        setProjectId("");
    };

    const submit = (event: FormEvent) => {
        event.preventDefault();
        create.mutate({
            machineId: Number(machineId),
            name,
            boundAgentSlug: agent || null,
            boundProjectId: projectId ? Number(projectId) : null,
        });
    };

    return (
        <form onSubmit={submit} className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-[1fr_1fr_1fr_1fr_auto] lg:items-end">
            <Field label="Machine" error={errors.machineId}>
                {(id) => (
                    <Select value={machineId} onValueChange={selectMachine}>
                        <SelectTrigger id={id} className="w-full min-w-0">
                            <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                            {machines.map((machine) => (
                                <SelectItem key={machine.id} value={String(machine.id)}>
                                    {machine.name}
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                )}
            </Field>
            <Field label="Label" error={errors.name} required>
                {(id) => <Input id={id} value={name} onChange={(event) => setName(event.target.value)} placeholder="Codex CLI" required />}
            </Field>
            <Field label="Lock agent" error={errors.boundAgentSlug}>
                {(id) => (
                    <OptionalSelect
                        id={id}
                        value={agent}
                        onChange={setAgent}
                        noneLabel="Any agent"
                        options={KNOWN_AGENTS.filter((known) => known.slug !== "generic").map((known) => ({
                            value: known.slug,
                            label: known.label,
                        }))}
                    />
                )}
            </Field>
            <Field label="Lock project" error={errors.boundProjectId}>
                {(id) => (
                    <OptionalSelect
                        id={id}
                        value={projectId}
                        onChange={setProjectId}
                        noneLabel="Any project"
                        options={machineProjects.map((project) => ({ value: String(project.id), label: project.name }))}
                    />
                )}
            </Field>
            <Button type="submit" disabled={create.isPending}>
                <KeyRound />
                {create.isPending ? "Issuing…" : "Issue"}
            </Button>
        </form>
    );
}
