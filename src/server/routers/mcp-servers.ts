import { isDeepStrictEqual } from "node:util";
import { TRPCError } from "@trpc/server";
import { and, asc, count, desc, eq, inArray, isNotNull, ne } from "drizzle-orm";
import { z } from "zod";
import { encrypt } from "../crypto";
import {
    type AuthInjectionConfig,
    type AuthMode,
    type Credential,
    credentials,
    db,
    isUniqueViolation,
    type LocalServerConfig,
    localToolDefinitions,
    type McpServer,
    machines,
    mcpAssignments,
    mcpCatalogs,
    mcpServers,
    mcpTools,
    type OAuthServerConfig,
    users,
} from "../db";
import { isCurrentAssignment, placements } from "../domain/assignments";
import { createStaticSecret, sealPayload } from "../domain/credentials";
import {
    isLinkedServer,
    isLocalOnlyServer,
    isLocalServer,
    isOfferedAsTemplate,
    isOfferedToOthers,
    toolDescription,
} from "../domain/policy";
import { allowedHostsForEndpoint, normalizeServerSlug, slugifyCredential } from "../domain/slugs";
import { env } from "../env";
import { invalid, notFound, protectedProcedure, router } from "../trpc";
import { FORBIDDEN_CUSTOM_HEADERS, sessionPool, UpstreamMcpError } from "../upstream/client";
import { startOAuthFlow } from "../upstream/oauth";
import { publicHttpsBaseUrl, validateOutboundUrl } from "../upstream/ssrf";
import { linkSharedServer, refreshToolNames, scheduleSync, syncLinkedServers, syncTools } from "../upstream/sync";
import {
    clearableText,
    definitionChange,
    definitionRevision,
    optionalText,
    ownedServer,
    publicServer,
    recordId,
    requiredText,
    staticCredentialOptions,
    toolRow,
} from "./shared";

const AUTH_MODES = ["none", "bearer_token", "custom_header", "query_param", "oauth2"] as const;
const NEW_TOOLS_MODES = ["enable_all", "read_only_hint_only", "disable_all"] as const;
const SHARE_MODES = ["off", "with_credentials", "template"] as const;

/** Auth modes that send a stored secret with every request. */
const usesStaticSecret = (authMode: AuthMode) => authMode === "bearer_token" || authMode === "custom_header" || authMode === "query_param";

const MAX_ARGS = 64;
const MAX_ENV_VARS = 64;
const MAX_VALUE_CHARS = 4_096;

const authMode = z.enum(AUTH_MODES, { error: "Invalid authentication mode." });
const newToolsMode = z.enum(NEW_TOOLS_MODES, { error: "Invalid default mode for newly discovered tools." });
const timeoutMs = z
    .number()
    .int()
    .min(1_000, "Timeout must be between 1,000 and 60,000 milliseconds.")
    .max(60_000, "Timeout must be between 1,000 and 60,000 milliseconds.");

/** Only the host is shown to other users, because a URL's path or query may carry the owner's secrets. */
function endpointHost(endpointUrl: string): string | null {
    try {
        return new URL(endpointUrl).hostname || null;
    } catch {
        return null;
    }
}

function serverSlugFrom(slug: string | null, name: string): string {
    const normalized = normalizeServerSlug(slug ?? name);
    if (!normalized.ok) invalid("slug", normalized.message);
    return normalized.value;
}

/**
 * Normalizes a submitted tool prefix. Empty means no prefix; a prefix must be unique among the user's
 * servers so that it tells them apart.
 */
function validatedToolPrefix(userId: number, raw: string | null | undefined, serverId?: number): string {
    const trimmed = raw?.trim();
    if (!trimmed) return "";

    const normalized = normalizeServerSlug(trimmed);
    if (!normalized.ok) invalid("toolPrefix", normalized.message.replace("Slug", "Prefix"));

    const samePrefix = db
        .select({ id: mcpServers.id })
        .from(mcpServers)
        .where(
            and(
                eq(mcpServers.userId, userId),
                eq(mcpServers.toolPrefix, normalized.value),
                serverId === undefined ? undefined : ne(mcpServers.id, serverId),
            ),
        )
        .get();
    if (samePrefix) invalid("toolPrefix", "Another of your MCP servers already uses that prefix.");

    return normalized.value;
}

const isHeaderName = (name: string) => /^[!#$%&'*+\-.^_`|~0-9a-z]+$/.test(name);
const isHeaderValue = (value: string) => /^[\t\x20-\x7e]*$/.test(value);

function validateExtraHeaders(headers: Record<string, string>, mode: AuthMode): void {
    for (const [name, value] of Object.entries(headers)) {
        const lower = name.trim().toLowerCase();
        const setByAuthMode = lower === "authorization" && (mode === "bearer_token" || mode === "oauth2");
        if (FORBIDDEN_CUSTOM_HEADERS.includes(lower) || setByAuthMode) {
            invalid("extraHeadersJson", `Header \`${name}\` is reserved and cannot be set in extra headers.`);
        }
        if (!isHeaderName(lower)) invalid("extraHeadersJson", `Invalid HTTP header name \`${name}\`.`);
        if (!isHeaderValue(value)) invalid("extraHeadersJson", `Invalid HTTP header value for \`${name}\`.`);
    }
}

function parseExtraHeaders(json: string | null | undefined, mode: AuthMode): Record<string, string> {
    const raw = json?.trim();
    if (!raw) return {};

    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        parsed = null;
    }
    const isStringMap =
        typeof parsed === "object" &&
        parsed !== null &&
        !Array.isArray(parsed) &&
        Object.values(parsed).every((value) => typeof value === "string");
    if (!isStringMap) invalid("extraHeadersJson", "Extra headers must be a JSON object mapping header names to strings.");

    const headers = parsed as Record<string, string>;
    validateExtraHeaders(headers, mode);
    return headers;
}

