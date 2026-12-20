import { and, count, desc, eq, gte, sql } from "drizzle-orm";
import { z } from "zod";
import { activityLogs, customTools, db, machines, mcpServers, projects } from "../db";
import { truncate } from "../domain/text";
import { protectedProcedure, router } from "../trpc";
import { machinesWithTokenCounts, publicServer } from "./shared";

const MAX_BRANCHES = 6;
const MAX_TARGETS_PER_BRANCH = 10;
const DAY_MS = 86_400_000;

type Pivot = "agent" | "machine" | "project";

interface FlowTarget {
    key: string;
    label: string;
    serverSlug: string | null;
    count: number;
}

interface FlowBranch {
    key: string;
    label: string;
    /** What the activity page filters by to show this branch's calls. */
    filterValue: string | null;
    count: number;
    targets: FlowTarget[];
}

const AGENT_LABELS: Record<string, string> = {
    "claude-code": "Claude Code",
    codex: "Codex",
    cursor: "Cursor",
    opencode: "OpenCode",
    antigravity: "Antigravity",
    "t3-code": "T3 Code",
    "web-playground": "Web Tester",
    unknown: "Unknown",
};

const byCountThenLabel = (a: { count: number; label: string }, b: { count: number; label: string }) =>
    b.count - a.count || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0);

/** Tool calls since `cutoff`, grouped by who made them and what they called. One aggregate query, however long the history. */
function activityFlow(userId: number, cutoff: Date, pivot: Pivot) {
    const pivotId = pivot === "machine" ? activityLogs.machineId : pivot === "project" ? activityLogs.projectId : null;
    const pivotLabel =
        pivot === "machine"
            ? sql<string>`COALESCE(${activityLogs.machineName}, 'Web Playground')`
            : pivot === "project"
              ? sql<string>`COALESCE(${activityLogs.projectKey}, 'Machine-wide')`
              : sql<string>`COALESCE(${activityLogs.agentSlug}, 'unknown')`;

    const rows = db
        .select({
            pivotId: pivotId ?? sql<null>`NULL`,
            pivotLabel,
            serverSlug: activityLogs.serverSlug,
            targetKind: activityLogs.targetKind,
            toolName: activityLogs.toolName,
            count: count(),
        })
        .from(activityLogs)
        .where(and(eq(activityLogs.userId, userId), eq(activityLogs.mcpMethod, "tools/call"), gte(activityLogs.createdAt, cutoff)))
        .groupBy(...(pivotId ? [pivotId] : []), pivotLabel, activityLogs.serverSlug, activityLogs.targetKind, activityLogs.toolName)
        .all();

    const branches = new Map<string, Omit<FlowBranch, "targets"> & { targets: Map<string, FlowTarget> }>();
    let totalActions = 0;

    for (const row of rows) {
        totalActions += row.count;

        const branchKey =
            pivot === "machine"
                ? row.pivotId === null
                    ? "web"
                    : `m:${row.pivotId}`
                : pivot === "project"
                  ? row.pivotId === null
                      ? "none"
                      : `p:${row.pivotId}`
                  : row.pivotLabel;
        let branch = branches.get(branchKey);
        if (!branch) {
            branch = {
                key: branchKey,
                label: pivot === "agent" ? (AGENT_LABELS[row.pivotLabel] ?? row.pivotLabel) : row.pivotLabel,
                filterValue: pivot === "agent" ? row.pivotLabel : row.pivotId === null ? null : String(row.pivotId),
                count: 0,
                targets: new Map(),
            };
            branches.set(branchKey, branch);
        }
        branch.count += row.count;

        const target: Omit<FlowTarget, "count"> = row.serverSlug
            ? { key: `srv:${row.serverSlug}`, label: row.serverSlug, serverSlug: row.serverSlug }
            : row.targetKind === "custom_tool"
              ? { key: `custom:${row.toolName ?? "Custom Tools"}`, label: row.toolName ?? "Custom Tools", serverSlug: null }
              : { key: `gw:${labelOf(row.toolName)}`, label: labelOf(row.toolName), serverSlug: null };
        const counted = branch.targets.get(target.key) ?? { ...target, count: 0 };
        counted.count += row.count;
        branch.targets.set(target.key, counted);
    }

    return {
        totalActions,
        pivot,
        branches: [...branches.values()]
            .sort(byCountThenLabel)
            .slice(0, MAX_BRANCHES)
            .map((branch): FlowBranch => {
                const targets = [...branch.targets.values()].sort(byCountThenLabel);
                const shown = targets.slice(0, MAX_TARGETS_PER_BRANCH);
                const overflow = targets.slice(MAX_TARGETS_PER_BRANCH).reduce((sum, target) => sum + target.count, 0);
                if (overflow > 0) shown.push({ key: `${branch.key}:other`, label: "Other", serverSlug: null, count: overflow });
                return { ...branch, targets: shown };
            }),
    };
}

