import { and, count, eq } from "drizzle-orm";
import { lastSeenBuffer, type NewActivityLog, recordActivity } from "../audit";
import { db, type Machine, type MachineToken, machines, machineTokens, type Project, projects, type User, users } from "../db";
import type { PolicyInput } from "../domain/policy";
import { normalizeAgentSlug, normalizeProjectKey } from "../domain/slugs";
import { truncate } from "../domain/text";
import { hashToken } from "../domain/tokens";
import { consume, rateLimiter } from "../rate-limit";
import { json, type RequestInfo } from "../request";

const MAX_AUTO_DISCOVERED_PROJECTS_PER_USER = 500;
const TOKEN_REQUESTS_PER_MINUTE = 120;
const AUTO_DISCOVERIES_PER_HOUR = 30;
const MAX_PATH_HINT_CHARS = 512;

/** Sent by `mcp-manager-bridge`, the only client able to run tools of local servers. */
export const BRIDGE_HEADER = "x-mcp-bridge";

/** The machine, project and agent a machine-token request acts as. */
export interface GatewayContext {
    userId: number;
    machineId: number;
    machineName: string;
    machineTokenId: number;
    projectId: number | null;
    projectKey: string | null;
    /** The token is locked to a project other than the one asked for, or to one that is gone. */
    projectConflict: boolean;
    requestedProjectKey: string | null;
    /** A project key was sent that is unknown here and was not auto-discovered. */
    projectKeyIgnored: boolean;
    agentSlug: string;
    agentRaw: string | null;
    clientIp: string | null;
    gatewayPaused: boolean;
    /** The account owner lets agents change the setup through the `mcp_manager__*` tools. */
    managementEnabled: boolean;
    machineIsEnabled: boolean;
    viaBridge: boolean;
}

export interface AuthenticatedToken {
    token: MachineToken;
    user: User;
    machine: Machine;
}

let requests = rateLimiter(TOKEN_REQUESTS_PER_MINUTE);
let discoveries = rateLimiter(AUTO_DISCOVERIES_PER_HOUR, 3600);

export function resetGatewayLimits(): void {
    requests = rateLimiter(TOKEN_REQUESTS_PER_MINUTE);
    discoveries = rateLimiter(AUTO_DISCOVERIES_PER_HOUR, 3600);
}

function unauthorized(message: string): Response {
    return json({ error: message }, { status: 401, headers: { "www-authenticate": "Bearer" } });
}

function bearerToken(request: Request): string | null {
    const header = request.headers.get("authorization");
    const space = header?.indexOf(" ") ?? -1;
    if (!header || space < 0 || header.slice(0, space).toLowerCase() !== "bearer") return null;
    return header.slice(space + 1).trim() || null;
}

/** The token a request carries, with its owner and machine read fresh so kill switches apply at once. */
export function authenticateMachineToken(request: Request): AuthenticatedToken | Response {
    const plaintext = bearerToken(request);
    if (!plaintext) return unauthorized("Missing or malformed Bearer machine token.");
    if (!plaintext.startsWith("mcpm_mt_")) return unauthorized("Invalid machine token format.");

    const token = db
        .select()
        .from(machineTokens)
        .where(eq(machineTokens.tokenHash, hashToken(plaintext)))
        .get();
    if (!token) return unauthorized("Invalid machine token.");
    if (token.revokedAt) return unauthorized("This machine token has been revoked.");
    if (token.expiresAt && token.expiresAt.getTime() <= Date.now()) return unauthorized("This machine token has expired.");

    const user = db.select().from(users).where(eq(users.id, token.userId)).get();
    if (!user) return unauthorized("Token owner no longer exists.");
    if (user.disabledAt) return unauthorized("This account is disabled.");

    const machine = db
        .select()
        .from(machines)
        .where(and(eq(machines.id, token.machineId), eq(machines.userId, user.id)))
        .get();
    if (!machine) return unauthorized("Token machine no longer exists.");

    return { token, user, machine };
}

