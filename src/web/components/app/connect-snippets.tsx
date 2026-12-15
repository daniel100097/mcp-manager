import { CopyableCode } from "@/components/app/copy-button";
import { Button } from "@/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";

export const KNOWN_AGENTS = [
    { slug: "claude-code", label: "Claude Code" },
    { slug: "codex", label: "Codex" },
    { slug: "cursor", label: "Cursor" },
    { slug: "opencode", label: "OpenCode" },
    { slug: "antigravity", label: "Antigravity" },
    { slug: "t3-code", label: "T3 Code" },
    { slug: "generic", label: "Other client" },
] as const;

/** Placeholder agent name for clients that are not in the list. The gateway rejects unnamed clients. */
const OTHER_AGENT_NAME = "my-agent";
const OTHER_AGENT_NOTE = `Replace ${OTHER_AGENT_NAME} with a name for your client. The gateway rejects clients that do not name themselves.`;

/** How a config file refers to the token in the environment, so the token itself stays out of the file. */
// biome-ignore lint/suspicious/noTemplateCurlyInString: the literal text agents expand, not a placeholder of ours
const TOKEN_ENV_REFERENCE = "${MCP_MANAGER_TOKEN}";

export function formatAgent(slug: string | null | undefined): string {
    if (!slug) return "Unknown agent";
    const known = KNOWN_AGENTS.find((agent) => agent.slug === slug);
    if (known) return known.label;
    if (slug === "web-playground") return "Tool Tester";
    return slug
        .split("-")
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join(" ");
}

export function buildEndpointUrl(baseUrl: string, agent: string, projectKey?: string | null) {
    const params = new URLSearchParams();
    params.set("agent", agent && agent !== "generic" ? agent : OTHER_AGENT_NAME);
    if (projectKey && projectKey.trim() !== "") {
        params.set("project", projectKey.trim().toLowerCase());
    }
    return `${baseUrl}?${params.toString()}`;
}

export type ConnectMode = "remote" | "bridge";

/** The agents a snippet can be shown for, as a row of buttons. */
export function AgentPicker({ value, onChange }: { value: string; onChange: (slug: string) => void }) {
    return (
        <fieldset className="flex min-w-0 flex-wrap gap-1.5">
            <legend className="sr-only">Target agent</legend>
            {KNOWN_AGENTS.map((agent) => (
                <Button
                    key={agent.slug}
                    type="button"
                    size="sm"
                    variant={value === agent.slug ? "default" : "secondary"}
                    aria-pressed={value === agent.slug}
                    onClick={() => onChange(agent.slug)}
                >
                    {agent.label}
                </Button>
            ))}
        </fieldset>
    );
}

/** Chooses between the remote endpoint and the bridge started on the machine. */
export function ConnectModeToggle({ value, onChange }: { value: ConnectMode; onChange: (mode: ConnectMode) => void }) {
    return (
        <ToggleGroup
            type="single"
            variant="outline"
            size="sm"
            aria-label="How the agent connects"
            value={value}
            // Radix reports an empty value when the pressed item is clicked again; one mode always stays chosen.
            onValueChange={(next) => next && onChange(next as ConnectMode)}
        >
            <ToggleGroupItem value="remote">Remote endpoint</ToggleGroupItem>
            <ToggleGroupItem value="bridge">Local bridge</ToggleGroupItem>
        </ToggleGroup>
    );
}

/** Snippets that launch `mcp-manager-bridge` as a stdio server, for agents that also need this machine's local tools. */
function bridgeSnippet(
    mcpUrl: string,
    agent: string,
    projectKey: string | null | undefined,
    token: string | null,
): { title: string; snippet: string; note: string } {
    const baseUrl = mcpUrl.replace(/\/mcp\/?$/, "");
    const args = ["--agent", agent && agent !== "generic" ? agent : OTHER_AGENT_NAME];
    if (projectKey && projectKey.trim() !== "") {
        args.push("--project", projectKey.trim().toLowerCase());
    }
    const inheritNote =
        "The bridge reads MCP_MANAGER_TOKEN from the environment your agent starts in, so the token stays out of config files.";

    switch (agent) {
        case "claude-code":
            return {
                title: "Claude Code CLI command",
                snippet: [
                    "claude mcp add mcpm \\",
                    `  -e MCP_MANAGER_URL=${baseUrl} \\`,
                    ...(token ? [`  -e MCP_MANAGER_TOKEN=${token} \\`] : []),
                    `  -- mcp-manager-bridge ${args.join(" ")}`,
                ].join("\n"),
                note: inheritNote,
            };
        case "codex":
            return {
                title: "Codex (~/.codex/config.toml)",
                snippet: [
                    "[mcp_servers.mcpm]",
                    'command = "mcp-manager-bridge"',
                    `args = [${args.map((arg) => `"${arg}"`).join(", ")}]`,
                    token
                        ? `env = { MCP_MANAGER_URL = "${baseUrl}", MCP_MANAGER_TOKEN = "${token}" }`
                        : `env = { MCP_MANAGER_URL = "${baseUrl}" }\nenv_vars = ["MCP_MANAGER_TOKEN"]`,
                ].join("\n"),
                note: inheritNote,
            };
        case "opencode":
            return {
                title: "OpenCode (opencode.json)",
                snippet: JSON.stringify(
                    {
                        mcp: {
                            mcpm: {
                                type: "local",
                                command: ["mcp-manager-bridge", ...args],
                                environment: {
                                    MCP_MANAGER_URL: baseUrl,
                                    MCP_MANAGER_TOKEN: token ?? "{env:MCP_MANAGER_TOKEN}",
                                },
                            },
                        },
                    },
                    null,
                    2,
                ),
                note: inheritNote,
            };
        case "cursor":
        case "antigravity":
            return {
                title: agent === "cursor" ? "Cursor (.cursor/mcp.json)" : "Antigravity (~/.gemini/config/mcp_config.json)",
                snippet: JSON.stringify(
                    {
                        mcpServers: {
                            mcpm: {
                                command: "mcp-manager-bridge",
                                args,
                                env: {
                                    MCP_MANAGER_URL: baseUrl,
                                    ...(token ? { MCP_MANAGER_TOKEN: token } : {}),
                                },
                            },
                        },
                    },
                    null,
                    2,
                ),
                note: "GUI-launched apps may not inherit shell env vars—use the inline token if the bridge reports a missing MCP_MANAGER_TOKEN.",
            };
        default:
            return {
                title: agent === "t3-code" ? "T3 Code (Settings → Tools → MCP servers)" : "Any stdio MCP client",
                snippet: [
                    `Command: mcp-manager-bridge ${args.join(" ")}`,
                    `Environment: MCP_MANAGER_URL=${baseUrl}`,
                    `             MCP_MANAGER_TOKEN=${token ?? "<YOUR_MACHINE_TOKEN>"}`,
                ].join("\n"),
                note:
                    agent === "generic"
                        ? `Register it as a local (stdio) MCP server with these environment variables. ${OTHER_AGENT_NOTE}`
                        : "Register it as a local (stdio) MCP server with these environment variables.",
            };
    }
}

