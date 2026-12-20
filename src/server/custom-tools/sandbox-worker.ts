import { randomBytes } from "node:crypto";
import variant from "@jitl/quickjs-singlefile-mjs-release-sync";
import {
    newQuickJSWASMModuleFromVariant,
    newVariant,
    type QuickJSContext,
    type QuickJSDeferredPromise,
    type QuickJSHandle,
    type QuickJSRuntime,
} from "quickjs-emscripten-core";
import { isUploadMimeType } from "../domain/custom-tools";
import type { ResolvedUploadFile } from "../uploads/service";
import {
    httpsUrlOnAllowlist,
    OutboundTimeoutError,
    SsrfError,
    safeFetch,
    stripUrlQueryParams,
    validateOutboundUrl,
} from "../upstream/ssrf";
import { checkArguments } from "./arguments";
import {
    JsToolError,
    runtimeError,
    type SandboxJob,
    type SandboxMessage,
    type SchemaJob,
    type SerializedResult,
    timeoutError,
} from "./job";

const MAX_FETCH_CALLS = 10;
const MAX_FETCH_REQUEST_BYTES = 4 * 1024 * 1024;
const MAX_FETCH_HEADER_BYTES = 64 * 1024;
const MAX_MULTIPART_FIELDS = 100;
const MAX_FORWARDED_UPLOAD_BYTES = 200 * 1024 * 1024;
const MAX_FETCH_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_RESULT_BYTES = 4 * 1024 * 1024;
const MAX_RESULT_DEPTH = 32;
const MAX_PRETTY_BYTES = 64 * 1024;
const MAX_ERROR_BYTES = 16 * 1024;
const MAX_CONSOLE_BYTES = 16 * 1024;
const MAX_BASIC_AUTH_HANDLES = 16;
const MAX_BASIC_AUTH_USERNAME_BYTES = 256;
const MIN_SCRUB_SECRET_LEN = 6;
// Leave enough of the stack for WebAssembly to unwind a recursion error.
const MAX_STACK_BYTES = 128 * 1024;
/** What the sandbox's WebAssembly module needs before the tool has allocated anything. */
const WASM_BASELINE_PAGES = 256;
const WASM_PAGES_PER_MB = 16;
const FORBIDDEN_HEADERS = ["host", "content-length", "transfer-encoding", "connection", "proxy-authorization", "te", "upgrade", "expect"];

function send(message: SandboxMessage) {
    process.send!(message);
}

interface ResolvedSecret {
    plaintext: string;
    allowedHosts: string[];
}

/** The forms a secret may come back in when a service echoes it: as is, Base64, URL-encoded, JSON-escaped. */
function secretVariants(secret: string): string[] {
    if (secret.length < MIN_SCRUB_SECRET_LEN) return [];
    const variants = [
        secret,
        Buffer.from(secret).toString("base64"),
        new URLSearchParams({ v: secret }).toString().slice(2),
        encodeURIComponent(secret),
        JSON.stringify(secret).slice(1, -1),
    ];
    return [...new Set(variants)].filter((value) => value.length >= MIN_SCRUB_SECRET_LEN);
}

const sentinel = (kind: string, index: number) => `__MCPM_${kind}_${index}_${randomBytes(12).toString("hex")}__`;

function scrubString(input: string, patterns: string[]): string {
    let out = input;
    for (const pattern of patterns) out = out.replaceAll(pattern, "[REDACTED]");
    return out;
}

function scrubJson(value: unknown, patterns: string[], depth = 0): unknown {
    if (depth > MAX_RESULT_DEPTH) throw runtimeError(`Result exceeds the maximum nesting depth of ${MAX_RESULT_DEPTH}.`);
    if (typeof value === "string") return scrubString(value, patterns);
    if (Array.isArray(value)) return value.map((item) => scrubJson(item, patterns, depth + 1));
    if (value !== null && typeof value === "object") {
        return Object.fromEntries(
            Object.entries(value).map(([key, item]) => [scrubString(key, patterns), scrubJson(item, patterns, depth + 1)]),
        );
    }
    return value;
}

