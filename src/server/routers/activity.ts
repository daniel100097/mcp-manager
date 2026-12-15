import { and, asc, desc, eq, gte, type SQL } from "drizzle-orm";
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import { z } from "zod";
import { activityLogs, customTools, db, machines, mcpServers, projects } from "../db";
import { notFound, protectedProcedure, router } from "../trpc";
import { recordId } from "./shared";

const DAY_MS = 86_400_000;

const filters = z.object({
    source: z.string().nullish(),
    status: z.string().nullish(),
    agent: z.string().nullish(),
    machineId: z.number().int().nullish(),
    projectId: z.number().int().nullish(),
    /** An MCP server's slug. */
    server: z.string().nullish(),
    /** A tool's gateway name. */
    tool: z.string().nullish(),
    /** Only calls of the last so many days, up to a year. */
    days: z.number().int().nullish(),
    /** How many calls to return: 25 to 500, 100 unless given. */
    limit: z.number().int().nullish(),
});

export const activityRouter = router({
    /** The activity log, newest first, and what it can be filtered by. Payloads are left to `get`. */
    list: protectedProcedure.input(filters.optional()).query(({ ctx, input }) => {
        const userId = ctx.user.id;
        const filter = input ?? {};

        const conditions: SQL[] = [eq(activityLogs.userId, userId)];
        if (filter.source) conditions.push(eq(activityLogs.source, filter.source as never));
        if (filter.status) conditions.push(eq(activityLogs.status, filter.status as never));
        if (filter.agent) conditions.push(eq(activityLogs.agentSlug, filter.agent));
        if (filter.machineId != null) conditions.push(eq(activityLogs.machineId, filter.machineId));
        if (filter.projectId != null) conditions.push(eq(activityLogs.projectId, filter.projectId));
        if (filter.server) conditions.push(eq(activityLogs.serverSlug, filter.server));
        if (filter.tool) conditions.push(eq(activityLogs.toolName, filter.tool));
        if (filter.days != null && filter.days > 0 && filter.days <= 365) {
            conditions.push(gte(activityLogs.createdAt, new Date(Date.now() - filter.days * DAY_MS)));
        }

        const limit = Math.min(Math.max(filter.limit ?? 100, 25), 500);
        const rows = db
            .select({
                id: activityLogs.id,
                source: activityLogs.source,
                machineId: activityLogs.machineId,
                machineName: activityLogs.machineName,
                projectId: activityLogs.projectId,
                projectKey: activityLogs.projectKey,
                agentSlug: activityLogs.agentSlug,
                mcpMethod: activityLogs.mcpMethod,
                targetKind: activityLogs.targetKind,
                serverSlug: activityLogs.serverSlug,
                toolName: activityLogs.toolName,
                status: activityLogs.status,
                durationMs: activityLogs.durationMs,
                createdAt: activityLogs.createdAt,
            })
            .from(activityLogs)
            .where(and(...conditions))
            .orderBy(desc(activityLogs.createdAt), desc(activityLogs.id))
            .limit(limit + 1)
            .all();

        return {
            logs: rows.slice(0, limit),
            hasMore: rows.length > limit,
            limit,
            machines: db
                .select({ id: machines.id, name: machines.name })
                .from(machines)
                .where(eq(machines.userId, userId))
                .orderBy(asc(machines.name))
                .all(),
            projects: db
                .select({ id: projects.id, name: projects.name, projectKey: projects.projectKey, machineId: projects.machineId })
                .from(projects)
                .where(eq(projects.userId, userId))
                .orderBy(asc(projects.name))
                .all(),
            servers: db
                .select({ id: mcpServers.id, name: mcpServers.name, slug: mcpServers.slug })
                .from(mcpServers)
                .where(eq(mcpServers.userId, userId))
                .orderBy(asc(mcpServers.name))
                .all(),
        };
    }),

    /** One call in full. The log outlives what it names, so `links` only holds what still exists. */
    get: protectedProcedure.input(z.object({ id: recordId })).query(({ ctx, input }) => {
        const userId = ctx.user.id;
        const log = db
            .select()
            .from(activityLogs)
            .where(and(eq(activityLogs.id, input.id), eq(activityLogs.userId, userId)))
            .get();
        if (!log) notFound("Activity");

        const existing = (table: SQLiteTable & { id: SQLiteColumn; userId: SQLiteColumn }, id: number | null) => {
            if (id === null) return null;
            const row = db
                .select({ id: table.id })
                .from(table)
                .where(and(eq(table.id, id), eq(table.userId, userId)))
                .get();
            return row ? id : null;
        };

        return {
            log,
            links: {
                machineId: existing(machines, log.machineId),
                projectId: existing(projects, log.projectId),
                mcpServerId: existing(mcpServers, log.mcpServerId),
                customToolId: existing(customTools, log.customToolId),
            },
        };
    }),
});