/** What to paste into an agent's configuration to connect it to the gateway, directly or through the bridge. */
export function ConnectSnippets({
    mcpUrl,
    agent,
    projectKey,
    plaintextToken,
    useEnvVar = true,
    mode = "remote",
}: {
    mcpUrl: string;
    agent: string;
    projectKey?: string | null;
    plaintextToken?: string | null;
    useEnvVar?: boolean;
    mode?: ConnectMode;
}) {
    const envExport = `export MCP_MANAGER_TOKEN="${plaintextToken || "<YOUR_MACHINE_TOKEN>"}"`;

    if (mode === "bridge") {
        const bridge = bridgeSnippet(mcpUrl, agent, projectKey, useEnvVar ? null : (plaintextToken ?? null));
        return (
            <div className="flex min-w-0 flex-col gap-4">
                {useEnvVar && <CopyableCode label="Shell environment variable" code={envExport} />}
                <CopyableCode label={bridge.title} code={bridge.snippet} />
                <p className="text-xs text-muted-foreground">
                    {bridge.note} The <code className="font-mono">mcp-manager-bridge</code> binary must be installed on this machine.
                </p>
            </div>
        );
    }

    const url = buildEndpointUrl(mcpUrl, agent, projectKey);
    const tokenValue = !useEnvVar && plaintextToken ? plaintextToken : TOKEN_ENV_REFERENCE;

    let title = "Streamable HTTP MCP configuration";
    let note = "Set MCP_MANAGER_TOKEN in your shell environment so tokens are never committed to git.";
    let snippet = "";
    let showEnvStep = useEnvVar;

    switch (agent) {
        case "claude-code":
            title = "Claude Code CLI command";
            snippet = useEnvVar
                ? `claude mcp add --transport http mcpm "${url}" \\\n  --header 'Authorization: Bearer ${TOKEN_ENV_REFERENCE}'`
                : `claude mcp add --transport http mcpm "${url}" \\\n  --header "Authorization: Bearer ${tokenValue}"`;
            break;
        case "codex":
            title = "Codex (~/.codex/config.toml)";
            snippet = useEnvVar
                ? `[mcp_servers.mcpm]\nurl = "${url}"\nbearer_token_env_var = "MCP_MANAGER_TOKEN"`
                : `[mcp_servers.mcpm]\nurl = "${url}"\nhttp_headers = { Authorization = "Bearer ${tokenValue}" }`;
            break;
        case "cursor":
            title = "Cursor (.cursor/mcp.json)";
            note = "GUI-launched Cursor may not inherit shell env vars—use inline token for user-global config.";
            snippet = JSON.stringify({ mcpServers: { mcpm: { url, headers: { Authorization: `Bearer ${tokenValue}` } } } }, null, 2);
            break;
        case "opencode":
            title = "OpenCode (opencode.json)";
            snippet = JSON.stringify(
                { mcp: { mcpm: { type: "remote", url, headers: { Authorization: `Bearer ${tokenValue}` } } } },
                null,
                2,
            );
            break;
        case "antigravity":
            title = "Antigravity (~/.gemini/config/mcp_config.json)";
            snippet = JSON.stringify(
                { mcpServers: { mcpm: { serverUrl: url, headers: { Authorization: `Bearer ${tokenValue}` } } } },
                null,
                2,
            );
            break;
        case "t3-code":
            title = "T3 Code (Settings → Tools → MCP servers)";
            showEnvStep = false;
            snippet = `Server URL: ${url}\nHeader: Authorization: Bearer ${tokenValue}`;
            break;
        default:
            title = "Any Streamable HTTP MCP client (2025-03-26 – 2026-07-28)";
            note = OTHER_AGENT_NOTE;
            snippet = `POST ${url}\nAuthorization: Bearer ${tokenValue}\nContent-Type: application/json`;
            break;
    }

    return (
        <div className="flex min-w-0 flex-col gap-4">
            {showEnvStep && <CopyableCode label="Shell environment variable" code={envExport} />}
            <CopyableCode label={title} code={snippet} />
            <p className="text-xs text-muted-foreground">{note}</p>
        </div>
    );
}
