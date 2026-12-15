import { and, eq } from "drizzle-orm";
import { type CustomTool, credentials, customToolCredentials, db } from "../db";
import { staticSecretValue } from "../domain/credentials";
import { extractUploadFields } from "../domain/custom-tools";
import { env } from "../env";
import { markUploadsConsumed, resolveUploadsForUser } from "../uploads/service";
import { configError, JsToolError, type JsToolExecutionResult, type SandboxJob, type SandboxMessage, timeoutError } from "./job";

export { JsToolError, type JsToolErrorKind, type JsToolExecutionResult } from "./job";

const MAX_GLOBAL_CONCURRENCY = 16;
const MAX_PER_USER_CONCURRENCY = 4;
const MAX_UPLOAD_IDS_PER_CALL = 10;
let loopbackFetchForTests = false;

/**
 * Lets tests point `ctx.fetch` at a mock server on `http://127.0.0.1`, when `ALLOW_PRIVATE_UPSTREAM_URLS`
 * is on as well. Every allowlist still applies. The application never calls this: outside tests `ctx.fetch`
 * reaches public HTTPS hosts only, whatever is configured.
 */
export function allowLoopbackFetchForTests(allow: boolean): void {
    loopbackFetchForTests = allow;
}

const running = { total: 0, perUser: new Map<number, number>() };

/** Takes a slot for one execution, or refuses at once. Returns the function that gives it back. */
function acquireSlot(userId: number): () => void {
    const mine = running.perUser.get(userId) ?? 0;
    if (running.total >= MAX_GLOBAL_CONCURRENCY || mine >= MAX_PER_USER_CONCURRENCY) {
        throw new JsToolError("concurrency_limit", "Too many concurrent custom tool executions; please retry shortly");
    }
    running.total++;
    running.perUser.set(userId, mine + 1);

    return () => {
        running.total--;
        const left = (running.perUser.get(userId) ?? 1) - 1;
        if (left > 0) running.perUser.set(userId, left);
        else running.perUser.delete(userId);
    };
}

/** Upload ids among the arguments, taken only from parameters marked as uploads. */
function uploadIdsIn(tool: CustomTool, args: Record<string, unknown>): string[] {
    const ids = new Set<string>();
    for (const field of extractUploadFields(tool.inputSchema)) {
        if (ids.size >= MAX_UPLOAD_IDS_PER_CALL) break;
        const value = args[field];
        if (typeof value === "string" && value.startsWith("upl_") && value.length <= 40) ids.add(value);
    }
    return [...ids];
}

/** Reads the tool's bound credentials for this invocation. @throws JsToolError */
function credentialsFor(tool: CustomTool): SandboxJob["secrets"] {
    const secrets: SandboxJob["secrets"] = new Map();
    const bindings = db
        .select()
        .from(customToolCredentials)
        .where(and(eq(customToolCredentials.customToolId, tool.id), eq(customToolCredentials.userId, tool.userId)))
        .all();
    if (bindings.length > 0 && tool.allowedHosts.length === 0) {
        throw configError("Custom tools with bound credentials must declare at least one allowed host.");
    }

    for (const binding of bindings) {
        const credential = db
            .select()
            .from(credentials)
            .where(and(eq(credentials.id, binding.credentialId), eq(credentials.userId, tool.userId)))
            .get();
        if (!credential) throw configError(`Bound credential for alias \`${binding.alias}\` no longer exists.`);
        if (credential.kind !== "static_secret") {
            throw configError(
                `Credential \`${credential.name}\` is not a static secret; only static credentials can be bound to custom tools.`,
            );
        }
        if (credential.allowedHosts.length === 0) {
            throw configError(`Bound credential \`${credential.name}\` must define non-empty allowed_hosts before use in custom JS tools.`);
        }

        const plaintext = staticSecretValue(credential);
        if (plaintext === null) throw configError(`Credential \`${credential.name}\` has no secret value.`);
        secrets.set(binding.alias, { plaintext, allowedHosts: credential.allowedHosts });
    }
    return secrets;
}

/** One isolated Bun worker per invocation. QuickJS is still the boundary for untrusted code. */
export async function executeCustomTool(tool: CustomTool, args: Record<string, unknown>): Promise<JsToolExecutionResult> {
    const release = acquireSlot(tool.userId);
    let worker: Worker | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const consumed = new Set<string>();
    try {
        const job: SandboxJob = {
            started: Date.now(),
            code: tool.code,
            args,
            inputSchema: tool.inputSchema,
            allowedHosts: tool.allowedHosts,
            secrets: credentialsFor(tool),
            uploads: resolveUploadsForUser(tool.userId, uploadIdsIn(tool, args)),
            timeoutMs: Math.min(Math.max(tool.timeoutMs, 1_000), 30_000),
            memoryLimitMb: Math.min(Math.max(tool.memoryLimitMb, 4), 64),
            allowLoopback: loopbackFetchForTests && process.env.NODE_ENV === "test" && env().allowPrivateUpstreamUrls,
        };
        const target = new URL("./sandbox-worker.js", import.meta.url);
        const child = new Worker(target, { smol: true });
        worker = child;
        return await new Promise<JsToolExecutionResult>((resolve, reject) => {
            // Interrupt normally inside QuickJS first. A blocked host callback must also have a hard stop.
            timer = setTimeout(() => reject(timeoutError(job.timeoutMs)), job.timeoutMs + 250);
            child.onmessage = ({ data }: MessageEvent<SandboxMessage>) => {
                if (data.type === "consumed") {
                    for (const id of data.ids) if (job.uploads.has(id)) consumed.add(id);
                } else if (data.type === "error") reject(new JsToolError(data.kind, data.message));
                else resolve(data.result);
            };
            child.onerror = (event) => {
                event.preventDefault();
                reject(new JsToolError("internal", "Custom tool worker failed"));
            };
            child.postMessage(job);
        });
    } finally {
        clearTimeout(timer);
        worker?.terminate();
        release();
        if (consumed.size) markUploadsConsumed(tool.userId, [...consumed]);
    }
}