function authInjectionConfig(
    mode: AuthMode,
    fields: { headerName: string | null; scheme: string | null; queryParam: string | null },
    extraHeaders: Record<string, string>,
): AuthInjectionConfig {
    const { headerName, scheme, queryParam } = fields;

    if (mode === "custom_header") {
        if (!headerName) invalid("headerName", "Header name is required for custom header authentication.");
        const lower = headerName.toLowerCase();
        if (FORBIDDEN_CUSTOM_HEADERS.includes(lower)) invalid("headerName", `Header \`${headerName}\` is reserved and cannot be used.`);
        if (!isHeaderName(lower)) invalid("headerName", `Invalid HTTP header name \`${headerName}\`.`);
        if (scheme && !isHeaderValue(scheme)) invalid("scheme", "Scheme contains invalid HTTP header characters.");
    }
    if (mode === "query_param" && !queryParam) {
        invalid("queryParam", "Query parameter name is required for query parameter authentication.");
    }

    return {
        ...(headerName ? { headerName } : {}),
        ...(scheme ? { scheme } : {}),
        ...(queryParam ? { queryParam } : {}),
        ...(Object.keys(extraHeaders).length > 0 ? { extraHeaders } : {}),
    };
}

/** The id of the static secret a server may use, once it is known to be the user's own. Null when the mode needs none. */
function staticCredentialId(userId: number, mode: AuthMode, credentialId: number | null, hasNewSecret: boolean): number | null {
    if (!usesStaticSecret(mode)) return null;
    if (credentialId === null) {
        if (hasNewSecret) return null;
        invalid("credentialId", "Paste the secret, or pick one you already stored.");
    }
    if (!ownsStaticSecret(userId, credentialId)) {
        invalid("credentialId", "Selected credential was not found or is not a static secret.");
    }
    return credentialId;
}

function ownsStaticSecret(userId: number, credentialId: number): boolean {
    const credential = db
        .select({ id: credentials.id })
        .from(credentials)
        .where(and(eq(credentials.id, credentialId), eq(credentials.userId, userId), eq(credentials.kind, "static_secret")))
        .get();
    return credential !== undefined;
}

/** Every OAuth server has a credential of its own, which holds the tokens once the user has signed in. */
function createOAuthCredential(userId: number, serverName: string, baseSlug: string): Credential {
    for (let suffix = 1; ; suffix++) {
        try {
            return db
                .insert(credentials)
                .values({
                    userId,
                    name: `${serverName} OAuth`,
                    slug: suffix === 1 ? baseSlug : `${baseSlug}-${suffix}`,
                    kind: "oauth2",
                    allowedHosts: [],
                    secretPayload: sealPayload({ type: "oauth2", stored: null }),
                    oauthStatus: "disconnected",
                })
                .returning()
                .get();
        } catch (error) {
            if (!isUniqueViolation(error) || suffix > 50) throw error;
        }
    }
}

function userNames(userIds: number[]): Map<number, string> {
    if (userIds.length === 0) return new Map();
    const owners = db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, userIds)).all();
    return new Map(owners.map((owner) => [owner.id, owner.name]));
}

/** What a user may know about the shared server behind one of their linked servers. */
interface SharedSource {
    ownerName: string | null;
    endpointHost: string | null;
    /** Whether the owner still offers the server. */
    isAvailable: boolean;
}

const UNKNOWN_SOURCE: SharedSource = { ownerName: null, endpointHost: null, isAvailable: false };

/** Describes the shared servers that `servers` link to, keyed by the shared server's id. */
function sharedSourcesOf(servers: McpServer[]): Map<number, SharedSource> {
    const sourceIds = servers.map((server) => server.linkedServerId).filter((id) => id !== null);
    if (sourceIds.length === 0) return new Map();

    const sources = db.select().from(mcpServers).where(inArray(mcpServers.id, sourceIds)).all();
    const ownerNames = userNames(sources.map((source) => source.userId));
    return new Map(
        sources.map((source) => [
            source.id,
            {
                ownerName: ownerNames.get(source.userId) ?? null,
                endpointHost: endpointHost(source.endpointUrl),
                isAvailable: isOfferedToOthers(source),
            },
        ]),
    );
}

/** Servers other users offer: shared with their credentials (unless this user added it already), or as templates. */
function serversSharedByOthers(userId: number, alreadyLinked: Set<number>) {
    const offered = db
        .select()
        .from(mcpServers)
        .where(and(ne(mcpServers.shareMode, "off"), ne(mcpServers.userId, userId)))
        .orderBy(asc(mcpServers.name), asc(mcpServers.id))
        .all()
        .filter((server) => (isOfferedToOthers(server) && !alreadyLinked.has(server.id)) || isOfferedAsTemplate(server));
    if (offered.length === 0) return [];

    const ownerNames = userNames(offered.map((server) => server.userId));
    const toolCounts = new Map(
        db
            .select({ mcpServerId: mcpTools.mcpServerId, total: count() })
            .from(mcpTools)
            .where(
                and(
                    inArray(
                        mcpTools.mcpServerId,
                        offered.map((server) => server.id),
                    ),
                    eq(mcpTools.isEnabled, true),
                    eq(mcpTools.isRemovedUpstream, false),
                ),
            )
            .groupBy(mcpTools.mcpServerId)
            .all()
            .map((row) => [row.mcpServerId, row.total]),
    );

    return offered.map((server) => ({
        id: server.id,
        name: server.name,
        shareMode: server.shareMode,
        isLocal: isLocalServer(server),
        ownerName: ownerNames.get(server.userId) ?? null,
        endpointHost: isLocalServer(server) ? null : endpointHost(server.endpointUrl),
        toolCount: toolCounts.get(server.id) ?? 0,
    }));
}

const blankValues = (map: Record<string, string> | undefined) => Object.fromEntries(Object.keys(map ?? {}).map((key) => [key, ""]));

/**
 * The settings of `server` another user may copy: never its credentials, nor the values of its extra headers
 * and environment variables, which often hold secrets too.
 */