/** Deep indentation can turn a few kilobytes into megabytes. Format only small, shallow results here. */
function formatResult(json: string, patterns: string[]): string {
    if (Buffer.byteLength(json) > MAX_RESULT_BYTES) throw runtimeError("Result exceeds the 4 MB size limit.");
    const value = scrubJson(JSON.parse(json), patterns);
    const compact = JSON.stringify(value);
    const bytes = Buffer.byteLength(compact);
    if (bytes > MAX_RESULT_BYTES) throw runtimeError("Result exceeds the 4 MB size limit.");
    return bytes <= MAX_PRETTY_BYTES ? JSON.stringify(value, null, 2) : compact;
}

function truncateUtf8(text: string, maxBytes: number): string {
    const bytes = Buffer.from(text);
    if (bytes.length <= maxBytes) return text;
    let end = maxBytes;
    while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
    return bytes.subarray(0, end).toString();
}

const isLoopbackHttp = (url: URL) => url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "[::1]");

/** Everything one execution may use, resolved before any of the tool's code runs. */
class HostState {
    timedOut = false;
    fetchCount = 0;
    forwardedUploadBytes = 0;
    console = "";
    consoleBytes = 0;
    readonly aliasToHandle = new Map<string, string>();
    readonly handleToSecret = new Map<string, ResolvedSecret>();
    readonly scrubPatterns: string[] = [];
    private readonly basicAuthHandles = new Map<string, string>();

    constructor(
        readonly deadline: number,
        readonly allowLoopback: boolean,
        readonly toolAllowedHosts: string[],
        readonly uploads: Map<string, ResolvedUploadFile>,
    ) {}

    bindSecret(alias: string, secret: ResolvedSecret): void {
        const handle = sentinel("SECRET", this.handleToSecret.size);
        this.aliasToHandle.set(alias, handle);
        this.handleToSecret.set(handle, secret);
        this.addScrubPatterns(secret.plaintext);
    }

    addScrubPatterns(secret: string): void {
        for (const pattern of secretVariants(secret)) {
            if (!this.scrubPatterns.includes(pattern)) this.scrubPatterns.push(pattern);
        }
    }

    containsHandle(text: string): boolean {
        return [...this.handleToSecret.keys()].some((handle) => text.includes(handle));
    }

    /** Whether `text` holds a secret handle or a secret itself, e.g. one a service echoed back to the tool. */
    containsSecret(text: string): boolean {
        return this.containsHandle(text) || this.scrubPatterns.some((pattern) => text.includes(pattern));
    }

    /** Whether the tool, or a credential, may talk to `url`. */
    allows(url: URL, allowedHosts: string[]): boolean {
        if (this.allowLoopback && isLoopbackHttp(url)) {
            const host = url.hostname.replace(/^\[|\]$/g, "");
            return allowedHosts.some(
                (entry) => entry === host || entry === url.hostname || (url.port !== "" && entry === `${host}:${url.port}`),
            );
        }
        return httpsUrlOnAllowlist(url, allowedHosts);
    }

    log(level: string, message: string): void {
        if (this.consoleBytes >= MAX_CONSOLE_BYTES) return;
        // Scrubbed before it is cut, so a secret can not survive by straddling the limit.
        const line = truncateUtf8(scrubString(`[${level}] ${message}\n`, this.scrubPatterns), MAX_CONSOLE_BYTES - this.consoleBytes);
        this.console += line;
        this.consoleBytes += Buffer.byteLength(line);
    }