/** Null while the token is under its request limit, otherwise the 429 to answer with. */
export async function checkTokenRateLimit(token: MachineToken): Promise<Response | null> {
    const retryAfter = await consume(requests, token.id);
    if (retryAfter === null) return null;
    return json({ error: "Rate limit exceeded for this machine token." }, { status: 429, headers: { "retry-after": String(retryAfter) } });
}

/** Authenticates a machine-token request and resolves what it acts as, or returns the response that refuses it. */
export async function resolveGatewayContext(request: Request, info: RequestInfo): Promise<GatewayContext | Response> {
    const authenticated = authenticateMachineToken(request);
    if (authenticated instanceof Response) return authenticated;

    return (await checkTokenRateLimit(authenticated.token)) ?? buildGatewayContext(request, info, authenticated);
}

/** Recognizes the known agents by their `User-Agent`, for clients that do not name themselves. */
function inferAgentFromUserAgent(userAgent: string | null): string | null {
    if (!userAgent) return null;
    const lower = userAgent.toLowerCase();
    const known = [
        ["claude", "claude-code"],
        ["codex", "codex"],
        ["cursor", "cursor"],
        ["opencode", "opencode"],
        ["antigravity", "antigravity"],
        ["t3", "t3-code"],
    ] as const;
    return known.find(([marker]) => lower.includes(marker))?.[1] ?? null;
}

export async function buildGatewayContext(
    request: Request,
    info: RequestInfo,
    { token, user, machine }: AuthenticatedToken,
): Promise<GatewayContext | Response> {
    const query = new URL(request.url).searchParams;
    const headerAgent = request.headers.get("x-mcp-agent");
    const queryAgent = query.get("agent");
    const userAgent = request.headers.get("user-agent");

    const agentSlug =
        token.boundAgentSlug ??
        normalizeAgentSlug(headerAgent ?? "") ??
        normalizeAgentSlug(queryAgent ?? "") ??
        inferAgentFromUserAgent(userAgent);
    // Every call is attributed to an agent, so a client that cannot be named is turned away before it acts.
    if (!agentSlug) {
        return json(
            {
                error: "Name the connecting agent: add `?agent=<name>` to the MCP URL, send an `X-MCP-Agent` header, pass `--agent` to `mcp-manager-bridge`, or use a machine token locked to an agent.",
            },
            { status: 400 },
        );
    }

    const requestedKey = request.headers.get("x-mcp-project") ?? query.get("project");
    const requestedProjectKey = requestedKey === null ? null : normalizeProjectKey(requestedKey);

    let project: Project | null = null;
    let projectConflict = false;
    let projectKeyIgnored = false;

    if (token.boundProjectId !== null) {
        project =
            db
                .select()
                .from(projects)
                .where(and(eq(projects.id, token.boundProjectId), eq(projects.userId, user.id), eq(projects.machineId, machine.id)))
                .get() ?? null;
        projectConflict = !project || (requestedProjectKey !== null && requestedProjectKey !== project.projectKey);
    } else if (requestedProjectKey !== null) {
        // Browsers send `Origin`; such a request is refused later and must not leave a project behind.
        const allowWrites = !user.gatewayPaused && machine.isEnabled && !request.headers.has("origin");
        project = await resolveOrDiscoverProject(user.id, machine, requestedProjectKey, pathHint(request), allowWrites);
        projectKeyIgnored = !project;
    }

    const version = request.headers.get(BRIDGE_HEADER);
    if (version && version !== token.bridgeVersion && /^\d+\.\d+\.\d+[.a-zA-Z0-9+-]*$/.test(version) && version.length <= 64) {
        db.update(machineTokens)
            .set({ bridgeVersion: version })
            .where(and(eq(machineTokens.userId, user.id), eq(machineTokens.id, token.id)))
            .run();
    }
    lastSeenBuffer.record(token.id, machine.id, project?.id ?? null, info.clientIp);

    return {
        userId: user.id,
        machineId: machine.id,
        machineName: machine.name,
        machineTokenId: token.id,
        projectId: project?.id ?? null,
        projectKey: project?.projectKey ?? null,
        projectConflict,
        requestedProjectKey,
        projectKeyIgnored,
        agentSlug,
        agentRaw: headerAgent ?? queryAgent ?? userAgent,
        clientIp: info.clientIp,
        gatewayPaused: user.gatewayPaused,
        managementEnabled: user.agentManagementEnabled,
        machineIsEnabled: machine.isEnabled,
        viaBridge: request.headers.has(BRIDGE_HEADER),
    };
}

