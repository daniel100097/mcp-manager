import { Head, Link, router } from '@inertiajs/react';
import { Code2, Play, Plus, Trash2, Upload } from 'lucide-react';
import { useState } from 'react';
import ToolTesterDrawer, { type TestableTool } from '../../components/ToolTesterDrawer';
import { Badge, Button, Card, ToggleSwitch } from '../../components/ui';
import AppLayout from '../../layouts/AppLayout';
import type { CustomTool } from '../../types';

interface Props {
    tools: CustomTool[];
}

export default function CustomToolsIndex({ tools }: Props) {
    const [testingTool, setTestingTool] = useState<TestableTool | null>(null);

    return (
        <AppLayout>
            <Head title="Custom Tools" />

            <header className="flex flex-wrap items-center justify-between gap-4">
                <div>
                    <h1 className="text-2xl font-semibold tracking-[-0.02em] text-zinc-950">
                        Custom Tools
                    </h1>
                    <p className="mt-1 text-[13.5px] text-zinc-500">
                        Sandboxed JavaScript tools with opaque host-scoped credentials and staged
                        file upload support.
                    </p>
                </div>

                <Link
                    href="/custom-tools/create"
                    className="inline-flex h-9 items-center gap-1.5 rounded-[10px] bg-ink px-3.5 text-sm font-medium text-white hover:bg-ink-2"
                >
                    <Plus className="size-4" />
                    New custom tool
                </Link>
            </header>

            <Card>
                {tools.length === 0 ? (
                    <div className="flex flex-col items-center justify-center gap-3 px-6 py-14 text-center">
                        <span className="flex size-11 items-center justify-center rounded-2xl bg-[#f7f7f8] text-zinc-400">
                            <Code2 className="size-5" />
                        </span>
                        <div>
                            <p className="font-medium text-zinc-900">No custom tools yet</p>
                            <p className="mt-1 max-w-md text-[13px] text-zinc-500">
                                Write a lightweight JS tool to bridge gaps in upstream MCP servers
                                (such as multipart file uploads to YouTrack) without ever exposing
                                API tokens to agents.
                            </p>
                        </div>
                        <Link
                            href="/custom-tools/create"
                            className="mt-1 inline-flex h-9 items-center gap-1.5 rounded-[10px] bg-ink px-3.5 text-sm font-medium text-white hover:bg-ink-2"
                        >
                            <Plus className="size-4" />
                            Create your first custom tool
                        </Link>
                    </div>
                ) : (
                    <div className="divide-y divide-black/[0.06]">
                        {tools.map((tool) => (
                            <div
                                key={tool.id}
                                className="flex flex-wrap items-center justify-between gap-4 px-5 py-4"
                            >
                                <div className="min-w-0 flex-1">
                                    <div className="flex flex-wrap items-center gap-2">
                                        <Link
                                            href={`/custom-tools/${tool.id}`}
                                            className="font-medium text-zinc-950 hover:underline"
                                        >
                                            {tool.name}
                                        </Link>
                                        <code className="rounded-md bg-[#f7f7f8] px-1.5 py-0.5 font-mono text-xs text-zinc-700">
                                            {tool.exposed_name}
                                        </code>
                                        {tool.upload_fields && tool.upload_fields.length > 0 && (
                                            <Badge tone="amber">
                                                <Upload className="mr-1 inline size-3" />
                                                File upload
                                            </Badge>
                                        )}
                                        {(tool.credential_count ?? 0) > 0 && (
                                            <Badge tone="blue">
                                                {tool.credential_count}{' '}
                                                {tool.credential_count === 1
                                                    ? 'credential'
                                                    : 'credentials'}
                                            </Badge>
                                        )}
                                    </div>
                                    <p className="mt-1 line-clamp-1 text-xs text-zinc-500">
                                        {tool.description}
                                    </p>
                                    {tool.allowed_hosts.length > 0 && (
                                        <p className="mt-1 font-mono text-[11px] text-zinc-400">
                                            Hosts: {tool.allowed_hosts.join(', ')}
                                        </p>
                                    )}
                                </div>

                                <div className="flex items-center gap-2.5">
                                    <ToggleSwitch
                                        checked={tool.is_enabled}
                                        onChange={(next) =>
                                            router.patch(
                                                `/custom-tools/${tool.id}`,
                                                { is_enabled: next },
                                                { preserveScroll: true },
                                            )
                                        }
                                        label={`Toggle ${tool.name}`}
                                    />
                                    <Button
                                        size="sm"
                                        onClick={() =>
                                            setTestingTool({
                                                targetKind: 'custom_tool',
                                                targetId: tool.id,
                                                name: tool.exposed_name,
                                                description: tool.description,
                                                inputSchema: tool.input_schema,
                                            })
                                        }
                                    >
                                        <Play className="size-3" />
                                        Test
                                    </Button>
                                    <Link
                                        href={`/custom-tools/${tool.id}`}
                                        className="inline-flex h-8 items-center rounded-lg bg-white px-3 text-xs font-medium text-zinc-800 shadow-[0_0_0_1px_rgb(0_0_0/0.09)] hover:bg-zinc-50"
                                    >
                                        Edit
                                    </Link>
                                    <Button
                                        size="sm"
                                        variant="danger"
                                        onClick={() => {
                                            if (
                                                window.confirm(
                                                    `Delete custom tool "${tool.name}"?`,
                                                )
                                            ) {
                                                router.delete(`/custom-tools/${tool.id}`, {
                                                    preserveScroll: true,
                                                });
                                            }
                                        }}
                                    >
                                        <Trash2 className="size-3.5" />
                                    </Button>
                                </div>
                            </div>
                        ))}
                    </div>
                )}
            </Card>

            <ToolTesterDrawer tool={testingTool} onClose={() => setTestingTool(null)} />
        </AppLayout>
    );
}