    /** A handle that stands for `Basic base64(username:secret)`. @throws Error with a message for the tool */
    basicAuth(username: string, secretHandle: string): string {
        if (Buffer.byteLength(username) > MAX_BASIC_AUTH_USERNAME_BYTES) {
            throw new Error(`ctx.basicAuth() username may not exceed ${MAX_BASIC_AUTH_USERNAME_BYTES} bytes`);
        }
        if (/[:\r\n]/.test(username)) throw new Error("ctx.basicAuth() username may not contain `:`, CR, or LF");
        if (this.containsHandle(username)) throw new Error("ctx.basicAuth() username may not contain secret handles");

        const cacheKey = JSON.stringify([username, secretHandle]);
        const cached = this.basicAuthHandles.get(cacheKey);
        if (cached) return cached;
        if (this.basicAuthHandles.size >= MAX_BASIC_AUTH_HANDLES) {
            throw new Error(`Maximum of ${MAX_BASIC_AUTH_HANDLES} distinct ctx.basicAuth() handles per invocation exceeded`);
        }

        const secret = this.handleToSecret.get(secretHandle);
        if (!secret) throw new Error("Unknown secret handle passed to ctx.basicAuth()");

        const encoded = Buffer.from(`${username}:${secret.plaintext}`).toString("base64");
        const handle = sentinel("BASIC", this.handleToSecret.size);
        this.handleToSecret.set(handle, { plaintext: `Basic ${encoded}`, allowedHosts: secret.allowedHosts });
        this.basicAuthHandles.set(cacheKey, handle);
        this.addScrubPatterns(`Basic ${encoded}`);
        this.addScrubPatterns(encoded);
        return handle;
    }
}

interface FetchPayload {
    url: string;
    method: string;
    headers: Record<string, string>;
    body: string | null;
    multipart: MultipartField[] | null;
}

interface MultipartField {
    name: string;
    value?: string;
    uploadId?: string;
    filename?: string;
    mimeType?: string;
}

const optionalString = (value: unknown, what: string): string | undefined => {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "string") throw new Error(`Invalid ctx.fetch options: ${what} must be a string`);
    return value;
};

/** Reads what the sandbox passed to `ctx.fetch`, trusting none of it. @throws Error with a message for the tool */
function parseFetchPayload(requestJson: string): FetchPayload {
    const raw = JSON.parse(requestJson) as Record<string, unknown>;
    if (typeof raw.url !== "string") throw new Error("Invalid ctx.fetch options: url must be a string");

    const headers: Record<string, string> = {};
    if (raw.headers !== undefined && raw.headers !== null) {
        if (typeof raw.headers !== "object" || Array.isArray(raw.headers))
            throw new Error("Invalid ctx.fetch options: headers must be an object");
        for (const [name, value] of Object.entries(raw.headers)) {
            if (typeof value !== "string") throw new Error(`Invalid ctx.fetch options: header \`${name}\` must be a string`);
            headers[name] = value;
        }
    }

    let multipart: MultipartField[] | null = null;
    if (Array.isArray(raw.multipart)) {
        if (raw.multipart.length > MAX_MULTIPART_FIELDS) throw new Error(`Maximum of ${MAX_MULTIPART_FIELDS} multipart fields exceeded`);
        multipart = raw.multipart.map((part: Record<string, unknown> | null) => {
            if (part === null || typeof part !== "object" || typeof part.name !== "string") {
                throw new Error("Invalid ctx.fetch options: every multipart field needs a name");
            }
            return {
                name: part.name,
                value: optionalString(part.value, "multipart value"),
                uploadId: optionalString(part.uploadId ?? part.upload_id, "multipart uploadId"),
                filename: optionalString(part.filename, "multipart filename"),
                mimeType: optionalString(part.mimeType ?? part.contentType ?? part.mime_type, "multipart mimeType"),
            };
        });
    }

    return {
        url: raw.url,
        method: (optionalString(raw.method, "method") ?? "GET").toUpperCase(),
        headers,
        body: optionalString(raw.body, "body") ?? null,
        multipart,
    };
}

interface FetchResult {
    ok: boolean;
    status: number;
    headers: Record<string, string>;
    body: string;
}

