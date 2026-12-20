import { eq, inArray, lt } from "drizzle-orm";
import {
    type ActivityLog,
    type ActivitySource,
    type ActivityStatus,
    activityLogs,
    db,
    type ErrorKind,
    machines,
    machineTokens,
    projects,
    type TargetKind,
} from "./db";
import { truncate } from "./domain/text";
import { env } from "./env";

export interface NewActivityLog {
    userId: number;
    source: ActivitySource;
    machineId?: number | null;
    machineName?: string | null;
    machineTokenId?: number | null;
    projectId?: number | null;
    projectKey?: string | null;
    agentSlug?: string | null;
    agentRaw?: string | null;
    mcpMethod: string;
    targetKind?: TargetKind | null;
    mcpServerId?: number | null;
    serverSlug?: string | null;
    customToolId?: number | null;
    toolName?: string | null;
    status: ActivityStatus;
    errorKind?: ErrorKind | null;
    /** Stored redacted and summarized; pass the raw value. */
    requestSummary?: unknown;
    responseSummary?: unknown;
    consoleOutput?: string | null;
    durationMs?: number;
    clientIp?: string | null;
}

const MAX_STRING_BYTES = 4 * 1024;
const MAX_SUMMARY_BYTES = 16 * 1024;
const MAX_CONSOLE_BYTES = 8 * 1024;
const MAX_DEPTH = 12;
const MAX_ARRAY_ITEMS = 64;
const MAX_DURATION_MS = 2 ** 31 - 1;

const SENSITIVE_KEY_FRAGMENTS = [
    "password",
    "passwd",
    "secret",
    "token",
    "authorization",
    "api_key",
    "apikey",
    "cookie",
    "credential",
    "private_key",
    "client_secret",
    "upload_ticket",
];

const isSensitiveKey = (key: string) => SENSITIVE_KEY_FRAGMENTS.some((fragment) => key.toLowerCase().includes(fragment));

/** A secret can also be embedded in an otherwise ordinary error, argument or console message. */
export function redactSecrets(text: string): string {
    return text
        .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[REDACTED]")
        .replace(/\b(?:mcpm_(?:mt|ut)_|gh[opusr]_|github_pat_|xox[baprs]-|sk-(?:proj-)?|(?:sk|rk)_(?:live|test)_)[\w-]{8,}/g, "[REDACTED]")
        .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, "[REDACTED]")
        .replace(/\b(Bearer|Basic)\s+[\w.+~/=-]+/gi, "$1 [REDACTED]")
        .replace(
            /(["']?(?:password|api[-_]?key|secret|access_token|refresh_token)["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s&,]+)/gi,
            "$1[REDACTED]",
        );
}

export function failureKind(error: unknown): ErrorKind {
    const kind = (error as { kind?: string } | null)?.kind;
    switch (kind) {
        case "timeout":
        case "auth_required":
        case "cancelled":
            return kind;
        case "ssrf":
        case "invalid_config":
        case "config_error":
            return "config";
        case "transport":
            return "upstream";
        case "invalid_arguments":
        case "runtime":
            return "tool_error";
        default:
            return "internal";
    }
}

function redact(value: unknown, depth: number): unknown {
    if (depth > MAX_DEPTH) return "[truncated: max depth]";

    if (typeof value === "string") {
        const bytes = Buffer.byteLength(value);
        return bytes > MAX_STRING_BYTES ? `[omitted: ${bytes} bytes]` : redactSecrets(value);
    }
    if (Array.isArray(value)) return value.slice(0, MAX_ARRAY_ITEMS).map((item) => redact(item, depth + 1));
    if (value !== null && typeof value === "object") {
        return Object.fromEntries(
            Object.entries(value).map(([key, item]) => [key, isSensitiveKey(key) ? "[REDACTED]" : redact(item, depth + 1)]),
        );
    }
    return value;
}

/** Replaces the values of secret-looking keys, summarizes strings over 4 KB and caps the whole at 16 KB. */
export function redactAndSummarize(value: unknown): unknown {
    const redacted = redact(value, 0);
    const serialized = JSON.stringify(redacted) ?? "null";
    const bytes = Buffer.byteLength(serialized);
    if (bytes <= MAX_SUMMARY_BYTES) return redacted;

    return { _truncated: true, bytes, preview: truncate(serialized, 1024) };
}

/** Cuts console output to 8 KB, at a character boundary. */
export function truncateConsoleOutput(raw: string): string {
    const bytes = Buffer.from(raw);
    if (bytes.length <= MAX_CONSOLE_BYTES) return raw;

    let end = MAX_CONSOLE_BYTES;
    // Bytes of the form 10xxxxxx continue a character that started earlier.
    while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
    return `${bytes.subarray(0, end).toString()}…\n[truncated: ${bytes.length} total bytes]`;
}

