import { useMutation } from "@tanstack/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import { FolderKanban, Monitor, X } from "lucide-react";
import { useId, useState } from "react";
import { Link } from "react-router";
import { ACCESS_DURATIONS, TimeLimitPicker } from "@/components/app/access-time";
import { ConfirmDialog } from "@/components/app/confirm-dialog";
import { FieldError } from "@/components/app/field";
import { OptionalSelect } from "@/components/app/optional-select";
import { SectionCard } from "@/components/app/section-card";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useActionHandlers } from "@/lib/actions";
import { fieldErrors, useTRPC } from "@/lib/trpc";
import type { AppRouter } from "../../../server/router";

export type Placements = inferRouterOutputs<AppRouter>["mcpServers"]["get"]["placements"];
type Place = Placements["usedIn"][number];

const placeKey = (place: Place) => (place.projectId ? `project:${place.projectId}` : `machine:${place.machineId}`);
const placeLabel = (place: Place) => (place.projectId ? `${place.projectName} on ${place.machineName}` : place.machineName);

/**
 * Lists the machines and projects a server or custom tool is added to, each linking to its page, and adds
 * it to or removes it from one.
 */
export function UsedInCard({
    placements,
    what,
    name,
    target,
}: {
    placements: Placements;
    /** What is placed, for the copy: "server" or "custom tool". */
    what: string;
    name: string;
    target: { mcpServerId: number } | { customToolId: number };
}) {
    const trpc = useTRPC();
    const [removing, setRemoving] = useState<Place | null>(null);
    /** Minutes the next place gets it for. Empty for no time limit. */
    const [duration, setDuration] = useState("");
    const durationId = useId();
    const { usedIn, available } = placements;

    const add = useMutation(trpc.assignments.create.mutationOptions({ ...useActionHandlers() }));
    const remove = useMutation(trpc.assignments.delete.mutationOptions({ ...useActionHandlers(), onSettled: () => setRemoving(null) }));
    const addError = Object.values(fieldErrors(add.error))[0];

    const machines = available.filter((place) => !place.projectId);
    const projects = available.filter((place) => place.projectId);

    const addTo = (key: string) => {
        const place = available.find((candidate) => placeKey(candidate) === key);
        if (!place) return;
        add.mutate({
            ...target,
            ...(place.projectId ? { projectId: place.projectId } : { machineId: place.machineId }),
            expiresInMinutes: duration ? Number(duration) : null,
        });
    };

    return (
        <SectionCard
            title={`Used in (${usedIn.length})`}
            description={
                usedIn.length === 0
                    ? `Agents only get this ${what} on the machines and projects you add it to.`
                    : `Agents get this ${what} on these machines, in every project, and in these projects.`
            }
        >
            <div className="flex flex-wrap items-center gap-2 px-5">
                {usedIn.map((place) => (
                    <span
                        key={placeKey(place)}
                        className="inline-flex max-w-full items-center rounded-lg border bg-muted/50 text-xs font-medium"
                    >
                        <Link
                            to={place.projectId ? `/projects/${place.projectId}` : `/machines/${place.machineId}`}
                            className="inline-flex min-w-0 items-center gap-1.5 rounded-l-lg py-1.5 pr-1.5 pl-2.5 hover:bg-accent"
                        >
                            {place.projectId ? (
                                <FolderKanban className="size-3.5 shrink-0 text-muted-foreground" />
                            ) : (
                                <Monitor className="size-3.5 shrink-0 text-muted-foreground" />
                            )}
                            <span className="truncate">{place.projectId ? place.projectName : place.machineName}</span>
                            <span className="truncate font-normal text-muted-foreground">
                                {place.projectId ? `on ${place.machineName}` : "every project"}
                            </span>
                        </Link>
                        {place.assignmentId !== null && (
                            <TimeLimitPicker
                                compact
                                assignmentId={place.assignmentId}
                                name={`${name} on ${placeLabel(place)}`}
                                expiresAt={place.expiresAt}
                            />
                        )}
                        <button
                            type="button"
                            aria-label={`Remove ${name} from ${placeLabel(place)}`}
                            onClick={() => setRemoving(place)}
                            className="cursor-pointer rounded-r-lg py-2 pr-2 pl-1 text-muted-foreground outline-none hover:bg-destructive/10 hover:text-destructive focus-visible:ring-[3px] focus-visible:ring-ring/50"
                        >
                            <X className="size-3.5" />
                        </button>
                    </span>
                ))}

                {available.length > 0 ? (
                    <div className="flex max-w-full flex-wrap items-center gap-2">
                        <Label htmlFor={durationId} className="sr-only">
                            Time limit for the machine or project you add next
                        </Label>
                        <div className="w-40">
                            <OptionalSelect
                                id={durationId}
                                value={duration}
                                onChange={setDuration}
                                noneLabel="No time limit"
                                options={ACCESS_DURATIONS.map(({ value, label }) => ({ value, label: `For ${label}` }))}
                            />
                        </div>
                        {/* Stays empty, so that it reads as an action and can add one place after another. */}
                        <Select value="" onValueChange={addTo} disabled={add.isPending}>
                            <SelectTrigger aria-label={`Add ${name} to a machine or project`} className="w-64 max-w-full min-w-0">
                                <SelectValue placeholder="Add to a machine or project…" />
                            </SelectTrigger>
                            <SelectContent>
                                {machines.length > 0 && (
                                    <SelectGroup>
                                        <SelectLabel>Machines (every project there)</SelectLabel>
                                        {machines.map((place) => (
                                            <SelectItem key={placeKey(place)} value={placeKey(place)}>
                                                {place.machineName}
                                            </SelectItem>
                                        ))}
                                    </SelectGroup>
                                )}
                                {projects.length > 0 && (
                                    <SelectGroup>
                                        <SelectLabel>Single projects</SelectLabel>
                                        {projects.map((place) => (
                                            <SelectItem key={placeKey(place)} value={placeKey(place)}>
                                                {placeLabel(place)}
                                            </SelectItem>
                                        ))}
                                    </SelectGroup>
                                )}
                            </SelectContent>
                        </Select>
                    </div>
                ) : (
                    usedIn.length === 0 && (
                        <p className="text-sm text-muted-foreground">
                            <Link to="/machines" className="font-medium text-foreground underline">
                                Add a machine
                            </Link>{" "}
                            first.
                        </p>
                    )
                )}
            </div>
            {addError && (
                <div className="px-5">
                    <FieldError message={addError} />
                </div>
            )}

            <ConfirmDialog
                open={removing !== null}
                title={`Remove ${name} from ${removing ? placeLabel(removing) : ""}?`}
                description={
                    removing?.projectId
                        ? "Agents working on this project immediately lose its tools."
                        : "Agents on this machine immediately lose its tools, in every project that doesn't add it itself."
                }
                confirmLabel="Remove"
                pending={remove.isPending}
                onConfirm={() => {
                    if (removing?.assignmentId) remove.mutate({ id: removing.assignmentId });
                }}
                onCancel={() => setRemoving(null)}
            />
        </SectionCard>
    );
}
