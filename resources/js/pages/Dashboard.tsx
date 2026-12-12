import { Head, Link, router } from '@inertiajs/react';
import { FolderKanban, Laptop, Pause, Play, Plug, Plus } from 'lucide-react';
import AppLayout from '../layouts/AppLayout';
import { Badge, Button, Card, ToggleSwitch, formatRelativeTime } from '../components/ui';
import type { Machine, McpServer, Project } from '../types';

interface Props {
    first_name: string;
    gateway_paused: boolean;
    machines: Machine[];
    projects: Project[];
    mcp_servers: McpServer[];
}

function greetingPrefix() {
    const hour = new Date().getHours();
    if (hour < 12) return 'Good morning';
    if (hour < 18) return 'Good afternoon';
    return 'Good evening';
}

export default function Dashboard({
    first_name,
    gateway_paused,
    machines,
    projects,
    mcp_servers,
}: Props) {
    const togglePause = () => {
        if (gateway_paused) {
            router.delete('/gateway/pause', { preserveScroll: true });
        } else {
            router.post('/gateway/pause', {}, { preserveScroll: true });
        }
    };

    const toggleMachine = (machine: Machine, next: boolean) => {
        router.patch(
            `/machines/${machine.id}`,
            { is_enabled: next },
            { preserveScroll: true },
        );
    };

    const toggleServer = (server: McpServer, next: boolean) => {
        router.patch(
            `/mcp-servers/${server.id}`,
            { is_enabled: next },
            { preserveScroll: true },
        );
    };

    return (
        <AppLayout wide>
            <Head title="Home" />

            <header className="flex flex-wrap items-center justify-between gap-4">
                <div className="flex items-center gap-3">
                    <h1 className="text-[26px] leading-8 font-semibold tracking-[-0.02em] text-zinc-950">
                        {greetingPrefix()}, {first_name}
                    </h1>
                    {gateway_paused && <Badge tone="red">Gateway paused</Badge>}
                </div>

                <Button
                    variant={gateway_paused ? 'primary' : 'default'}
                    size="md"
                    onClick={togglePause}
                >
                    {gateway_paused ? (
                        <>
                            <Play className="size-3.5" />
                            Resume
                        </>
                    ) : (
                        <>
                            <Pause className="size-3.5" />
                            Pause
                        </>
                    )}
                </Button>
            </header>

            <Card
                title="Who did what"
                action={
                    <div className="flex items-center gap-2 text-xs">
                        <span className="inline-flex rounded-lg bg-[#f7f7f8] p-0.5 shadow-[inset_0_0_0_1px_rgb(0_0_0/0.06)]">
                            <span className="rounded-md bg-white px-2.5 py-1 font-medium text-zinc-950 shadow-xs">
                                24 hours
                            </span>
                            <span className="px-2.5 py-1 text-zinc-400">7 days</span>
                        </span>
                        <span className="inline-flex rounded-lg bg-[#f7f7f8] p-0.5 shadow-[inset_0_0_0_1px_rgb(0_0_0/0.06)]">
                            <span className="rounded-md bg-white px-2.5 py-1 font-medium text-zinc-950 shadow-xs">
                                By agent
                            </span>
                            <span className="px-2.5 py-1 text-zinc-400">By machine</span>
                            <span className="px-2.5 py-1 text-zinc-400">By project</span>
                        </span>
                    </div>
                }
            >
                <div className="flex min-h-[210px] flex-col items-center justify-center gap-2 px-6 py-10 text-center">
                    <div className="flex items-center gap-3">
                        <div className="rounded-xl bg-[#f7f7f8] px-4 py-3 text-left shadow-[0_0_0_1px_rgb(0_0_0/0.06)]">
                            <div className="text-xl font-semibold text-zinc-950">0</div>
                            <div className="text-xs text-zinc-400">actions</div>
                        </div>
                    </div>
                    <p className="mt-2 max-w-md text-[13px] text-zinc-500">
                        Connect a machine and attach MCP servers to see live agent-to-tool activity
                        flows here.
                    </p>
                </div>
            </Card>

            <div className="grid grid-cols-1 gap-6 lg:grid-cols-[2fr_1fr]">
                <Card
                    title="Recent activity"
                    action={
                        <span className="text-[13px] font-medium text-zinc-400">
                            Gateway audit log
                        </span>
                    }
                >
                    <div className="flex flex-col items-center justify-center px-6 py-12 text-center">
                        <p className="text-[13.5px] font-medium text-zinc-900">
                            No agent activity yet
                        </p>
                        <p className="mt-1 max-w-sm text-[13px] text-zinc-500">
                            Every tool call made through the unified remote MCP endpoint will appear
                            here grouped by day.
                        </p>
                    </div>
                </Card>

                <div className="flex flex-col gap-6">
                    <Card
                        title="Machines"
                        action={
                            <Link
                                href="/machines"
                                className="text-[13px] font-medium text-zinc-500 hover:text-zinc-950"
                            >
                                Manage
                            </Link>
                        }
                    >
                        <div className="flex flex-col gap-3 px-5 pb-5">
                            {machines.length === 0 ? (
                                <p className="text-[13px] text-zinc-500">
                                    Register your first machine to issue device tokens.
                                </p>
                            ) : (
                                <ul className="flex flex-col gap-2.5">
                                    {machines.map((machine) => (
                                        <li
                                            key={machine.id}
                                            className="flex items-center justify-between gap-3"
                                        >
                                            <Link
                                                href={`/machines/${machine.id}`}
                                                className="flex min-w-0 items-center gap-2.5 text-[13.5px] font-medium text-zinc-900 hover:underline"
                                            >
                                                <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-[#f7f7f8] text-zinc-600 shadow-[0_0_0_1px_rgb(0_0_0/0.06)]">
                                                    <Laptop className="size-3.5" />
                                                </span>
                                                <span className="truncate">{machine.name}</span>
                                            </Link>
                                            <ToggleSwitch
                                                checked={machine.is_enabled}
                                                onChange={(next) => toggleMachine(machine, next)}
                                                label={`Toggle ${machine.name}`}
                                            />
                                        </li>
                                    ))}
                                </ul>
                            )}

                            <Link
                                href="/machines"
                                className="mt-1 inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-xl bg-[#f7f7f8] text-[13px] font-medium text-zinc-800 transition-colors hover:bg-zinc-200/70"
                            >
                                <Plus className="size-3.5" />
                                Add machine
                            </Link>
                        </div>
                    </Card>

                    <Card
                        title="MCP Servers"
                        action={
                            <Link
                                href="/mcp-servers"
                                className="text-[13px] font-medium text-zinc-500 hover:text-zinc-950"
                            >
                                Manage
                            </Link>
                        }
                    >
                        <div className="flex flex-col gap-3 px-5 pb-5">
                            {mcp_servers.length === 0 ? (
                                <p className="text-[13px] text-zinc-500">
                                    Connect remote MCP providers to proxy their tools cleanly.
                                </p>
                            ) : (
                                <ul className="flex flex-col gap-2.5">
                                    {mcp_servers.map((server) => (
                                        <li
                                            key={server.id}
                                            className="flex items-center justify-between gap-3"
                                        >
                                            <Link
                                                href={`/mcp-servers/${server.id}`}
                                                className="flex min-w-0 items-center gap-2.5 text-[13.5px] font-medium text-zinc-900 hover:underline"
                                            >
                                                <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-[#f7f7f8] text-zinc-600 shadow-[0_0_0_1px_rgb(0_0_0/0.06)]">
                                                    <Plug className="size-3.5" />
                                                </span>
                                                <span className="truncate">{server.name}</span>
                                            </Link>
                                            <ToggleSwitch
                                                checked={server.is_enabled}
                                                onChange={(next) => toggleServer(server, next)}
                                                label={`Toggle ${server.name}`}
                                            />
                                        </li>
                                    ))}
                                </ul>
                            )}

                            <Link
                                href="/mcp-servers/create"
                                className="mt-1 inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-xl bg-[#f7f7f8] text-[13px] font-medium text-zinc-800 transition-colors hover:bg-zinc-200/70"
                            >
                                <Plus className="size-3.5" />
                                Add MCP server
                            </Link>
                        </div>
                    </Card>

                    <Card
                        title="Projects"
                        action={
                            <Link
                                href="/projects"
                                className="text-[13px] font-medium text-zinc-500 hover:text-zinc-950"
                            >
                                Manage
                            </Link>
                        }
                    >
                        <div className="flex flex-col gap-3 px-5 pb-5">
                            {projects.length === 0 ? (
                                <p className="text-[13px] text-zinc-500">
                                    Create projects manually or let them auto-discover on first use.
                                </p>
                            ) : (
                                <ul className="flex flex-col gap-2.5">
                                    {projects.map((project) => (
                                        <li
                                            key={project.id}
                                            className="flex items-center justify-between gap-3"
                                        >
                                            <Link
                                                href={`/projects/${project.id}`}
                                                className="flex min-w-0 items-center gap-2.5 text-[13.5px] font-medium text-zinc-900 hover:underline"
                                            >
                                                <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-[#f7f7f8] text-zinc-600 shadow-[0_0_0_1px_rgb(0_0_0/0.06)]">
                                                    <FolderKanban className="size-3.5" />
                                                </span>
                                                <span className="truncate">{project.name}</span>
                                            </Link>
                                            <span className="shrink-0 text-xs text-zinc-400">
                                                {formatRelativeTime(project.last_seen_at)}
                                            </span>
                                        </li>
                                    ))}
                                </ul>
                            )}

                            <Link
                                href="/projects"
                                className="mt-1 inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-xl bg-[#f7f7f8] text-[13px] font-medium text-zinc-800 transition-colors hover:bg-zinc-200/70"
                            >
                                <Plus className="size-3.5" />
                                Add project
                            </Link>
                        </div>
                    </Card>
                </div>
            </div>
        </AppLayout>
    );
}
