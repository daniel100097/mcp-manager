import { Play, Upload, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { ToolExecutionResult } from '../types';
import { Badge, Button, Input, Select, Textarea } from './ui';

export interface TestableTool {
    targetKind: 'mcp_tool' | 'custom_tool';
    targetId: number;
    name: string;
    description?: string | null;
    inputSchema: Record<string, unknown>;
}

interface SchemaProperty {
    name: string;
    type: string;
    description?: string;
    enumValues?: string[];
    required: boolean;
    defaultValue?: unknown;
    isUpload: boolean;
}

function getXsrfToken(): string {
    const match = document.cookie
        .split('; ')
        .find((row) => row.startsWith('XSRF-TOKEN='));
    return match ? decodeURIComponent(match.split('=').slice(1).join('=')) : '';
}

function extractFlatProperties(schema: Record<string, unknown>): SchemaProperty[] {
    const properties = schema?.properties;
    if (!properties || typeof properties !== 'object' || Array.isArray(properties)) {
        return [];
    }

    const requiredSet = new Set<string>(
        Array.isArray(schema.required)
            ? schema.required.filter((item): item is string => typeof item === 'string')
            : [],
    );

    const fields: SchemaProperty[] = [];
    for (const [name, rawDef] of Object.entries(properties as Record<string, unknown>)) {
        if (!rawDef || typeof rawDef !== 'object' || Array.isArray(rawDef)) continue;
        const def = rawDef as Record<string, unknown>;
        const rawType = Array.isArray(def.type)
            ? def.type.find((t) => t !== 'null') ?? 'string'
            : typeof def.type === 'string'
              ? def.type
              : 'string';

        const enumValues = Array.isArray(def.enum)
            ? def.enum.filter((v): v is string => typeof v === 'string')
            : undefined;

        fields.push({
            name,
            type: String(rawType),
            description: typeof def.description === 'string' ? def.description : undefined,
            enumValues: enumValues && enumValues.length > 0 ? enumValues : undefined,
            required: requiredSet.has(name),
            defaultValue: def.default,
            isUpload: def['x-mcp-upload'] === true,
        });
    }

    return fields;
}

export default function ToolTesterDrawer({
    tool,
    onClose,
}: {
    tool: TestableTool | null;
    onClose: () => void;
}) {
    const fields = useMemo(
        () => (tool ? extractFlatProperties(tool.inputSchema) : []),
        [tool],
    );
    const hasFlatFields = fields.length > 0 && fields.every((f) => ['string', 'number', 'integer', 'boolean'].includes(f.type));

    const [mode, setMode] = useState<'form' | 'json'>('form');
    const [formValues, setFormValues] = useState<Record<string, unknown>>({});
    const [rawJson, setRawJson] = useState('{}');
    const [running, setRunning] = useState(false);
    const [uploadingField, setUploadingField] = useState<string | null>(null);
    const [uploadedMeta, setUploadedMeta] = useState<Record<string, { filename: string; size_bytes: number }>>({});
    const [result, setResult] = useState<ToolExecutionResult | null>(null);
    const [error, setError] = useState<string | null>(null);

    useEffect(() => {
        if (!tool) return;
        const initial: Record<string, unknown> = {};
        for (const field of fields) {
            if (field.defaultValue !== undefined) {
                initial[field.name] = field.defaultValue;
            } else if (field.type === 'boolean') {
                initial[field.name] = false;
            } else if (field.enumValues && field.enumValues.length > 0 && field.required) {
                initial[field.name] = field.enumValues[0];
            }
        }
        setFormValues(initial);
        setRawJson(JSON.stringify(initial, null, 2));
        setMode(hasFlatFields ? 'form' : 'json');
        setUploadedMeta({});
        setResult(null);
        setError(null);
    }, [tool, fields, hasFlatFields]);

    if (!tool) return null;

    const handleFileUpload = async (fieldName: string, file: File | null) => {
        if (!file) return;
        setUploadingField(fieldName);
        setError(null);
        try {
            const fd = new FormData();
            fd.append('file', file);
            const resp = await fetch('/tool-executions/uploads', {
                method: 'POST',
                headers: {
                    Accept: 'application/json',
                    'X-XSRF-TOKEN': getXsrfToken(),
                },
                body: fd,
            });
            const data = (await resp.json().catch(() => null)) as
                | { upload_id?: string; filename?: string; size_bytes?: number; error?: string; message?: string }
                | null;
            if (!resp.ok || !data?.upload_id) {
                setError(data?.error || data?.message || `Upload failed with HTTP ${resp.status}`);
                return;
            }
            setFormValues((prev) => ({ ...prev, [fieldName]: data.upload_id }));
            setUploadedMeta((prev) => ({
                ...prev,
                [fieldName]: {
                    filename: data.filename || file.name,
                    size_bytes: data.size_bytes ?? file.size,
                },
            }));
        } catch (err) {
            setError(err instanceof Error ? err.message : 'File upload failed');
        } finally {
            setUploadingField(null);
        }
    };

    const buildArgumentsJson = (): string => {
        if (mode === 'json') {
            return rawJson;
        }
        const payload: Record<string, unknown> = {};
        for (const field of fields) {
            const val = formValues[field.name];
            if (val === undefined || val === '') {
                if (field.required && field.type === 'string' && val === '') {
                    payload[field.name] = '';
                }
                continue;
            }
            if (field.type === 'integer') {
                const parsed = Number.parseInt(String(val), 10);
                if (!Number.isNaN(parsed)) payload[field.name] = parsed;
            } else if (field.type === 'number') {
                const parsed = Number.parseFloat(String(val));
                if (!Number.isNaN(parsed)) payload[field.name] = parsed;
            } else if (field.type === 'boolean') {
                payload[field.name] = Boolean(val);
            } else {
                payload[field.name] = String(val);
            }
        }
        return JSON.stringify(payload);
    };

    const switchMode = (next: 'form' | 'json') => {
        if (next === 'json' && mode === 'form') {
            setRawJson(JSON.stringify(JSON.parse(buildArgumentsJson() || '{}'), null, 2));
        } else if (next === 'form' && mode === 'json') {
            try {
                const parsed = JSON.parse(rawJson || '{}');
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    setFormValues(parsed as Record<string, unknown>);
                }
            } catch {
                // Keep previous form values if raw JSON is invalid.
            }
        }
        setMode(next);
    };

    const runTool = async () => {
        setRunning(true);
        setError(null);
        setResult(null);

        try {
            const argumentsJson = buildArgumentsJson();
            const response = await fetch('/tool-executions', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Accept: 'application/json',
                    'X-XSRF-TOKEN': getXsrfToken(),
                },
                body: JSON.stringify({
                    target_kind: tool.targetKind,
                    target_id: tool.targetId,
                    arguments_json: argumentsJson,
                }),
            });

            const data = (await response.json().catch(() => null)) as
                | ToolExecutionResult
                | { error?: string; message?: string }
                | null;

            if (!response.ok) {
                const msg =
                    (data && 'error' in data && data.error) ||
                    (data && 'message' in data && data.message) ||
                    `Execution failed with HTTP ${response.status}`;
                setError(msg);
            } else if (data && 'content' in data) {
                setResult(data);
            }
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Network error while executing tool');
        } finally {
            setRunning(false);
        }
    };

    return (
        <div
            className="fixed inset-0 z-50 flex justify-end bg-black/25 backdrop-blur-[1px]"
            role="dialog"
            aria-modal="true"
            aria-label={`Test ${tool.name}`}
        >
            <div className="flex h-full w-full max-w-xl flex-col bg-white shadow-2xl">
                <div className="flex items-start justify-between gap-4 border-b border-black/[0.06] px-6 py-4">
                    <div className="min-w-0">
                        <div className="flex items-center gap-2">
                            <h2 className="truncate font-mono text-[15px] font-semibold text-zinc-950">
                                {tool.name}
                            </h2>
                            <Badge tone="blue">
                                {tool.targetKind === 'mcp_tool' ? 'MCP tool' : 'Custom tool'}
                            </Badge>
                        </div>
                        {tool.description && (
                            <p className="mt-1 text-xs text-zinc-500">{tool.description}</p>
                        )}
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-900"
                        aria-label="Close tool tester"
                    >
                        <X className="size-4" />
                    </button>
                </div>

                <div className="flex flex-1 flex-col gap-5 overflow-y-auto px-6 py-5">
                    <div className="flex items-center justify-between">
                        <span className="text-[13px] font-medium text-zinc-800">Arguments</span>
                        <div className="inline-flex rounded-lg bg-[#f7f7f8] p-0.5 text-xs shadow-[inset_0_0_0_1px_rgb(0_0_0/0.06)]">
                            {hasFlatFields && (
                                <button
                                    type="button"
                                    onClick={() => switchMode('form')}
                                    className={`cursor-pointer rounded-md px-2.5 py-1 font-medium transition-colors ${
                                        mode === 'form'
                                            ? 'bg-white text-zinc-950 shadow-xs'
                                            : 'text-zinc-500 hover:text-zinc-800'
                                    }`}
                                >
                                    Form
                                </button>
                            )}
                            <button
                                type="button"
                                onClick={() => switchMode('json')}
                                className={`cursor-pointer rounded-md px-2.5 py-1 font-medium transition-colors ${
                                    mode === 'json'
                                        ? 'bg-white text-zinc-950 shadow-xs'
                                        : 'text-zinc-500 hover:text-zinc-800'
                                }`}
                            >
                                Raw JSON
                            </button>
                        </div>
                    </div>

                    {mode === 'form' && hasFlatFields ? (
                        <div className="flex flex-col gap-4">
                            {fields.map((field) => (
                                <div key={field.name}>
                                    <label className="mb-1 flex items-center gap-1.5 text-[13px] font-medium text-zinc-800">
                                        <span className="font-mono text-xs">{field.name}</span>
                                        {field.required && (
                                            <span className="text-xs text-red-600">*</span>
                                        )}
                                        <span className="text-[11px] font-normal text-zinc-400">
                                            {field.type}
                                        </span>
                                    </label>
                                    {field.description && (
                                        <p className="mb-1.5 text-xs text-zinc-500">
                                            {field.description}
                                        </p>
                                    )}
                                    {field.isUpload ? (
                                        <div className="flex flex-col gap-2 rounded-xl border border-black/[0.08] bg-[#f7f7f8] p-3">
                                            <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-zinc-700">
                                                <Upload className="size-3.5 text-zinc-500" />
                                                <span>
                                                    {uploadingField === field.name
                                                        ? 'Uploading file…'
                                                        : 'Choose file to stage (max 50 MB)'}
                                                </span>
                                                <input
                                                    type="file"
                                                    disabled={uploadingField !== null}
                                                    onChange={(e) =>
                                                        handleFileUpload(
                                                            field.name,
                                                            e.target.files?.[0] ?? null,
                                                        )
                                                    }
                                                    className="sr-only"
                                                />
                                            </label>
                                            {uploadedMeta[field.name] && (
                                                <div className="text-[11px] text-emerald-700">
                                                    Staged {uploadedMeta[field.name].filename} (
                                                    {(uploadedMeta[field.name].size_bytes / 1024).toFixed(1)} KB)
                                                </div>
                                            )}
                                            <Input
                                                type="text"
                                                placeholder="upl_… (or choose a file above)"
                                                value={String(formValues[field.name] ?? '')}
                                                onChange={(e) =>
                                                    setFormValues((prev) => ({
                                                        ...prev,
                                                        [field.name]: e.target.value,
                                                    }))
                                                }
                                                className="font-mono text-xs"
                                            />
                                        </div>
                                    ) : field.type === 'boolean' ? (
                                        <label className="inline-flex items-center gap-2 text-[13px] text-zinc-700">
                                            <input
                                                type="checkbox"
                                                checked={Boolean(formValues[field.name])}
                                                onChange={(e) =>
                                                    setFormValues((prev) => ({
                                                        ...prev,
                                                        [field.name]: e.target.checked,
                                                    }))
                                                }
                                                className="size-4 rounded accent-ink"
                                            />
                                            {Boolean(formValues[field.name]) ? 'true' : 'false'}
                                        </label>
                                    ) : field.enumValues ? (
                                        <Select
                                            value={String(formValues[field.name] ?? '')}
                                            onChange={(e) =>
                                                setFormValues((prev) => ({
                                                    ...prev,
                                                    [field.name]: e.target.value,
                                                }))
                                            }
                                        >
                                            {!field.required && <option value="">(unset)</option>}
                                            {field.enumValues.map((opt) => (
                                                <option key={opt} value={opt}>
                                                    {opt}
                                                </option>
                                            ))}
                                        </Select>
                                    ) : (
                                        <Input
                                            type={
                                                field.type === 'number' || field.type === 'integer'
                                                    ? 'number'
                                                    : 'text'
                                            }
                                            step={field.type === 'number' ? 'any' : undefined}
                                            value={String(formValues[field.name] ?? '')}
                                            onChange={(e) =>
                                                setFormValues((prev) => ({
                                                    ...prev,
                                                    [field.name]: e.target.value,
                                                }))
                                            }
                                        />
                                    )}
                                </div>
                            ))}
                        </div>
                    ) : (
                        <Textarea
                            rows={8}
                            value={rawJson}
                            onChange={(e) => setRawJson(e.target.value)}
                            className="font-mono text-xs"
                            placeholder='{"key": "value"}'
                        />
                    )}

                    <div className="flex items-center gap-2">
                        <Button
                            type="button"
                            variant="primary"
                            onClick={runTool}
                            disabled={running}
                        >
                            <Play className="size-3.5" />
                            {running ? 'Running…' : 'Run tool'}
                        </Button>
                    </div>

                    {error && (
                        <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-[13px] text-red-700">
                            {error}
                        </div>
                    )}

                    {result && (
                        <div className="flex flex-col gap-3 rounded-2xl border border-black/[0.06] bg-[#f7f7f8] p-4">
                            <div className="flex items-center justify-between gap-2">
                                <div className="flex items-center gap-2">
                                    <Badge tone={result.is_error ? 'red' : 'green'}>
                                        {result.is_error ? 'Tool returned error' : 'Success'}
                                    </Badge>
                                    <span className="text-xs text-zinc-500">
                                        {result.duration_ms} ms
                                    </span>
                                </div>
                            </div>

                            <div>
                                <div className="mb-1 text-[11px] font-medium uppercase tracking-wide text-zinc-400">
                                    Content
                                </div>
                                <pre className="max-h-80 overflow-auto rounded-xl bg-white p-3 font-mono text-xs text-zinc-800 shadow-[0_0_0_1px_rgb(0_0_0/0.06)]">
                                    {JSON.stringify(result.content, null, 2)}
                                </pre>
                            </div>

                            {result.structured_content !== null &&
                                result.structured_content !== undefined && (
                                    <div>
                                        <div className="mb-1 text-[11px] font-medium uppercase tracking-wide text-zinc-400">
                                            Structured Content
                                        </div>
                                        <pre className="max-h-60 overflow-auto rounded-xl bg-white p-3 font-mono text-xs text-zinc-800 shadow-[0_0_0_1px_rgb(0_0_0/0.06)]">
                                            {JSON.stringify(result.structured_content, null, 2)}
                                        </pre>
                                    </div>
                                )}

                            {result.console_output && (
                                <div>
                                    <div className="mb-1 text-[11px] font-medium uppercase tracking-wide text-zinc-400">
                                        Console Output
                                    </div>
                                    <pre className="max-h-40 overflow-auto rounded-xl bg-zinc-950 p-3 font-mono text-xs text-zinc-100">
                                        {result.console_output}
                                    </pre>
                                </div>
                            )}
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
}
