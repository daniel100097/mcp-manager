import { useMutation } from "@tanstack/react-query";
import { AlertTriangle, Play, Upload } from "lucide-react";
import { type FormEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import { SegmentedControl } from "@/components/app/segmented-control";
import { Notice, ToneBadge } from "@/components/app/tone";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { errorMessage, useTRPC } from "@/lib/trpc";

/** A tool the web tool tester can run. */
export interface TestableTool {
    targetKind: "mcp_tool" | "custom_tool";
    targetId: number;
    name: string;
    description: string | null;
    inputSchema: Record<string, unknown>;
    /** `false` warns that running the tool may change data. Left out, nothing is said about it. */
    readOnlyHint?: boolean;
}

interface SchemaField {
    name: string;
    type: string;
    description?: string;
    enumValues?: string[];
    required: boolean;
    defaultValue?: unknown;
    isUpload: boolean;
}

type Mode = "form" | "json";

const FORM_TYPES = ["string", "number", "integer", "boolean"];

// Radix has no empty item value, so leaving an optional enum unset gets a value no real option uses.
const UNSET = "__unset__";

function asInputString(value: unknown): string {
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    return "";
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The top-level properties of an input schema, as far as a form can ask for them. */
function schemaFields(schema: Record<string, unknown>): SchemaField[] {
    if (!isRecord(schema.properties)) return [];

    const required = new Set(Array.isArray(schema.required) ? schema.required.filter((item) => typeof item === "string") : []);

    const fields: SchemaField[] = [];
    for (const [name, definition] of Object.entries(schema.properties)) {
        if (!isRecord(definition)) continue;

        const rawType = Array.isArray(definition.type) ? definition.type.find((type) => type !== "null") : definition.type;
        const enumValues = Array.isArray(definition.enum) ? definition.enum.filter((value) => typeof value === "string") : [];

        fields.push({
            name,
            type: typeof rawType === "string" ? rawType : "string",
            description: typeof definition.description === "string" ? definition.description : undefined,
            enumValues: enumValues.length > 0 ? enumValues : undefined,
            required: required.has(name),
            defaultValue: definition.default,
            isUpload: definition["x-mcp-upload"] === true,
        });
    }
    return fields;
}

function initialValues(fields: SchemaField[]): Record<string, unknown> {
    const values: Record<string, unknown> = {};
    for (const field of fields) {
        if (field.defaultValue !== undefined) values[field.name] = field.defaultValue;
        else if (field.type === "boolean") values[field.name] = false;
        else if (field.enumValues && field.required) values[field.name] = field.enumValues[0];
    }
    return values;
}

/** The arguments the form holds, with numbers and booleans as such and unset fields left out. */
function formArguments(fields: SchemaField[], values: Record<string, unknown>): Record<string, unknown> {
    const args: Record<string, unknown> = {};
    for (const field of fields) {
        const value = values[field.name];
        if (value === undefined || value === "") {
            if (field.required && field.type === "string" && value === "") args[field.name] = "";
            continue;
        }

        const text = asInputString(value);
        if (field.type === "integer") {
            const parsed = Number.parseInt(text, 10);
            if (!Number.isNaN(parsed)) args[field.name] = parsed;
        } else if (field.type === "number") {
            const parsed = Number.parseFloat(text);
            if (!Number.isNaN(parsed)) args[field.name] = parsed;
        } else if (field.type === "boolean") {
            args[field.name] = Boolean(value);
        } else {
            args[field.name] = text;
        }
    }
    return args;
}

interface StagedFile {
    filename: string;
    sizeBytes: number;
}

/** Stages a file for a tool run, as `handleWebUpload` on the server takes it. Resolves to the upload's id. */
async function stageUpload(file: File): Promise<{ uploadId: string } & StagedFile> {
    const body = new FormData();
    body.append("file", file);

    const response = await fetch("/tool-executions/uploads", { method: "POST", body, headers: { accept: "application/json" } });
    const data = (await response.json().catch(() => null)) as {
        upload_id?: string;
        filename?: string;
        size_bytes?: number;
        error?: string;
    } | null;
    if (!response.ok || !data?.upload_id) throw new Error(data?.error || `Upload failed with HTTP ${response.status}`);

    return { uploadId: data.upload_id, filename: data.filename || file.name, sizeBytes: data.size_bytes ?? file.size };
}

function ResultBlock({ label, className, children }: { label: string; className: string; children: string }) {
    return (
        <div>
            <div className="mb-1 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">{label}</div>
            <pre className={`overflow-auto rounded-lg p-3 font-mono text-xs ${className}`}>{children}</pre>
        </div>
    );
}

function ToolTester({ tool }: { tool: TestableTool }) {
    const trpc = useTRPC();
    const idPrefix = useId();
    const resultRef = useRef<HTMLDivElement>(null);

    const fields = useMemo(() => schemaFields(tool.inputSchema), [tool.inputSchema]);
    const hasForm = fields.length > 0 && fields.every((field) => FORM_TYPES.includes(field.type));

    const [mode, setMode] = useState<Mode>(hasForm ? "form" : "json");
    const [values, setValues] = useState(() => initialValues(fields));
    const [rawJson, setRawJson] = useState(() => JSON.stringify(initialValues(fields), null, 2));
    const [uploadingField, setUploadingField] = useState<string | null>(null);
    const [stagedFiles, setStagedFiles] = useState<Record<string, StagedFile>>({});
    const [uploadError, setUploadError] = useState<string | null>(null);

    const run = useMutation(trpc.toolExecutions.run.mutationOptions());
    const result = run.data;
    const error = uploadError ?? (run.error ? errorMessage(run.error) : null);

    useEffect(() => {
        if (result) resultRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }, [result]);

    const setValue = (name: string, value: unknown) => setValues((current) => ({ ...current, [name]: value }));

    const uploadFile = async (fieldName: string, file: File | undefined) => {
        if (!file) return;
        setUploadingField(fieldName);
        setUploadError(null);
        try {
            const staged = await stageUpload(file);
            setValue(fieldName, staged.uploadId);
            setStagedFiles((current) => ({ ...current, [fieldName]: staged }));
        } catch (cause) {
            setUploadError(cause instanceof Error ? cause.message : "File upload failed");
        } finally {
            setUploadingField(null);
        }
    };

    const switchMode = (next: Mode) => {
        if (next === "json" && mode === "form") {
            setRawJson(JSON.stringify(formArguments(fields, values), null, 2));
        } else if (next === "form" && mode === "json") {
            try {
                const parsed: unknown = JSON.parse(rawJson || "{}");
                if (isRecord(parsed)) setValues(parsed);
            } catch {
                // The form keeps its previous values while the raw JSON does not parse.
            }
        }
        setMode(next);
    };

    const submit = (event: FormEvent) => {
        event.preventDefault();
        setUploadError(null);
        run.mutate({
            targetKind: tool.targetKind,
            targetId: tool.targetId,
            argumentsJson: mode === "json" ? rawJson : JSON.stringify(formArguments(fields, values)),
        });
    };

    const fieldControl = (field: SchemaField, id: string) => {
        const text = asInputString(values[field.name]);

        if (field.isUpload) {
            const staged = stagedFiles[field.name];
            return (
                <div className="flex flex-col gap-2.5 rounded-lg border bg-muted/50 p-3">
                    <Button
                        asChild
                        variant="outline"
                        size="sm"
                        className="w-fit cursor-pointer focus-within:ring-[3px] focus-within:ring-ring/50"
                    >
                        <label>
                            <Upload className="size-3.5" />
                            {uploadingField === field.name ? "Uploading file…" : "Choose file (max 50 MB)"}
                            <input
                                type="file"
                                disabled={uploadingField !== null}
                                onChange={(event) => {
                                    const file = event.target.files?.[0];
                                    event.target.value = "";
                                    void uploadFile(field.name, file);
                                }}
                                className="sr-only"
                            />
                        </label>
                    </Button>
                    {staged && (
                        <div className="text-xs text-emerald-700 dark:text-emerald-400">
                            Staged {staged.filename} ({(staged.sizeBytes / 1024).toFixed(1)} KB)
                        </div>
                    )}
                    <Input
                        id={id}
                        type="text"
                        required={field.required}
                        placeholder="upl_… (or choose a file above)"
                        value={text}
                        onChange={(event) => setValue(field.name, event.target.value)}
                        className="bg-background font-mono text-xs"
                    />
                </div>
            );
        }

        if (field.type === "boolean") {
            return (
                <div className="flex items-center gap-2 text-sm">
                    <Checkbox
                        id={id}
                        checked={Boolean(values[field.name])}
                        onCheckedChange={(checked) => setValue(field.name, checked === true)}
                    />
                    {values[field.name] ? "true" : "false"}
                </div>
            );
        }

        if (field.enumValues) {
            return (
                <Select required={field.required} value={text} onValueChange={(next) => setValue(field.name, next === UNSET ? "" : next)}>
                    <SelectTrigger id={id} className="w-full min-w-0">
                        <SelectValue placeholder="(unset)" />
                    </SelectTrigger>
                    <SelectContent>
                        {!field.required && <SelectItem value={UNSET}>(unset)</SelectItem>}
                        {field.enumValues.map((option) => (
                            <SelectItem key={option} value={option}>
                                {option}
                            </SelectItem>
                        ))}
                    </SelectContent>
                </Select>
            );
        }

        const isNumeric = field.type === "number" || field.type === "integer";
        return (
            <Input
                id={id}
                type={isNumeric ? "number" : "text"}
                required={field.required}
                step={field.type === "number" ? "any" : undefined}
                value={text}
                onChange={(event) => setValue(field.name, event.target.value)}
            />
        );
    };

    return (
        <>
            <SheetHeader className="border-b px-6 py-4 pr-12">
                <div className="flex flex-wrap items-center gap-2">
                    <SheetTitle className="min-w-0 font-mono text-sm break-all">{tool.name}</SheetTitle>
                    <ToneBadge>{tool.targetKind === "mcp_tool" ? "MCP tool" : "Custom tool"}</ToneBadge>
                </div>
                <SheetDescription className={tool.description ? "text-xs" : "sr-only"}>
                    {tool.description ?? "Runs the tool with the arguments below."}
                </SheetDescription>
            </SheetHeader>

            <form onSubmit={submit} className="flex flex-1 flex-col gap-5 overflow-y-auto px-6 py-5">
                {tool.readOnlyHint === false && (
                    <Notice tone="amber" className="flex items-start gap-2.5 text-xs">
                        <AlertTriangle className="mt-0.5 size-4 shrink-0" />
                        <span>
                            This tool is not marked read-only. Running it executes against the live upstream target and may modify data.
                        </span>
                    </Notice>
                )}

                <div className="flex items-center justify-between gap-3">
                    <span className="text-sm font-medium">Arguments</span>
                    <SegmentedControl<Mode>
                        ariaLabel="Argument editor mode"
                        value={mode}
                        onChange={switchMode}
                        options={[
                            ...(hasForm ? [{ value: "form" as const, label: "Form" }] : []),
                            { value: "json" as const, label: "Raw JSON" },
                        ]}
                    />
                </div>

                {mode === "form" && hasForm ? (
                    <div className="flex flex-col gap-4">
                        {fields.map((field) => {
                            const id = `${idPrefix}-${field.name}`;
                            return (
                                <div key={field.name} className="grid gap-1.5">
                                    <Label htmlFor={id} className="gap-1.5">
                                        <span className="font-mono text-xs">{field.name}</span>
                                        {field.required && <span className="text-xs text-destructive">*</span>}
                                        <span className="text-xs font-normal text-muted-foreground">{field.type}</span>
                                    </Label>
                                    {field.description && <p className="text-xs text-muted-foreground">{field.description}</p>}
                                    {fieldControl(field, id)}
                                </div>
                            );
                        })}
                    </div>
                ) : (
                    <Textarea
                        rows={8}
                        aria-label="Arguments as JSON"
                        value={rawJson}
                        onChange={(event) => setRawJson(event.target.value)}
                        className="min-h-40 bg-muted/50 font-mono text-xs md:text-xs"
                        placeholder='{"key": "value"}'
                        spellCheck={false}
                    />
                )}

                <div>
                    <Button type="submit" disabled={run.isPending || uploadingField !== null}>
                        <Play className="size-3.5" />
                        {run.isPending ? "Running…" : "Run tool"}
                    </Button>
                </div>

                {error && <Notice tone="red">{error}</Notice>}

                {result && (
                    <div ref={resultRef} className="flex flex-col gap-3 rounded-xl border bg-muted/50 p-4">
                        <div className="flex items-center gap-2">
                            <ToneBadge tone={result.isError ? "red" : "green"}>
                                {result.isError ? "Tool returned error" : "Success"}
                            </ToneBadge>
                            <span className="text-xs text-muted-foreground tabular-nums">{result.durationMs} ms</span>
                        </div>

                        <ResultBlock label="Content" className="max-h-80 border bg-background">
                            {JSON.stringify(result.content, null, 2)}
                        </ResultBlock>

                        {result.structuredContent !== null && result.structuredContent !== undefined && (
                            <ResultBlock label="Structured Content" className="max-h-60 border bg-background">
                                {JSON.stringify(result.structuredContent, null, 2)}
                            </ResultBlock>
                        )}

                        {result.consoleOutput && (
                            <ResultBlock label="Console Output" className="max-h-40 bg-zinc-950 text-zinc-100">
                                {result.consoleOutput}
                            </ResultBlock>
                        )}
                    </div>
                )}
            </form>
        </>
    );
}

/** A side drawer that builds a form from the tool's input schema, runs it and shows the result. Closed while `tool` is null. */
export function ToolTesterDrawer({ tool, onClose }: { tool: TestableTool | null; onClose: () => void }) {
    // Still shown while the drawer slides out, after the caller has cleared `tool`.
    const [shown, setShown] = useState(tool);
    if (tool && tool !== shown) setShown(tool);

    return (
        <Sheet open={tool !== null} onOpenChange={(open) => !open && onClose()}>
            <SheetContent className="w-full gap-0 sm:max-w-xl">
                {shown && <ToolTester key={`${shown.targetKind}:${shown.targetId}`} tool={shown} />}
            </SheetContent>
        </Sheet>
    );
}
