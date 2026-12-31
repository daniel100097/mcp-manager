import { and, asc, eq, gt, inArray, isNull, lte, or } from "drizzle-orm";
import { db, isUniqueViolation, type McpAssignment, machines, mcpAssignments, type Project, projects } from "../db";

/** What an assignment adds: an MCP server or a custom tool. */
export type AssignmentTarget = { mcpServerId: number } | { customToolId: number };

/** Where an assignment adds it: a machine, in every project there, or one project. */
export type AssignmentScope = { machineId: number } | { project: Project };

export type AssignmentRefusal =
    | "already_added"
    /** The project's machine has it, so the project has it already. */
    | "on_project_machine";

export function targetCondition(target: AssignmentTarget) {
    return "mcpServerId" in target
        ? eq(mcpAssignments.mcpServerId, target.mcpServerId)
        : eq(mcpAssignments.customToolId, target.customToolId);
}

/**
 * Matches assignments that apply right now. Every read that grants or shows access uses it, so temporary
 * access ends on time however late `removeExpiredAssignments` runs.
 */
export const isCurrentAssignment = () => or(isNull(mcpAssignments.expiresAt), gt(mcpAssignments.expiresAt, new Date()));

const isExpiredAssignment = () => lte(mcpAssignments.expiresAt, new Date());

export function removeExpiredAssignments(): void {
    db.delete(mcpAssignments).where(isExpiredAssignment()).run();
}

/** The longest temporary access that can be given at once. */
export const MAX_ACCESS_MINUTES = 365 * 24 * 60;

/** When access given now for `minutes` ends. Null for access without a time limit. */
export const accessEnd = (minutes: number | null | undefined) => (minutes == null ? null : new Date(Date.now() + minutes * 60_000));

/** Whether access ending at `end` lasts at least as long as access ending at `other`. */
const lastsAsLong = (end: Date | null, other: Date | null) => end === null || (other !== null && end >= other);

/** Takes `target` off the machine's projects where the machine now has it for at least as long. */
function removeRedundantOnProjects(machineId: number, target: AssignmentTarget, expiresAt: Date | null): void {
    const onMachine = db.select({ id: projects.id }).from(projects).where(eq(projects.machineId, machineId));
    db.delete(mcpAssignments)
        .where(
            and(
                inArray(mcpAssignments.projectId, onMachine),
                targetCondition(target),
                expiresAt ? lte(mcpAssignments.expiresAt, expiresAt) : undefined,
            ),
        )
        .run();
}

/**
 * Adds `target` to `scope`, until `expiresAt` if that is given. Projects get everything their machine has, so
 * adding to a machine takes the target off that machine's projects, and adding to a project whose machine has
 * it is refused. A project assignment that outlasts the machine's stays, or the project would lose it early.
 */
export function addAssignment(
    userId: number,
    target: AssignmentTarget,
    scope: AssignmentScope,
    expiresAt: Date | null = null,
): { ok: true; assignment: McpAssignment } | { ok: false; refusal: AssignmentRefusal } {
    if ("project" in scope) {
        const onMachine = db
            .select({ expiresAt: mcpAssignments.expiresAt })
            .from(mcpAssignments)
            .where(and(eq(mcpAssignments.machineId, scope.project.machineId), targetCondition(target), isCurrentAssignment()))
            .get();
        if (onMachine && lastsAsLong(onMachine.expiresAt, expiresAt)) return { ok: false, refusal: "on_project_machine" };
    }

    try {
        const assignment = db.transaction((tx) => {
            // One that ended but is still stored would count as already added.
            tx.delete(mcpAssignments)
                .where(and(eq(mcpAssignments.userId, userId), isExpiredAssignment()))
                .run();

            const created = tx
                .insert(mcpAssignments)
                .values({
                    userId,
                    mcpServerId: "mcpServerId" in target ? target.mcpServerId : null,
                    customToolId: "customToolId" in target ? target.customToolId : null,
                    machineId: "machineId" in scope ? scope.machineId : null,
                    projectId: "project" in scope ? scope.project.id : null,
                    expiresAt,
                })
                .returning()
                .get();

            if ("machineId" in scope) removeRedundantOnProjects(scope.machineId, target, expiresAt);

            return created;
        });
        return { ok: true, assignment };
    } catch (error) {
        if (isUniqueViolation(error)) return { ok: false, refusal: "already_added" };
        throw error;
    }
}

/** Lets an assignment end at `expiresAt` instead of when it did before, or never. */
export function setAssignmentEnd(assignment: McpAssignment, expiresAt: Date | null): void {
    db.transaction((tx) => {
        tx.update(mcpAssignments).set({ expiresAt }).where(eq(mcpAssignments.id, assignment.id)).run();

        if (assignment.machineId === null) return;
        const target =
            assignment.mcpServerId === null ? { customToolId: assignment.customToolId! } : { mcpServerId: assignment.mcpServerId };
        removeRedundantOnProjects(assignment.machineId, target, expiresAt);
    });
}

/** A machine, or a project on a machine, that has or can get an MCP server or custom tool. */
export interface Place {
    /** The assignment that adds it to this very place. */
    assignmentId: number | null;
    /** When temporary access there ends. */
    expiresAt: Date | null;
    machineId: number;
    machineName: string;
    machineIsEnabled: boolean;
    projectId: number | null;
    projectName: string | null;
}

/** Where agents get an MCP server or custom tool, and where it can still be added, machines first. */
export interface Placements {
    usedIn: Place[];
    /** Projects that only have it because their machine does. */
    inherited: Place[];
    /** Leaves out projects whose machine has it for good, because they have it already. */
    available: Place[];
}

export function placements(userId: number, target: AssignmentTarget): Placements {
    const assignments = db
        .select()
        .from(mcpAssignments)
        .where(and(eq(mcpAssignments.userId, userId), targetCondition(target), isCurrentAssignment()))
        .all();
    const userMachines = db.select().from(machines).where(eq(machines.userId, userId)).orderBy(asc(machines.name)).all();
    const userProjects = db.select().from(projects).where(eq(projects.userId, userId)).orderBy(asc(projects.name)).all();

    const onMachine = (machineId: number) => assignments.find((assignment) => assignment.machineId === machineId);
    const onProject = (projectId: number) => assignments.find((assignment) => assignment.projectId === projectId);
    const machineById = new Map(userMachines.map((machine) => [machine.id, machine]));

    const result: Placements = { usedIn: [], inherited: [], available: [] };
    for (const machine of userMachines) {
        const assignment = onMachine(machine.id);
        (assignment ? result.usedIn : result.available).push({
            assignmentId: assignment?.id ?? null,
            expiresAt: assignment?.expiresAt ?? null,
            machineId: machine.id,
            machineName: machine.name,
            machineIsEnabled: machine.isEnabled,
            projectId: null,
            projectName: null,
        });
    }
    for (const project of userProjects) {
        const assignment = onProject(project.id);
        const machine = machineById.get(project.machineId)!;
        const place: Place = {
            assignmentId: assignment?.id ?? null,
            expiresAt: assignment?.expiresAt ?? null,
            machineId: machine.id,
            machineName: machine.name,
            machineIsEnabled: machine.isEnabled,
            projectId: project.id,
            projectName: project.name,
        };
        if (assignment) {
            result.usedIn.push(place);
            continue;
        }
        const machineAssignment = onMachine(machine.id);
        if (machineAssignment) result.inherited.push({ ...place, expiresAt: machineAssignment.expiresAt });
        if (machineAssignment?.expiresAt !== null) result.available.push(place);
    }
    return result;
}
