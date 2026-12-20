import type { Client, GetPromptRequest, Prompt, Resource, ResourceTemplateType } from "@modelcontextprotocol/client";
import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { matchesResourceTemplate } from "../server/domain/mcp";
import { generateExposedName } from "../server/domain/naming";
import type { LocalServerLaunch } from "./remote";

interface Source {
    client: Client;
    launch?: LocalServerLaunch;
    timeout: number;
}

const unavailable = () => new ProtocolError(ProtocolErrorCode.InvalidParams, "Not available in this context.");

/** A catalog for one request. A private name, URI or argument may only go to the server that advertised it. */
export class Catalog {
    constructor(
        private readonly sources: Source[],
        private readonly signal: AbortSignal,
    ) {}

    private async entries<T>(capability: "prompts" | "resources", list: (source: Source) => Promise<T[]>) {
        const lists = await Promise.all(
            this.sources.map(async (source) => {
                if (!source.client.getServerCapabilities()?.[capability]) return [];
                if (source.launch && !(capability === "prompts" ? source.launch.offerPrompts : source.launch.offerResources)) return [];
                try {
                    const items = await list(source);
                    return items.map((item) => ({ source, item }));
                } catch (error) {
                    // The gateway can lose its last assignment for this capability after our handshake.
                    if (error instanceof ProtocolError && error.code === ProtocolErrorCode.MethodNotFound) return [];
                    throw error;
                }
            }),
        );
        return lists.flat();
    }

    private async promptRoutes() {
        const prompts = await this.entries(
            "prompts",
            async ({ client, timeout }) => (await client.listPrompts({}, { timeout, signal: this.signal, cacheMode: "refresh" })).prompts,
        );
        const names = new Set<string>();
        // Gateway names are reserved first. Local names are stable even if another child stops.
        return prompts.map(({ source, item: prompt }) => {
            const { launch } = source;
            const name = launch ? generateExposedName(launch.toolPrefix || launch.slug, prompt.name, names) : prompt.name;
            names.add(name);
            return { source, upstreamName: prompt.name, prompt: { ...prompt, name } };
        });
    }

    async listPrompts(): Promise<{ prompts: Prompt[] }> {
        return { prompts: (await this.promptRoutes()).map(({ prompt }) => prompt) };
    }

    async getPrompt(params: GetPromptRequest["params"]) {
        const route = (await this.promptRoutes()).find(({ prompt }) => prompt.name === params.name);
        if (!route) throw unavailable();
        const { messages, description } = await route.source.client.getPrompt(
            { name: route.upstreamName, arguments: params.arguments },
            { timeout: route.source.timeout, signal: this.signal },
        );
        return { messages, description };
    }

    private async resourceRoutes<T extends Resource | ResourceTemplateType>(
        list: (source: Source) => Promise<T[]>,
        key: (item: T) => string,
    ) {
        const routes = new Map<string, { source: Source; item: T } | null>();
        for (const route of await this.entries("resources", list)) {
            const uri = key(route.item);
            routes.set(uri, routes.has(uri) ? null : route);
        }
        return routes;
    }

    private resources() {
        return this.resourceRoutes(
            async ({ client, timeout }) =>
                (await client.listResources({}, { timeout, signal: this.signal, cacheMode: "refresh" })).resources,
            (item) => item.uri,
        );
    }

    private templates() {
        return this.resourceRoutes(
            async ({ client, timeout }) =>
                (await client.listResourceTemplates({}, { timeout, signal: this.signal, cacheMode: "refresh" })).resourceTemplates,
            (item) => item.uriTemplate,
        );
    }

    async listResources() {
        return { resources: [...(await this.resources()).values()].flatMap((route) => (route ? [route.item] : [])) };
    }

    async listTemplates() {
        return { resourceTemplates: [...(await this.templates()).values()].flatMap((route) => (route ? [route.item] : [])) };
    }

    async readResource(uri: string) {
        const exact = (await this.resources()).get(uri);
        if (exact === null) throw unavailable();
        let source = exact?.source;
        if (!source) {
            for (const [template, route] of await this.templates()) {
                if (!matchesResourceTemplate(template, uri)) continue;
                if (!route || (source && source !== route.source)) throw unavailable();
                source = route.source;
            }
        }
        if (!source) throw unavailable();
        const { contents } = await source.client.readResource(
            { uri },
            { timeout: source.timeout, signal: this.signal, cacheMode: "refresh" },
        );
        return { contents };
    }
}
