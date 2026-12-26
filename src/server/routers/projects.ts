import { and, asc, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { db, isUniqueViolation, machines, machineTokens, mcpAssignments, projects } from "../db";
import { isCurrentAssignment } from "../domain/assignments";
import { normalizeProjectKey } from "../domain/slugs";
import { invalid, protectedProcedure, router } from "../trpc";
import {
    customToolSummaries,
    effectiveToolRows,
    machinesByName,
    mcpEndpointUrl,
    optionalText,
    ownedMachine,
    ownedProject,
    projectsByName,
    publicToken,
    recordId,
    requiredText,
    serversByName,
} from "./shared";

export const projectsRouter = router({
    /** Every project, and the machines a new one can be created on. */
    list: protectedProcedure.query(({ ctx }) => ({ projects: projectsByName(ctx.user.id), machines: machinesByName(ctx.user.id) })),

    /** A project's page: what it gets from its machine, what is added to it alone, and the tools agents get in it. */
    get: protectedProcedure.input(z.object({ id: recordId })).query(({ ctx, input }) => {
        const userId = ctx.user.id;
        const project = ownedProject(userId, input.id);
        const machine = ownedMachine(userId, project.machineId);

        const assignmentsOf = (scope: ReturnType<typeof eq>) =>
            db
                .select()
                .from(mcpAssignments)
                .where(and(eq(mcpAssignments.userId, userId), scope, isCurrentAssignment()))
                .orderBy(asc(mcpAssignments.id))
                .all();

        return {
            project,
            machine,
            assignments: assignmentsOf(eq(mcpAssignments.projectId, project.id)),
            machineAssignments: assignmentsOf(eq(mcpAssignments.machineId, machine.id)),
            mcpServers: serversByName(userId),
            customTools: customToolSummaries(userId),
            effectiveTools: effectiveToolRows({ userId, machineId: machine.id, projectId: project.id }),
            tokens: db
                .select()
                .from(machineTokens)
                .where(and(eq(machineTokens.userId, userId), eq(machineTokens.boundProjectId, project.id)))
                .orderBy(desc(machineTokens.id))
                .all()
                .map(publicToken),
            mcpUrl: mcpEndpointUrl(),
        };
    }),

    create: protectedProcedure
        .input(
            z.object({
                machineId: recordId,
                name: requiredText(160),
                projectKey: requiredText(128),
                pathHint: optionalText(512),
            }),
        )
        .mutation(({ ctx, input }) => {
            const projectKey = normalizeProjectKey(input.projectKey);
            if (!projectKey) invalid("projectKey", "Use 1–128 characters: letters, numbers, dots, underscores, or hyphens.");

            const machine = db
                .select({ id: machines.id })
                .from(machines)
                .where(and(eq(machines.id, input.machineId), eq(machines.userId, ctx.user.id)))
                .get();
            if (!machine) invalid("machineId", "Selected machine was not found.");

            try {
                const project = db
                    .insert(projects)
                    .values({
                        userId: ctx.user.id,
                        machineId: machine.id,
                        projectKey,
                        name: input.name,
                        pathHint: input.pathHint,
                        autoDiscovered: false,
                    })
                    .returning()
                    .get();
                return { id: project.id, message: `Project "${project.name}" created.` };
            } catch (error) {
                if (isUniqueViolation(error)) invalid("projectKey", "This machine already has a project with this key.");
                throw error;
            }
        }),

    /** Changes the fields that are given. A blank name keeps the current one. */
    update: protectedProcedure
        .input(z.object({ id: recordId, name: z.string().max(160).optional(), pathHint: z.string().max(512).nullable().optional() }))
        .mutation(({ ctx, input }) => {
            const project = ownedProject(ctx.user.id, input.id);

            db.update(projects)
                .set({
                    name: input.name?.trim() || project.name,
                    pathHint: input.pathHint === undefined ? project.pathHint : input.pathHint?.trim() || null,
                })
                .where(eq(projects.id, project.id))
                .run();

            return { message: "Project updated." };
        }),

    delete: protectedProcedure.input(z.object({ id: recordId })).mutation(({ ctx, input }) => {
        const project = ownedProject(ctx.user.id, input.id);

        db.transaction((tx) => {
            // Tokens locked to this project are revoked rather than unlocked, so deleting a project never
            // widens a restricted token into one for every project.
            tx.update(machineTokens)
                .set({ revokedAt: new Date(), boundProjectId: null, secret: null })
                .where(and(eq(machineTokens.userId, ctx.user.id), eq(machineTokens.boundProjectId, project.id)))
                .run();

            tx.delete(projects).where(eq(projects.id, project.id)).run();
        });

        return { message: `Project "${project.name}" deleted.` };
    }),
});
