import { Head, router } from '@inertiajs/react';
import { KeyRound } from 'lucide-react';
import { useState } from 'react';
import { ConnectSnippets, formatAgent, KNOWN_AGENTS, type ConnectMode } from '../../components/ConnectSnippets';
import { CreatedTokenBanner } from '../../components/CreatedTokenBanner';
import { Button, Card, Field, Input, PageHeader, SegmentedControl } from '../../components/ui';
import AppLayout from '../../layouts/AppLayout';
import type { Machine, MachineToken, Project } from '../../types';

interface Props {
    machine: Machine;
    tokens: MachineToken[];
    projects: Project[];
    initial_project_key?: string | null;
    mcp_url: string;
}

export default function MachinesConnect({ machine, tokens, projects, initial_project_key, mcp_url }: Props) {
    const [agent, setAgent] = useState<string>('claude-code');
    const [projectKey, setProjectKey] = useState<string>(initial_project_key ?? '');
    const [mode, setMode] = useState<ConnectMode>('remote');
    const [issuing, setIssuing] = useState(false);

    const createTokenForAgent = () => {
        setIssuing(true);
        const boundProject = projects.find((p) => p.project_key === projectKey.trim().toLowerCase());
        router.post(
            `/machines/${machine.id}/tokens`,
            {
                name: `${formatAgent(agent)} on ${machine.name}`,
                bound_agent_slug: agent === 'generic' ? '' : agent,
                bound_project_id: boundProject ? boundProject.id : null,
            },
            {
                preserveScroll: true,
                onFinish: () => setIssuing(false),
            },
        );
    };

    return (
        <AppLayout>
            <Head title={`Connect · ${machine.name}`} />

            <PageHeader
                backHref={`/machines/${machine.id}`}
                backLabel={machine.name}
                title={`Connect agents on ${machine.name}`}
                subtitle="Point your agent at the unified remote MCP endpoint. Any new project key automatically appears under Projects on first connection."
                actions={
                    <Button variant="primary" disabled={issuing} onClick={createTokenForAgent}>
                        <KeyRound className="size-3.5" />
                        {issuing ? 'Creating token…' : `Create token for ${formatAgent(agent)}`}
                    </Button>
                }
            />

            <CreatedTokenBanner mcpUrl={mcp_url} mode={mode} />

            <Card
                title="Choose agent and optional project"
                description={
                    tokens.length === 0
                        ? 'No active tokens on this machine yet—click "Create token" above to generate one and fill in the snippets.'
                        : `${tokens.length} active ${tokens.length === 1 ? 'token' : 'tokens'} ready on this machine.`
                }
            >
                <div className="flex flex-col gap-5 px-5 pb-5">
                    <div className="flex flex-wrap gap-1.5" role="group" aria-label="Target agent">
                        {KNOWN_AGENTS.map((item) => (
                            <button
                                key={item.slug}
                                type="button"
                                aria-pressed={agent === item.slug}
                                onClick={() => setAgent(item.slug)}
                                className={`cursor-pointer rounded-xl px-3 py-1.5 text-[13px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-blue-500/50 ${
                                    agent === item.slug
                                        ? 'bg-ink text-white'
                                        : 'bg-canvas text-zinc-700 hover:bg-zinc-200/70'
                                }`}
                            >
                                {item.label}
                            </button>
                        ))}
                    </div>

                    <Field
                        label="Project key (optional)"
                        hint="Leave blank for machine-wide access only, pick an existing project, or type any new key to auto-discover on first call."
                    >
                        <Input
                            list="known-project-keys"
                            value={projectKey}
                            onChange={(e) => setProjectKey(e.target.value)}
                            placeholder="acme-api"
                        />
                        <datalist id="known-project-keys">
                            {projects.map((p) => (
                                <option key={p.id} value={p.project_key}>
                                    {p.name}
                                </option>
                            ))}
                        </datalist>
                    </Field>

                    <div className="flex flex-col gap-2">
                        <div>
                            <SegmentedControl
                                ariaLabel="How the agent connects"
                                value={mode}
                                onChange={setMode}
                                options={[
                                    { value: 'remote', label: 'Remote endpoint' },
                                    { value: 'bridge', label: 'Local bridge' },
                                ]}
                            />
                        </div>
                        <p className="text-xs text-zinc-500">
                            {mode === 'remote'
                                ? 'The agent talks to the remote gateway directly. Local MCP servers are not available this way.'
                                : 'The agent starts mcp-manager bridge on this machine. It proxies the gateway and also runs the local MCP servers assigned to this machine.'}
                        </p>
                    </div>

                    <ConnectSnippets mcpUrl={mcp_url} agent={agent} projectKey={projectKey} mode={mode} />
                </div>
            </Card>
        </AppLayout>
    );
}