/** Bun buffers FormData in full, even for Bun.file() parts. Stream the headers and files one at a time. */
function multipartBody(state: HostState, fields: MultipartField[], headers: Headers, usedUploads: string[]) {
    const boundary = `----mcpm-${randomBytes(24).toString("hex")}`;
    const quote = (value: string) => value.replaceAll("\r", "%0D").replaceAll("\n", "%0A").replaceAll('"', "%22");
    let bytes = 0;
    const parts = fields.map((part) => {
        const prefix = `--${boundary}\r\nContent-Disposition: form-data; name="${quote(part.name)}"`;
        if (part.uploadId === undefined) return { header: `${prefix}\r\n\r\n${part.value ?? ""}` };

        const upload = state.uploads.get(part.uploadId);
        if (!upload) throw new Error(`Staged upload \`${part.uploadId}\` was not found, has expired, or has not finished uploading`);
        if (usedUploads.includes(part.uploadId)) throw new Error("An upload may only appear once per multipart request");
        const mimeType = part.mimeType ?? upload.mimeType;
        if (!isUploadMimeType(mimeType)) throw new Error(`Invalid upload MIME type \`${mimeType}\``);
        usedUploads.push(part.uploadId);
        bytes += upload.sizeBytes;
        const filename = quote(part.filename ?? upload.filename);
        return { header: `${prefix}; filename="${filename}"\r\nContent-Type: ${mimeType}\r\n\r\n`, upload };
    });

    if (state.forwardedUploadBytes + bytes > MAX_FORWARDED_UPLOAD_BYTES) {
        throw new Error("Multipart uploads exceed the 200 MB per-invocation limit");
    }
    state.forwardedUploadBytes += bytes;
    headers.set("content-type", `multipart/form-data; boundary=${boundary}`);

    async function* body() {
        for (const part of parts) {
            yield Buffer.from(part.header);
            if (part.upload) yield* Bun.file(part.upload.diskPath).stream();
            yield Buffer.from("\r\n");
        }
        yield Buffer.from(`--${boundary}--\r\n`);
    }
    const chunks = body();
    return new ReadableStream<Uint8Array>({
        async pull(controller) {
            const chunk = await chunks.next();
            if (chunk.done) controller.close();
            else controller.enqueue(chunk.value);
        },
        async cancel() {
            await chunks.return();
        },
    });
}

