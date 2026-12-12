import { Head, Link } from '@inertiajs/react';
import { ArrowLeft } from 'lucide-react';
import { Badge, Card } from '../../components/ui';
import AppLayout from '../../layouts/AppLayout';
import type { ActivityLog } from '../../types';

interface Props {
    log: ActivityLog;
}

export default function ActivityShow({ log }: Props) {
    return (
        <AppLayout>
            <Head title={`Activity #${log.id}`} />

            <header className="flex flex-col gap-2">
                <Link
                    href="/activity"
                    className="inline-flex w-fit items-center gap-1.5 text-xs font-medium text-zinc-500 hover:text-zinc-950"
                >
                    <ArrowLeft className="size-3.5" />
                    Back to Activity
                </Link>
                <div className="flex flex-wrap items-center gap-2.5">
                    <h1 className="font-mono text-xl font-semibold text-zinc-950">
                        {log.tool_name ?? log.mcp_method}
                    </h1>
                    <Badge
                        tone={
                            log.status === 'ok'
                                ? 'green'
                                : log.status === 'timeout'
                                  ? 'amber'
                                  : 'red'
                        }
                    >
                        {log.status}
                    </Badge>
                    <Badge tone="neutral">{log.source.replace('_', ' ')}</Badge>
                </div>
                <p className="text-xs text-zinc-500">
                    {new Date(log.created_at).toLocaleString()} · {log.duration_ms} ms
                </p>
            </header>

            <Card title="Context">
                <dl className="grid gap-4 px-5 pb-5 text-[13px] sm:grid-cols-2">
                    <div>
                        <dt className="text-xs text-zinc-400">Agent</dt>
                        <dd className="mt-0.5 font-medium text-zinc-900">
                            {log.agent_slug ?? 'unknown'}
                            {log.agent_raw && (
                                <span className="ml-1.5 text-xs font-normal text-zinc-400">
                                    ({log.agent_raw})
                                </span>
                            )}
                        </dd>
                    </div>
                    <div>
                        <dt className="text-xs text-zinc-400">Machine</dt>
                        <dd className="mt-0.5 font-medium text-zinc-900">
                            {log.machine_name ?? '—'}
                        </dd>
                    </div>
                    <div>
                        <dt className="text-xs text-zinc-400">Project</dt>
                        <dd className="mt-0.5 font-mono text-xs text-zinc-900">
                            {log.project_key ?? 'Machine-wide'}
                        </dd>
                    </div>
                    <div>
                        <dt className="text-xs text-zinc-400">MCP Method / Target</dt>
                        <dd className="mt-0.5 font-mono text-xs text-zinc-900">
                            {log.mcp_method}
                            {log.server_slug ? ` · ${log.server_slug}` : ''}
                        </dd>
                    </div>
                    <div>
                        <dt className="text-xs text-zinc-400">Client IP</dt>
                        <dd className="mt-0.5 font-mono text-xs text-zinc-900">
                            {log.client_ip ?? '—'}
                        </dd>
                    </div>
                </dl>
            </Card>

            <Card title="Redacted Request Summary">
                <div className="px-5 pb-5">
                    {log.request_summary ? (
                        <pre className="max-h-96 overflow-auto rounded-xl bg-[#f7f7f8] p-4 font-mono text-xs text-zinc-800">
                            {JSON.stringify(log.request_summary, null, 2)}
                        </pre>
                    ) : (
                        <p className="text-[13px] text-zinc-500">No request arguments recorded.</p>
                    )}
                </div>
            </Card>

            <Card title="Response Summary">
                <div className="px-5 pb-5">
                    {log.response_summary ? (
                        <pre className="max-h-96 overflow-auto rounded-xl bg-[#f7f7f8] p-4 font-mono text-xs text-zinc-800">
                            {JSON.stringify(log.response_summary, null, 2)}
                        </pre>
                    ) : (
                        <p className="text-[13px] text-zinc-500">No response summary recorded.</p>
                    )}
                </div>
            </Card>

            {log.console_output && (
                <Card title="Console Output">
                    <div className="px-5 pb-5">
                        <pre className="max-h-80 overflow-auto rounded-xl bg-zinc-950 p-4 font-mono text-xs text-zinc-100">
                            {log.console_output}
                        </pre>
                    </div>
                </Card>
            )}
        </AppLayout>
    );
}
