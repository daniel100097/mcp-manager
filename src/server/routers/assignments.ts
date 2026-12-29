import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { customTools, db, machines, mcpAssignments, mcpServers, projects } from "../db";
import {
    type AssignmentScope,
    type AssignmentTarget,
    accessEnd,
    addAssignment,
    isCurrentAssignment,
    MAX_ACCESS_MINUTES,
    setAssignmentEnd,
} from "../domain/assignments";
import { invalid, notFound, protectedProcedure, router } from "../trpc";
import { recordId } from "./shared";

const REFUSALS = {
    already_added: "That target is already assigned to this scope.",
    on_project_machine: "The project's machine already has this, so the project has it too.",
};

/** How long access lasts from now. The server adds it to its own clock, which may differ from the browser's. */
const accessMinutes = z.number().int().min(1).max(MAX_ACCESS_MINUTES);

export const assignmentsRouter = router({
    /** Adds an MCP server or a custom tool to a machine, for every project there, or to one project. */
    create: protectedProcedure
        .input(
            z.object({
                mcpServerId: recordId.nullish(),
                customToolId: recordId.nullish(),
                machineId: recordId.nullish(),
                projectId: recordId.nullish(),
                /** Removes the assignment by itself after this long. Without it, the assignment stays. */
                expiresInMinutes: accessMinutes.nullish(),
            }),
        )
        .mutation(({ ctx, input }) => {
            const userId = ctx.user.id;

            let target: AssignmentTarget;
            let isEnabled: boolean;
            if (input.mcpServerId != null && input.customToolId == null) {
                const server = db
                    .select({ id: mcpServers.id, isEnabled: mcpServers.isEnabled })
                    .from(mcpServers)
                    .where(and(eq(mcpServers.id, input.mcpServerId), eq(mcpServers.userId, userId)))
                    .get();
                if (!server) invalid("mcpServerId", "Selected MCP server was not found.");
                target = { mcpServerId: server.id };
                isEnabled = server.isEnabled;
            } else if (input.customToolId != null && input.mcpServerId == null) {
                const tool = db
                    .select({ id: customTools.id, isEnabled: customTools.isEnabled })
                    .from(customTools)
                    .where(and(eq(customTools.id, input.customToolId), eq(customTools.userId, userId)))
                    .get();
                if (!tool) invalid("customToolId", "Selected custom tool was not found.");
                target = { customToolId: tool.id };
                isEnabled = tool.isEnabled;
            } else {
                invalid("mcpServerId", "Select either an MCP server or a custom tool to assign.");
            }

            let scope: AssignmentScope;
            if (input.machineId != null && input.projectId == null) {
                const machine = db
                    .select({ id: machines.id })
                    .from(machines)
                    .where(and(eq(machines.id, input.machineId), eq(machines.userId, userId)))
                    .get();
                if (!machine) invalid("machineId", "Selected machine was not found.");
                scope = { machineId: machine.id };
            } else if (input.projectId != null && input.machineId == null) {
                const project = db
                    .select()
                    .from(projects)
                    .where(and(eq(projects.id, input.projectId), eq(projects.userId, userId)))
                    .get();
                if (!project) invalid("projectId", "Selected project was not found.");
                scope = { project };
            } else {
                invalid("scope", "An assignment must target either a machine or a project, not both.");
            }

            const added = addAssignment(userId, target, scope, accessEnd(input.expiresInMinutes));
            if (!added.ok) invalid("mcpServerId", REFUSALS[added.refusal]);

            const assigned = `${"mcpServerId" in target ? "MCP server" : "Custom tool"} assigned${added.assignment.expiresAt ? " temporarily" : ""}`;
            return {
                id: added.assignment.id,
                message: isEnabled ? `${assigned}.` : `${assigned}, but it is disabled. Agents cannot use it until you enable it.`,
            };
        }),

    /** Restarts the time limit of an assignment from now, or lifts it with null. */
    setTimeLimit: protectedProcedure
        .input(z.object({ id: recordId, expiresInMinutes: accessMinutes.nullable() }))
        .mutation(({ ctx, input }) => {
            const assignment = db
                .select()
                .from(mcpAssignments)
                .where(and(eq(mcpAssignments.id, input.id), eq(mcpAssignments.userId, ctx.user.id), isCurrentAssignment()))
                .get();
            if (!assignment) notFound("Assignment");

            setAssignmentEnd(assignment, accessEnd(input.expiresInMinutes));
            return { message: input.expiresInMinutes === null ? "Time limit removed." : "Time limit set." };
        }),

    delete: protectedProcedure.input(z.object({ id: recordId })).mutation(({ ctx, input }) => {
        const owned = and(eq(mcpAssignments.id, input.id), eq(mcpAssignments.userId, ctx.user.id));
        if (!db.select({ id: mcpAssignments.id }).from(mcpAssignments).where(owned).get()) notFound("Assignment");

        db.delete(mcpAssignments).where(owned).run();
        return { message: "Assignment removed." };
    }),
});
