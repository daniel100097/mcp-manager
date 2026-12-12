import { Head, Link, router, useForm } from '@inertiajs/react';
import { Play, Plus, Sparkles, Trash2 } from 'lucide-react';
import { useState } from 'react';
import ToolTesterDrawer, { type TestableTool } from '../../components/ToolTesterDrawer';
import {
    Badge,
    Button,
    Card,
    FieldError,
    Input,
    Select,
    Textarea,
    ToggleSwitch,
} from '../../components/ui';
import AppLayout from '../../layouts/AppLayout';
import type { CustomTool, CustomToolCredentialBinding } from '../../types';

interface BindableCredential {
    id: number;
    name: string;
    slug: string;
    allowed_hosts: string[];
}

interface Props {
    tool: CustomTool | null;
    bindings: CustomToolCredentialBinding[];
    credentials: BindableCredential[];
}

interface BuilderParam {
    name: string;
    type: 'string' | 'number' | 'integer' | 'boolean';
    description: string;
    required: boolean;
    isUpload: boolean;
}

const DEFAULT_CODE = `export default async function (args, ctx) {
  console.log("Running custom tool with args:", JSON.stringify(args));
  return { ok: true, echo: args };
}
`;

const YOUTRACK_TEMPLATE_CODE = `const YOUTRACK_URL = "https://youtrack.example.com";

export default async function (args, ctx) {
  const file = ctx.uploads.get(args.upload_id);
  if (!file) {
    throw new Error("Staged upload not found. Call mcp_manager__create_upload first.");
  }

  const issueId = encodeURIComponent(args.issue_id);
  const url = \`\${YOUTRACK_URL}/api/issues/\${issueId}/attachments?fields=id,name,url,size\`;

  const response = await ctx.fetch(url, {
    method: "POST",
    headers: {
      Accept: "application/json",
      Authorization: "Bearer " + ctx.secret("YOUTRACK_TOKEN"),
    },
    multipart: [
      {
        name: "file",
        uploadId: args.upload_id,
        filename: file.filename,
        contentType: file.mimeType,
      },
    ],
  });

  if (!response.ok) {
    throw new Error(\`YouTrack upload failed (HTTP \${response.status}): \${response.body}\`);
  }

  return {
    uploaded: true,
    issue_id: args.issue_id,
    filename: file.filename,
    response: await response.json(),
  };
}
`;

const YOUTRACK_TEMPLATE_SCHEMA = {
    type: 'object',
    properties: {
        issue_id: {
            type: 'string',
            description: 'Target YouTrack issue ID (e.g. PROJ-42)',
        },
        upload_id: {
            type: 'string',
            description: 'Staged upload ID returned by mcp_manager__create_upload',
            'x-mcp-upload': true,
        },
    },
    required: ['issue_id', 'upload_id'],
};

const BUILDER_ALLOWED_ROOT_KEYS = new Set(['type', 'properties', 'required']);
const BUILDER_ALLOWED_PROP_KEYS = new Set(['type', 'description', 'x-mcp-upload']);
const BUILDER_ALLOWED_TYPES = new Set(['string', 'number', 'integer', 'boolean']);

function isBuilderCompatible(schema: Record<string, unknown>): boolean {
    if (schema.type !== undefined && schema.type !== 'object') return false;
    for (const key of Object.keys(schema)) {
        if (!BUILDER_ALLOWED_ROOT_KEYS.has(key)) return false;
    }
    const props = schema.properties;
    if (props === undefined) return true;
    if (!props || typeof props !== 'object' || Array.isArray(props)) return false;
    for (const raw of Object.values(props as Record<string, unknown>)) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
        const def = raw as Record<string, unknown>;
        for (const k of Object.keys(def)) {
            if (!BUILDER_ALLOWED_PROP_KEYS.has(k)) return false;
        }
        if (typeof def.type !== 'string' || !BUILDER_ALLOWED_TYPES.has(def.type)) return false;
    }
    return true;
}

function schemaToParams(schema: Record<string, unknown>): BuilderParam[] {
    const props = schema?.properties;
    if (!props || typeof props !== 'object' || Array.isArray(props)) return [];
    const reqSet = new Set(
        Array.isArray(schema.required)
            ? schema.required.filter((v): v is string => typeof v === 'string')
            : [],
    );
    const out: BuilderParam[] = [];
    for (const [name, raw] of Object.entries(props as Record<string, unknown>)) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        const def = raw as Record<string, unknown>;
        const rawType = typeof def.type === 'string' ? def.type : 'string';
        const type: BuilderParam['type'] =
            rawType === 'number' || rawType === 'integer' || rawType === 'boolean'
                ? rawType
                : 'string';
        out.push({
            name,
            type,
            description: typeof def.description === 'string' ? def.description : '',
            required: reqSet.has(name),
            isUpload: def['x-mcp-upload'] === true,
        });
    }
    return out;
}