function pathHint(request: Request): string | null {
    return truncate(request.headers.get("x-mcp-project-path")?.trim() ?? "", MAX_PATH_HINT_CHARS) || null;
}

async function resolveOrDiscoverProject(
    userId: number,
    machine: Machine,
    projectKey: string,
    hint: string | null,
    allowWrites: boolean,
): Promise<Project | null> {
    const onMachine = and(eq(projects.userId, userId), eq(projects.machineId, machine.id), eq(projects.projectKey, projectKey));
    const existing = db.select().from(projects).where(onMachine).get();
    if (existing) {
        if (allowWrites && existing.autoDiscovered && hint && existing.pathHint !== hint) {
            db.update(projects).set({ pathHint: hint }).where(eq(projects.id, existing.id)).run();
        }
        return existing;
    }

    if (!allowWrites || !machine.allowProjectAutoDiscovery) return null;

    if ((await consume(discoveries, machine.id)) !== null) return null;
    const discovered = db
        .select({ total: count() })
        .from(projects)
        .where(and(eq(projects.userId, userId), eq(projects.autoDiscovered, true)))
        .get();
    if ((discovered?.total ?? 0) >= MAX_AUTO_DISCOVERED_PROJECTS_PER_USER) return null;

    const now = new Date();
    db.insert(projects)
        .values({
            userId,
            machineId: machine.id,
            projectKey,
            name: projectKey,
            pathHint: hint,
            autoDiscovered: true,
            firstSeenAt: now,
            lastSeenAt: now,
        })
        .onConflictDoNothing()
        .run();

    return db.select().from(projects).where(onMachine).get() ?? null;
}

export function policyInput(gateway: GatewayContext): PolicyInput {
    return { userId: gateway.userId, machineId: gateway.machineId, projectId: gateway.projectId };
}

/** Why no tool may run for this request right now, if anything stops it. */
export function killSwitchReason(gateway: GatewayContext): string | null {
    if (gateway.gatewayPaused) return "Gateway is currently paused by the account owner.";
    if (!gateway.machineIsEnabled) return "This machine is currently disabled in mcp-manager.";
    if (gateway.projectConflict) return "This machine token is bound to a different project.";
    return null;
}

type ActivityDetails = Omit<
    NewActivityLog,
    | "userId"
    | "source"
    | "machineId"
    | "machineName"
    | "machineTokenId"
    | "projectId"
    | "projectKey"
    | "agentSlug"
    | "agentRaw"
    | "clientIp"
> &
    Partial<Pick<NewActivityLog, "source">>;

/** An activity log entry attributed to the machine, project and agent of this request. */
export function activityEntry(gateway: GatewayContext, details: ActivityDetails): NewActivityLog {
    return {
        userId: gateway.userId,
        source: "gateway",
        machineId: gateway.machineId,
        machineName: gateway.machineName,
        machineTokenId: gateway.machineTokenId,
        projectId: gateway.projectId,
        projectKey: gateway.projectKey,
        agentSlug: gateway.agentSlug,
        agentRaw: gateway.agentRaw,
        clientIp: gateway.clientIp,
        ...details,
    };
}

/** Records activity without letting a failed write break the call it describes. */
export function logActivity(gateway: GatewayContext, details: ActivityDetails): void {
    try {
        recordActivity(activityEntry(gateway, details));
    } catch (error) {
        console.error("Failed to store an activity log entry:", error);
    }
}

export function elapsedMs(startedAt: number): number {
    return Math.round(performance.now() - startedAt);
}
