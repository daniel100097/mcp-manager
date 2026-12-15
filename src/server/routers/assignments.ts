import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { customTools, db, machines, mcpAssignments, mcpServers, projects } from "../db";
import { type AssignmentScope, type AssignmentTarget, addAssignment } from "../domain/assignments";
import { invalid, notFound, protectedProcedure, router } from "../trpc";
import { recordId } from "./shared";

const REFUSALS = {
    already_added: "That target is already assigned to this scope.",
    on_project_machine: "The project's machine already has this, so the project has it too.",
};

export const assignmentsRouter = router({
    /** Adds an MCP server or a custom tool to a machine, for every project there, or to one project. */
    create: protectedProcedure
        .input(
            z.object({
                mcpServerId: recordId.nullish(),
                customToolId: recordId.nullish(),
                machineId: recordId.nullish(),
                projectId: recordId.nullish(),
            }),
        )
        .mutation(({ ctx, input }) => {
            const userId = ctx.user.id;

            let target: AssignmentTarget;
            if (input.mcpServerId != null && input.customToolId == null) {
                const server = db
                    .select({ id: mcpServers.id })
                    .from(mcpServers)
                    .where(and(eq(mcpServers.id, input.mcpServerId), eq(mcpServers.userId, userId)))
                    .get();
                if (!server) invalid("mcpServerId", "Selected MCP server was not found.");
                target = { mcpServerId: server.id };
            } else if (input.customToolId != null && input.mcpServerId == null) {
                const tool = db
                    .select({ id: customTools.id })
                    .from(customTools)
                    .where(and(eq(customTools.id, input.customToolId), eq(customTools.userId, userId)))
                    .get();
                if (!tool) invalid("customToolId", "Selected custom tool was not found.");
                target = { customToolId: tool.id };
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

            const added = addAssignment(userId, target, scope);
            if (!added.ok) invalid("mcpServerId", REFUSALS[added.refusal]);

            return {
                id: added.assignment.id,
                message: "mcpServerId" in target ? "MCP server assigned." : "Custom tool assigned.",
            };
        }),

    delete: protectedProcedure.input(z.object({ id: recordId })).mutation(({ ctx, input }) => {
        const owned = and(eq(mcpAssignments.id, input.id), eq(mcpAssignments.userId, ctx.user.id));
        if (!db.select({ id: mcpAssignments.id }).from(mcpAssignments).where(owned).get()) notFound("Assignment");

        db.delete(mcpAssignments).where(owned).run();
        return { message: "Assignment removed." };
    }),
});
