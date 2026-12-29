import { TRPCError } from "@trpc/server";
import { and, asc, count, desc, eq } from "drizzle-orm";
import type { RateLimiterMemory } from "rate-limiter-flexible";
import { z } from "zod";
import { sha256Hex } from "../crypto";
import {
    type CustomTool,
    credentials,
    customTools,
    db,
    type Machine,
    type MachineToken,
    type McpServer,
    type McpTool,
    machines,
    machineTokens,
    mcpServers,
    type Project,
    projects,
} from "../db";
import {
    type EffectiveTool,
    type PolicyInput,
    resolveEffectiveTools,
    serverProblems,
    toolDescription,
    toolInputSchema,
} from "../domain/policy";
import { env } from "../env";
import { consume } from "../rate-limit";
import { notFound } from "../trpc";

/** What the router's procedures share: input shapes, owner checks, and the shapes rows leave the server in. */

export const recordId = z.number().int().positive();

/** Text a form requires, without the whitespace around it. */
export const requiredText = (max: number) => z.string().trim().min(1, "This field is required.").max(max);

/** Text a form may leave blank. A blank value means none. */
export const optionalText = (max: number) =>
    z
        .string()
        .max(max)
        .nullish()
        .transform((value) => value?.trim() || null);

/** Text that keeps its stored value when left out, and is cleared by null or a blank value. */
export const clearableText = (max: number) =>
    z
        .string()
        .max(max)
        .nullable()
        .optional()
        .transform((value) => (value === undefined ? undefined : value?.trim() || null));

/** Refuses the call when the caller exceeds the configured limit. */
export async function throttle(limiter: RateLimiterMemory, key: number): Promise<void> {
    const retryAfter = await consume(limiter, key);
    if (retryAfter !== null) {
        throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: `Too many requests. Try again in ${retryAfter} seconds.` });
    }
}

/** The endpoint agents connect to. */
export const mcpEndpointUrl = () => `${env().appUrl}/mcp`;

export function ownedMachine(userId: number, id: number): Machine {
    const machine = db
        .select()
        .from(machines)
        .where(and(eq(machines.id, id), eq(machines.userId, userId)))
        .get();
    return machine ?? notFound("Machine");
}

export function ownedProject(userId: number, id: number): Project {
    const project = db
        .select()
        .from(projects)
        .where(and(eq(projects.id, id), eq(projects.userId, userId)))
        .get();
    return project ?? notFound("Project");
}

export function ownedServer(userId: number, id: number): McpServer {
    const server = db
        .select()
        .from(mcpServers)
        .where(and(eq(mcpServers.id, id), eq(mcpServers.userId, userId)))
        .get();
    return server ?? notFound("MCP server");
}

export function ownedCustomTool(userId: number, id: number): CustomTool {
    const tool = db
        .select()
        .from(customTools)
        .where(and(eq(customTools.id, id), eq(customTools.userId, userId)))
        .get();
    return tool ?? notFound("Custom tool");
}

export function machinesByName(userId: number): Machine[] {
    return db.select().from(machines).where(eq(machines.userId, userId)).orderBy(asc(machines.name), asc(machines.id)).all();
}

export function projectsByName(userId: number): Project[] {
    return db.select().from(projects).where(eq(projects.userId, userId)).orderBy(asc(projects.name), asc(projects.id)).all();
}

/** A machine token without its hash and stored secret. */
export function publicToken(token: MachineToken) {
    const { tokenHash: _hash, secret: _secret, ...shown } = token;
    return shown;
}

/** An MCP server without its OAuth client secret. */
export function publicServer(server: McpServer) {
    const { oauthClientSecret: _secret, ...shown } = server;
    return shown;
}

/** The user's servers as the machine and project pages list them, each with what keeps it from working. */
export function serversByName(userId: number) {
    const servers = db.select().from(mcpServers).where(eq(mcpServers.userId, userId)).orderBy(asc(mcpServers.name)).all();
    const problems = serverProblems(servers);
    return servers.map((server) => ({ ...publicServer(server), problem: problems.get(server.id) ?? null }));
}

/** The fields of the user's custom tools that the machine and project pages list. */
export function customToolSummaries(userId: number) {
    return db
        .select({
            id: customTools.id,
            name: customTools.name,
            slug: customTools.slug,
            exposedName: customTools.exposedName,
            isEnabled: customTools.isEnabled,
        })
        .from(customTools)
        .where(eq(customTools.userId, userId))
        .orderBy(asc(customTools.name))
        .all();
}

/** The user's static secrets, which servers and custom tools can use. Never their values. */
export function staticCredentialOptions(userId: number) {
    return db
        .select({ id: credentials.id, name: credentials.name, slug: credentials.slug, allowedHosts: credentials.allowedHosts })
        .from(credentials)
        .where(and(eq(credentials.userId, userId), eq(credentials.kind, "static_secret")))
        .orderBy(asc(credentials.name))
        .all();
}

/** The tools an agent gets on a machine or in a project, as the pages list them. */
export function effectiveToolRows(input: PolicyInput) {
    return resolveEffectiveTools(input).map(({ rawDefinition: _definition, ...tool }: EffectiveTool) => tool);
}

export const definitionRevision = (definition: McpTool["rawDefinition"]) => sha256Hex(JSON.stringify(definition));

export function definitionChange(
    tool: Pick<McpTool, "definitionChangedAt" | "pendingDefinition" | "previousDefinition" | "rawDefinition">,
) {
    if (!tool.definitionChangedAt || !(tool.pendingDefinition || tool.previousDefinition)) return undefined;
    return {
        at: tool.definitionChangedAt,
        before: tool.pendingDefinition ? tool.rawDefinition : tool.previousDefinition,
        after: tool.pendingDefinition ?? tool.rawDefinition,
        revision: tool.pendingDefinition ? definitionRevision(tool.pendingDefinition) : null,
    };
}

/** An MCP tool as its server's page lists it. */
export function toolRow(tool: McpTool) {
    return {
        id: tool.id,
        mcpServerId: tool.mcpServerId,
        upstreamName: tool.upstreamName,
        exposedName: tool.exposedName,
        description: toolDescription(tool.rawDefinition),
        inputSchema: toolInputSchema(tool.rawDefinition),
        readOnlyHint: tool.rawDefinition.annotations?.readOnlyHint === true,
        isEnabled: tool.isEnabled,
        isRemovedUpstream: tool.isRemovedUpstream,
        lastSeenAt: tool.lastSeenAt,
        change: definitionChange(tool),
    };
}

/** The user's machines, newest first, each with how many tokens it has. */
export function machinesWithTokenCounts(userId: number, limit?: number) {
    const newest = db.select().from(machines).where(eq(machines.userId, userId)).orderBy(desc(machines.createdAt), desc(machines.id));
    const rows = limit === undefined ? newest.all() : newest.limit(limit).all();

    const tokenCounts = new Map(
        db
            .select({ machineId: machineTokens.machineId, total: count() })
            .from(machineTokens)
            .where(eq(machineTokens.userId, userId))
            .groupBy(machineTokens.machineId)
            .all()
            .map((row) => [row.machineId, row.total]),
    );
    return rows.map((machine) => ({ ...machine, tokensCount: tokenCounts.get(machine.id) ?? 0 }));
}