function serverTemplate(server: McpServer) {
    const auth = server.authInjectionConfig;
    const localConfig = server.localConfig ? { ...server.localConfig, env: blankValues(server.localConfig.env) } : null;

    return {
        id: server.id,
        ownerName: userNames([server.userId]).get(server.userId) ?? null,
        name: server.name,
        slug: server.slug,
        toolPrefix: server.toolPrefix,
        transportMode: server.transportMode,
        endpointUrl: isLocalServer(server) ? "" : server.endpointUrl,
        authMode: server.authMode,
        headerName: auth.headerName ?? null,
        scheme: auth.scheme ?? null,
        queryParam: auth.queryParam ?? null,
        extraHeaders: blankValues(auth.extraHeaders),
        localConfig,
        /** Whether whoever copies the template has to bring a secret of their own. */
        needsSecret: isLocalServer(server) ? Boolean(localConfig?.secretEnv) : usesStaticSecret(server.authMode),
        defaultNewToolsMode: server.defaultNewToolsMode,
        timeoutMs: server.timeoutMs,
    };
}

const isEnvName = (name: string) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && name.length <= 128;
const charCount = (value: string) => [...value].length;

/** One argument per line, so arguments may contain spaces without any shell quoting rules. */
function parseArgs(text: string): string[] {
    const args = text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);

    if (args.length > MAX_ARGS) invalid("argsText", `A command may have at most ${MAX_ARGS} arguments.`);
    if (args.some((arg) => charCount(arg) > MAX_VALUE_CHARS || arg.includes("\0"))) {
        invalid("argsText", "An argument is too long or contains invalid characters.");
    }
    return args;
}

function parseEnv(text: string): Record<string, string> {
    const variables = new Map<string, string>();

    for (const line of text.split(/\r?\n/).map((line) => line.trim())) {
        if (!line) continue;
        const separator = line.indexOf("=");
        if (separator < 0) invalid("envText", `\`${line}\` is not in NAME=value form.`);

        const name = line.slice(0, separator).trim();
        const value = line.slice(separator + 1);
        if (!isEnvName(name)) invalid("envText", `\`${name}\` is not a valid environment variable name.`);
        if (charCount(value) > MAX_VALUE_CHARS || value.includes("\0")) {
            invalid("envText", `The value of \`${name}\` is too long or contains invalid characters.`);
        }
        variables.set(name, value.trim());
    }

    if (variables.size > MAX_ENV_VARS) invalid("envText", `A server may set at most ${MAX_ENV_VARS} environment variables.`);
    return Object.fromEntries([...variables].sort(([a], [b]) => (a < b ? -1 : 1)));
}

const formatEnv = (variables: Record<string, string> | undefined) =>
    Object.entries(variables ?? {})
        .map(([name, value]) => `${name}=${value}`)
        .join("\n");

interface LocalLaunchInput {
    command: string;
    argsText: string | null;
    envText: string | null;
    cwd: string | null;
    secretEnv: string | null;
    credentialId: number | null;
    localOnly: boolean;
}

/** Validates how the bridge launches a local server, and which credential it hands to it. */
function localLaunchConfig(userId: number, input: LocalLaunchInput): { localConfig: LocalServerConfig; credentialId: number | null } {
    const command = input.command.trim();
    if (/[\n\r\0]/.test(command)) invalid("command", "Command must be a single line.");

    const args = parseArgs(input.argsText ?? "");
    const variables = parseEnv(input.envText ?? "");
    const cwd = input.cwd?.trim() || null;
    const secretEnv = input.secretEnv?.trim() || null;

    if (secretEnv && input.credentialId === null) {
        invalid("credentialId", "Select the credential to inject into this environment variable.");
    }
    if (!secretEnv && input.credentialId !== null) {
        invalid("secretEnv", "Name the environment variable that receives the credential.");
    }
    if (secretEnv && input.credentialId !== null) {
        if (!isEnvName(secretEnv)) {
            invalid("secretEnv", "Environment variable names may only contain letters, numbers, and underscores.");
        }
        if (!ownsStaticSecret(userId, input.credentialId)) {
            invalid("credentialId", "Selected credential was not found or is not a static secret.");
        }
    }

    return {
        localConfig: {
            command,
            args,
            ...(Object.keys(variables).length > 0 ? { env: variables } : {}),
            ...(cwd ? { cwd } : {}),
            ...(secretEnv ? { secretEnv } : {}),
            localOnly: input.localOnly,
        },
        credentialId: input.credentialId,
    };
}

const DUPLICATE_SLUG = "You already have an MCP server with that slug.";

