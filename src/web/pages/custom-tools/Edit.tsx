import { useMutation, useQuery } from "@tanstack/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import { Play, Plus, Sparkles, Trash2 } from "lucide-react";
import { type FormEvent, useId, useState } from "react";
import { Link, Navigate, useBeforeUnload, useBlocker, useNavigate, useParams } from "react-router";
import { ConfirmDialog } from "@/components/app/confirm-dialog";
import { DangerZone } from "@/components/app/danger-zone";
import { Field, FieldError } from "@/components/app/field";
import { PageHeader } from "@/components/app/page-header";
import { SectionCard } from "@/components/app/section-card";
import { SegmentedControl } from "@/components/app/segmented-control";
import { ToneBadge } from "@/components/app/tone";
import { type TestableTool, ToolTesterDrawer } from "@/components/app/tool-tester-drawer";
import { UsedInCard } from "@/components/app/used-in-card";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { useActionHandlers } from "@/lib/actions";
import { fieldErrors, useTRPC } from "@/lib/trpc";
import { NotFound } from "@/pages/NotFound";
import type { AppRouter } from "../../../server/router";
import {
    type BuilderParam,
    DEFAULT_CODE,
    exposedName,
    isBuilderCompatible,
    paramsToSchemaJson,
    rowKey,
    schemaToParams,
    slugifyCustom,
    TOOL_TEMPLATES,
    type ToolTemplate,
} from "./schema";

type ToolPage = inferRouterOutputs<AppRouter>["customTools"]["get"];
type Tool = ToolPage["tool"];
type BindableCredential = ToolPage["credentials"][number];

interface EditorProps {
    tool: Tool | null;
    bindings: ToolPage["bindings"];
    credentials: BindableCredential[];
    placements: ToolPage["placements"] | null;
    /** Given for a stored tool: asks to delete it. */
    onDelete?: () => void;
    deleting?: boolean;
}

/** A bound credential in the form. `key` only tells the rows apart. */
interface BindingRow {
    key: string;
    alias: string;
    credentialId: number;
}

type SchemaMode = "builder" | "json";

const dangerGhost = "text-destructive hover:bg-destructive/10 hover:text-destructive";

function parsedSchema(json: string): Record<string, unknown> | null {
    try {
        const parsed: unknown = JSON.parse(json || "{}");
        return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    } catch {
        return null;
    }
}

function CheckboxOption({ checked, onChange, label }: { checked: boolean; onChange: (checked: boolean) => void; label: string }) {
    const id = useId();
    return (
        <label htmlFor={id} className="inline-flex cursor-pointer items-center gap-1.5 text-xs">
            <Checkbox id={id} checked={checked} onCheckedChange={(next) => onChange(next === true)} className="bg-background" />
            {label}
        </label>
    );
}