const labelOf = (toolName: string | null) => (toolName ? truncate(toolName, 40) : "Gateway");

function firstName(name: string): string {
    return name.split(/\s+/).find(Boolean) ?? name;
}

export const dashboardRouter = router({
    /** The home page: who called what recently, and the newest machines, projects and servers. */
    show: protectedProcedure
        .input(z.object({ window: z.string().optional(), pivot: z.string().optional() }).optional())
        .query(({ ctx, input }) => {
            const userId = ctx.user.id;
            const window = input?.window === "7d" ? "7d" : "24h";
            const pivot: Pivot = input?.pivot === "machine" || input?.pivot === "project" ? input.pivot : "agent";
            const cutoff = new Date(Date.now() - (window === "7d" ? 7 : 1) * DAY_MS);

            const machineNames = new Map(
                db
                    .select({ id: machines.id, name: machines.name })
                    .from(machines)
                    .where(eq(machines.userId, userId))
                    .all()
                    .map((machine) => [machine.id, machine.name]),
            );

            const recent = db
                .select()
                .from(activityLogs)
                .where(and(eq(activityLogs.userId, userId), eq(activityLogs.mcpMethod, "tools/call")))
                .orderBy(desc(activityLogs.createdAt), desc(activityLogs.id))
                .limit(40)
                .all();

            return {
                firstName: firstName(ctx.user.name),
                gatewayPaused: ctx.user.gatewayPaused,
                window,
                pivot,
                flow: activityFlow(userId, cutoff, pivot),
                // Summaries only: a feed of 40 calls must not carry 40 request payloads.
                recentActivity: recent.map((row) => ({
                    id: row.id,
                    source: row.source,
                    machineId: row.machineId,
                    machineName: row.machineName,
                    projectId: row.projectId,
                    projectKey: row.projectKey,
                    agentSlug: row.agentSlug,
                    mcpMethod: row.mcpMethod,
                    targetKind: row.targetKind,
                    serverSlug: row.serverSlug,
                    toolName: row.toolName,
                    status: row.status,
                    error: errorSummary(row.responseSummary),
                    durationMs: row.durationMs,
                    createdAt: row.createdAt,
                })),
                machines: machinesWithTokenCounts(userId, 8),
                projects: db
                    .select()
                    .from(projects)
                    .where(eq(projects.userId, userId))
                    .orderBy(desc(projects.createdAt), desc(projects.id))
                    .limit(6)
                    .all()
                    .map((project) => ({ ...project, machineName: machineNames.get(project.machineId) ?? "" })),
                mcpServers: db
                    .select()
                    .from(mcpServers)
                    .where(eq(mcpServers.userId, userId))
                    .orderBy(desc(mcpServers.createdAt), desc(mcpServers.id))
                    .limit(8)
                    .all()
                    .map(publicServer),
            };
        }),

    /** How many of each the user has, shown in the sidebar. */
    counts: protectedProcedure.query(({ ctx }) => {
        const total = (table: typeof machines | typeof projects | typeof mcpServers | typeof customTools) =>
            db.select({ total: count() }).from(table).where(eq(table.userId, ctx.user.id)).get()?.total ?? 0;

        return { machines: total(machines), projects: total(projects), mcpServers: total(mcpServers), customTools: total(customTools) };
    }),
});

function errorSummary(responseSummary: unknown): string | null {
    const error = (responseSummary as { error?: unknown } | null)?.error;
    return typeof error === "string" ? truncate(error, 240) : null;
}
