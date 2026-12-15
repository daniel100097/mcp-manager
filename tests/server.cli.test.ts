import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Client, SERVER_INFO_META_KEY, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { version as appVersion } from "../package.json";
import { openDatabase, setDatabase } from "../src/server/db";
import { createStaticSecret } from "../src/server/domain/credentials";
import { FakeRemote, TOKEN, textOf } from "./helpers.bridge";
import { assign, createCustomTool, createServer, createTool, device } from "./helpers.gateway";
import { TEST_APP_KEY } from "./setup";

const entry = resolve(process.env.MCPM_SERVER_ENTRY ?? "src/server/main.ts");
const serverCommand = [process.execPath, "--no-env-file", entry];
let remote: FakeRemote;
let scratch: string;

beforeEach(() => {
    remote = new FakeRemote();
    scratch = mkdtempSync(join(tmpdir(), "mcpm-server-"));
});

afterEach(async () => {
    await remote.stop();
    rmSync(scratch, { recursive: true, force: true });
});

test("the Bun server initializes SQLite, signs in, proxies MCP and stays responsive during a looping tool", async () => {
    remote.require2026 = true;
    const path = join(scratch, "gateway.sqlite");
    const cwd = process.env.MCPM_SERVER_ENTRY ? dirname(entry) : scratch;
    const env = {
        PATH: process.env.PATH,
        APP_KEY: TEST_APP_KEY,
        APP_URL: "http://127.0.0.1",
        SERVER_HOST: "127.0.0.1",
        SERVER_PORT: "0",
        DATABASE_PATH: path,
        STORAGE_DIR: scratch,
        MCP_REQUIRE_2026: "true",
        ALLOW_PRIVATE_UPSTREAM_URLS: "true",
    };
    const admin = Bun.spawn([...serverCommand, "user:create", "login@example.com", "Admin"], {
        cwd,
        env: { ...env, MCPM_PASSWORD: "test-password" },
        stdin: "ignore",
        stdout: "ignore",
        stderr: "inherit",
    });
    expect(await admin.exited).toBe(0);

    const database = openDatabase(path);
    setDatabase(database);
    const laptop = await device();
    const credential = createStaticSecret(laptop.user.id, "Test upstream", TOKEN);
    const upstream = createServer(laptop.user, {
        endpointUrl: `${remote.url}/mcp`,
        authMode: "bearer_token",
        credentialId: credential.id,
        authInjectionConfig: { extraHeaders: { "x-mcp-agent": "test" } },
    });
    createTool(upstream, "remote_ping");
    assign(upstream, laptop.machine);
    assign(createCustomTool(laptop.user, { slug: "spin", code: "export default () => {while(true){}}", timeoutMs: 1500 }), laptop.machine);
    assign(createCustomTool(laptop.user, { slug: "quick" }), laptop.machine);
    database.$client.close();

    const child = Bun.spawn([...serverCommand, "serve"], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "inherit" });
    const client = new Client({ name: "test-agent", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
    try {
        const first = await child.stdout.getReader().read();
        const url = new TextDecoder().decode(first.value).match(/listening on (http:\/\/[^ ]+)/)?.[1];
        expect(url).toBeDefined();
        if (process.env.MCPM_SERVER_ENTRY) {
            const deepLink = new URL("/machines/1/connect", url);
            const page = await (await fetch(deepLink)).text();
            const assets = Array.from(page.matchAll(/(?:href|src)="([^"]+\.(?:js|css))"/g), (match) => new URL(match[1]!, deepLink));
            expect(assets.length).toBeGreaterThanOrEqual(2);
            for (const asset of assets) {
                const response = await fetch(asset);
                expect(response.headers.get("content-type")).toContain(asset.pathname.endsWith(".js") ? "javascript" : "text/css");
                expect((await response.text()).length).toBeGreaterThan(1000);
            }
        }
        const login = await fetch(new URL("/trpc/auth.login", url), {
            method: "POST",
            headers: { "content-type": "application/json", origin: new URL(url!).origin },
            body: JSON.stringify({ json: { email: "login@example.com", password: "test-password" } }),
        });
        expect(login.status).toBe(200);
        const cookie = login.headers.getSetCookie()[0]!.split(";")[0]!;
        const session = await fetch(new URL("/trpc/auth.session", url), { headers: { cookie } });
        expect((await session.json()).result.data.json.user.email).toBe("login@example.com");
        await client.connect(
            new StreamableHTTPClientTransport(new URL("/mcp", url), {
                requestInit: { headers: { authorization: laptop.authorization } },
            }),
        );
        expect(client.getNegotiatedProtocolVersion()).toBe("2026-07-28");
        expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(["quick", "remote_ping", "spin"]);
        const result = await client.callTool({ name: "remote_ping", arguments: { value: 42 } });
        expect(textOf(result)).toBe('pong from the gateway: {"value":42}');
        expect(result._meta?.[SERVER_INFO_META_KEY]).toEqual({ name: "mcp-manager", version: appVersion });
        expect(remote.gatewayCalls).toHaveLength(1);
        const spin = client.callTool({ name: "spin" });
        await Bun.sleep(250);
        expect(await (await fetch(new URL("/up", url), { signal: AbortSignal.timeout(700) })).text()).toBe("ok");
        const quick = await client.callTool({ name: "quick", arguments: { n: 7 } });
        expect(JSON.parse(textOf(quick))).toEqual({ echo: { n: 7 } });
        expect(textOf(await spin)).toContain("timed out after 1500 ms");
    } finally {
        await client.close();
        child.kill("SIGTERM");
        await child.exited;
    }
}, 20000);
