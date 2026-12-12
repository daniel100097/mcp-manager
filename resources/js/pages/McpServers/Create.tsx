import { Form, Head, Link } from '@inertiajs/react';
import { ArrowLeft } from 'lucide-react';
import { useState } from 'react';
import { LocalServerFields } from '../../components/LocalServerFields';
import { Button, Card, Field, FieldError, Input, SegmentedControl, Select, Textarea } from '../../components/ui';
import AppLayout from '../../layouts/AppLayout';
import type { Credential } from '../../types';

interface Props {
    credentials: Credential[];
}

type Transport = 'remote' | 'local';

function LocalServerForm({ credentials }: Props) {
    return (
        <Form action="/local-mcp-servers" method="post" className="grid gap-4 px-5 pb-5 sm:grid-cols-2">
            {({ errors, processing }) => (
                <>
                    <Field label="Display name" error={errors.name} required>
                        <Input name="name" placeholder="Local Notes" required />
                    </Field>

                    <Field
                        label="Slug"
                        hint="Identifies the server. Starts with a letter, up to 24 chars (`a-z`, `0-9`, `_`). Leave blank to derive from name."
                        error={errors.slug}
                    >
                        <Input name="slug" placeholder="notes" className="font-mono" />
                    </Field>

                    <Field
                        label="Tool name prefix"
                        hint="Optional. With a prefix, this server's tools are named `prefix__tool`; without one they keep their own names."
                        error={errors.tool_prefix}
                    >
                        <Input name="tool_prefix" placeholder="none" className="font-mono" />
                    </Field>

                    <LocalServerFields credentials={credentials} errors={errors} />

                    <Field label="Newly synced tools default" error={errors.default_new_tools_mode}>
                        <Select name="default_new_tools_mode" defaultValue="enable_all">
                            <option value="enable_all">Enable all discovered tools</option>
                            <option value="read_only_hint_only">Enable read-only hinted tools only</option>
                            <option value="disable_all">Disable all new tools until reviewed</option>
                        </Select>
                    </Field>

                    <Field label="Call timeout (ms)" error={errors.timeout_ms}>
                        <Input name="timeout_ms" type="number" min={1000} max={60000} defaultValue={30000} />
                    </Field>

                    <div className="flex items-center gap-2 sm:col-span-2">
                        <Button type="submit" variant="primary" disabled={processing}>
                            {processing ? 'Saving…' : 'Create local MCP server'}
                        </Button>
                        <Link
                            href="/mcp-servers"
                            className="inline-flex h-9 items-center rounded-[10px] px-3.5 text-[13.5px] font-medium text-zinc-600 hover:bg-zinc-100"
                        >
                            Cancel
                        </Link>
                    </div>
                </>
            )}
        </Form>
    );
}