export const mcpServersRouter = router({
    /** The user's servers with their tool counts, and the servers other users offer. */
    list: protectedProcedure.query(({ ctx }) => {
        const userId = ctx.user.id;
        const servers = db
            .select()
            .from(mcpServers)
            .where(eq(mcpServers.userId, userId))
            .orderBy(desc(mcpServers.createdAt), desc(mcpServers.id))
            .all();

        const toolCounts = new Map<number, { total: number; enabled: number }>();
        const tools = db
            .select({ mcpServerId: mcpTools.mcpServerId, isEnabled: mcpTools.isEnabled })
            .from(mcpTools)
            .where(and(eq(mcpTools.userId, userId), eq(mcpTools.isRemovedUpstream, false)))
            .all();
        for (const tool of tools) {
            const counts = toolCounts.get(tool.mcpServerId) ?? { total: 0, enabled: 0 };
            counts.total += 1;
            if (tool.isEnabled) counts.enabled += 1;
            toolCounts.set(tool.mcpServerId, counts);
        }

        const usedInCounts = new Map(
            db
                .select({ mcpServerId: mcpAssignments.mcpServerId, total: count() })
                .from(mcpAssignments)
                .where(and(eq(mcpAssignments.userId, userId), isNotNull(mcpAssignments.mcpServerId), isCurrentAssignment()))
                .groupBy(mcpAssignments.mcpServerId)
                .all()
                .map((row) => [row.mcpServerId, row.total]),
        );

        const linkedUserCounts = new Map(
            db
                .select({ sourceId: mcpServers.linkedServerId, total: count() })
                .from(mcpServers)
                .where(
                    inArray(
                        mcpServers.linkedServerId,
                        servers.map((server) => server.id),
                    ),
                )
                .groupBy(mcpServers.linkedServerId)
                .all()
                .map((row) => [row.sourceId, row.total]),
        );

        const sharedSources = sharedSourcesOf(servers);
        const linkedSourceIds = new Set(servers.map((server) => server.linkedServerId).filter((id) => id !== null));

        return {
            servers: servers.map((server) => ({
                id: server.id,
                name: server.name,
                slug: server.slug,
                toolPrefix: server.toolPrefix,
                endpointUrl: server.endpointUrl,
                transportMode: server.transportMode,
                localConfig: server.localConfig,
                shareMode: server.shareMode,
                sharedFrom: server.linkedServerId === null ? null : (sharedSources.get(server.linkedServerId) ?? UNKNOWN_SOURCE),
                detectedProtocolVersion: server.detectedProtocolVersion,
                authMode: server.authMode,
                isEnabled: server.isEnabled,
                syncStatus: server.syncStatus,
                lastSyncedAt: server.lastSyncedAt,
                lastSyncError: server.lastSyncError,
                toolCount: toolCounts.get(server.id)?.total ?? 0,
                enabledToolCount: toolCounts.get(server.id)?.enabled ?? 0,
                usedInCount: usedInCounts.get(server.id) ?? 0,
                /** How many other users added this server, which its owner shares with them. */
                linkedUserCount: linkedUserCounts.get(server.id) ?? 0,
            })),
            sharedServers: serversSharedByOthers(userId, linkedSourceIds),
        };
    }),

    /** What the "add a server" form needs: the stored secrets to pick from, and the template to prefill it with. */
    createForm: protectedProcedure.input(z.object({ templateId: recordId.nullish() }).optional()).query(({ ctx, input }) => {
        const source = input?.templateId ? db.select().from(mcpServers).where(eq(mcpServers.id, input.templateId)).get() : undefined;
        const mayCopy = source && (isOfferedAsTemplate(source) || (source.userId === ctx.user.id && !isLinkedServer(source)));

        return {
            credentials: staticCredentialOptions(ctx.user.id),
            template: mayCopy ? serverTemplate(source) : null,
        };
    }),

    /** Adds a server reached over HTTP. `secret` stores a new credential for it, limited to the endpoint's host. */
    createRemote: protectedProcedure
        .input(
            z.object({
                name: requiredText(120),
                slug: optionalText(64),
                toolPrefix: optionalText(64),
                endpointUrl: requiredText(1024),
                authMode,
                credentialId: recordId.nullish(),
                secret: optionalText(8192),
                headerName: optionalText(128),
                scheme: optionalText(64),
                queryParam: optionalText(128),
                extraHeadersJson: optionalText(8192),
                oauthClientId: optionalText(256),
                oauthClientSecret: optionalText(1024),
                defaultNewToolsMode: newToolsMode.default("enable_all"),
                timeoutMs: timeoutMs.default(30_000),
            }),
        )
        .mutation(({ ctx, input }) => {
            const userId = ctx.user.id;
            const mode = input.authMode;

            const endpoint = validateOutboundUrl(input.endpointUrl, env().allowPrivateUpstreamUrls);
            if (!endpoint.ok) invalid("endpointUrl", endpoint.message);

            const slug = serverSlugFrom(input.slug, input.name);
            const toolPrefix = validatedToolPrefix(userId, input.toolPrefix);
            const extraHeaders = parseExtraHeaders(input.extraHeadersJson, mode);
            const authInjection = authInjectionConfig(mode, input, extraHeaders);

            const newSecret = input.credentialId == null ? input.secret : null;
            const storedCredentialId = staticCredentialId(userId, mode, input.credentialId ?? null, newSecret !== null);

            const oauthClientId = mode === "oauth2" ? input.oauthClientId : null;
            const oauthClientSecret = mode === "oauth2" ? input.oauthClientSecret : null;
            if (oauthClientSecret && !oauthClientId) {
                invalid("oauthClientId", "Provide a pre-registered OAuth client ID when setting a client secret.");
            }

            let server: McpServer;
            try {
                server = db.transaction((tx) => {
                    let credentialId = storedCredentialId;
                    if (mode === "oauth2") {
                        credentialId = createOAuthCredential(userId, input.name, slugifyCredential(`${slug}-oauth`)).id;
                    } else if (newSecret && usesStaticSecret(mode)) {
                        const allowedHosts = allowedHostsForEndpoint(input.endpointUrl);
                        credentialId = createStaticSecret(userId, `${input.name} secret`, newSecret, allowedHosts).id;
                    }

                    return tx
                        .insert(mcpServers)
                        .values({
                            userId,
                            name: input.name,
                            slug,
                            toolPrefix,
                            endpointUrl: input.endpointUrl,
                            authMode: mode,
                            credentialId,
                            authInjectionConfig: authInjection,
                            oauthConfig: oauthClientId ? { clientId: oauthClientId } : null,
                            oauthClientSecret: oauthClientSecret ? encrypt(oauthClientSecret) : null,
                            defaultNewToolsMode: input.defaultNewToolsMode,
                            syncStatus: mode === "oauth2" ? "auth_required" : "pending",
                            timeoutMs: input.timeoutMs,
                        })
                        .returning()
                        .get();
                });
            } catch (error) {
                if (isUniqueViolation(error)) invalid("slug", DUPLICATE_SLUG);
                throw error;
            }

            // An OAuth server has nothing to list until the user has signed in to it.
            if (mode !== "oauth2") scheduleSync(server.id);

            return { id: server.id, message: "MCP server added." };
        }),

    /** Adds a server that `mcp-manager-bridge` runs on the developer's machine. */
    createLocal: protectedProcedure
        .input(
            z.object({
                name: requiredText(120),
                slug: optionalText(64),
                toolPrefix: optionalText(64),
                command: requiredText(512),
                argsText: optionalText(16_384),
                envText: optionalText(16_384),
                cwd: optionalText(512),
                credentialId: recordId.nullish(),
                secret: optionalText(8192),
                secretEnv: optionalText(128),
                localOnly: z.boolean().default(false),
                defaultNewToolsMode: newToolsMode.default("enable_all"),
                timeoutMs: timeoutMs.default(30_000),
            }),
        )
        .mutation(({ ctx, input }) => {
            const userId = ctx.user.id;
            const slug = serverSlugFrom(input.slug, input.name);
            const toolPrefix = validatedToolPrefix(userId, input.toolPrefix);
            const newSecret = input.credentialId == null && input.secretEnv ? input.secret : null;

            let server: McpServer;
            try {
                server = db.transaction((tx) => {
                    const { localConfig, credentialId } = localLaunchConfig(userId, {
                        ...input,
                        credentialId: newSecret
                            ? createStaticSecret(userId, `${input.name} secret`, newSecret).id
                            : (input.credentialId ?? null),
                    });

                    return tx
                        .insert(mcpServers)
                        .values({
                            userId,
                            name: input.name,
                            slug,
                            toolPrefix,
                            endpointUrl: "",
                            transportMode: "local_stdio",
                            authMode: "none",
                            credentialId,
                            authInjectionConfig: {},
                            localConfig,
                            defaultNewToolsMode: input.defaultNewToolsMode,
                            syncStatus: "pending",
                            timeoutMs: input.timeoutMs,
                        })
                        .returning()
                        .get();
                });
            } catch (error) {
                if (isUniqueViolation(error)) invalid("slug", DUPLICATE_SLUG);
                throw error;
            }

            return { id: server.id, message: "Local MCP server added. Assign it to a machine to run it." };
        }),

    /** A server's page: its settings, tools, credential, sharing, and where it is added. */
    get: protectedProcedure.input(z.object({ id: recordId })).query(({ ctx, input }) => {
        const userId = ctx.user.id;
        const server = ownedServer(userId, input.id);

        const tools = db
            .select()
            .from(mcpTools)
            .where(and(eq(mcpTools.mcpServerId, server.id), eq(mcpTools.userId, userId)))
            .orderBy(asc(mcpTools.isRemovedUpstream), asc(mcpTools.upstreamName))
            .all();

        const reports = isLocalServer(server)
            ? db
                  .select({ report: localToolDefinitions, machineName: machines.name })
                  .from(localToolDefinitions)
                  .innerJoin(mcpTools, eq(mcpTools.id, localToolDefinitions.mcpToolId))
                  .innerJoin(machines, eq(machines.id, localToolDefinitions.machineId))
                  .where(
                      and(
                          eq(localToolDefinitions.userId, userId),
                          eq(localToolDefinitions.isAvailable, true),
                          eq(mcpTools.mcpServerId, server.id),
                      ),
                  )
                  .orderBy(asc(machines.name))
                  .all()
            : [];
        const byTool = Map.groupBy(reports, ({ report }) => report.mcpToolId);
        const attachedCredential =
            server.credentialId === null
                ? undefined
                : db
                      .select({
                          id: credentials.id,
                          name: credentials.name,
                          kind: credentials.kind,
                          oauthStatus: credentials.oauthStatus,
                          oauthExpiresAt: credentials.oauthExpiresAt,
                          lastRefreshedAt: credentials.lastRefreshedAt,
                      })
                      .from(credentials)
                      .where(and(eq(credentials.id, server.credentialId), eq(credentials.userId, userId)))
                      .get();

        const linkedUsers = db.select({ total: count() }).from(mcpServers).where(eq(mcpServers.linkedServerId, server.id)).get();

        return {
            server: publicServer(server),
            tools: tools.map((tool) => ({
                ...toolRow(tool),
                reports: (byTool.get(tool.id) ?? []).map(({ report, machineName }) => ({
                    machineName,
                    machineId: report.machineId,
                    description: toolDescription(report.rawDefinition),
                    readOnlyHint: report.rawDefinition.annotations?.readOnlyHint === true,
                    change: definitionChange(report),
                })),
            })),
            credentials: staticCredentialOptions(userId),
            attachedCredential: attachedCredential ?? null,
            /** OAuth providers can only fetch this instance's client metadata from a public HTTPS address. */
            appHasPublicHttps: publicHttpsBaseUrl(env().appUrl) !== null,
            hasOauthClientSecret: server.oauthClientSecret !== null,
            sharedFrom: server.linkedServerId === null ? null : (sharedSourcesOf([server]).get(server.linkedServerId) ?? UNKNOWN_SOURCE),
            linkedUserCount: linkedUsers?.total ?? 0,
            placements: placements(userId, { mcpServerId: server.id }),
        };
    }),

    /**
     * Changes a remote server. Fields left out keep their value; null or a blank value clears a clearable one.
     * Local and linked servers only take `isEnabled` here: local launch settings have their own procedure,
     * and a linked server's connection belongs to the user who shares it.
     */
    updateRemote: protectedProcedure
        .input(
            z.object({
                id: recordId,
                name: z.string().max(120).optional(),
                endpointUrl: z.string().max(1024).optional(),
                authMode: authMode.optional(),
                credentialId: recordId.nullish(),
                headerName: clearableText(128),
                scheme: clearableText(64),
                queryParam: clearableText(128),
                extraHeadersJson: clearableText(8192),
                oauthClientId: clearableText(256),
                oauthClientSecret: clearableText(1024),
                isEnabled: z.boolean().optional(),
                defaultNewToolsMode: newToolsMode.optional(),
                timeoutMs: timeoutMs.optional(),
            }),
        )
        .mutation(async ({ ctx, input }) => {
            const userId = ctx.user.id;
            const server = ownedServer(userId, input.id);

            if (isLocalServer(server) || isLinkedServer(server)) {
                if (input.isEnabled !== undefined) {
                    db.update(mcpServers).set({ isEnabled: input.isEnabled }).where(eq(mcpServers.id, server.id)).run();
                }
                return { message: "MCP server updated." };
            }

            const name = input.name?.trim() || server.name;

            let endpointUrl = server.endpointUrl;
            if (input.endpointUrl?.trim()) {
                const endpoint = validateOutboundUrl(input.endpointUrl, env().allowPrivateUpstreamUrls);
                if (!endpoint.ok) invalid("endpointUrl", endpoint.message);
                endpointUrl = input.endpointUrl.trim();
            }
            const endpointChanged = endpointUrl !== server.endpointUrl;
            const mode = input.authMode ?? server.authMode;

            const current = server.authInjectionConfig;
            let extraHeaders = current.extraHeaders ?? {};
            if (input.extraHeadersJson !== undefined) extraHeaders = parseExtraHeaders(input.extraHeadersJson, mode);
            else validateExtraHeaders(extraHeaders, mode);

            const authFieldsSubmitted =
                input.authMode !== undefined ||
                input.headerName !== undefined ||
                input.scheme !== undefined ||
                input.queryParam !== undefined ||
                input.extraHeadersJson !== undefined;
            const authInjection = authFieldsSubmitted
                ? authInjectionConfig(
                      mode,
                      {
                          headerName: input.headerName === undefined ? (current.headerName ?? null) : input.headerName,
                          scheme: input.scheme === undefined ? (current.scheme ?? null) : input.scheme,
                          queryParam: input.queryParam === undefined ? (current.queryParam ?? null) : input.queryParam,
                      },
                      extraHeaders,
                  )
                : current;

            // The tokens of an OAuth sign-in belong to one endpoint, so they go when it changes.
            const leavingOAuth = server.authMode === "oauth2" && mode !== "oauth2";
            const resetOAuth = leavingOAuth || (mode === "oauth2" && endpointChanged);
            const keepsOAuthCredential = mode === "oauth2" && server.authMode === "oauth2" && server.credentialId !== null;

            let staticCredential = server.credentialId;
            if (mode !== "oauth2" && (authFieldsSubmitted || input.credentialId != null)) {
                staticCredential = staticCredentialId(userId, mode, input.credentialId ?? server.credentialId, false);
            }

            let oauthConfig: OAuthServerConfig | null = resetOAuth ? null : server.oauthConfig;
            let oauthClientSecret: string | null | undefined = resetOAuth ? null : undefined;
            if (mode === "oauth2") {
                if (input.oauthClientId) {
                    oauthConfig = { ...oauthConfig, clientId: input.oauthClientId };
                } else if (input.oauthClientId === null && oauthConfig) {
                    const { clientId: _cleared, ...rest } = oauthConfig;
                    oauthConfig = rest;
                }
                if (input.oauthClientSecret) oauthClientSecret = encrypt(input.oauthClientSecret);
            }

            const connectionChanged =
                endpointChanged ||
                mode !== server.authMode ||
                !isDeepStrictEqual(authInjection, current) ||
                staticCredential !== server.credentialId ||
                oauthClientSecret !== undefined ||
                !isDeepStrictEqual(oauthConfig, server.oauthConfig);
            const needsSignIn = mode === "oauth2" && (!keepsOAuthCredential || resetOAuth);
            const isEnabled = input.isEnabled ?? server.isEnabled;
            const syncStatus = connectionChanged ? (needsSignIn ? "auth_required" : "pending") : server.syncStatus;

            db.transaction((tx) => {
                const credentialId =
                    mode !== "oauth2"
                        ? staticCredential
                        : keepsOAuthCredential
                          ? server.credentialId
                          : createOAuthCredential(userId, name, slugifyCredential(`${server.slug}-oauth`)).id;

                tx.update(mcpServers)
                    .set({
                        name,
                        endpointUrl,
                        authMode: mode,
                        credentialId,
                        authInjectionConfig: authInjection,
                        oauthConfig,
                        ...(oauthClientSecret === undefined ? {} : { oauthClientSecret }),
                        isEnabled,
                        defaultNewToolsMode: input.defaultNewToolsMode ?? server.defaultNewToolsMode,
                        syncStatus,
                        ...(connectionChanged && { lastSyncError: null }),
                        timeoutMs: input.timeoutMs ?? server.timeoutMs,
                    })
                    .where(and(eq(mcpServers.id, server.id), eq(mcpServers.userId, userId)))
                    .run();

                if (connectionChanged) {
                    tx.delete(mcpCatalogs)
                        .where(and(eq(mcpCatalogs.mcpServerId, server.id), eq(mcpCatalogs.userId, userId)))
                        .run();
                }
                if (leavingOAuth && server.credentialId !== null) {
                    tx.delete(credentials).where(ownOAuthCredential(userId, server.credentialId)).run();
                } else if (resetOAuth && credentialId !== null) {
                    tx.update(credentials)
                        .set({
                            secretPayload: sealPayload({ type: "oauth2", stored: null }),
                            oauthStatus: "disconnected",
                            oauthExpiresAt: null,
                        })
                        .where(ownOAuthCredential(userId, credentialId))
                        .run();
                }
            });

            await sessionPool.evictServer(server.id);
            if (isEnabled && syncStatus === "pending" && (connectionChanged || !server.isEnabled)) scheduleSync(server.id);
            return { message: "MCP server updated." };
        }),

    /** Changes how the bridge launches a local server. Fields left out keep their value; null clears one. */
    updateLocal: protectedProcedure
        .input(
            z.object({
                id: recordId,
                name: requiredText(120),
                command: requiredText(512),
                argsText: clearableText(16_384),
                envText: clearableText(16_384),
                cwd: clearableText(512),
                credentialId: recordId.nullable().optional(),
                secretEnv: clearableText(128),
                localOnly: z.boolean().default(false),
                defaultNewToolsMode: newToolsMode.optional(),
                timeoutMs: timeoutMs.optional(),
            }),
        )
        .mutation(({ ctx, input }) => {
            const userId = ctx.user.id;
            const server = ownedServer(userId, input.id);
            if (!isLocalServer(server)) notFound("MCP server");

            const current: LocalServerConfig = server.localConfig ?? { command: "", args: [] };
            const { localConfig, credentialId } = localLaunchConfig(userId, {
                command: input.command,
                argsText: input.argsText === undefined ? current.args.join("\n") : input.argsText,
                envText: input.envText === undefined ? formatEnv(current.env) : input.envText,
                cwd: input.cwd === undefined ? (current.cwd ?? null) : input.cwd,
                secretEnv: input.secretEnv === undefined ? (current.secretEnv ?? null) : input.secretEnv,
                credentialId: input.credentialId === undefined ? server.credentialId : input.credentialId,
                localOnly: input.localOnly,
            });
            const becomesLocalOnly = input.localOnly && current.localOnly !== true;

            db.transaction((tx) => {
                tx.update(mcpServers)
                    .set({
                        name: input.name,
                        credentialId,
                        localConfig,
                        defaultNewToolsMode: input.defaultNewToolsMode ?? server.defaultNewToolsMode,
                        timeoutMs: input.timeoutMs ?? server.timeoutMs,
                        // A server that turns local-only must not leave the tools it reported earlier behind.
                        ...(becomesLocalOnly
                            ? {
                                  holdChanges: false,
                                  syncStatus: "pending" as const,
                                  detectedProtocolVersion: null,
                                  lastSyncedAt: null,
                                  lastSyncError: null,
                              }
                            : {}),
                    })
                    .where(eq(mcpServers.id, server.id))
                    .run();

                if (becomesLocalOnly) tx.delete(mcpTools).where(eq(mcpTools.mcpServerId, server.id)).run();
            });
            if (becomesLocalOnly) refreshToolNames(userId);

            return { message: "Local MCP server updated." };
        }),

    delete: protectedProcedure.input(z.object({ id: recordId })).mutation(async ({ ctx, input }) => {
        const userId = ctx.user.id;
        const server = ownedServer(userId, input.id);

        db.transaction((tx) => {
            tx.delete(mcpServers).where(eq(mcpServers.id, server.id)).run();
            if (server.authMode === "oauth2" && server.credentialId !== null) {
                tx.delete(credentials).where(ownOAuthCredential(userId, server.credentialId)).run();
            }
        });

        await sessionPool.evictServer(server.id);
        // A tool that shared its name with one of the deleted server's tools is unique again.
        refreshToolNames(userId);

        return { message: "MCP server deleted." };
    }),

    /** The server's own switch: off takes all of its tools away from every agent. */
    setEnabled: protectedProcedure.input(z.object({ id: recordId, isEnabled: z.boolean() })).mutation(async ({ ctx, input }) => {
        const server = ownedServer(ctx.user.id, input.id);

        db.update(mcpServers)
            .set({ isEnabled: input.isEnabled })
            .where(and(eq(mcpServers.id, server.id), eq(mcpServers.userId, ctx.user.id)))
            .run();
        if (!isLocalServer(server) && !isLinkedServer(server)) {
            await sessionPool.evictServer(server.id);
            if (input.isEnabled && !server.isEnabled && server.syncStatus === "pending") scheduleSync(server.id);
        }

        return { message: "MCP server updated." };
    }),

    /** Sets or clears what a server's tools are prefixed with, and renames its tools to match. */
    setToolPrefix: protectedProcedure
        .input(z.object({ id: recordId, toolPrefix: z.string().max(64).nullish() }))
        .mutation(({ ctx, input }) => {
            const server = ownedServer(ctx.user.id, input.id);
            const toolPrefix = validatedToolPrefix(ctx.user.id, input.toolPrefix, server.id);

            db.update(mcpServers).set({ toolPrefix }).where(eq(mcpServers.id, server.id)).run();
            refreshToolNames(ctx.user.id);

            return {
                message: toolPrefix
                    ? `Tools of ${server.name} are now named ${toolPrefix}__….`
                    : `Tools of ${server.name} now go by their own names.`,
            };
        }),

    /** Offers a server to every other user: with the owner's credentials, as a template to copy, or not at all. */
    setShareMode: protectedProcedure
        .input(z.object({ id: recordId, mode: z.enum(SHARE_MODES, { error: "Choose how to share this server." }) }))
        .mutation(({ ctx, input }) => {
            const server = ownedServer(ctx.user.id, input.id);
            if (isLinkedServer(server)) notFound("MCP server");

            // A local server with credentials would let other users' agents run commands on this user's machines.
            if (input.mode === "with_credentials" && isLocalServer(server)) {
                invalid("mode", "A local server can only be shared as a template.");
            }

            db.update(mcpServers).set({ shareMode: input.mode }).where(eq(mcpServers.id, server.id)).run();
            syncLinkedServers(server.id);

            const messages = {
                with_credentials: `${server.name} is now shared with all users, with your credentials.`,
                template: `${server.name} is now offered to all users as a template. They bring their own credentials.`,
                off: `${server.name} is no longer shared.`,
            };
            return { message: messages[input.mode] };
        }),

    /** Adds a server another user shares with their credentials to the current user's own servers. */
    link: protectedProcedure.input(z.object({ id: recordId })).mutation(({ ctx, input }) => {
        const source = db.select().from(mcpServers).where(eq(mcpServers.id, input.id)).get();
        if (!source || !isOfferedToOthers(source) || source.userId === ctx.user.id) notFound("MCP server");

        const existing = db
            .select({ id: mcpServers.id })
            .from(mcpServers)
            .where(and(eq(mcpServers.userId, ctx.user.id), eq(mcpServers.linkedServerId, source.id)))
            .get();
        if (existing) return { id: existing.id, message: null };

        const linked = linkSharedServer(ctx.user, source);
        return { id: linked.id, message: `${linked.name} added. Assign it to a machine or project to use it.` };
    }),

    /** Fetches the server's tool list now. */
    sync: protectedProcedure.input(z.object({ id: recordId })).mutation(async ({ ctx, input }) => {
        const server = ownedServer(ctx.user.id, input.id);
        const outcome = await syncTools(server.id);

        let message: string;
        if (isLocalServer(server)) message = outcome.error ?? "";
        else if (outcome.status === "ok") message = `Synced ${outcome.toolCount} tool(s) from ${server.name}.`;
        else message = `Sync failed: ${outcome.error ?? "Failed to sync tools from upstream MCP server."}`;

        return { ...outcome, message };
    }),

    agentSettings: protectedProcedure
        .input(
            z.object({
                id: recordId,
                agentHint: optionalText(500),
                holdChanges: z.boolean(),
                offerPrompts: z.boolean(),
                offerResources: z.boolean(),
            }),
        )
        .mutation(({ ctx, input }) => {
            const server = ownedServer(ctx.user.id, input.id);
            if (isLinkedServer(server) && (input.offerPrompts || input.offerResources))
                invalid("id", "Only the owner can publish this server's prompts and resources.");
            if (isLocalOnlyServer(server) && input.holdChanges) invalid("holdChanges", "Local-only tools stay on the machine.");
            const { id, ...settings } = input;
            const catalogChanged =
                !isLocalServer(server) && (input.offerPrompts !== server.offerPrompts || input.offerResources !== server.offerResources);
            const refresh =
                catalogChanged &&
                (input.offerPrompts || input.offerResources || server.syncStatus === "pending") &&
                server.syncStatus !== "auth_required";
            db.transaction((tx) => {
                tx.update(mcpServers)
                    .set({ ...settings, ...(refresh && { syncStatus: "pending" as const, lastSyncError: null }) })
                    .where(and(eq(mcpServers.id, id), eq(mcpServers.userId, ctx.user.id)))
                    .run();
                if (catalogChanged) {
                    tx.delete(mcpCatalogs)
                        .where(and(eq(mcpCatalogs.mcpServerId, id), eq(mcpCatalogs.userId, ctx.user.id)))
                        .run();
                }
            });
            if (refresh && server.isEnabled) scheduleSync(id);
            return { message: "Agent settings saved." };
        }),

    approveDefinition: protectedProcedure
        .input(z.object({ toolId: recordId, machineId: recordId.optional(), revision: z.string() }))
        .mutation(({ ctx, input }) => {
            const owned = and(eq(mcpTools.id, input.toolId), eq(mcpTools.userId, ctx.user.id));
            const tool = db.select().from(mcpTools).where(owned).get();
            if (!tool || tool.isRemovedUpstream) notFound("Change");
            const local =
                input.machineId === undefined
                    ? undefined
                    : and(
                          eq(localToolDefinitions.userId, ctx.user.id),
                          eq(localToolDefinitions.mcpToolId, tool.id),
                          eq(localToolDefinitions.machineId, input.machineId),
                          eq(localToolDefinitions.isAvailable, true),
                      );
            const report = local ? db.select().from(localToolDefinitions).where(local).get() : tool;
            if (!report?.pendingDefinition) notFound("Change");
            if (definitionRevision(report.pendingDefinition) !== input.revision) {
                throw new TRPCError({ code: "CONFLICT", message: "This definition changed again. Refresh and review the latest version." });
            }
            const accepted = { rawDefinition: report.pendingDefinition, previousDefinition: report.rawDefinition, pendingDefinition: null };
            if (local) {
                db.update(localToolDefinitions).set(accepted).where(local).run();
            } else {
                db.update(mcpTools).set(accepted).where(owned).run();
                syncLinkedServers(tool.mcpServerId);
            }
            return { message: "Definition approved." };
        }),

    /** Switches one tool on or off on its server, for every machine and project alike. */
    setToolEnabled: protectedProcedure.input(z.object({ toolId: recordId, isEnabled: z.boolean() })).mutation(({ ctx, input }) => {
        const tool = db
            .select({ id: mcpTools.id, mcpServerId: mcpTools.mcpServerId })
            .from(mcpTools)
            .where(and(eq(mcpTools.id, input.toolId), eq(mcpTools.userId, ctx.user.id)))
            .get();
        if (!tool) notFound("Tool");

        db.update(mcpTools).set({ isEnabled: input.isEnabled }).where(eq(mcpTools.id, tool.id)).run();
        // A shared server only offers the tools its owner has enabled, so linked copies follow this switch.
        syncLinkedServers(tool.mcpServerId);

        return { message: input.isEnabled ? "Tool enabled." : "Tool disabled." };
    }),

    /**
     * Deletes tools the server no longer lists: one of them, or all. Until then they are kept with their switch
     * in case they come back, so a deleted one that does is a new tool.
     */
    deleteRemovedTools: protectedProcedure.input(z.object({ id: recordId, toolId: recordId.optional() })).mutation(({ ctx, input }) => {
        const server = ownedServer(ctx.user.id, input.id);
        const deleted = db
            .delete(mcpTools)
            .where(
                and(
                    eq(mcpTools.userId, ctx.user.id),
                    eq(mcpTools.mcpServerId, server.id),
                    eq(mcpTools.isRemovedUpstream, true),
                    input.toolId === undefined ? undefined : eq(mcpTools.id, input.toolId),
                ),
            )
            .returning({ name: mcpTools.exposedName })
            .all();
        if (deleted.length === 0) notFound("Removed tool");
        // A tool that shared its name with a deleted one is unique again.
        refreshToolNames(ctx.user.id);

        return { message: deleted.length === 1 ? `${deleted[0]!.name} deleted.` : `${deleted.length} removed tools deleted.` };
    }),

    /** Starts signing in to the server's OAuth provider. The browser goes to the returned URL. */
    startOAuth: protectedProcedure.input(z.object({ id: recordId })).mutation(async ({ ctx, input }) => {
        let server = ownedServer(ctx.user.id, input.id);

        if (server.authMode !== "oauth2") refuse("Switch this MCP server to OAuth 2.1 authentication first.");
        const endpoint = validateOutboundUrl(server.endpointUrl, env().allowPrivateUpstreamUrls);
        if (!endpoint.ok) refuse(`Invalid endpoint URL: ${endpoint.message}`);

        if (server.credentialId === null) {
            const credential = createOAuthCredential(ctx.user.id, server.name, slugifyCredential(`${server.slug}-oauth-${server.id}`));
            server = db.update(mcpServers).set({ credentialId: credential.id }).where(eq(mcpServers.id, server.id)).returning().get();
        }

        try {
            return { url: await startOAuthFlow(ctx.user, server) };
        } catch (error) {
            if (error instanceof UpstreamMcpError) refuse(`OAuth initialization failed: ${error.message}`);
            throw error;
        }
    }),
});

function refuse(message: string): never {
    throw new TRPCError({ code: "BAD_REQUEST", message });
}

function ownOAuthCredential(userId: number, credentialId: number) {
    return and(eq(credentials.id, credentialId), eq(credentials.userId, userId), eq(credentials.kind, "oauth2"));
}
