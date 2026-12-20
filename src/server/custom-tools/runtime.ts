import { and, eq } from "drizzle-orm";
import { type CustomTool, credentials, customToolCredentials, db } from "../db";
import { staticSecretValue } from "../domain/credentials";
import { extractUploadFields } from "../domain/custom-tools";
import { env } from "../env";
import { markUploadsConsumed, resolveUploadsForUser } from "../uploads/service";
import {
    configError,
    JsToolError,
    type JsToolExecutionResult,
    type SandboxJob,
    type SandboxMessage,
    type SchemaJob,
    type SerializedResult,
    timeoutError,
} from "./job";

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

const children = new Set<Bun.Subprocess>();
process.on("exit", () => {
    for (const child of children) child.kill("SIGKILL");
});

const workerFailed = () => new JsToolError("internal", "Custom tool worker failed");
const cancelled = () => new JsToolError("cancelled", "Custom tool execution cancelled");

/** QuickJS cannot interrupt some native calls. Kill the process and wait for it before returning its slot. */
async function runJob(job: SandboxJob | SchemaJob, signal?: AbortSignal, consumed?: Set<string>): Promise<SerializedResult | null> {
    if (signal?.aborted) throw cancelled();
    const { promise, resolve, reject } = Promise.withResolvers<SerializedResult | null>();
    const target = Bun.resolveSync("./sandbox-worker.js", import.meta.dir);
    const child = Bun.spawn([process.execPath, "--smol", "--no-env-file", target], {
        env: {},
        stdio: ["ignore", "ignore", "ignore"],
        ipc(message: SandboxMessage) {
            switch (message.type) {
                case "consumed":
                    if ("uploads" in job) for (const id of message.ids) if (job.uploads.has(id)) consumed?.add(id);
                    break;
                case "error":
                    reject(new JsToolError(message.kind, message.message));
                    break;
                case "result":
                    resolve(message.result);
                    break;
                case "validated":
                    resolve(null);
                    break;
            }
        },
        onDisconnect: () => reject(workerFailed()),
    });
    children.add(child);
    const timer = setTimeout(() => reject(timeoutError(job.timeoutMs)), job.timeoutMs + 250);
    const abort = () => reject(cancelled());
    signal?.addEventListener("abort", abort, { once: true });
    try {
        try {
            child.send(job);
        } catch {
            reject(workerFailed());
        }
        return await promise;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        child.kill("SIGKILL");
        await child.exited;
        children.delete(child);
    }
}

/** Compiling a schema and checking its regular expressions can both block the event loop. */
export async function checkSchema(
    userId: number,
    inputSchema: Record<string, unknown>,
    args?: Record<string, unknown>,
    signal?: AbortSignal,
): Promise<void> {
    const release = acquireSlot(userId);
    try {
        await runJob({ inputSchema, args, timeoutMs: 2000 }, signal);
    } finally {
        release();
    }
}

export async function executeCustomTool(
    tool: CustomTool,
    args: Record<string, unknown>,
    signal?: AbortSignal,
): Promise<JsToolExecutionResult> {
    const release = acquireSlot(tool.userId);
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
        const result = await runJob(job, signal, consumed);
        if (!result) throw workerFailed();
        const value: unknown = JSON.parse(result.json);
        return {
            value,
            text: typeof value === "string" ? value : result.json,
            consoleOutput: result.consoleOutput,
            durationMs: result.durationMs,
        };
    } finally {
        release();
        if (consumed.size) markUploadsConsumed(tool.userId, [...consumed]);
    }
}
