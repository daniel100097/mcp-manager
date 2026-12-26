import { and, asc, desc, eq, gt, inArray, isNull, or } from "drizzle-orm";
import { z } from "zod";
import { db, machines, machineTokens, mcpAssignments, projects } from "../db";
import { isCurrentAssignment } from "../domain/assignments";
import { normalizeProjectKey, slugifyMachine } from "../domain/slugs";
import { protectedProcedure, router } from "../trpc";
import {
    customToolSummaries,
    effectiveToolRows,
    machinesWithTokenCounts,
    mcpEndpointUrl,
    optionalText,
    ownedMachine,
    publicToken,
    recordId,
    requiredText,
    serversByName,
} from "./shared";

function uniqueMachineSlug(userId: number, name: string): string {
    const base = slugifyMachine(name);
    const taken = new Set(
        db
            .select({ slug: machines.slug })
            .from(machines)
            .where(eq(machines.userId, userId))
            .all()
            .map((machine) => machine.slug),
    );

    let candidate = base;
    for (let suffix = 2; taken.has(candidate); suffix++) candidate = `${base}-${suffix}`;
    return candidate;
}

function projectsOf(userId: number, machineId: number) {
    return db
        .select()
        .from(projects)
        .where(and(eq(projects.userId, userId), eq(projects.machineId, machineId)))
        .orderBy(asc(projects.name), asc(projects.id))
        .all();
}

export const machinesRouter = router({
    list: protectedProcedure.query(({ ctx }) => ({ machines: machinesWithTokenCounts(ctx.user.id) })),

    /** A machine's page: its tokens and projects, what is added to it, and the tools agents get there. */
    get: protectedProcedure.input(z.object({ id: recordId })).query(({ ctx, input }) => {
        const userId = ctx.user.id;
        const machine = ownedMachine(userId, input.id);
        const machineProjects = projectsOf(userId, machine.id);

        const tokens = db
            .select()
            .from(machineTokens)
            .where(and(eq(machineTokens.machineId, machine.id), eq(machineTokens.userId, userId)))
            .orderBy(desc(machineTokens.createdAt), desc(machineTokens.id))
            .all()
            .map((token) => ({
                ...publicToken(token),
                boundProject: machineProjects.find((project) => project.id === token.boundProjectId) ?? null,
            }));

        return {
            machine,
            tokens,
            projects: machineProjects,
            assignments: db
                .select()
                .from(mcpAssignments)
                .where(and(eq(mcpAssignments.userId, userId), eq(mcpAssignments.machineId, machine.id), isCurrentAssignment()))
                .orderBy(asc(mcpAssignments.id))
                .all(),
            mcpServers: serversByName(userId),
            customTools: customToolSummaries(userId),
            effectiveTools: effectiveToolRows({ userId, machineId: machine.id, projectId: null }),
        };
    }),

    create: protectedProcedure
        .input(
            z.object({
                name: requiredText(120),
                description: optionalText(500),
                allowProjectAutoDiscovery: z.boolean().default(true),
            }),
        )
        .mutation(({ ctx, input }) => {
            const machine = db
                .insert(machines)
                .values({
                    userId: ctx.user.id,
                    name: input.name,
                    slug: uniqueMachineSlug(ctx.user.id, input.name),
                    description: input.description,
                    allowProjectAutoDiscovery: input.allowProjectAutoDiscovery,
                })
                .returning()
                .get();

            return { id: machine.id, message: `Machine "${machine.name}" created.` };
        }),

    /** Changes the fields that are given. A blank name keeps the current one. */
    update: protectedProcedure
        .input(
            z.object({
                id: recordId,
                name: z.string().max(120).optional(),
                description: z.string().max(500).nullable().optional(),
                allowProjectAutoDiscovery: z.boolean().optional(),
                isEnabled: z.boolean().optional(),
            }),
        )
        .mutation(({ ctx, input }) => {
            const machine = ownedMachine(ctx.user.id, input.id);

            db.update(machines)
                .set({
                    name: input.name?.trim() || machine.name,
                    description: input.description === undefined ? machine.description : input.description?.trim() || null,
                    allowProjectAutoDiscovery: input.allowProjectAutoDiscovery ?? machine.allowProjectAutoDiscovery,
                    isEnabled: input.isEnabled ?? machine.isEnabled,
                })
                .where(eq(machines.id, machine.id))
                .run();

            return { message: "Machine updated." };
        }),

    delete: protectedProcedure.input(z.object({ id: recordId })).mutation(({ ctx, input }) => {
        const machine = ownedMachine(ctx.user.id, input.id);

        db.transaction((tx) => {
            // Deleting the machine deletes its projects, so tokens of other machines locked to one lose that
            // project. They are revoked rather than unlocked, which would widen them to every project.
            const projectIds = tx
                .select({ id: projects.id })
                .from(projects)
                .where(eq(projects.machineId, machine.id))
                .all()
                .map((project) => project.id);
            if (projectIds.length > 0) {
                tx.update(machineTokens)
                    .set({ revokedAt: new Date(), boundProjectId: null, secret: null })
                    .where(inArray(machineTokens.boundProjectId, projectIds))
                    .run();
            }

            tx.delete(machines).where(eq(machines.id, machine.id)).run();
        });

        return { message: `Machine "${machine.name}" deleted.` };
    }),

    /** What the "connect an agent" page needs: the machine's usable tokens and its projects. */
    connect: protectedProcedure.input(z.object({ id: recordId, project: z.string().optional() })).query(({ ctx, input }) => {
        const userId = ctx.user.id;
        const machine = ownedMachine(userId, input.id);

        const tokens = db
            .select()
            .from(machineTokens)
            .where(
                and(
                    eq(machineTokens.machineId, machine.id),
                    eq(machineTokens.userId, userId),
                    isNull(machineTokens.revokedAt),
                    or(isNull(machineTokens.expiresAt), gt(machineTokens.expiresAt, new Date())),
                ),
            )
            .orderBy(desc(machineTokens.createdAt), desc(machineTokens.id))
            .all()
            .map(publicToken);

        return {
            machine,
            tokens,
            projects: projectsOf(userId, machine.id),
            initialProjectKey: input.project ? normalizeProjectKey(input.project) : null,
            mcpUrl: mcpEndpointUrl(),
        };
    }),
});
