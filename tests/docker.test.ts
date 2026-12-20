import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { createTRPCClient, httpLink } from "@trpc/client";
import { $, randomUUIDv7 } from "bun";
import superjson from "superjson";
import type { AppRouter } from "../src/server/router";
import { BRIDGE_COMMAND, textOf } from "./helpers.bridge";
import { fixtureKey, v014 } from "./helpers.rust";

const image = process.env.MCPM_TEST_IMAGE;

async function serverUrl(id: string) {
    const address = (await $`docker port ${id} 8000/tcp`.quiet().text()).trim();
    const url = `http://${address}`;
    for (let attempt = 0; attempt < 50; attempt++) {
        if (
            await fetch(`${url}/up`).then(
                (r) => r.ok,
                () => false,
            )
        )
            break;
        await Bun.sleep(100);
    }
    expect(await (await fetch(`${url}/up`)).text()).toBe("ok");
    return url;
}

function browser(url: string) {
    let cookie = "";
    return createTRPCClient<AppRouter>({
        links: [
            httpLink({
                url: `${url}/trpc`,
                transformer: superjson,
                headers: () => ({ cookie }),
                async fetch(input, init) {
                    const response = await fetch(input, init);
                    cookie = response.headers.getSetCookie()[0]?.split(";")[0] ?? cookie;
                    return response;
                },
            }),
        ],
    });
}

test.skipIf(!image)(
    "the standalone bridge calls a tool in the server container",
    async () => {
        const appKey = (await $`docker run --rm ${image} key:generate`.quiet().text()).trim();
        expect(appKey.startsWith("base64:")).toBe(true);
        const id = (
            await $`docker run --rm --init -d -e APP_KEY -p 127.0.0.1::8000 ${image}`
                .env({ ...process.env, APP_KEY: appKey })
                .quiet()
                .text()
        ).trim();
        const agent = new Client({ name: "test-agent", version: "1" }, { versionNegotiation: { mode: "auto" } });
        try {
            const url = await serverUrl(id);
            const password = randomUUIDv7();
            await $`docker exec -e MCPM_PASSWORD ${id} bun /app/main.js user:create user@example.com Tester`
                .env({ ...process.env, MCPM_PASSWORD: password })
                .quiet();
            const api = browser(url);
            await api.auth.login.mutate({ email: "user@example.com", password });
            const machine = await api.machines.create.mutate({ name: "Test machine" });
            const token = await api.tokens.create.mutate({ machineId: machine.id, name: "Bridge" });
            const tool = await api.customTools.create.mutate({
                name: "Greeting",
                slug: "greeting",
                description: "Returns a greeting",
                code: 'export default () => "hello from Docker"',
            });
            await api.assignments.create.mutate({ machineId: machine.id, customToolId: tool.id });
            await agent.connect(
                new StdioClientTransport({
                    command: BRIDGE_COMMAND[0]!,
                    args: [...BRIDGE_COMMAND.slice(1), "--agent", "codex", "--url", url],
                    env: { PATH: process.env.PATH ?? "", MCP_MANAGER_TOKEN: token.plaintext },
                    stderr: "inherit",
                }),
            );
            expect((await agent.listTools()).tools.map((t) => t.name)).toEqual(["greeting"]);
            const result = await agent.callTool({ name: "greeting" });
            expect(result.isError).not.toBe(true);
            expect(textOf(result)).toBe("hello from Docker");
        } finally {
            await agent.close().catch(() => {});
            await $`docker stop --time 5 ${id}`.quiet();
        }
    },
    30000,
);

test.skipIf(!image)(
    "Docker upgrades a v0.14.0 volume on startup and leaves subsequent edits intact",
    async () => {
        const volume = (await $`docker volume create`.quiet().text()).trim();
        try {
            using old = new Database(":memory:");
            old.exec(v014);
            const snapshot = old.serialize();
            await $`docker run --rm -i -v ${volume}:/app/storage --entrypoint sh ${image} -c 'mkdir -p storage/app && cat > storage/app/database.sqlite && chmod 444 storage/app/database.sqlite' < ${snapshot}`.quiet();
            for (const first of [true, false]) {
                const id = (
                    await $`docker run --init -d -e APP_KEY -p 127.0.0.1::8000 -v ${volume}:/app/storage ${image}`
                        .env({ ...process.env, APP_KEY: fixtureKey })
                        .quiet()
                        .text()
                ).trim();
                try {
                    const url = await serverUrl(id);
                    const api = browser(url);
                    const user = await api.auth.login.mutate({ email: "test@example.com", password: "password" });
                    expect(user.name).toBe(first ? "Test User" : "Updated");
                    if (first) await api.settings.updateProfile.mutate({ name: "Updated" });
                    const token = (await api.tokens.secrets.query()).secrets[1]!;
                    const bridge = process.env.MCPM_RUST_BRIDGE ? [process.env.MCPM_RUST_BRIDGE, "bridge"] : BRIDGE_COMMAND;
                    const agent = new Client({ name: "upgrade-test", version: "1" });
                    try {
                        await agent.connect(
                            new StdioClientTransport({
                                command: bridge[0]!,
                                args: [...bridge.slice(1), "--agent", "codex", "--url", url, "--project", "shop"],
                                env: { PATH: process.env.PATH ?? "", MCP_MANAGER_TOKEN: token },
                                stderr: "inherit",
                            }),
                        );
                        expect((await agent.listTools()).tools.map((t) => t.name)).toContain("custom__hello");
                        expect(textOf(await agent.callTool({ name: "custom__hello" }))).toBe("42");
                    } finally {
                        await agent.close().catch(() => {});
                    }
                } finally {
                    await $`docker stop --time 5 ${id}`.quiet();
                    await $`docker rm ${id}`.quiet();
                }
            }
        } finally {
            await $`docker volume rm ${volume}`.quiet();
        }
    },
    30000,
);
