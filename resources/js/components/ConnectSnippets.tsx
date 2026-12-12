import { Check, Copy } from 'lucide-react';
import { useState } from 'react';
import { Button } from './ui';

export const KNOWN_AGENTS = [
    { slug: 'claude-code', label: 'Claude Code' },
    { slug: 'codex', label: 'Codex' },
    { slug: 'cursor', label: 'Cursor' },
    { slug: 'opencode', label: 'OpenCode' },
    { slug: 'antigravity', label: 'Antigravity' },
    { slug: 't3-code', label: 'T3 Code' },
    { slug: 'generic', label: 'Other client' },
] as const;

/** Placeholder agent name for clients that are not in the list. The gateway rejects unnamed clients. */
const OTHER_AGENT_NAME = 'my-agent';
const OTHER_AGENT_NOTE = `Replace ${OTHER_AGENT_NAME} with a name for your client. The gateway rejects clients that do not name themselves.`;

export function formatAgent(slug: string | null | undefined): string {
    if (!slug) return 'Unknown agent';
    const known = KNOWN_AGENTS.find((a) => a.slug === slug);
    if (known) return known.label;
    if (slug === 'web-playground') return 'Tool Tester';
    return slug
        .split('-')
        .map((part) => (part ? part[0].toUpperCase() + part.slice(1) : part))
        .join(' ');
}

export function buildEndpointUrl(baseUrl: string, agent: string, projectKey?: string | null) {
    const params = new URLSearchParams();
    params.set('agent', agent && agent !== 'generic' ? agent : OTHER_AGENT_NAME);
    if (projectKey && projectKey.trim() !== '') {
        params.set('project', projectKey.trim().toLowerCase());
    }
    const qs = params.toString();
    return qs ? `${baseUrl}?${qs}` : baseUrl;
}

function CopyableCode({ label, code }: { label: string; code: string }) {
    const [copied, setCopied] = useState(false);
    const [copyError, setCopyError] = useState(false);

    const copy = async () => {
        try {
            await navigator.clipboard.writeText(code);
            setCopyError(false);
            setCopied(true);
            setTimeout(() => setCopied(false), 1800);
        } catch {
            setCopyError(true);
            setTimeout(() => setCopyError(false), 2500);
        }
    };

    return (
        <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
                <span className="text-[13px] font-medium text-zinc-900">{label}</span>
                <Button size="sm" variant="default" onClick={copy}>
                    {copied ? <Check className="size-3.5 text-emerald-600" /> : <Copy className="size-3.5" />}
                    {copied ? 'Copied' : copyError ? 'Copy failed' : 'Copy'}
                </Button>
            </div>
            <pre className="overflow-x-auto rounded-xl bg-canvas p-3.5 font-mono text-xs leading-5 text-zinc-800 shadow-[inset_0_0_0_1px_rgb(0_0_0/0.06)]">
                <code>{code}</code>
            </pre>
        </div>
    );
}

export type ConnectMode = 'remote' | 'bridge';