/** Checks one `ctx.fetch` call against every rule and builds the request it stands for. @throws Error with a message for the tool */
function prepareFetch(state: HostState, payload: FetchPayload) {
    if (state.fetchCount >= MAX_FETCH_CALLS) throw new Error(`Maximum of ${MAX_FETCH_CALLS} ctx.fetch() calls per invocation exceeded`);
    state.fetchCount++;

    if (state.containsSecret(payload.url)) throw new Error("Secrets may only be placed in HTTP request headers, never in URLs");
    if (payload.body !== null && state.containsSecret(payload.body)) {
        throw new Error("Secrets may only be placed in HTTP request headers, never in request bodies");
    }
    for (const part of payload.multipart ?? []) {
        if ([part.name, part.value, part.filename, part.mimeType].some((text) => text !== undefined && state.containsSecret(text))) {
            throw new Error("Secrets may only be placed in HTTP request headers, never in multipart fields");
        }
    }

    let parsed: URL;
    try {
        parsed = new URL(payload.url);
    } catch {
        throw new Error("Blocked fetch URL: Invalid URL: not an absolute URL");
    }
    // Private addresses stay closed here whatever ALLOW_PRIVATE_UPSTREAM_URLS says: that switch is for MCP servers.
    const allowPrivate = state.allowLoopback && isLoopbackHttp(parsed);
    const check = validateOutboundUrl(payload.url, allowPrivate);
    if (!check.ok) throw new Error(`Blocked fetch URL: ${check.message}`);
    const url = check.url;

    if (state.toolAllowedHosts.length === 0) throw new Error("This custom tool has no allowed_hosts configured for ctx.fetch()");
    if (!state.allows(url, state.toolAllowedHosts)) {
        throw new Error(`Destination host \`${url.hostname}\` is not in this tool's allowed_hosts`);
    }
    if (!/^[A-Z]+$/.test(payload.method)) throw new Error(`Invalid HTTP method \`${payload.method}\``);

    const headers = new Headers();
    let headerBytes = 0;
    for (const [rawName, rawValue] of Object.entries(payload.headers)) {
        const name = rawName.trim().toLowerCase();
        if (FORBIDDEN_HEADERS.includes(name)) throw new Error(`Header \`${rawName}\` is forbidden in ctx.fetch()`);
        if (state.containsSecret(rawName)) throw new Error("Secrets may only be placed in HTTP request header values");

        // A secret a service echoed back may only travel on to hosts its credential names, like the handle itself.
        for (const secret of state.handleToSecret.values()) {
            const reflected = secretVariants(secret.plaintext).some((form) => rawValue.includes(form));
            if (reflected && !state.allows(url, secret.allowedHosts)) {
                throw new Error(`Credential value cannot be sent to host \`${url.hostname}\` (not in credential's allowed_hosts)`);
            }
        }

        headerBytes += Buffer.byteLength(name) + Buffer.byteLength(rawValue);
        if (headerBytes > MAX_FETCH_HEADER_BYTES) throw new Error("ctx.fetch() headers exceed the 64 KB size limit");
        let value = rawValue;
        for (const [handle, secret] of state.handleToSecret) {
            if (!value.includes(handle)) continue;
            if (!state.allows(url, secret.allowedHosts)) {
                throw new Error(`Credential cannot be sent to host \`${url.hostname}\` (not in credential's allowed_hosts)`);
            }
            const growth = Buffer.byteLength(secret.plaintext) - handle.length;
            value = value.replaceAll(handle, () => {
                headerBytes += growth;
                if (headerBytes > MAX_FETCH_HEADER_BYTES) throw new Error("ctx.fetch() headers exceed the 64 KB size limit");
                return secret.plaintext;
            });
        }

        if (!/^[\w!#$%&'*+.^`|~-]+$/.test(name)) throw new Error(`Invalid header name \`${rawName}\``);
        try {
            headers.set(name, value);
        } catch {
            throw new Error(`Invalid header value for \`${rawName}\``);
        }
    }

    let body: ReadableStream<Uint8Array> | string | undefined;
    const usedUploads: string[] = [];
    if (payload.multipart && payload.multipart.length > 0) {
        body = multipartBody(state, payload.multipart, headers, usedUploads);
    } else if (payload.body !== null) {
        body = payload.body;
    }

    return { url, allowPrivate, method: payload.method, headers, body, usedUploads };
}

/** Reads a response body, giving up once it is larger than a tool may receive. */
async function readCapped(response: Response): Promise<string> {
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    if (!response.body) return "";

    const reader = response.body.getReader();
    for (;;) {
        const { done, value } = await reader.read().catch((error) => {
            throw new Error(`Error reading HTTP response: ${stripUrlQueryParams(error instanceof Error ? error.message : String(error))}`);
        });
        if (done) break;

        bytes += value.byteLength;
        if (bytes > MAX_FETCH_RESPONSE_BYTES) {
            await reader.cancel().catch(() => {});
            throw new Error("HTTP response exceeded the 4 MB maximum body size");
        }
        chunks.push(value);
    }
    return Buffer.concat(chunks).toString("utf8");
}

/** Performs one `ctx.fetch` call for the sandbox. @throws Error with a message for the tool */
async function hostFetch(state: HostState, requestJson: string, cancelled: AbortSignal): Promise<FetchResult> {
    const remaining = state.deadline - Date.now();
    if (remaining <= 0) {
        state.timedOut = true;
        throw new Error("Custom tool execution deadline exceeded");
    }

    if (Buffer.byteLength(requestJson) > MAX_FETCH_REQUEST_BYTES) throw new Error("ctx.fetch() options exceed the 4 MB size limit");
    const request = prepareFetch(state, parseFetchPayload(requestJson));
    const deadline = AbortSignal.timeout(remaining);

    try {
        const response = await safeFetch(request.url, {
            method: request.method,
            headers: request.headers,
            body: request.body,
            // A redirect is handed to the tool as it is: following it could carry a credential to another host.
            redirect: "manual",
            allowPrivate: request.allowPrivate,
            timeoutMs: remaining,
            signal: AbortSignal.any([deadline, cancelled]),
        });
        const body = await readCapped(response);

        if (response.ok && request.usedUploads.length) send({ type: "consumed", ids: request.usedUploads });
        return { ok: response.ok, status: response.status, headers: Object.fromEntries(response.headers), body };
    } catch (error) {
        if (error instanceof OutboundTimeoutError || deadline.aborted) {
            state.timedOut = true;
            throw new Error("ctx.fetch() timed out against tool deadline");
        }
        if (error instanceof SsrfError) throw new Error(`Blocked fetch URL: ${error.message}`);
        throw error;
    }
}

/**
 * Runs inside the sandbox before the tool. Given the host's functions it builds `console` and `ctx`, and
 * returns the function that calls the tool, so that nothing of the host is left on `globalThis`.
 */
const PRELUDE = `(function (hostLog, hostSecret, hostBasicAuth, hostUpload, hostFetch) {
    const format = (args) => args.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ");
    const checked = (result) => {
        if (result.startsWith("__MCPM_ERR__:")) throw new Error(result.slice(13));
        return result;
    };
    globalThis.console = Object.freeze({
        log: (...args) => hostLog("log", format(args)),
        info: (...args) => hostLog("info", format(args)),
        warn: (...args) => hostLog("warn", format(args)),
        error: (...args) => hostLog("error", format(args)),
    });
    const ctx = Object.freeze({
        secret: (alias) => checked(hostSecret(String(alias))),
        basicAuth: (username, handle) => checked(hostBasicAuth(String(username), String(handle))),
        uploads: Object.freeze({
            get(uploadId) {
                const raw = hostUpload(String(uploadId));
                return raw ? JSON.parse(raw) : null;
            },
        }),
        async fetch(url, init) {
            const opts = init || {};
            const body = opts.body === undefined || opts.body === null ? null : typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
            const raw = await hostFetch(
                JSON.stringify({
                    url: String(url),
                    method: opts.method ? String(opts.method) : "GET",
                    headers: opts.headers || {},
                    body,
                    multipart: Array.isArray(opts.multipart) ? opts.multipart : null,
                }),
            );
            const parsed = JSON.parse(raw);
            if (parsed.__error) throw new Error(parsed.__error);
            return {
                ok: parsed.ok,
                status: parsed.status,
                headers: parsed.headers || {},
                body: parsed.body || "",
                async text() {
                    return parsed.body || "";
                },
                async json() {
                    return JSON.parse(parsed.body || "null");
                },
            };
        },
    });
    return async function run(entry, argsJson) {
        const json = JSON.stringify(await entry(JSON.parse(argsJson), ctx));
        return json === undefined ? "null" : json;
    };
})`;

/** Emscripten writes to the console when QuickJS aborts, which `Sandbox.dispose` expects and handles. */
const QUIET = { print: () => {}, printErr: () => {} } as NonNullable<Parameters<typeof newVariant>[1]["emscriptenModule"]>;

const NOT_A_FUNCTION = "Custom tool must export a default function (`export default async function (args, ctx) { ... }`).";

/** One QuickJS virtual machine in a WebAssembly module of its own, which is thrown away afterwards. */
class Sandbox {
    private alive = true;
    private readonly cancelled = new AbortController();
    private readonly fetches = new Set<Promise<void>>();
    private readonly deferred = new Set<QuickJSDeferredPromise>();
    /** Set when the host could not hand a result into the sandbox, which leaves the tool waiting forever. */
    private hostFailure: string | null = null;

    private constructor(
        private readonly runtime: QuickJSRuntime,
        private readonly vm: QuickJSContext,
        private readonly state: HostState,
        private readonly timeoutMs: number,
    ) {}

    static async create(state: HostState, memoryLimitMb: number, timeoutMs: number): Promise<Sandbox> {
        // QuickJS built for WebAssembly can not count the bytes it allocates, so its own limit only bounds
        // single allocations. The module's memory is what is capped: it can not grow past the tool's limit.
        const wasmMemory = new WebAssembly.Memory({
            initial: WASM_BASELINE_PAGES,
            maximum: WASM_BASELINE_PAGES + memoryLimitMb * WASM_PAGES_PER_MB,
        });
        const quickjs = await newQuickJSWASMModuleFromVariant(newVariant(variant, { wasmMemory, emscriptenModule: QUIET }));

        const runtime = quickjs.newRuntime();
        runtime.setMemoryLimit(memoryLimitMb * 1024 * 1024);
        runtime.setMaxStackSize(MAX_STACK_BYTES);
        runtime.setInterruptHandler(() => Date.now() >= state.deadline);
        return new Sandbox(runtime, runtime.newContext(), state, timeoutMs);
    }

    /** Runs the tool's module with `argsJson` and returns what it resolves to, as JSON. @throws JsToolError */
    async run(code: string, argsJson: string): Promise<string> {
        const { vm } = this;
        const run = this.install();

        const exports = await this.settled(this.unwrap(vm.evalCode(code, "tool.mjs", { type: "module" })));
        const entry = vm.getProp(exports, "default");
        exports.dispose();
        if (vm.typeof(entry) !== "function") {
            entry.dispose();
            throw runtimeError(NOT_A_FUNCTION);
        }

        const args = vm.newString(argsJson);
        const call = vm.callFunction(run, vm.undefined, entry, args);
        for (const handle of [run, entry, args]) handle.dispose();

        const result = await this.settled(this.unwrap(call));
        const json = vm.getString(result);
        result.dispose();
        return json;
    }

    /** Hands the host's functions to the prelude and returns the function that calls the tool. */
    private install(): QuickJSHandle {
        const { vm, state } = this;
        const text = (handle: QuickJSHandle | undefined) => (handle ? vm.getString(handle) : "");
        // Failures are returned, not thrown: the prelude raises them inside the sandbox, as plain messages.
        const guarded = (work: () => string) => {
            try {
                return vm.newString(work());
            } catch (error) {
                return vm.newString(`__MCPM_ERR__:${error instanceof Error ? error.message : String(error)}`);
            }
        };

        const host = [
            vm.newFunction("log", (level, message) => state.log(text(level), text(message))),
            vm.newFunction("secret", (alias) =>
                guarded(() => {
                    const handle = state.aliasToHandle.get(text(alias));
                    if (!handle) throw new Error(`Unknown credential alias \`${text(alias)}\``);
                    return handle;
                }),
            ),
            vm.newFunction("basicAuth", (username, handle) => guarded(() => state.basicAuth(text(username), text(handle)))),
            vm.newFunction("upload", (uploadId) => {
                const upload = state.uploads.get(text(uploadId));
                const { publicId, filename, mimeType, sizeBytes } = upload ?? {};
                return vm.newString(upload ? JSON.stringify({ uploadId: publicId, filename, mimeType, sizeBytes }) : "");
            }),
            vm.newFunction("fetch", (request) => this.startFetch(text(request))),
        ];

        const prelude = this.unwrap(vm.evalCode(PRELUDE, "prelude.js"));
        const run = this.unwrap(vm.callFunction(prelude, vm.undefined, ...host));
        for (const handle of [prelude, ...host]) handle.dispose();
        return run;
    }

    /** Starts a `ctx.fetch` on the host and returns the promise the sandbox waits on. */
    private startFetch(requestJson: string): QuickJSHandle {
        const { vm } = this;
        const deferred = vm.newPromise();
        this.deferred.add(deferred);

        const fetching = hostFetch(this.state, requestJson, this.cancelled.signal)
            .then(
                (result) => JSON.stringify(result),
                (error) => JSON.stringify({ __error: error instanceof Error ? error.message : String(error) }),
            )
            .then((outcome) => {
                if (!this.alive) return;
                const handle = vm.newString(outcome);
                deferred.resolve(handle);
                handle.dispose();
            })
            .catch(() => {
                this.hostFailure = "The sandbox ran out of memory receiving a ctx.fetch() response.";
            })
            .finally(() => {
                this.fetches.delete(fetching);
            });
        this.fetches.add(fetching);
        return deferred.handle;
    }

    private timedOut(): boolean {
        return this.state.timedOut || Date.now() >= this.state.deadline;
    }

    private failure(error: QuickJSHandle): JsToolError {
        let thrown: unknown;
        try {
            // Past the deadline the reason is known, and reading the error would run more of the tool's code.
            if (!this.timedOut()) thrown = this.vm.dump(error);
            error.dispose();
        } catch {
            thrown = undefined;
        }
        if (this.timedOut()) return timeoutError(this.timeoutMs);
        if (thrown === undefined || thrown === null || thrown === "") return runtimeError("JavaScript exception (out of memory?)");
        if (typeof thrown !== "object") return runtimeError(`Thrown value: ${JSON.stringify(thrown)}`);

        const { message, stack } = thrown as { message?: unknown; stack?: unknown };
        if (typeof message !== "string") return runtimeError(`Thrown value: ${JSON.stringify(thrown)}`);
        return runtimeError(typeof stack === "string" && stack ? `${message}\n${stack}` : message);
    }

    private unwrap(result: { value: QuickJSHandle; error?: undefined } | { error: QuickJSHandle }): QuickJSHandle {
        if (result.error) throw this.failure(result.error);
        return result.value;
    }

    /** Runs the sandbox's jobs, and waits for its fetches, until `value` (a promise or not) has settled. */
    private async settled(value: QuickJSHandle): Promise<QuickJSHandle> {
        const { vm, runtime, state } = this;

        for (;;) {
            const jobs = runtime.executePendingJobs();
            if (jobs.error) throw this.failure(jobs.error);

            const promise = vm.getPromiseState(value);
            if (promise.type === "fulfilled") {
                if (!promise.notAPromise) value.dispose();
                return promise.value;
            }
            if (promise.type === "rejected") throw this.failure(promise.error);

            if (this.timedOut()) throw timeoutError(this.timeoutMs);
            if (this.hostFailure) throw runtimeError(this.hostFailure);
            if (this.fetches.size === 0) throw runtimeError("The tool's promise never settles: nothing it waits for is under way.");

            let timer: ReturnType<typeof setTimeout> | undefined;
            const deadline = new Promise<void>((resolve) => {
                timer = setTimeout(resolve, Math.max(state.deadline - Date.now(), 0));
            });
            await Promise.race([...this.fetches, deadline]);
            clearTimeout(timer);
        }
    }

    dispose(): void {
        this.alive = false;
        this.cancelled.abort();
        try {
            for (const deferred of this.deferred) deferred.dispose();
            this.vm.dispose();
            this.runtime.dispose();
        } catch {
            // QuickJS refuses to free a runtime that still holds objects, as after running out of memory.
            // The whole WebAssembly module is dropped with it, so nothing is left behind either way.
        }
    }
}

async function execute(job: SandboxJob): Promise<SerializedResult> {
    const { started, timeoutMs, memoryLimitMb, args } = job;
    const state = new HostState(started + timeoutMs, job.allowLoopback, job.allowedHosts, job.uploads);
    for (const [alias, secret] of job.secrets) state.bindSecret(alias, secret);
    let sandbox: Sandbox | undefined;
    try {
        sandbox = await Sandbox.create(state, memoryLimitMb, timeoutMs);
        const json = await sandbox.run(job.code, JSON.stringify(args));
        if (state.timedOut) throw timeoutError(timeoutMs);

        return {
            json: formatResult(json, state.scrubPatterns),
            consoleOutput: state.console ? scrubString(state.console, state.scrubPatterns) : null,
            durationMs: Date.now() - started,
        };
    } catch (error) {
        if (state.timedOut) throw timeoutError(timeoutMs);
        if (error instanceof JsToolError) throw new JsToolError(error.kind, scrubString(error.message, state.scrubPatterns));
        throw runtimeError(scrubString(error instanceof Error ? error.message : String(error), state.scrubPatterns));
    } finally {
        sandbox?.dispose();
    }
}

process.on("disconnect", () => process.exit(0));
process.on("message", async (job: SandboxJob | SchemaJob) => {
    try {
        checkArguments(job);
        if ("code" in job) send({ type: "result", result: await execute(job) });
        else send({ type: "validated" });
    } catch (error) {
        if (error instanceof JsToolError) send({ type: "error", kind: error.kind, message: truncateUtf8(error.message, MAX_ERROR_BYTES) });
        else send({ type: "error", kind: "internal", message: "Custom tool worker failed" });
    }
});
