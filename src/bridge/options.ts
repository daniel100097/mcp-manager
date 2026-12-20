import { parseArgs } from "node:util";
import { detectProject } from "./project";

export const USAGE = `Usage: mcp-manager-bridge [OPTIONS]

Runs a stdio MCP server that proxies your mcp-manager gateway and runs the
local MCP servers assigned to this machine.

Options:
  --url <URL>        mcp-manager base URL             [env: MCP_MANAGER_URL]
  --token <TOKEN>    Machine token                    [env: MCP_MANAGER_TOKEN]
  --agent <NAME>     Name of the agent, e.g. codex    [env: MCP_MANAGER_AGENT]
  --project <KEY>    Project key; by default the git repository's name, the
                     same for all of its worktrees   [env: MCP_MANAGER_PROJECT]
  --check            Test the gateway and start each assigned local server, then exit
  --version          Print the bridge version
  -h, --help         Print this help`;

export interface Options {
    check?: boolean;
    /** Base URL of the mcp-manager instance, without a trailing slash or `/mcp`. */
    url: string;
    token: string;
    /** Who the remote attributes this bridge's calls to. It refuses clients it cannot name. */
    agent: string;
    project: string | null;
    /** Where the project lives on this machine, shown next to the project on the remote. */
    projectPath: string | null;
}

/** A mistake in the command line or environment, with the usage text to print. */
export class UsageError extends Error {}

const FLAGS = {
    url: { type: "string" },
    token: { type: "string" },
    agent: { type: "string" },
    project: { type: "string" },
    check: { type: "boolean" },
} as const;

/** Reads flags first and falls back to `MCP_MANAGER_*` environment variables. */
export function parseOptions(args: string[], env: (name: string) => string | undefined): Options {
    const { values, tokens } = parseArgs({ args, options: FLAGS, strict: false, tokens: true });
    for (const token of tokens) {
        if (token.kind !== "option" || !Object.hasOwn(FLAGS, token.name)) {
            const flag = token.kind === "option" ? token.rawName : args[token.index];
            throw new UsageError(`Unknown option \`${flag}\`.\n\n${USAGE}`);
        }
        if (token.name === "check") {
            if (token.value !== undefined) throw new UsageError(`Option \`--check\` takes no value.\n\n${USAGE}`);
        } else if (token.value === undefined) throw new UsageError(`Option \`${token.rawName}\` needs a value.\n\n${USAGE}`);
    }

    const setting = (flag: keyof typeof FLAGS, name: string): string | null => {
        const value = values[flag] ?? env(name);
        return typeof value === "string" ? value.trim() || null : null;
    };

    const url = setting("url", "MCP_MANAGER_URL");
    if (!url) throw new UsageError(`Set --url or MCP_MANAGER_URL to your mcp-manager URL.\n\n${USAGE}`);

    const token = setting("token", "MCP_MANAGER_TOKEN");
    if (!token) throw new UsageError(`Set --token or MCP_MANAGER_TOKEN to a machine token.\n\n${USAGE}`);

    const agent = setting("agent", "MCP_MANAGER_AGENT");
    if (!agent) {
        throw new UsageError(`Set --agent or MCP_MANAGER_AGENT to the name of the connecting agent, e.g. claude-code.\n\n${USAGE}`);
    }

    return {
        ...(values.check && { check: true }),
        url: normalizeBaseUrl(url),
        token,
        agent,
        project: setting("project", "MCP_MANAGER_PROJECT"),
        projectPath: null,
    };
}

/**
 * Fills in the project from the repository containing `directory` unless one was given. Linked
 * worktrees count as their repository, so they do not show up as projects of their own.
 */
export function inDirectory(options: Options, directory: string): Options {
    const repository = detectProject(directory);

    return {
        ...options,
        project: options.project ?? repository?.key ?? null,
        projectPath: repository?.path ?? (options.project ? directory : null),
    };
}

/** Accepts the base URL or the `/mcp` endpoint copied from a connect snippet. */
function normalizeBaseUrl(raw: string): string {
    let parsed: URL;
    try {
        parsed = new URL(raw);
    } catch (error) {
        throw new UsageError(`\`${raw}\` is not a valid URL: ${error instanceof Error ? error.message : error}`);
    }
    if (!["http:", "https:"].includes(parsed.protocol) || !parsed.hostname) {
        throw new UsageError(`\`${raw}\` must be an http(s) URL.`);
    }

    const path = parsed.pathname.replace(/\/+$/, "");
    return parsed.origin + (path.endsWith("/mcp") ? path.slice(0, -"/mcp".length) : path);
}
