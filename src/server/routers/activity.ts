import { and, asc, desc, eq, gte, isNull, lte, or, type SQL, sql } from "drizzle-orm";
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import { z } from "zod";
import { sessionUser } from "../auth/session";
import {
    type ActivitySource,
    type ActivityStatus,
    activityLogs,
    customTools,
    db,
    type ErrorKind,
    machines,
    machineTokens,
    mcpServers,
    projects,
} from "../db";
import { notFound, protectedProcedure, router } from "../trpc";
import { recordId } from "./shared";

const DAY_MS = 86_400_000;
const MAX_PAGE_SIZE = 500;
const numberFilter = z.coerce.number<number>().int().nullish();

const filters = z.object({
    source: z.string().nullish(),
    status: z.string().nullish(),
    agent: z.string().nullish(),
    machineId: numberFilter,
    projectId: numberFilter,
    tokenId: numberFilter,
    errorKind: z.string().nullish(),
    method: z.string().nullish(),
    from: z.coerce.date<Date>().nullish(),
    to: z.coerce.date<Date>().nullish(),
    /** An MCP server's slug. */
    server: z.string().nullish(),
    /** A tool's gateway name. */
    tool: z.string().nullish(),
    /** Only calls of the last so many days, up to a year. */
    days: numberFilter,
});

const listInput = filters.extend({
    limit: z.number().int().nullish(),
    cursor: z.object({ createdAt: z.date(), id: recordId }).nullish(),
});

const summary = {
    id: activityLogs.id,
    createdAt: activityLogs.createdAt,
    source: activityLogs.source,
    machineId: activityLogs.machineId,
    machineName: activityLogs.machineName,
    machineTokenId: activityLogs.machineTokenId,
    projectId: activityLogs.projectId,
    projectKey: activityLogs.projectKey,
    agentSlug: activityLogs.agentSlug,
    mcpMethod: activityLogs.mcpMethod,
    targetKind: activityLogs.targetKind,
    serverSlug: activityLogs.serverSlug,
    toolName: activityLogs.toolName,
    status: activityLogs.status,
    errorKind: activityLogs.errorKind,
    durationMs: activityLogs.durationMs,
};

function activityPage(userId: number, filter: z.infer<typeof listInput>, now = Date.now()) {
    const conditions: (SQL | undefined)[] = [eq(activityLogs.userId, userId)];
    if (filter.source) conditions.push(eq(activityLogs.source, filter.source as ActivitySource));
    if (filter.status) conditions.push(eq(activityLogs.status, filter.status as ActivityStatus));
    if (filter.errorKind) conditions.push(eq(activityLogs.errorKind, filter.errorKind as ErrorKind));
    if (filter.method) conditions.push(eq(activityLogs.mcpMethod, filter.method));
    if (filter.agent === "unknown") conditions.push(or(isNull(activityLogs.agentSlug), eq(activityLogs.agentSlug, "unknown")));
    else if (filter.agent) conditions.push(eq(activityLogs.agentSlug, filter.agent));
    if (filter.machineId != null) conditions.push(eq(activityLogs.machineId, filter.machineId));
    if (filter.projectId != null) conditions.push(eq(activityLogs.projectId, filter.projectId));
    if (filter.tokenId != null) conditions.push(eq(activityLogs.machineTokenId, filter.tokenId));
    if (filter.server) conditions.push(eq(activityLogs.serverSlug, filter.server));
    if (filter.tool) conditions.push(eq(activityLogs.toolName, filter.tool));
    if (filter.from) conditions.push(gte(activityLogs.createdAt, filter.from));
    if (filter.to) conditions.push(lte(activityLogs.createdAt, filter.to));
    if (filter.days != null && filter.days > 0 && filter.days <= 365) {
        conditions.push(gte(activityLogs.createdAt, new Date(now - filter.days * DAY_MS)));
    }

    // Break timestamp ties exactly like the user_created index, even if the previous page's last event was pruned.
    const cursor = filter.cursor;
    if (cursor) conditions.push(sql`(${activityLogs.createdAt}, ${activityLogs.id}) < (${cursor.createdAt.getTime()}, ${cursor.id})`);

    const limit = Math.min(Math.max(filter.limit ?? 100, 25), MAX_PAGE_SIZE);
    const rows = db
        .select(summary)
        .from(activityLogs)
        .where(and(...conditions))
        .orderBy(desc(activityLogs.createdAt), desc(activityLogs.id))
        .limit(limit + 1)
        .all();
    const last = rows[limit - 1];
    const nextCursor = rows.length > limit && last ? { createdAt: last.createdAt, id: last.id } : null;
    return { logs: rows.slice(0, limit), hasMore: nextCursor !== null, nextCursor, limit };
}