export default function McpServersCreate({ credentials }: Props) {
    const [transport, setTransport] = useState<Transport>('remote');
    const [authMode, setAuthMode] = useState('none');

    const needsStaticCredential = ['bearer_token', 'custom_header', 'query_param'].includes(authMode);

    return (
        <AppLayout>
            <Head title="Add MCP server" />

            <header className="flex flex-col gap-2">
                <Link
                    href="/mcp-servers"
                    className="inline-flex w-fit items-center gap-1.5 text-xs font-medium text-zinc-500 hover:text-zinc-950"
                >
                    <ArrowLeft className="size-3.5" />
                    Back to MCP Servers
                </Link>
                <h1 className="text-2xl font-semibold tracking-[-0.02em] text-zinc-950">Add MCP server</h1>
                <p className="text-[13px] text-zinc-500">
                    {transport === 'remote'
                        ? 'Register a remote Streamable HTTP MCP provider (protocol versions 2025-03-26 through 2026-07-28).'
                        : 'Register a stdio MCP server that only exists on your machine. The mcp-manager bridge launches it there, under the same assignments, tool toggles, and activity log as remote servers.'}
                </p>
                <div className="mt-1">
                    <SegmentedControl
                        ariaLabel="Where the server runs"
                        value={transport}
                        onChange={setTransport}
                        options={[
                            { value: 'remote', label: 'Remote (HTTP)' },
                            { value: 'local', label: 'Local (stdio via bridge)' },
                        ]}
                    />
                </div>
            </header>

            {transport === 'local' && (
                <Card
                    title="Local server configuration"
                    description="The command runs on every machine this server is assigned to, started by `mcp-manager bridge`."
                >
                    <LocalServerForm credentials={credentials} />
                </Card>
            )}

            <Card title="Server configuration" className={transport === 'local' ? 'hidden' : ''}>
                <Form action="/mcp-servers" method="post" className="grid gap-4 px-5 pb-5 sm:grid-cols-2">
                    {({ errors, processing }) => (
                        <>
                            <div>
                                <label htmlFor="name" className="mb-1.5 block text-[13px] font-medium text-zinc-800">
                                    Display name
                                </label>
                                <Input id="name" name="name" placeholder="YouTrack" required />
                                <FieldError message={errors.name} />
                            </div>

                            <div>
                                <label htmlFor="slug" className="mb-1.5 block text-[13px] font-medium text-zinc-800">
                                    Slug
                                </label>
                                <Input id="slug" name="slug" placeholder="youtrack" className="font-mono" />
                                <p className="mt-1 text-xs text-zinc-400">
                                    Put in front of a tool's name (`slug__tool`) only when another of your servers has a
                                    tool of the same name. Starts with a letter, up to 24 chars (`a-z`, `0-9`, `_`).
                                    Leave blank to derive from name.
                                </p>
                                <FieldError message={errors.slug} />
                            </div>

                            <div className="sm:col-span-2">
                                <label
                                    htmlFor="tool_prefix"
                                    className="mb-1.5 block text-[13px] font-medium text-zinc-800"
                                >
                                    Tool name prefix
                                </label>
                                <Input id="tool_prefix" name="tool_prefix" placeholder="none" className="font-mono" />
                                <p className="mt-1 text-xs text-zinc-400">
                                    Optional. With a prefix, this server's tools are named `prefix__tool`; without one
                                    they keep their own names.
                                </p>
                                <FieldError message={errors.tool_prefix} />
                            </div>

                            <div className="sm:col-span-2">
                                <label
                                    htmlFor="endpoint_url"
                                    className="mb-1.5 block text-[13px] font-medium text-zinc-800"
                                >
                                    Endpoint URL
                                </label>
                                <Input
                                    id="endpoint_url"
                                    name="endpoint_url"
                                    type="url"
                                    placeholder="https://mcp.example.com/mcp"
                                    className="font-mono"
                                    required
                                />
                                <FieldError message={errors.endpoint_url} />
                            </div>

                            <div>
                                <label
                                    htmlFor="auth_mode"
                                    className="mb-1.5 block text-[13px] font-medium text-zinc-800"
                                >
                                    Authentication mode
                                </label>
                                <Select
                                    id="auth_mode"
                                    name="auth_mode"
                                    value={authMode}
                                    onChange={(e) => setAuthMode(e.target.value)}
                                >
                                    <option value="none">None (public endpoint)</option>
                                    <option value="bearer_token">Bearer token</option>
                                    <option value="custom_header">Custom HTTP header</option>
                                    <option value="query_param">Query parameter</option>
                                    <option value="oauth2">OAuth 2.1 (external provider)</option>
                                </Select>
                                <FieldError message={errors.auth_mode} />
                            </div>

                            <div>
                                <label
                                    htmlFor="default_new_tools_mode"
                                    className="mb-1.5 block text-[13px] font-medium text-zinc-800"
                                >
                                    Newly synced tools default
                                </label>
                                <Select
                                    id="default_new_tools_mode"
                                    name="default_new_tools_mode"
                                    defaultValue="enable_all"
                                >
                                    <option value="enable_all">Enable all discovered tools</option>
                                    <option value="read_only_hint_only">Enable read-only hinted tools only</option>
                                    <option value="disable_all">Disable all new tools until reviewed</option>
                                </Select>
                                <FieldError message={errors.default_new_tools_mode} />
                            </div>

                            {needsStaticCredential && (
                                <div className="sm:col-span-2">
                                    <label
                                        htmlFor="credential_id"
                                        className="mb-1.5 block text-[13px] font-medium text-zinc-800"
                                    >
                                        Static secret credential
                                    </label>
                                    {credentials.length === 0 ? (
                                        <p className="text-xs text-amber-700">
                                            No static secrets in vault yet.{' '}
                                            <Link href="/credentials" className="underline">
                                                Add a credential first
                                            </Link>
                                            .
                                        </p>
                                    ) : (
                                        <Select id="credential_id" name="credential_id" required>
                                            <option value="">Select a credential…</option>
                                            {credentials.map((cred) => (
                                                <option key={cred.id} value={cred.id}>
                                                    {cred.name}
                                                </option>
                                            ))}
                                        </Select>
                                    )}
                                    <FieldError message={errors.credential_id} />
                                </div>
                            )}

                            {authMode === 'custom_header' && (
                                <>
                                    <div>
                                        <label
                                            htmlFor="header_name"
                                            className="mb-1.5 block text-[13px] font-medium text-zinc-800"
                                        >
                                            Header name
                                        </label>
                                        <Input id="header_name" name="header_name" placeholder="X-API-Key" required />
                                        <FieldError message={errors.header_name} />
                                    </div>
                                    <div>
                                        <label
                                            htmlFor="scheme"
                                            className="mb-1.5 block text-[13px] font-medium text-zinc-800"
                                        >
                                            Scheme prefix (optional)
                                        </label>
                                        <Input
                                            id="scheme"
                                            name="scheme"
                                            placeholder="Bearer or Token (blank for raw)"
                                        />
                                        <FieldError message={errors.scheme} />
                                    </div>
                                </>
                            )}

                            {authMode === 'query_param' && (
                                <div className="sm:col-span-2">
                                    <label
                                        htmlFor="query_param"
                                        className="mb-1.5 block text-[13px] font-medium text-zinc-800"
                                    >
                                        Query parameter name
                                    </label>
                                    <Input id="query_param" name="query_param" placeholder="api_key" required />
                                    <FieldError message={errors.query_param} />
                                </div>
                            )}

                            {authMode === 'oauth2' && (
                                <>
                                    <div className="rounded-xl bg-blue-50/70 px-4 py-3 text-xs text-blue-900 sm:col-span-2">
                                        A dedicated 1:1 OAuth 2.1 credential will be created for this server. Leave
                                        client ID/secret blank for automatic CIMD or Dynamic Client Registration, or
                                        fill them in for a pre-registered OAuth app.
                                    </div>
                                    <div>
                                        <label
                                            htmlFor="oauth_client_id"
                                            className="mb-1.5 block text-[13px] font-medium text-zinc-800"
                                        >
                                            Pre-registered Client ID (optional)
                                        </label>
                                        <Input id="oauth_client_id" name="oauth_client_id" placeholder="Optional" />
                                        <FieldError message={errors.oauth_client_id} />
                                    </div>
                                    <div>
                                        <label
                                            htmlFor="oauth_client_secret"
                                            className="mb-1.5 block text-[13px] font-medium text-zinc-800"
                                        >
                                            Pre-registered Client Secret (optional)
                                        </label>
                                        <Input
                                            id="oauth_client_secret"
                                            name="oauth_client_secret"
                                            type="password"
                                            placeholder="Optional"
                                        />
                                        <FieldError message={errors.oauth_client_secret} />
                                    </div>
                                </>
                            )}

                            <div>
                                <label
                                    htmlFor="timeout_ms"
                                    className="mb-1.5 block text-[13px] font-medium text-zinc-800"
                                >
                                    Call timeout (ms)
                                </label>
                                <Input
                                    id="timeout_ms"
                                    name="timeout_ms"
                                    type="number"
                                    min={1000}
                                    max={60000}
                                    defaultValue={30000}
                                />
                                <FieldError message={errors.timeout_ms} />
                            </div>

                            <div className="sm:col-span-2">
                                <label
                                    htmlFor="extra_headers_json"
                                    className="mb-1.5 block text-[13px] font-medium text-zinc-800"
                                >
                                    Extra static headers JSON (optional)
                                </label>
                                <Textarea
                                    id="extra_headers_json"
                                    name="extra_headers_json"
                                    rows={2}
                                    placeholder='{"X-Workspace-Id": "acme"}'
                                    className="font-mono text-xs"
                                />
                                <FieldError message={errors.extra_headers_json} />
                            </div>

                            <div className="flex items-center gap-2 sm:col-span-2">
                                <Button type="submit" variant="primary" disabled={processing}>
                                    {processing ? 'Saving…' : 'Create MCP server'}
                                </Button>
                                <Link
                                    href="/mcp-servers"
                                    className="inline-flex h-9 items-center rounded-[10px] px-3.5 text-[13.5px] font-medium text-zinc-600 hover:bg-zinc-100"
                                >
                                    Cancel
                                </Link>
                            </div>
                        </>
                    )}
                </Form>
            </Card>
        </AppLayout>
    );
}