function paramsToSchemaJson(params: BuilderParam[]): string {
    const properties: Record<string, Record<string, unknown>> = {};
    const required: string[] = [];
    for (const p of params) {
        const key = p.name.trim();
        if (!key) continue;
        const def: Record<string, unknown> = { type: p.isUpload ? 'string' : p.type };
        if (p.description.trim()) def.description = p.description.trim();
        if (p.isUpload) def['x-mcp-upload'] = true;
        properties[key] = def;
        if (p.required) required.push(key);
    }
    const schema: Record<string, unknown> = { type: 'object', properties };
    if (required.length > 0) schema.required = required;
    return JSON.stringify(schema, null, 2);
}

function slugifyCustom(name: string): string {
    const cleaned = name
        .toLowerCase()
        .replace(/[^a-z0-9_]+/g, '_')
        .replace(/^[^a-z]+/, '')
        .replace(/_+/g, '_')
        .replace(/_$/, '');
    return cleaned.slice(0, 32);
}

export default function CustomToolsEdit({ tool, bindings, credentials }: Props) {
    const isEdit = tool !== null;
    const initialSchema = tool?.input_schema ?? { type: 'object', properties: {} };

    const [schemaMode, setSchemaMode] = useState<'builder' | 'json'>(() =>
        isBuilderCompatible(initialSchema) ? 'builder' : 'json',
    );
    const [params, setParams] = useState<BuilderParam[]>(() => schemaToParams(initialSchema));
    const [slugTouched, setSlugTouched] = useState(isEdit);
    const [testingTool, setTestingTool] = useState<TestableTool | null>(null);

    const form = useForm<{
        name: string;
        slug: string;
        description: string;
        input_schema_json: string;
        code: string;
        allowed_hosts: string;
        timeout_ms: number;
        memory_limit_mb: number;
        is_enabled: boolean;
        credential_bindings: CustomToolCredentialBinding[];
    }>({
        name: tool?.name ?? '',
        slug: tool?.slug ?? '',
        description: tool?.description ?? '',
        input_schema_json: JSON.stringify(initialSchema, null, 2),
        code: tool?.code ?? DEFAULT_CODE,
        allowed_hosts: tool?.allowed_hosts.join(', ') ?? '',
        timeout_ms: tool?.timeout_ms ?? 15000,
        memory_limit_mb: tool?.memory_limit_mb ?? 16,
        is_enabled: tool?.is_enabled ?? true,
        credential_bindings: bindings.map((b) => ({
            alias: b.alias,
            credential_id: b.credential_id,
        })),
    });

    const canUseBuilder = (() => {
        try {
            const parsed = JSON.parse(form.data.input_schema_json || '{}');
            return (
                Boolean(parsed) &&
                typeof parsed === 'object' &&
                !Array.isArray(parsed) &&
                isBuilderCompatible(parsed as Record<string, unknown>)
            );
        } catch {
            return false;
        }
    })();

    const syncParams = (next: BuilderParam[]) => {
        setParams(next);
        form.setData('input_schema_json', paramsToSchemaJson(next));
    };

    const switchSchemaMode = (next: 'builder' | 'json') => {
        if (next === 'builder' && schemaMode === 'json') {
            if (!canUseBuilder) return;
            try {
                const parsed = JSON.parse(form.data.input_schema_json || '{}');
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    setParams(schemaToParams(parsed as Record<string, unknown>));
                }
            } catch {
                return;
            }
        }
        setSchemaMode(next);
    };

    const loadYouTrackTemplate = () => {
        const schemaJson = JSON.stringify(YOUTRACK_TEMPLATE_SCHEMA, null, 2);
        form.setData((prev) => ({
            ...prev,
            name: 'YouTrack Upload Attachment',
            slug: 'youtrack_upload_attachment',
            description:
                'Attach a staged local file to a YouTrack issue without exposing credentials to agents.',
            input_schema_json: schemaJson,
            code: YOUTRACK_TEMPLATE_CODE,
            allowed_hosts: prev.allowed_hosts || 'youtrack.example.com',
        }));
        setParams(schemaToParams(YOUTRACK_TEMPLATE_SCHEMA));
        setSlugTouched(true);
    };

    const addBinding = () => {
        const firstCred = credentials.find((c) => c.allowed_hosts.length > 0) ?? credentials[0];
        if (!firstCred) return;
        form.setData('credential_bindings', [
            ...form.data.credential_bindings,
            { alias: 'API_TOKEN', credential_id: firstCred.id },
        ]);
    };

    const submit = (e: React.FormEvent) => {
        e.preventDefault();
        if (isEdit) {
            form.patch(`/custom-tools/${tool.id}`, { preserveScroll: true });
        } else {
            form.post('/custom-tools');
        }
    };

    return (
        <AppLayout>
            <Head title={isEdit ? tool.name : 'New Custom Tool'} />

            <header className="flex flex-wrap items-center justify-between gap-4">
                <div>
                    <p className="text-[13px] text-zinc-500">
                        <Link href="/custom-tools" className="hover:text-zinc-950">
                            Custom Tools
                        </Link>{' '}
                        / {isEdit ? tool.name : 'New'}
                    </p>
                    <div className="mt-0.5 flex flex-wrap items-center gap-2.5">
                        <h1 className="text-2xl font-semibold tracking-[-0.02em] text-zinc-950">
                            {isEdit ? tool.name : 'Create custom tool'}
                        </h1>
                        {isEdit && (
                            <code className="rounded-lg bg-white px-2 py-0.5 font-mono text-xs text-zinc-700 shadow-[0_0_0_1px_rgb(0_0_0/0.08)]">
                                {tool.exposed_name}
                            </code>
                        )}
                    </div>
                </div>

                <div className="flex items-center gap-2">
                    {!isEdit && (
                        <Button type="button" onClick={loadYouTrackTemplate}>
                            <Sparkles className="size-3.5" />
                            Load YouTrack upload template
                        </Button>
                    )}
                    {isEdit && (
                        <>
                            <Button
                                type="button"
                                variant="primary"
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
                                <Play className="size-3.5" />
                                Test tool
                            </Button>
                            <Button
                                type="button"
                                variant="danger"
                                onClick={() => {
                                    if (window.confirm(`Delete custom tool "${tool.name}"?`)) {
                                        router.delete(`/custom-tools/${tool.id}`);
                                    }
                                }}
                            >
                                <Trash2 className="size-3.5" />
                                Delete
                            </Button>
                        </>
                    )}
                </div>
            </header>

            <form onSubmit={submit} className="flex flex-col gap-6">
                <Card
                    title="Tool identity & runtime limits"
                    description="Tools are exposed to assigned machines and projects under the immutable custom__<slug> name."
                >
                    <div className="grid gap-4 px-5 pb-5 sm:grid-cols-2">
                        <div>
                            <label className="mb-1 block text-xs font-medium text-zinc-700">
                                Display name
                            </label>
                            <Input
                                value={form.data.name}
                                onChange={(e) => {
                                    const nextName = e.target.value;
                                    form.setData('name', nextName);
                                    if (!slugTouched && !isEdit) {
                                        form.setData('slug', slugifyCustom(nextName));
                                    }
                                }}
                                placeholder="YouTrack Upload Attachment"
                                required
                            />
                            <FieldError message={form.errors.name} />
                        </div>

                        <div>
                            <label className="mb-1 block text-xs font-medium text-zinc-700">
                                Slug{' '}
                                <span className="font-normal text-zinc-400">
                                    (exposed as custom__{form.data.slug || '<slug>'})
                                </span>
                            </label>
                            <Input
                                value={form.data.slug}
                                disabled={isEdit}
                                onChange={(e) => {
                                    setSlugTouched(true);
                                    form.setData('slug', e.target.value);
                                }}
                                placeholder="youtrack_upload_attachment"
                                className="font-mono text-xs"
                                required
                            />
                            <FieldError message={form.errors.slug} />
                        </div>

                        <div className="sm:col-span-2">
                            <label className="mb-1 block text-xs font-medium text-zinc-700">
                                Description (shown to AI agents in tools/list)
                            </label>
                            <Input
                                value={form.data.description}
                                onChange={(e) => form.setData('description', e.target.value)}
                                placeholder="Attach a staged file to a YouTrack issue."
                                required
                            />
                            <FieldError message={form.errors.description} />
                        </div>

                        <div className="sm:col-span-2">
                            <label className="mb-1 block text-xs font-medium text-zinc-700">
                                Allowed outbound HTTPS hosts (comma-separated)
                            </label>
                            <Input
                                value={form.data.allowed_hosts}
                                onChange={(e) => form.setData('allowed_hosts', e.target.value)}
                                placeholder="youtrack.example.com, *.internal.example.com"
                                className="font-mono text-xs"
                            />
                            <p className="mt-1 text-[11px] text-zinc-400">
                                Leave empty for pure computation tools (blocks all ctx.fetch calls).
                                Required when binding credentials.
                            </p>
                            <FieldError message={form.errors.allowed_hosts} />
                        </div>

                        <div>
                            <label className="mb-1 block text-xs font-medium text-zinc-700">
                                Timeout (ms, 1000–30000)
                            </label>
                            <Input
                                type="number"
                                min={1000}
                                max={30000}
                                value={form.data.timeout_ms}
                                onChange={(e) =>
                                    form.setData(
                                        'timeout_ms',
                                        Number.parseInt(e.target.value, 10) || 10000,
                                    )
                                }
                            />
                            <FieldError message={form.errors.timeout_ms} />
                        </div>

                        <div>
                            <label className="mb-1 block text-xs font-medium text-zinc-700">
                                Memory limit (MB, 4–64)
                            </label>
                            <Input
                                type="number"
                                min={4}
                                max={64}
                                value={form.data.memory_limit_mb}
                                onChange={(e) =>
                                    form.setData(
                                        'memory_limit_mb',
                                        Number.parseInt(e.target.value, 10) || 16,
                                    )
                                }
                            />
                            <FieldError message={form.errors.memory_limit_mb} />
                        </div>

                        <div className="flex items-center justify-between rounded-xl bg-[#f7f7f8] px-4 py-3 sm:col-span-2">
                            <div>
                                <div className="text-[13px] font-medium text-zinc-900">
                                    Tool enabled
                                </div>
                                <div className="text-xs text-zinc-500">
                                    Disable globally to immediately stop all agents from calling
                                    this tool.
                                </div>
                            </div>
                            <ToggleSwitch
                                checked={form.data.is_enabled}
                                onChange={(next) => form.setData('is_enabled', next)}
                                label="Enable custom tool"
                            />
                        </div>
                    </div>
                </Card>

                <Card
                    title="Bound credentials (opaque secret handles)"
                    description="JS receives an opaque handle from ctx.secret('ALIAS'). Real secrets are substituted only inside ctx.fetch headers for matching credential allowed hosts."
                    action={
                        <Button
                            type="button"
                            size="sm"
                            onClick={addBinding}
                            disabled={credentials.length === 0}
                        >
                            <Plus className="size-3.5" />
                            Bind credential
                        </Button>
                    }
                >
                    <div className="flex flex-col gap-3 px-5 pb-5">
                        {credentials.length === 0 ? (
                            <p className="text-[13px] text-zinc-500">
                                No static credentials yet.{' '}
                                <Link href="/credentials" className="text-zinc-900 underline">
                                    Create a credential with Allowed Hosts
                                </Link>{' '}
                                to bind it here.
                            </p>
                        ) : form.data.credential_bindings.length === 0 ? (
                            <p className="text-[13px] text-zinc-500">
                                No credentials bound to this tool.
                            </p>
                        ) : (
                            form.data.credential_bindings.map((binding, idx) => {
                                const selectedCred = credentials.find(
                                    (c) => c.id === binding.credential_id,
                                );
                                return (
                                    <div
                                        key={idx}
                                        className="grid gap-3 rounded-xl bg-[#f7f7f8] p-3 sm:grid-cols-[1fr_1.5fr_auto] sm:items-end"
                                    >
                                        <div>
                                            <label className="mb-1 block text-xs font-medium text-zinc-700">
                                                JS Alias
                                            </label>
                                            <Input
                                                value={binding.alias}
                                                onChange={(e) => {
                                                    const next = [...form.data.credential_bindings];
                                                    next[idx] = {
                                                        ...next[idx],
                                                        alias: e.target.value,
                                                    };
                                                    form.setData('credential_bindings', next);
                                                }}
                                                placeholder="YOUTRACK_TOKEN"
                                                className="font-mono text-xs"
                                            />
                                        </div>
                                        <div>
                                            <label className="mb-1 block text-xs font-medium text-zinc-700">
                                                Vault Credential
                                            </label>
                                            <Select
                                                value={binding.credential_id}
                                                onChange={(e) => {
                                                    const next = [...form.data.credential_bindings];
                                                    next[idx] = {
                                                        ...next[idx],
                                                        credential_id: Number.parseInt(
                                                            e.target.value,
                                                            10,
                                                        ),
                                                    };
                                                    form.setData('credential_bindings', next);
                                                }}
                                            >
                                                {credentials.map((c) => (
                                                    <option key={c.id} value={c.id}>
                                                        {c.name}{' '}
                                                        {c.allowed_hosts.length > 0
                                                            ? `(${c.allowed_hosts.join(', ')})`
                                                            : '(no allowed hosts!)'}
                                                    </option>
                                                ))}
                                            </Select>
                                            {selectedCred &&
                                                selectedCred.allowed_hosts.length === 0 && (
                                                    <p className="mt-1 text-[11px] text-amber-700">
                                                        Set Allowed Hosts on this credential before
                                                        saving.
                                                    </p>
                                                )}
                                        </div>
                                        <Button
                                            type="button"
                                            size="sm"
                                            variant="danger"
                                            onClick={() =>
                                                form.setData(
                                                    'credential_bindings',
                                                    form.data.credential_bindings.filter(
                                                        (_, i) => i !== idx,
                                                    ),
                                                )
                                            }
                                        >
                                            <Trash2 className="size-3.5" />
                                        </Button>
                                    </div>
                                );
                            })
                        )}
                        <FieldError message={form.errors.credential_bindings} />
                    </div>
                </Card>

                <Card
                    title="Input Schema"
                    description='Define tool arguments. Mark a string parameter as "Staged file upload" (x-mcp-upload: true) to automatically enable mcp_manager__create_upload for agents.'
                    action={
                        <div className="inline-flex rounded-lg bg-[#f7f7f8] p-0.5 text-xs shadow-[inset_0_0_0_1px_rgb(0_0_0/0.06)]">
                            <button
                                type="button"
                                disabled={!canUseBuilder}
                                title={
                                    canUseBuilder
                                        ? undefined
                                        : 'Visual builder is disabled because this schema uses advanced JSON Schema keywords.'
                                }
                                onClick={() => switchSchemaMode('builder')}
                                className={`rounded-md px-2.5 py-1 font-medium ${
                                    schemaMode === 'builder'
                                        ? 'bg-white text-zinc-950 shadow-xs'
                                        : canUseBuilder
                                          ? 'cursor-pointer text-zinc-500'
                                          : 'cursor-not-allowed text-zinc-300'
                                }`}
                            >
                                Visual builder
                            </button>
                            <button
                                type="button"
                                onClick={() => switchSchemaMode('json')}
                                className={`cursor-pointer rounded-md px-2.5 py-1 font-medium ${
                                    schemaMode === 'json'
                                        ? 'bg-white text-zinc-950 shadow-xs'
                                        : 'text-zinc-500'
                                }`}
                            >
                                Raw JSON
                            </button>
                        </div>
                    }
                >
                    <div className="flex flex-col gap-3 px-5 pb-5">
                        {schemaMode === 'builder' ? (
                            <>
                                {params.map((p, idx) => (
                                    <div
                                        key={idx}
                                        className="grid gap-2.5 rounded-xl bg-[#f7f7f8] p-3 sm:grid-cols-[1fr_110px_1.5fr_auto] sm:items-end"
                                    >
                                        <div>
                                            <label className="mb-1 block text-[11px] font-medium text-zinc-600">
                                                Parameter
                                            </label>
                                            <Input
                                                value={p.name}
                                                onChange={(e) => {
                                                    const next = [...params];
                                                    next[idx] = { ...p, name: e.target.value };
                                                    syncParams(next);
                                                }}
                                                placeholder="issue_id"
                                                className="font-mono text-xs"
                                            />
                                        </div>
                                        <div>
                                            <label className="mb-1 block text-[11px] font-medium text-zinc-600">
                                                Type
                                            </label>
                                            <Select
                                                value={p.isUpload ? 'string' : p.type}
                                                disabled={p.isUpload}
                                                onChange={(e) => {
                                                    const next = [...params];
                                                    next[idx] = {
                                                        ...p,
                                                        type: e.target.value as BuilderParam['type'],
                                                    };
                                                    syncParams(next);
                                                }}
                                            >
                                                <option value="string">string</option>
                                                <option value="integer">integer</option>
                                                <option value="number">number</option>
                                                <option value="boolean">boolean</option>
                                            </Select>
                                        </div>
                                        <div>
                                            <label className="mb-1 block text-[11px] font-medium text-zinc-600">
                                                Description
                                            </label>
                                            <Input
                                                value={p.description}
                                                onChange={(e) => {
                                                    const next = [...params];
                                                    next[idx] = {
                                                        ...p,
                                                        description: e.target.value,
                                                    };
                                                    syncParams(next);
                                                }}
                                                placeholder="Target issue key"
                                            />
                                        </div>
                                        <Button
                                            type="button"
                                            size="sm"
                                            variant="danger"
                                            onClick={() =>
                                                syncParams(params.filter((_, i) => i !== idx))
                                            }
                                        >
                                            <Trash2 className="size-3.5" />
                                        </Button>

                                        <div className="flex flex-wrap items-center gap-4 sm:col-span-4">
                                            <label className="inline-flex items-center gap-1.5 text-xs text-zinc-700">
                                                <input
                                                    type="checkbox"
                                                    checked={p.required}
                                                    onChange={(e) => {
                                                        const next = [...params];
                                                        next[idx] = {
                                                            ...p,
                                                            required: e.target.checked,
                                                        };
                                                        syncParams(next);
                                                    }}
                                                    className="size-3.5 rounded accent-ink"
                                                />
                                                Required
                                            </label>
                                            <label className="inline-flex items-center gap-1.5 text-xs text-zinc-700">
                                                <input
                                                    type="checkbox"
                                                    checked={p.isUpload}
                                                    onChange={(e) => {
                                                        const next = [...params];
                                                        next[idx] = {
                                                            ...p,
                                                            type: 'string',
                                                            isUpload: e.target.checked,
                                                        };
                                                        syncParams(next);
                                                    }}
                                                    className="size-3.5 rounded accent-ink"
                                                />
                                                Staged file upload (x-mcp-upload)
                                            </label>
                                        </div>
                                    </div>
                                ))}

                                <div>
                                    <Button
                                        type="button"
                                        size="sm"
                                        onClick={() =>
                                            syncParams([
                                                ...params,
                                                {
                                                    name: '',
                                                    type: 'string',
                                                    description: '',
                                                    required: true,
                                                    isUpload: false,
                                                },
                                            ])
                                        }
                                    >
                                        <Plus className="size-3.5" />
                                        Add parameter
                                    </Button>
                                </div>
                            </>
                        ) : (
                            <Textarea
                                rows={10}
                                value={form.data.input_schema_json}
                                onChange={(e) => form.setData('input_schema_json', e.target.value)}
                                className="font-mono text-xs"
                            />
                        )}
                        <FieldError message={form.errors.input_schema_json} />
                    </div>
                </Card>

                <Card
                    title="JavaScript implementation"
                    description="Export a default async function (args, ctx). Available APIs: ctx.secret(alias), ctx.basicAuth(user, handle), ctx.fetch(url, init), ctx.uploads.get(id), console.log(...)."
                >
                    <div className="flex flex-col gap-3 px-5 pb-5">
                        <div className="flex flex-wrap gap-1.5">
                            <Badge tone="neutral">ctx.secret(alias)</Badge>
                            <Badge tone="neutral">ctx.basicAuth(user, handle)</Badge>
                            <Badge tone="neutral">ctx.fetch(url, init)</Badge>
                            <Badge tone="neutral">ctx.uploads.get(uploadId)</Badge>
                            <Badge tone="neutral">console.log(...)</Badge>
                        </div>
                        <Textarea
                            rows={16}
                            value={form.data.code}
                            onChange={(e) => form.setData('code', e.target.value)}
                            className="font-mono text-xs leading-relaxed"
                            spellCheck={false}
                            required
                        />
                        <FieldError message={form.errors.code} />
                    </div>
                </Card>

                <div className="flex items-center justify-end gap-3">
                    <Link
                        href="/custom-tools"
                        className="inline-flex h-9 items-center rounded-[10px] bg-white px-4 text-sm font-medium text-zinc-700 shadow-[0_0_0_1px_rgb(0_0_0/0.09)] hover:bg-zinc-50"
                    >
                        Cancel
                    </Link>
                    <Button type="submit" variant="primary" disabled={form.processing}>
                        {form.processing
                            ? 'Saving…'
                            : isEdit
                              ? 'Save changes'
                              : 'Create custom tool'}
                    </Button>
                </div>
            </form>

            <ToolTesterDrawer tool={testingTool} onClose={() => setTestingTool(null)} />
        </AppLayout>
    );
}
