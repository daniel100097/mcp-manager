import { and, asc, eq, inArray } from "drizzle-orm";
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
 * Adds `target` to `scope`. Projects get everything their machine has, so adding to a machine takes the
 * target off that machine's projects, and adding to a project whose machine has it is refused.
 */
export function addAssignment(
    userId: number,
    target: AssignmentTarget,
    scope: AssignmentScope,
): { ok: true; assignment: McpAssignment } | { ok: false; refusal: AssignmentRefusal } {
    if ("project" in scope) {
        const onMachine = db
            .select({ id: mcpAssignments.id })
            .from(mcpAssignments)
            .where(and(eq(mcpAssignments.machineId, scope.project.machineId), targetCondition(target)))
            .get();
        if (onMachine) return { ok: false, refusal: "on_project_machine" };
    }

    try {
        const assignment = db.transaction((tx) => {
            const created = tx
                .insert(mcpAssignments)
                .values({
                    userId,
                    mcpServerId: "mcpServerId" in target ? target.mcpServerId : null,
                    customToolId: "customToolId" in target ? target.customToolId : null,
                    machineId: "machineId" in scope ? scope.machineId : null,
                    projectId: "project" in scope ? scope.project.id : null,
                })
                .returning()
                .get();

            if ("machineId" in scope) {
                const projectIds = tx
                    .select({ id: projects.id })
                    .from(projects)
                    .where(eq(projects.machineId, scope.machineId))
                    .all()
                    .map((project) => project.id);
                if (projectIds.length > 0) {
                    tx.delete(mcpAssignments)
                        .where(and(inArray(mcpAssignments.projectId, projectIds), targetCondition(target)))
                        .run();
                }
            }

            return created;
        });
        return { ok: true, assignment };
    } catch (error) {
        if (isUniqueViolation(error)) return { ok: false, refusal: "already_added" };
        throw error;
    }
}

/** A machine, or a project on a machine, that an MCP server or custom tool is or can be added to. */
export interface Place {
    /** The assignment that adds it there. Null for a place it can still be added to. */
    assignmentId: number | null;
    machineId: number;
    machineName: string;
    projectId: number | null;
    projectName: string | null;
}

/** Where an MCP server or custom tool is added, and where it can still be added, machines first. */
export interface Placements {
    usedIn: Place[];
    /** Leaves out projects whose machine has it, because they have it already. */
    available: Place[];
}

export function placements(userId: number, target: AssignmentTarget): Placements {
    const assignments = db
        .select()
        .from(mcpAssignments)
        .where(and(eq(mcpAssignments.userId, userId), targetCondition(target)))
        .all();
    const userMachines = db.select().from(machines).where(eq(machines.userId, userId)).orderBy(asc(machines.name)).all();
    const userProjects = db.select().from(projects).where(eq(projects.userId, userId)).orderBy(asc(projects.name)).all();

    const onMachine = (machineId: number) => assignments.find((assignment) => assignment.machineId === machineId);
    const onProject = (projectId: number) => assignments.find((assignment) => assignment.projectId === projectId);
    const machineName = (machineId: number) => userMachines.find((machine) => machine.id === machineId)?.name ?? "";

    const result: Placements = { usedIn: [], available: [] };
    for (const machine of userMachines) {
        const assignment = onMachine(machine.id);
        (assignment ? result.usedIn : result.available).push({
            assignmentId: assignment?.id ?? null,
            machineId: machine.id,
            machineName: machine.name,
            projectId: null,
            projectName: null,
        });
    }
    for (const project of userProjects) {
        const assignment = onProject(project.id);
        if (!assignment && onMachine(project.machineId)) continue;
        (assignment ? result.usedIn : result.available).push({
            assignmentId: assignment?.id ?? null,
            machineId: project.machineId,
            machineName: machineName(project.machineId),
            projectId: project.id,
            projectName: project.name,
        });
    }
    return result;
}
