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
    { slug: 'generic', label: 'Generic HTTP MCP' },
] as const;

export function buildEndpointUrl(baseUrl: string, agent: string, projectKey?: string | null) {
    const params = new URLSearchParams();
    if (agent && agent !== 'generic') {
        params.set('agent', agent);
    }
    if (projectKey && projectKey.trim() !== '') {
        params.set('project', projectKey.trim().toLowerCase());
    }
    const qs = params.toString();
    return qs ? `${baseUrl}?${qs}` : baseUrl;
}

export function ConnectSnippets({
    mcpUrl,
    agent,
    projectKey,
    plaintextToken,
    useEnvVar = true,
}: {
    mcpUrl: string;
    agent: string;
    projectKey?: string | null;
    plaintextToken?: string | null;
    useEnvVar?: boolean;
}) {
    const [copied, setCopied] = useState(false);
    const url = buildEndpointUrl(mcpUrl, agent, projectKey);
    const tokenValue = !useEnvVar && plaintextToken ? plaintextToken : '${MCP_MANAGER_TOKEN}';
    const envExport = `export MCP_MANAGER_TOKEN="${plaintextToken || '<YOUR_MACHINE_TOKEN>'}"`;

    let title = 'Streamable HTTP MCP configuration';
    let note = 'Set MCP_MANAGER_TOKEN in your shell environment so tokens are never committed to git.';
    let snippet = '';

    switch (agent) {
        case 'claude-code':
            title = 'Claude Code (.mcp.json or CLI)';
            snippet = useEnvVar
                ? `${envExport}\n\nclaude mcp add --transport http mcpm "${url}" \\\n  --header 'Authorization: Bearer \${MCP_MANAGER_TOKEN}'`
                : `claude mcp add --transport http mcpm "${url}" \\\n  --header "Authorization: Bearer ${tokenValue}"`;
            break;
        case 'codex':
            title = 'Codex (~/.codex/config.toml)';
            snippet = useEnvVar
                ? `${envExport}\n\n[mcp_servers.mcpm]\nurl = "${url}"\nbearer_token_env_var = "MCP_MANAGER_TOKEN"`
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
            snippet = `Server URL: ${url}\nHeader: Authorization: Bearer ${tokenValue}`;
            break;
        default:
            title = 'Generic Streamable HTTP MCP Client (2025-03-26 – 2026-07-28)';
            snippet = `POST ${url}\nAuthorization: Bearer ${tokenValue}\nContent-Type: application/json`;
            break;
    }

    const copy = async () => {
        await navigator.clipboard.writeText(snippet);
        setCopied(true);
        setTimeout(() => setCopied(false), 1800);
    };

    return (
        <div className="flex flex-col gap-2.5">
            <div className="flex items-center justify-between gap-2">
                <span className="text-[13px] font-medium text-zinc-900">{title}</span>
                <Button size="sm" variant="default" onClick={copy}>
                    {copied ? <Check className="size-3.5 text-emerald-600" /> : <Copy className="size-3.5" />}
                    {copied ? 'Copied' : 'Copy'}
                </Button>
            </div>
            <pre className="overflow-x-auto rounded-xl bg-[#f7f7f8] p-3.5 font-mono text-[12.5px] leading-5 text-zinc-800 shadow-[inset_0_0_0_1px_rgb(0_0_0/0.06)]">
                <code>{snippet}</code>
            </pre>
            <p className="text-xs text-zinc-500">{note}</p>
        </div>
    );
}
