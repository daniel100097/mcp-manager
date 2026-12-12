import { Head, Link } from '@inertiajs/react';
import { useState } from 'react';
import AppLayout from '../../layouts/AppLayout';
import { ConnectSnippets, KNOWN_AGENTS } from '../../components/ConnectSnippets';
import { Card, Input } from '../../components/ui';
import type { Machine, MachineToken, Project } from '../../types';

interface Props {
    machine: Machine;
    tokens: MachineToken[];
    projects: Project[];
    initial_project_key?: string | null;
    mcp_url: string;
}

export default function MachinesConnect({
    machine,
    tokens,
    projects,
    initial_project_key,
    mcp_url,
}: Props) {
    const [agent, setAgent] = useState<string>('claude-code');
    const [projectKey, setProjectKey] = useState<string>(initial_project_key ?? '');

    return (
        <AppLayout>
            <Head title={`Connect · ${machine.name}`} />

            <header>
                <p className="text-[13px] text-zinc-500">
                    <Link href="/machines" className="hover:text-zinc-950">
                        Machines
                    </Link>{' '}
                    /{' '}
                    <Link href={`/machines/${machine.id}`} className="hover:text-zinc-950">
                        {machine.name}
                    </Link>{' '}
                    / Connect
                </p>
                <h1 className="mt-0.5 text-2xl font-semibold tracking-[-0.02em] text-zinc-950">
                    Connect agents on {machine.name}
                </h1>
                <p className="mt-1 text-[13px] text-zinc-500">
                    Point your agent at the unified remote MCP endpoint. Any new project key
                    automatically appears under Projects on first connection.
                </p>
            </header>

            <Card
                title="1. Choose agent & optional project"
                description={
                    tokens.length === 0
                        ? 'You have no active tokens on this machine yet—create one on the machine page first.'
                        : `${tokens.length} active ${tokens.length === 1 ? 'token' : 'tokens'} ready on this machine.`
                }
            >
                <div className="flex flex-col gap-5 px-5 pb-5">
                    <div className="flex flex-wrap gap-1.5">
                        {KNOWN_AGENTS.map((item) => (
                            <button
                                key={item.slug}
                                type="button"
                                onClick={() => setAgent(item.slug)}
                                className={`cursor-pointer rounded-xl px-3 py-1.5 text-[13px] font-medium transition-colors ${
                                    agent === item.slug
                                        ? 'bg-ink text-white'
                                        : 'bg-[#f7f7f8] text-zinc-700 hover:bg-zinc-200/70'
                                }`}
                            >
                                {item.label}
                            </button>
                        ))}
                    </div>

                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                        <div>
                            <label
                                htmlFor="project-select"
                                className="mb-1.5 block text-[13px] font-medium text-zinc-800"
                            >
                                Existing project (optional)
                            </label>
                            <select
                                id="project-select"
                                value={
                                    projects.some((p) => p.project_key === projectKey)
                                        ? projectKey
                                        : ''
                                }
                                onChange={(e) => setProjectKey(e.target.value)}
                                className="h-9 w-full rounded-[10px] bg-white px-3 text-sm text-zinc-950 shadow-[0_0_0_1px_rgb(0_0_0/0.1)] outline-none"
                            >
                                <option value="">Machine-wide only (no project key)</option>
                                {projects.map((p) => (
                                    <option key={p.id} value={p.project_key}>
                                        {p.name} ({p.project_key})
                                    </option>
                                ))}
                            </select>
                        </div>

                        <div>
                            <label
                                htmlFor="custom-project-key"
                                className="mb-1.5 block text-[13px] font-medium text-zinc-800"
                            >
                                Or type any project key (auto-discovers on first call)
                            </label>
                            <Input
                                id="custom-project-key"
                                value={projectKey}
                                onChange={(e) => setProjectKey(e.target.value)}
                                placeholder="acme-api"
                            />
                        </div>
                    </div>

                    <ConnectSnippets mcpUrl={mcp_url} agent={agent} projectKey={projectKey} />
                </div>
            </Card>
        </AppLayout>
    );
}