function ToolEditor({ tool, bindings, credentials, placements, onDelete, deleting = false }: EditorProps) {
    const trpc = useTRPC();
    const isEdit = tool !== null;
    const initialSchema = tool?.inputSchema ?? { type: "object", properties: {} };

    const [data, setData] = useState({
        name: tool?.name ?? "",
        slug: tool?.slug ?? "",
        toolPrefix: tool?.toolPrefix ?? "",
        description: tool?.description ?? "",
        inputSchemaJson: JSON.stringify(initialSchema, null, 2),
        code: tool?.code ?? DEFAULT_CODE,
        allowedHosts: tool?.allowedHosts.join(", ") ?? "",
        timeoutMs: tool?.timeoutMs ?? 15_000,
        memoryLimitMb: tool?.memoryLimitMb ?? 16,
        isEnabled: tool?.isEnabled ?? true,
    });
    const [bindingRows, setBindingRows] = useState<BindingRow[]>(() =>
        bindings.map((binding) => ({ key: rowKey(), alias: binding.alias, credentialId: binding.credentialId })),
    );
    const [schemaMode, setSchemaMode] = useState<SchemaMode>(() => (isBuilderCompatible(initialSchema) ? "builder" : "json"));
    const [params, setParams] = useState<BuilderParam[]>(() => schemaToParams(initialSchema));
    const [slugTouched, setSlugTouched] = useState(isEdit);
    const [testingTool, setTestingTool] = useState<TestableTool | null>(null);
    const [confirmDelete, setConfirmDelete] = useState(false);
    const [pendingExample, setPendingExample] = useState<ToolTemplate | null>(null);
    const [exampleAlias, setExampleAlias] = useState<string>();

    const set = <K extends keyof typeof data>(field: K, value: (typeof data)[K]) => setData((current) => ({ ...current, [field]: value }));

    const input = { ...data, credentialBindings: bindingRows.map(({ alias, credentialId }) => ({ alias, credentialId })) };
    const snapshot = JSON.stringify(input);
    // What the server holds, to tell whether anything waits to be saved.
    const [savedSnapshot, setSavedSnapshot] = useState(snapshot);
    const create = useMutation(trpc.customTools.create.mutationOptions(useActionHandlers()));
    const update = useMutation(trpc.customTools.update.mutationOptions(useActionHandlers()));
    const isDirty = snapshot !== savedSnapshot && !create.isSuccess && !deleting;
    const blocker = useBlocker(isDirty);
    useBeforeUnload((event) => {
        if (isDirty) event.preventDefault();
    });

    if (create.isSuccess) return <Navigate to={`/custom-tools/${create.data.id}`} replace />;
    const saving = create.isPending || update.isPending;
    const errors = fieldErrors(isEdit ? update.error : create.error);

    const currentSchema = parsedSchema(data.inputSchemaJson);
    const canUseBuilder = currentSchema !== null && isBuilderCompatible(currentSchema);
    const agentName = exposedName(data.toolPrefix, data.slug);

    const syncParams = (next: BuilderParam[]) => {
        setParams(next);
        set("inputSchemaJson", paramsToSchemaJson(next));
    };
    const changeParam = (key: string, changes: Partial<BuilderParam>) =>
        syncParams(params.map((param) => (param.key === key ? { ...param, ...changes } : param)));

    const switchSchemaMode = (next: SchemaMode) => {
        if (next === "builder" && schemaMode === "json") {
            if (!canUseBuilder) return;
            setParams(schemaToParams(currentSchema));
        }
        setSchemaMode(next);
    };

    const loadExample = (example: ToolTemplate) => {
        setData((current) => ({
            ...current,
            name: example.name,
            slug: example.slug,
            description: example.description,
            inputSchemaJson: JSON.stringify(example.schema, null, 2),
            code: example.code,
            allowedHosts: example.allowedHosts,
        }));
        setParams(schemaToParams(example.schema));
        setBindingRows([]);
        setSlugTouched(true);
        setExampleAlias(example.alias);
        setPendingExample(null);
    };

    const addBinding = () => {
        const credential = credentials.find((candidate) => candidate.allowedHosts.length > 0) ?? credentials[0];
        if (!credential) return;
        setBindingRows((rows) => [
            ...rows,
            { key: rowKey(), alias: rows.length === 0 && exampleAlias ? exampleAlias : "API_TOKEN", credentialId: credential.id },
        ]);
    };
    const changeBinding = (key: string, changes: Partial<BindingRow>) =>
        setBindingRows((rows) => rows.map((row) => (row.key === key ? { ...row, ...changes } : row)));

    const submit = (event: FormEvent) => {
        event.preventDefault();
        if (!isEdit) {
            create.mutate(input);
            return;
        }
        // The slug never changes once the tool exists.
        const { slug: _slug, ...changes } = input;
        update.mutate({ id: tool.id, ...changes }, { onSuccess: () => setSavedSnapshot(snapshot) });
    };

    return (
        <>
            <PageHeader
                backTo="/custom-tools"
                backLabel="Custom Tools"
                title={isEdit ? tool.name : "Create custom tool"}
                badges={
                    isEdit ? (
                        <>
                            <code className="rounded-md border bg-card px-2 py-0.5 font-mono text-xs break-all">{tool.exposedName}</code>
                            {!tool.isEnabled && <ToneBadge tone="red">Disabled</ToneBadge>}
                        </>
                    ) : undefined
                }
                actions={
                    isEdit ? (
                        <Button
                            type="button"
                            variant="outline"
                            disabled={isDirty}
                            title={isDirty ? "Save your changes before testing this tool." : undefined}
                            onClick={() =>
                                setTestingTool({
                                    targetKind: "custom_tool",
                                    targetId: tool.id,
                                    name: tool.exposedName,
                                    description: tool.description,
                                    inputSchema: tool.inputSchema,
                                    readOnlyHint: false,
                                })
                            }
                        >
                            <Play className="size-3.5" />
                            {isDirty ? "Save to test" : "Test tool"}
                        </Button>
                    ) : (
                        <Select
                            value=""
                            disabled={saving}
                            onValueChange={(slug) => {
                                const example = TOOL_TEMPLATES.find((template) => template.slug === slug);
                                if (!example) return;
                                if (isDirty) setPendingExample(example);
                                else loadExample(example);
                            }}
                        >
                            <SelectTrigger aria-label="Load example">
                                <Sparkles className="size-3.5" />
                                <SelectValue placeholder="Load example" />
                            </SelectTrigger>
                            <SelectContent>
                                {TOOL_TEMPLATES.map((template) => (
                                    <SelectItem key={template.slug} value={template.slug}>
                                        {template.name}
                                    </SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                    )
                }
            />

            <form id="custom-tool-form" onSubmit={submit} className="flex flex-col gap-6" inert={create.isPending || deleting}>
                <SectionCard
                    title="Tool identity and runtime limits"
                    description={`Agents on the machines and projects this tool is added to see it as ${agentName}.`}
                >
                    <div className="grid gap-4 px-5 sm:grid-cols-2">
                        <Field label="Display name" error={errors.name} required>
                            {(id) => (
                                <Input
                                    id={id}
                                    value={data.name}
                                    onChange={(event) => {
                                        const name = event.target.value;
                                        setData((current) => ({
                                            ...current,
                                            name,
                                            slug: slugTouched ? current.slug : slugifyCustom(name),
                                        }));
                                    }}
                                    placeholder="YouTrack Upload Attachment"
                                    required
                                />
                            )}
                        </Field>

                        <Field label="Slug" hint={isEdit ? "Immutable after creation." : undefined} error={errors.slug} required>
                            {(id) => (
                                <Input
                                    id={id}
                                    value={data.slug}
                                    disabled={isEdit}
                                    onChange={(event) => {
                                        setSlugTouched(true);
                                        set("slug", event.target.value);
                                    }}
                                    placeholder="youtrack_upload_attachment"
                                    className="font-mono text-xs md:text-xs"
                                    required
                                />
                            )}
                        </Field>

                        <Field
                            label="Tool name prefix"
                            hint={`Optional. Agents see this tool as ${agentName}.`}
                            error={errors.toolPrefix}
                            className="sm:col-span-2"
                        >
                            {(id) => (
                                <Input
                                    id={id}
                                    value={data.toolPrefix}
                                    onChange={(event) => set("toolPrefix", event.target.value)}
                                    placeholder="none"
                                    className="font-mono text-xs md:text-xs"
                                />
                            )}
                        </Field>

                        <Field
                            label="Description"
                            hint="Shown to AI agents in tools/list."
                            error={errors.description}
                            required
                            className="sm:col-span-2"
                        >
                            {(id) => (
                                <Input
                                    id={id}
                                    value={data.description}
                                    onChange={(event) => set("description", event.target.value)}
                                    placeholder="Attach a staged file to a YouTrack issue."
                                    required
                                />
                            )}
                        </Field>

                        <Field
                            label="Allowed outbound HTTPS hosts (comma-separated)"
                            hint="Leave empty for pure computation tools (blocks all ctx.fetch calls). Required when binding credentials."
                            error={errors.allowedHosts}
                            className="sm:col-span-2"
                        >
                            {(id) => (
                                <Input
                                    id={id}
                                    value={data.allowedHosts}
                                    onChange={(event) => set("allowedHosts", event.target.value)}
                                    placeholder="youtrack.example.com, api.example.com:8443"
                                    className="font-mono text-xs md:text-xs"
                                />
                            )}
                        </Field>

                        <Field label="Timeout (ms, 1000–30000)" error={errors.timeoutMs}>
                            {(id) => (
                                <Input
                                    id={id}
                                    type="number"
                                    min={1000}
                                    max={30000}
                                    value={data.timeoutMs}
                                    onChange={(event) => set("timeoutMs", Number.parseInt(event.target.value, 10) || 15_000)}
                                />
                            )}
                        </Field>

                        <Field label="Memory limit (MB, 4–64)" error={errors.memoryLimitMb}>
                            {(id) => (
                                <Input
                                    id={id}
                                    type="number"
                                    min={4}
                                    max={64}
                                    value={data.memoryLimitMb}
                                    onChange={(event) => set("memoryLimitMb", Number.parseInt(event.target.value, 10) || 16)}
                                />
                            )}
                        </Field>

                        <div className="flex items-center justify-between gap-4 rounded-lg border bg-muted/50 px-4 py-3 sm:col-span-2">
                            <div>
                                <div className="text-sm font-medium">
                                    Tool enabled <span className="font-normal text-muted-foreground">(applied on save)</span>
                                </div>
                                <div className="text-xs text-muted-foreground">
                                    Disable globally to stop all agents from calling this tool.
                                </div>
                            </div>
                            <Switch
                                checked={data.isEnabled}
                                onCheckedChange={(isEnabled) => set("isEnabled", isEnabled)}
                                aria-label="Enable custom tool"
                            />
                        </div>
                    </div>
                </SectionCard>

                <SectionCard
                    title="Bound credentials (opaque secret handles)"
                    description="JS receives an opaque handle from ctx.secret('ALIAS'). Real secrets are substituted only inside ctx.fetch headers for matching credential allowed hosts."
                    action={
                        <Button type="button" variant="outline" size="sm" onClick={addBinding} disabled={credentials.length === 0}>
                            <Plus className="size-3.5" />
                            Bind credential
                        </Button>
                    }
                >
                    <div className="flex flex-col gap-3 px-5">
                        {credentials.length === 0 ? (
                            <p className="text-sm text-muted-foreground">
                                No static credentials yet.{" "}
                                <Link to="/credentials" className="font-medium text-foreground underline">
                                    Create a credential with Allowed Hosts
                                </Link>{" "}
                                to bind it here.
                            </p>
                        ) : bindingRows.length === 0 ? (
                            <p className="text-sm text-muted-foreground">
                                {exampleAlias
                                    ? `Bind a static credential as ${exampleAlias} and replace the example host in the code and Allowed Hosts.`
                                    : "No credentials bound to this tool."}
                            </p>
                        ) : (
                            bindingRows.map((binding, index) => {
                                const selected = credentials.find((credential) => credential.id === binding.credentialId);
                                return (
                                    <div
                                        key={binding.key}
                                        className="grid gap-3 rounded-lg border bg-muted/50 p-3 sm:grid-cols-[1fr_1.5fr_auto] sm:items-end"
                                    >
                                        <Field label="JS alias">
                                            {(id) => (
                                                <Input
                                                    id={id}
                                                    value={binding.alias}
                                                    onChange={(event) => changeBinding(binding.key, { alias: event.target.value })}
                                                    placeholder="YOUTRACK_TOKEN"
                                                    className="bg-background font-mono text-xs md:text-xs"
                                                />
                                            )}
                                        </Field>
                                        <Field
                                            label="Vault credential"
                                            hint={
                                                selected && selected.allowedHosts.length === 0 ? (
                                                    <span className="text-amber-800 dark:text-amber-300">
                                                        Set Allowed Hosts on this credential before saving.
                                                    </span>
                                                ) : undefined
                                            }
                                        >
                                            {(id) => (
                                                <Select
                                                    value={String(binding.credentialId)}
                                                    onValueChange={(next) => changeBinding(binding.key, { credentialId: Number(next) })}
                                                >
                                                    <SelectTrigger id={id} className="w-full min-w-0 bg-background">
                                                        <SelectValue />
                                                    </SelectTrigger>
                                                    <SelectContent>
                                                        {credentials.map((credential) => (
                                                            <SelectItem key={credential.id} value={String(credential.id)}>
                                                                {credential.name}{" "}
                                                                {credential.allowedHosts.length > 0
                                                                    ? `(${credential.allowedHosts.join(", ")})`
                                                                    : "(no allowed hosts)"}
                                                            </SelectItem>
                                                        ))}
                                                    </SelectContent>
                                                </Select>
                                            )}
                                        </Field>
                                        <Button
                                            type="button"
                                            size="icon-sm"
                                            variant="ghost"
                                            className={dangerGhost}
                                            aria-label={`Remove binding ${binding.alias || index + 1}`}
                                            onClick={() => setBindingRows((rows) => rows.filter((row) => row.key !== binding.key))}
                                        >
                                            <Trash2 className="size-3.5" />
                                        </Button>
                                    </div>
                                );
                            })
                        )}
                        <FieldError message={errors.credentialBindings} />
                    </div>
                </SectionCard>

                <SectionCard
                    title="Input schema"
                    description='Define tool arguments. Mark a string parameter as "Staged file upload" (x-mcp-upload) to automatically expose mcp_manager__create_upload to agents.'
                >
                    <div className="flex flex-col gap-3 px-5">
                        <SegmentedControl<SchemaMode>
                            ariaLabel="Schema editor mode"
                            value={schemaMode}
                            onChange={switchSchemaMode}
                            options={[
                                {
                                    value: "builder",
                                    label: "Visual builder",
                                    disabled: !canUseBuilder,
                                    title: canUseBuilder
                                        ? undefined
                                        : "Visual builder is disabled because this schema uses advanced JSON Schema keywords.",
                                },
                                { value: "json", label: "Raw JSON" },
                            ]}
                        />

                        {schemaMode === "builder" ? (
                            <>
                                {params.map((param, index) => (
                                    <div
                                        key={param.key}
                                        className="grid gap-2.5 rounded-lg border bg-muted/50 p-3 sm:grid-cols-[1fr_116px_1.5fr_auto] sm:items-end"
                                    >
                                        <Field label="Parameter">
                                            {(id) => (
                                                <Input
                                                    id={id}
                                                    value={param.name}
                                                    onChange={(event) => changeParam(param.key, { name: event.target.value })}
                                                    placeholder="issue_id"
                                                    className="bg-background font-mono text-xs md:text-xs"
                                                />
                                            )}
                                        </Field>
                                        <Field label="Type">
                                            {(id) => (
                                                <Select
                                                    value={param.isUpload ? "string" : param.type}
                                                    disabled={param.isUpload}
                                                    onValueChange={(next) => changeParam(param.key, { type: next as BuilderParam["type"] })}
                                                >
                                                    <SelectTrigger id={id} className="w-full min-w-0 bg-background">
                                                        <SelectValue />
                                                    </SelectTrigger>
                                                    <SelectContent>
                                                        <SelectItem value="string">string</SelectItem>
                                                        <SelectItem value="integer">integer</SelectItem>
                                                        <SelectItem value="number">number</SelectItem>
                                                        <SelectItem value="boolean">boolean</SelectItem>
                                                    </SelectContent>
                                                </Select>
                                            )}
                                        </Field>
                                        <Field label="Description">
                                            {(id) => (
                                                <Input
                                                    id={id}
                                                    value={param.description}
                                                    onChange={(event) => changeParam(param.key, { description: event.target.value })}
                                                    placeholder="Target issue key"
                                                    className="bg-background"
                                                />
                                            )}
                                        </Field>
                                        <Button
                                            type="button"
                                            size="icon-sm"
                                            variant="ghost"
                                            className={dangerGhost}
                                            aria-label={`Remove parameter ${param.name || index + 1}`}
                                            onClick={() => syncParams(params.filter((other) => other.key !== param.key))}
                                        >
                                            <Trash2 className="size-3.5" />
                                        </Button>

                                        <div className="flex flex-wrap items-center gap-4 sm:col-span-4">
                                            <CheckboxOption
                                                checked={param.required}
                                                onChange={(required) => changeParam(param.key, { required })}
                                                label="Required"
                                            />
                                            <CheckboxOption
                                                checked={param.isUpload}
                                                onChange={(isUpload) => changeParam(param.key, { type: "string", isUpload })}
                                                label="Staged file upload (x-mcp-upload)"
                                            />
                                        </div>
                                    </div>
                                ))}

                                <div>
                                    <Button
                                        type="button"
                                        variant="outline"
                                        size="sm"
                                        onClick={() =>
                                            syncParams([
                                                ...params,
                                                {
                                                    key: rowKey(),
                                                    name: "",
                                                    type: "string",
                                                    description: "",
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
                                aria-label="Input schema as JSON"
                                value={data.inputSchemaJson}
                                onChange={(event) => set("inputSchemaJson", event.target.value)}
                                className="min-h-48 bg-muted/50 font-mono text-xs md:text-xs"
                                spellCheck={false}
                            />
                        )}
                        <FieldError message={errors.inputSchemaJson} />
                    </div>
                </SectionCard>

                <SectionCard
                    title="JavaScript implementation"
                    description="Export a default async function (args, ctx) running in an isolated QuickJS sandbox."
                    action={
                        <a
                            href="https://github.com/daniel100097/mcp-manager/blob/main/docs/custom-tools.md"
                            target="_blank"
                            rel="noreferrer"
                            className="text-sm underline underline-offset-4"
                        >
                            API reference
                        </a>
                    }
                >
                    <div className="flex flex-col gap-3 px-5">
                        <div className="flex flex-wrap gap-1.5">
                            <ToneBadge>ctx.secret(alias)</ToneBadge>
                            <ToneBadge>ctx.basicAuth(user, handle)</ToneBadge>
                            <ToneBadge>ctx.fetch(url, init)</ToneBadge>
                            <ToneBadge>ctx.uploads.get(uploadId)</ToneBadge>
                            <ToneBadge>console.log(...)</ToneBadge>
                        </div>
                        <Textarea
                            rows={16}
                            aria-label="JavaScript source"
                            value={data.code}
                            onChange={(event) => set("code", event.target.value)}
                            className="min-h-72 resize-y overflow-x-auto bg-muted/50 font-mono text-xs leading-relaxed whitespace-pre md:text-xs"
                            spellCheck={false}
                            required
                        />
                        <FieldError message={errors.code} />
                    </div>
                </SectionCard>
            </form>

            {isEdit && placements && (
                <UsedInCard
                    placements={placements}
                    what="custom tool"
                    name={tool.name}
                    isEnabled={tool.isEnabled}
                    target={{ customToolId: tool.id }}
                />
            )}

            {isEdit && (
                <DangerZone
                    description={`Deleting "${tool.name}" permanently removes its code, credential bindings, and every machine or project assignment.`}
                    buttonLabel="Delete custom tool"
                    onAction={() => setConfirmDelete(true)}
                />
            )}

            <div className="sticky bottom-4 z-20 flex w-full flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-xl border bg-card/95 px-5 py-3 shadow-lg backdrop-blur-sm">
                <div className="text-sm text-muted-foreground">
                    {isDirty ? (
                        <span className="font-medium text-amber-800 dark:text-amber-300">Unsaved changes</span>
                    ) : isEdit ? (
                        "All changes saved"
                    ) : (
                        "Ready to create custom tool"
                    )}
                </div>
                <div className="flex items-center gap-2">
                    <Button asChild variant="outline">
                        <Link to="/custom-tools">Cancel</Link>
                    </Button>
                    <Button type="submit" form="custom-tool-form" disabled={saving || (isEdit && !isDirty)}>
                        {saving ? "Saving…" : isEdit ? "Save changes" : "Create custom tool"}
                    </Button>
                </div>
            </div>

            {isEdit && (
                <ConfirmDialog
                    open={confirmDelete}
                    title={`Delete "${tool.name}"?`}
                    description="This permanently removes the custom tool, unbinds its credentials, and removes it from every machine and project."
                    confirmLabel="Delete custom tool"
                    pending={deleting}
                    onConfirm={() => onDelete?.()}
                    onCancel={() => setConfirmDelete(false)}
                />
            )}

            {blocker.state === "blocked" && (
                <ConfirmDialog
                    open
                    title="Discard unsaved changes?"
                    description="Leaving this page will discard your changes to the custom tool."
                    confirmLabel="Discard changes"
                    onConfirm={blocker.proceed}
                    onCancel={blocker.reset}
                />
            )}

            {pendingExample && (
                <ConfirmDialog
                    open
                    title={`Load “${pendingExample.name}”?`}
                    description="This replaces your draft’s name, slug, description, parameters, hosts and code, and clears its credential bindings."
                    confirmLabel="Replace draft"
                    onConfirm={() => loadExample(pendingExample)}
                    onCancel={() => setPendingExample(null)}
                />
            )}

            <ToolTesterDrawer tool={testingTool} onClose={() => setTestingTool(null)} />
        </>
    );
}

function NewTool() {
    const trpc = useTRPC();
    const form = useQuery(trpc.customTools.createForm.queryOptions());

    if (!form.data) return <Skeleton className="h-96 rounded-xl" />;
    return <ToolEditor tool={null} bindings={[]} credentials={form.data.credentials} placements={null} />;
}

function StoredTool({ id }: { id: number }) {
    const trpc = useTRPC();
    const navigate = useNavigate();
    const isId = Number.isInteger(id) && id > 0;

    const page = useQuery(trpc.customTools.get.queryOptions({ id }, { enabled: isId }));
    const remove = useMutation(
        trpc.customTools.delete.mutationOptions({ ...useActionHandlers({ onSuccess: () => navigate("/custom-tools") }) }),
    );
    // The deleted tool is reloaded, and missing, a moment before the list takes over.
    const leaving = remove.isPending || remove.isSuccess;

    if (!isId || (page.error?.data?.code === "NOT_FOUND" && !leaving)) return <NotFound />;
    if (!page.data) return <Skeleton className="h-96 rounded-xl" />;

    return <ToolEditor key={id} {...page.data} deleting={leaving} onDelete={() => remove.mutate({ id })} />;
}

/** The editor of a custom tool, and at `/custom-tools/create` the form for a new one. */
export function CustomToolsEdit() {
    const { id } = useParams();
    return id === undefined ? <NewTool /> : <StoredTool id={Number(id)} />;
}