const cut = (value: string | null | undefined, length: number) => (value == null ? null : truncate(value, length));
const summary = (value: unknown) => (value === undefined || value === null ? null : redactAndSummarize(value));
const duration = (ms: number | undefined) => Math.min(Math.max(Math.round(ms ?? 0), 0), MAX_DURATION_MS);

/** Writes one activity log row, redacting secrets from its summaries. */
export function recordActivity(entry: NewActivityLog): ActivityLog {
    return db
        .insert(activityLogs)
        .values({
            userId: entry.userId,
            source: entry.source,
            machineId: entry.machineId ?? null,
            machineName: entry.machineName ?? null,
            machineTokenId: entry.machineTokenId ?? null,
            projectId: entry.projectId ?? null,
            projectKey: entry.projectKey ?? null,
            agentSlug: entry.agentSlug ?? null,
            agentRaw: cut(entry.agentRaw, 255),
            mcpMethod: entry.mcpMethod,
            targetKind: entry.targetKind ?? null,
            mcpServerId: entry.mcpServerId ?? null,
            serverSlug: entry.serverSlug ?? null,
            customToolId: entry.customToolId ?? null,
            toolName: cut(entry.toolName, 255),
            status: entry.status,
            errorKind: entry.errorKind ?? (entry.status === "error" ? "tool_error" : null),
            requestSummary: summary(entry.requestSummary),
            responseSummary: summary(entry.responseSummary),
            consoleOutput: entry.consoleOutput == null ? null : truncateConsoleOutput(redactSecrets(entry.consoleOutput)),
            durationMs: duration(entry.durationMs),
            clientIp: cut(entry.clientIp, 64),
        })
        .returning()
        .get();
}

/** Updates an activity log row once its call has finished (used by the bridge's two-step calls). */
export function finishActivity(
    id: number,
    patch: Pick<NewActivityLog, "status" | "errorKind" | "responseSummary" | "consoleOutput" | "durationMs">,
): void {
    db.update(activityLogs)
        .set({
            status: patch.status,
            errorKind: patch.errorKind ?? (patch.status === "error" ? "tool_error" : null),
            ...(patch.responseSummary !== undefined ? { responseSummary: summary(patch.responseSummary) } : {}),
            ...(patch.consoleOutput != null ? { consoleOutput: truncateConsoleOutput(redactSecrets(patch.consoleOutput)) } : {}),
            ...(patch.durationMs !== undefined ? { durationMs: duration(patch.durationMs) } : {}),
        })
        .where(eq(activityLogs.id, id))
        .run();
}

interface BufferedTouches {
    tokens: Map<number, { at: Date; clientIp: string | null }>;
    machines: Map<number, Date>;
    projects: Map<number, Date>;
}

const emptyTouches = (): BufferedTouches => ({ tokens: new Map(), machines: new Map(), projects: new Map() });
let touches = emptyTouches();

/** Buffers `last_used_at` / `last_seen_at` updates so a busy token does not write on every request. */
export const lastSeenBuffer = {
    record(tokenId: number, machineId: number, projectId: number | null, clientIp: string | null): void {
        const now = new Date();
        touches.tokens.set(tokenId, { at: now, clientIp });
        touches.machines.set(machineId, now);
        if (projectId !== null) touches.projects.set(projectId, now);
    },
    /** Writes the buffered timestamps. Called every 30 seconds and at shutdown. */
    flush(): void {
        const drained = touches;
        touches = emptyTouches();
        if (drained.tokens.size + drained.machines.size + drained.projects.size === 0) return;

        db.transaction((tx) => {
            for (const [tokenId, { at, clientIp }] of drained.tokens) {
                tx.update(machineTokens).set({ lastUsedAt: at, lastUsedIp: clientIp }).where(eq(machineTokens.id, tokenId)).run();
            }
            for (const [machineId, at] of drained.machines) {
                tx.update(machines).set({ lastSeenAt: at }).where(eq(machines.id, machineId)).run();
            }
            for (const [projectId, at] of drained.projects) {
                tx.update(projects).set({ lastSeenAt: at }).where(eq(projects.id, projectId)).run();
            }
        });
    },
};

const PRUNE_CHUNK = 1000;

/** Deletes activity older than `AUDIT_LOG_RETENTION_DAYS`. Called daily. */
export function pruneActivityLogs(): void {
    const retentionDays = Math.max(env().auditLogRetentionDays, 1);
    const cutoff = new Date(Date.now() - retentionDays * 86_400_000);

    for (;;) {
        const expired = db
            .select({ id: activityLogs.id })
            .from(activityLogs)
            .where(lt(activityLogs.createdAt, cutoff))
            .limit(PRUNE_CHUNK)
            .all()
            .map((row) => row.id);
        if (expired.length > 0) db.delete(activityLogs).where(inArray(activityLogs.id, expired)).run();
        if (expired.length < PRUNE_CHUNK) return;
    }
}