/// Snippets that launch `mcp-manager bridge` as a stdio server, for agents that also need this machine's local tools.
function bridgeSnippet(
    mcpUrl: string,
    agent: string,
    projectKey: string | null | undefined,
    token: string | null,
): { title: string; snippet: string; note: string } {
    const baseUrl = mcpUrl.replace(/\/mcp\/?$/, '');
    const args = ['bridge', '--agent', agent && agent !== 'generic' ? agent : OTHER_AGENT_NAME];
    if (projectKey && projectKey.trim() !== '') {
        args.push('--project', projectKey.trim().toLowerCase());
    }
    const inheritNote =
        'The bridge reads MCP_MANAGER_TOKEN from the environment your agent starts in, so the token stays out of config files.';

    switch (agent) {
        case 'claude-code':
            return {
                title: 'Claude Code CLI command',
                snippet: [
                    'claude mcp add mcpm \\',
                    `  -e MCP_MANAGER_URL=${baseUrl} \\`,
                    ...(token ? [`  -e MCP_MANAGER_TOKEN=${token} \\`] : []),
                    `  -- mcp-manager ${args.join(' ')}`,
                ].join('\n'),
                note: inheritNote,
            };
        case 'codex':
            return {
                title: 'Codex (~/.codex/config.toml)',
                snippet: [
                    '[mcp_servers.mcpm]',
                    'command = "mcp-manager"',
                    `args = [${args.map((arg) => `"${arg}"`).join(', ')}]`,
                    token
                        ? `env = { MCP_MANAGER_URL = "${baseUrl}", MCP_MANAGER_TOKEN = "${token}" }`
                        : `env = { MCP_MANAGER_URL = "${baseUrl}" }\nenv_vars = ["MCP_MANAGER_TOKEN"]`,
                ].join('\n'),
                note: inheritNote,
            };
        case 'opencode':
            return {
                title: 'OpenCode (opencode.json)',
                snippet: JSON.stringify(
                    {
                        mcp: {
                            mcpm: {
                                type: 'local',
                                command: ['mcp-manager', ...args],
                                environment: {
                                    MCP_MANAGER_URL: baseUrl,
                                    MCP_MANAGER_TOKEN: token ?? '{env:MCP_MANAGER_TOKEN}',
                                },
                            },
                        },
                    },
                    null,
                    2,
                ),
                note: inheritNote,
            };
        case 'cursor':
        case 'antigravity':
            return {
                title:
                    agent === 'cursor' ? 'Cursor (.cursor/mcp.json)' : 'Antigravity (~/.gemini/config/mcp_config.json)',
                snippet: JSON.stringify(
                    {
                        mcpServers: {
                            mcpm: {
                                command: 'mcp-manager',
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
                note: 'GUI-launched apps may not inherit shell env vars—use the inline token if the bridge reports a missing MCP_MANAGER_TOKEN.',
            };
        default:
            return {
                title: agent === 't3-code' ? 'T3 Code (Settings → Tools → MCP servers)' : 'Any stdio MCP client',
                snippet: [
                    `Command: mcp-manager ${args.join(' ')}`,
                    `Environment: MCP_MANAGER_URL=${baseUrl}`,
                    `             MCP_MANAGER_TOKEN=${token ?? '<YOUR_MACHINE_TOKEN>'}`,
                ].join('\n'),
                note:
                    agent === 'generic'
                        ? `Register it as a local (stdio) MCP server with these environment variables. ${OTHER_AGENT_NOTE}`
                        : 'Register it as a local (stdio) MCP server with these environment variables.',
            };
    }
}

export function ConnectSnippets({
    mcpUrl,
    agent,
    projectKey,
    plaintextToken,
    useEnvVar = true,
    mode = 'remote',
}: {
    mcpUrl: string;
    agent: string;
    projectKey?: string | null;
    plaintextToken?: string | null;
    useEnvVar?: boolean;
    mode?: ConnectMode;
}) {
    if (mode === 'bridge') {
        const bridge = bridgeSnippet(mcpUrl, agent, projectKey, useEnvVar ? null : (plaintextToken ?? null));
        return (
            <div className="flex flex-col gap-4">
                {useEnvVar && (
                    <CopyableCode
                        label="Shell environment variable"
                        code={`export MCP_MANAGER_TOKEN="${plaintextToken || '<YOUR_MACHINE_TOKEN>'}"`}
                    />
                )}
                <CopyableCode label={bridge.title} code={bridge.snippet} />
                <p className="text-xs text-zinc-500">
                    {bridge.note} The <code className="font-mono">mcp-manager</code> binary must be installed on this
                    machine.
                </p>
            </div>
        );
    }

    const url = buildEndpointUrl(mcpUrl, agent, projectKey);
    const tokenValue = !useEnvVar && plaintextToken ? plaintextToken : '${MCP_MANAGER_TOKEN}';
    const envExport = `export MCP_MANAGER_TOKEN="${plaintextToken || '<YOUR_MACHINE_TOKEN>'}"`;

    let title = 'Streamable HTTP MCP configuration';
    let note = 'Set MCP_MANAGER_TOKEN in your shell environment so tokens are never committed to git.';
    let snippet = '';
    let showEnvStep = useEnvVar;

    switch (agent) {
        case 'claude-code':
            title = 'Claude Code CLI command';
            snippet = useEnvVar
                ? `claude mcp add --transport http mcpm "${url}" \\\n  --header 'Authorization: Bearer \${MCP_MANAGER_TOKEN}'`
                : `claude mcp add --transport http mcpm "${url}" \\\n  --header "Authorization: Bearer ${tokenValue}"`;
            break;
        case 'codex':
            title = 'Codex (~/.codex/config.toml)';
            snippet = useEnvVar
                ? `[mcp_servers.mcpm]\nurl = "${url}"\nbearer_token_env_var = "MCP_MANAGER_TOKEN"`
                : `[mcp_servers.mcpm]\nurl = "${url}"\nhttp_headers = { Authorization = "Bearer ${tokenValue}" }`;
            break;
        case 'cursor':
            title = 'Cursor (.cursor/mcp.json)';
            note = 'GUI-launched Cursor may not inherit shell env vars—use inline token for user-global config.';
            snippet = JSON.stringify(
                {
                    mcpServers: {
                        mcpm: {
                            url,
                            headers: {
                                Authorization: `Bearer ${tokenValue}`,
                            },
                        },
                    },
                },
                null,
                2,
            );
            break;
        case 'opencode':
            title = 'OpenCode (opencode.json)';
            snippet = JSON.stringify(
                {
                    mcp: {
                        mcpm: {
                            type: 'remote',
                            url,
                            headers: {
                                Authorization: `Bearer ${tokenValue}`,
                            },
                        },
                    },
                },
                null,
                2,
            );
            break;
        case 'antigravity':
            title = 'Antigravity (~/.gemini/config/mcp_config.json)';
            snippet = JSON.stringify(
                {
                    mcpServers: {
                        mcpm: {
                            serverUrl: url,
                            headers: {
                                Authorization: `Bearer ${tokenValue}`,
                            },
                        },
                    },
                },
                null,
                2,
            );
            break;
        case 't3-code':
            title = 'T3 Code (Settings → Tools → MCP servers)';
            showEnvStep = false;
            snippet = `Server URL: ${url}\nHeader: Authorization: Bearer ${tokenValue}`;
            break;
        default:
            title = 'Any Streamable HTTP MCP client (2025-03-26 – 2026-07-28)';
            note = OTHER_AGENT_NOTE;
            snippet = `POST ${url}\nAuthorization: Bearer ${tokenValue}\nContent-Type: application/json`;
            break;
    }

    return (
        <div className="flex flex-col gap-4">
            {showEnvStep && <CopyableCode label="Shell environment variable" code={envExport} />}
            <CopyableCode label={title} code={snippet} />
            <p className="text-xs text-zinc-500">{note}</p>
        </div>
    );
}