const tokenInfo = { id: machineTokens.id, name: machineTokens.name, revokedAt: machineTokens.revokedAt };

export const activityRouter = router({
    /** The first page carries filter choices, later pages only carry new results. */
    list: protectedProcedure.input(listInput.optional()).query(({ ctx, input }) => {
        const userId = ctx.user.id;
        const page = activityPage(userId, input ?? {});
        if (input?.cursor) return { ...page, machines: [], projects: [], servers: [], tokens: [] };

        return {
            ...page,
            tokens: db
                .select({ ...tokenInfo, machineId: machineTokens.machineId })
                .from(machineTokens)
                .where(eq(machineTokens.userId, userId))
                .orderBy(asc(machineTokens.name))
                .all(),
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
            token:
                log.machineTokenId === null
                    ? null
                    : (db
                          .select(tokenInfo)
                          .from(machineTokens)
                          .where(and(eq(machineTokens.userId, userId), eq(machineTokens.id, log.machineTokenId)))
                          .get() ?? null),
            links: {
                machineId: existing(machines, log.machineId),
                projectId: existing(projects, log.projectId),
                mcpServerId: existing(mcpServers, log.mcpServerId),
                customToolId: existing(customTools, log.customToolId),
            },
        };
    }),
});

const exportInput = filters.extend({ format: z.enum(["csv", "ndjson"]) });

function csvCell(value: Date | string | number | null): string {
    if (value === null) return "";
    if (typeof value === "number") return String(value);
    if (value instanceof Date) return value.toISOString();
    // Even quoted cells starting with a formula can be executed by spreadsheet applications.
    const safe = /^\s*[=+@-]/.test(value) ? `'${value}` : value;
    return `"${safe.replaceAll('"', '""')}"`;
}

/** A download streams summary columns only. No request arguments, responses, console text or token secrets. */
export async function handleActivityExport(request: Request): Promise<Response> {
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405, headers: { allow: "GET" } });
    const user = await sessionUser(request);
    if (!user) return new Response("Sign in to continue.", { status: 401 });
    const parsed = exportInput.safeParse(Object.fromEntries(new URL(request.url).searchParams));
    if (!parsed.success) return new Response("Invalid export parameters.", { status: 400 });

    const { format, ...filter } = parsed.data;
    const now = Date.now();
    const csv = format === "csv";
    let cursor: z.infer<typeof listInput>["cursor"];
    const body = new ReadableStream<Uint8Array>({
        pull(controller) {
            if (request.signal.aborted) return controller.close();
            const page = activityPage(user.id, { ...filter, cursor, limit: MAX_PAGE_SIZE }, now);
            let output = csv && !cursor ? `${Object.keys(summary).join(",")}\r\n` : "";
            for (const log of page.logs) {
                output += csv ? `${Object.values(log).map(csvCell).join(",")}\r\n` : `${JSON.stringify(log)}\n`;
            }
            controller.enqueue(Buffer.from(output));
            cursor = page.nextCursor;
            if (!cursor) controller.close();
        },
    });
    return new Response(body, {
        headers: {
            "content-type": csv ? "text/csv; charset=utf-8" : "application/x-ndjson; charset=utf-8",
            "content-disposition": `attachment; filename="activity.${format}"`,
            "cache-control": "private, no-store",
            "x-content-type-options": "nosniff",
        },
    });
}
