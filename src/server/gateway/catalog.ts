import { type GetPromptRequest, ProtocolError, ProtocolErrorCode, type Server } from "@modelcontextprotocol/server";
import { and, eq, isNull, or } from "drizzle-orm";
import { failureKind } from "../audit";
import { db, type McpServer, mcpCatalogs, mcpServers } from "../db";
import { matchesResourceTemplate } from "../domain/mcp";
import { generateExposedName } from "../domain/naming";
import { isAssigned } from "../domain/policy";
import { sessionPool, UpstreamMcpError } from "../upstream/client";
import { elapsedMs, type GatewayContext, killSwitchReason, logActivity, policyInput } from "./context";

export function catalogFor(gateway: GatewayContext, signal: AbortSignal) {
    const policy = policyInput(gateway);
    const servers = db
        .select({ server: mcpServers, catalog: mcpCatalogs })
        .from(mcpServers)
        .leftJoin(mcpCatalogs, and(eq(mcpCatalogs.mcpServerId, mcpServers.id), eq(mcpCatalogs.userId, gateway.userId)))
        .where(
            and(
                eq(mcpServers.userId, gateway.userId),
                eq(mcpServers.isEnabled, true),
                isNull(mcpServers.linkedServerId),
                eq(mcpServers.transportMode, "streamable_http"),
                or(eq(mcpServers.offerPrompts, true), eq(mcpServers.offerResources, true)),
            ),
        )
        .orderBy(mcpServers.id)
        .all()
        .filter(({ server }) => isAssigned(policy, { mcpServerId: server.id }));
    const capabilities = {
        ...(servers.some(({ server }) => server.offerPrompts) && { prompts: {} }),
        ...(servers.some(({ server }) => server.offerResources) && { resources: {} }),
    };

    const names = new Set<string>();
    const prompts = servers.flatMap(({ server, catalog }) =>
        server.offerPrompts && catalog
            ? catalog.prompts.map((prompt) => {
                  const name = generateExposedName(server.toolPrefix || server.slug, prompt.name, names);
                  names.add(name);
                  return { server, prompt: { ...prompt, name }, upstreamName: prompt.name };
              })
            : [],
    );
    const resources = servers.flatMap(({ server, catalog }) =>
        server.offerResources && catalog ? catalog.resources.map((item) => ({ server, item })) : [],
    );
    const templates = servers.flatMap(({ server, catalog }) =>
        server.offerResources && catalog ? catalog.templates.map((item) => ({ server, item })) : [],
    );

    async function run<T>(method: string, server: McpServer | undefined, work: () => Promise<T>, name?: string) {
        const started = performance.now();
        const log = {
            mcpMethod: method,
            toolName: name,
            mcpServerId: server?.id,
            serverSlug: server?.slug,
            targetKind: server ? ("mcp_server" as const) : ("builtin" as const),
        };
        if (killSwitchReason(gateway) || (!server && !method.endsWith("/list"))) {
            logActivity(gateway, { ...log, status: "denied", durationMs: elapsedMs(started) });
            throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Not available in this context.");
        }
        try {
            const result = await work();
            logActivity(gateway, { ...log, status: "ok", durationMs: elapsedMs(started) });
            return result;
        } catch (error) {
            logActivity(gateway, { ...log, status: "error", errorKind: failureKind(error), durationMs: elapsedMs(started) });
            throw new ProtocolError(
                ProtocolErrorCode.InternalError,
                error instanceof UpstreamMcpError ? error.message : "Upstream request failed.",
            );
        }
    }

    function getPrompt(params: GetPromptRequest["params"], sdkSignal: AbortSignal) {
        const route = prompts.find(({ prompt }) => prompt.name === params.name);
        return run(
            "prompts/get",
            route?.server,
            async () => {
                const { messages, description } = await sessionPool.catalog(
                    route!.server,
                    (client, options) => client.getPrompt({ name: route!.upstreamName, arguments: params.arguments }, options),
                    AbortSignal.any([signal, sdkSignal]),
                );
                return { messages, description };
            },
            route?.prompt.name,
        );
    }

    function readResource(uri: string, sdkSignal: AbortSignal) {
        const exact = resources.filter(({ item }) => item.uri === uri);
        const routes = exact.length ? exact : templates.filter(({ item }) => matchesResourceTemplate(item.uriTemplate, uri));
        const owners = new Set(routes.map((route) => route.server));
        const source = owners.size === 1 ? routes[0]!.server : undefined;
        return run("resources/read", source, async () => {
            const { contents } = await sessionPool.catalog(
                source!,
                (client, options) => client.readResource({ uri }, options),
                AbortSignal.any([signal, sdkSignal]),
            );
            return { contents };
        });
    }

    function register(server: Server) {
        if (capabilities.prompts) {
            server.setRequestHandler("prompts/list", () =>
                run("prompts/list", undefined, async () => ({ prompts: prompts.map(({ prompt }) => prompt) })),
            );
            server.setRequestHandler("prompts/get", ({ params }, ctx) => getPrompt(params, ctx.mcpReq.signal));
        }
        if (capabilities.resources) {
            server.setRequestHandler("resources/list", () =>
                run("resources/list", undefined, async () => ({ resources: unique(resources, (item) => item.uri) })),
            );
            server.setRequestHandler("resources/templates/list", () =>
                run("resources/templates/list", undefined, async () => ({
                    resourceTemplates: unique(templates, (item) => item.uriTemplate),
                })),
            );
            server.setRequestHandler("resources/read", ({ params }, ctx) => readResource(params.uri, ctx.mcpReq.signal));
        }
    }
    return { capabilities, register };
}

/** An ambiguous URI must never send a read to an arbitrary server. */
function unique<T>(items: { item: T }[], key: (item: T) => string) {
    const known = new Map<string, T | null>();
    for (const { item } of items) {
        const uri = key(item);
        known.set(uri, known.has(uri) ? null : item);
    }
    return [...known.values()].filter((item) => item !== null);
}
