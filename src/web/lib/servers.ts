/** How an MCP server is described in lists, from the fields every server payload carries. */

interface LocalConfig {
    command: string;
    args: string[];
    localOnly?: boolean;
}

export function isLocalServer(server: { transportMode?: string | null }): boolean {
    return server.transportMode === "local_stdio";
}

/** Whether the server's tools and calls stay on the machine, unknown to this application. */
export function isLocalOnlyServer(server: { transportMode?: string | null; localConfig?: LocalConfig | null }): boolean {
    return isLocalServer(server) && server.localConfig?.localOnly === true;
}

export function formatLocalCommand(config: LocalConfig | null | undefined): string {
    return config ? [config.command, ...config.args].join(" ") : "No command configured";
}
