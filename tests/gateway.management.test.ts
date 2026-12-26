import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { eq } from "drizzle-orm";
import { credentials, customTools, db, mcpAssignments, mcpCatalogs, mcpServers, mcpTools } from "../src/server/db";
import { sealPayload, staticSecretValue } from "../src/server/domain/credentials";
import { setEnv } from "../src/server/env";
import { resetGatewayLimits } from "../src/server/gateway/context";
import { sessionPool } from "../src/server/upstream/client";
import { scheduledSyncsSettled } from "../src/server/upstream/sync";
import { createMachine, createProject, createUser } from "./helpers";
import {
    activity,
    allowAgentManagement,
    callTool,
    createCustomTool,
    createLocalServer,
    createServer,
    createToken,
    createTool,
    type Device,
    device,
    lastActivity,
    listedToolNames,
    startUpstream,
    watchExecutionCore,
} from "./helpers.gateway";
import { testEnv } from "./setup";

let core: ReturnType<typeof watchExecutionCore>;

beforeEach(() => {
    resetGatewayLimits();
    core = watchExecutionCore();
});
afterEach(() => mock.restore());

/** An agent on the machine `laptop`, whose owner lets agents manage the setup. */
async function agent(): Promise<Device> {
    const laptop = await device({ machine: { name: "Laptop" } });
    allowAgentManagement(laptop.user);
    return laptop;
}

/** Calls a management tool and returns whether it failed together with its text answer. */
async function manage(agent: Device, tool: string, args: Record<string, unknown> = {}) {
    const { failed, text } = await callTool(agent, `mcp_manager__${tool}`, args);
    return { failed, text };
}

const server = (slug: string) => db.select().from(mcpServers).where(eq(mcpServers.slug, slug)).get();
const assignments = () => db.select().from(mcpAssignments).all();

test("management tools exist only while the owner has switched them on", async () => {
    const laptop = await device({ machine: { name: "Laptop" } });

    expect(await listedToolNames(laptop)).toEqual([]);
    expect(await manage(laptop, "get_setup")).toEqual({
        failed: true,
        text: "Agent management is switched off for this account. Its owner can switch it on in the mcp-manager settings.",
    });
    expect(lastActivity()).toMatchObject({ status: "denied", targetKind: "builtin", toolName: "mcp_manager__get_setup" });

    allowAgentManagement(laptop.user);
    expect(await listedToolNames(laptop)).toEqual([
        "mcp_manager__get_setup",
        "mcp_manager__set_server_enabled",
        "mcp_manager__set_tool_enabled",
        "mcp_manager__assign",
        "mcp_manager__unassign",
        "mcp_manager__create_remote_server",
        "mcp_manager__create_local_server",
        "mcp_manager__set_credential",
        "mcp_manager__sync_server",
    ]);
    const setup = await manage(laptop, "get_setup");
    expect(setup.failed).toBe(false);
    expect(JSON.parse(setup.text).this_connection).toEqual({ machine: "laptop", project: null, agent: "codex" });
    expect(lastActivity()).toMatchObject({ status: "ok", targetKind: "builtin", responseSummary: { bytes: setup.text.length } });

    allowAgentManagement(laptop.user, false);
    expect(await listedToolNames(laptop)).toEqual([]);
    expect((await manage(laptop, "assign", { server: "x", machine: "laptop" })).failed).toBe(true);
});

test("agents set up servers and store secrets they can not read back", async () => {
    const laptop = await agent();
    const project = createProject(laptop.machine, { projectKey: "acme-api", name: "Acme API" });

    const created = await manage(laptop, "create_remote_server", {
        name: "Tracker",
        endpoint_url: " https://tracker.example.com/mcp?team=7 ",
        auth_mode: "bearer_token",
        secret: "tracker-s3cr3t",
    });
    expect(created.failed).toBe(false);
    expect(JSON.parse(created.text)).toEqual({
        server: "tracker",
        next: "Its tools are being fetched. Add it to a machine or project with mcp_manager__assign.",
    });

    const tracker = server("tracker")!;
    expect(tracker).toMatchObject({
        userId: laptop.user.id,
        name: "Tracker",
        endpointUrl: "https://tracker.example.com/mcp?team=7",
        transportMode: "streamable_http",
        authMode: "bearer_token",
        authInjectionConfig: {},
        syncStatus: "pending",
    });
    expect(core.scheduleSync).toHaveBeenCalledWith(tracker.id);
    const credential = db.select().from(credentials).where(eq(credentials.id, tracker.credentialId!)).get()!;
    expect(credential).toMatchObject({ name: "Tracker secret", kind: "static_secret", userId: laptop.user.id });
    expect(staticSecretValue(credential)).toBe("tracker-s3cr3t");

    // The secret is kept out of the activity log as well.
    expect(lastActivity()).toMatchObject({ toolName: "mcp_manager__create_remote_server", status: "ok" });
    expect((lastActivity().requestSummary as Record<string, unknown>).secret).toBe("[REDACTED]");
    expect(JSON.stringify(activity())).not.toContain("tracker-s3cr3t");

    // A slug is taken once, and the secret that came with the refused server is not kept.
    const duplicate = await manage(laptop, "create_remote_server", {
        name: "Tracker",
        endpoint_url: "https://other.example.com/mcp",
        auth_mode: "bearer_token",
        secret: "another-s3cr3t",
    });
    expect(duplicate).toEqual({ failed: true, text: "There already is an MCP server with the slug `tracker`. Pass a different `slug`." });
    expect(lastActivity().status).toBe("error");
    expect(db.select().from(credentials).all()).toHaveLength(1);
    expect((await manage(laptop, "create_remote_server", { name: "Internal", endpoint_url: "http://10.0.0.5/mcp" })).failed).toBe(true);
    expect(core.scheduleSync).toHaveBeenCalledTimes(1);

    const tool = createTool(tracker, "get_issue");

    // A project is looked up on the agent's own machine.
    expect(await manage(laptop, "assign", { server: "tracker", project: "ACME-API" })).toEqual({
        failed: false,
        text: JSON.stringify({ added: "tracker", to: "project `acme-api`" }, null, 2),
    });
    expect(assignments()).toMatchObject([{ mcpServerId: tracker.id, projectId: project.id, machineId: null }]);
    // Adding it again changes nothing.
    expect((await manage(laptop, "assign", { server: "tracker", project: "acme-api" })).failed).toBe(false);
    expect(assignments()).toHaveLength(1);

    // Added to the machine, the project inherits it, so its own assignment goes away and can not come back.
    expect((await manage(laptop, "assign", { server: " tracker ", machine: "laptop" })).failed).toBe(false);
    expect(assignments()).toMatchObject([{ mcpServerId: tracker.id, projectId: null, machineId: laptop.machine.id }]);
    expect(await manage(laptop, "assign", { server: "tracker", project: "acme-api" })).toEqual({
        failed: true,
        text: "The machine of project `acme-api` already has `tracker`, so the project has it too.",
    });
    expect(await listedToolNames(laptop)).toContain("get_issue");

    expect(JSON.parse((await manage(laptop, "set_tool_enabled", { tool: "get_issue", enabled: false })).text)).toEqual({
        tool: "get_issue",
        enabled: false,
    });
    expect(db.select().from(mcpTools).where(eq(mcpTools.id, tool.id)).get()!.isEnabled).toBe(false);
    expect(core.syncLinkedServers).toHaveBeenCalledWith(tracker.id);

    expect(JSON.parse((await manage(laptop, "set_server_enabled", { server: "tracker", enabled: false })).text)).toEqual({
        server: "tracker",
        enabled: false,
    });
    expect(server("tracker")!.isEnabled).toBe(false);
    expect(core.evictServer).toHaveBeenCalledWith(tracker.id);

    expect(await manage(laptop, "unassign", { server: "tracker", project: "acme-api" })).toEqual({
        failed: true,
        text: "`tracker` is not added to project `acme-api`.",
    });
    expect(JSON.parse((await manage(laptop, "unassign", { server: "tracker", machine: "laptop" })).text)).toEqual({
        removed: "tracker",
        from: "machine `laptop`",
    });
    expect(assignments()).toEqual([]);

    // Replacing a stored secret works by name and reveals neither the old nor the new value.
    const rotated = await manage(laptop, "set_credential", { name: "Tracker secret", secret: " rotated-s3cr3t " });
    expect(rotated).toEqual({ failed: false, text: JSON.stringify({ credential: "Tracker secret", stored: "replaced" }, null, 2) });
    expect(staticSecretValue(db.select().from(credentials).where(eq(credentials.id, credential.id)).get()!)).toBe("rotated-s3cr3t");
    expect(core.evictServersUsingCredential).toHaveBeenCalledWith(credential.id);

    expect(JSON.parse((await manage(laptop, "sync_server", { server: "tracker" })).text)).toEqual({
        server: "tracker",
        status: "ok",
        tool_count: 3,
        error: null,
    });
    expect(core.syncTools).toHaveBeenCalledWith(tracker.id);

    const setup = await manage(laptop, "get_setup");
    expect(JSON.parse(setup.text)).toEqual({
        this_connection: { machine: "laptop", project: null, agent: "codex" },
        machines: [{ slug: "laptop", name: "Laptop", enabled: true }],
        projects: [{ key: "acme-api", name: "Acme API", machine: "laptop" }],
        mcp_servers: [
            {
                slug: "tracker",
                name: "Tracker",
                tool_prefix: "",
                kind: "remote",
                enabled: false,
                endpoint_host: "tracker.example.com",
                command: null,
                local_only: false,
                credential: "Tracker secret",
                tools: [{ name: "get_issue", enabled: false }],
                added_to_machines: [],
                added_to_projects: [],
            },
        ],
        custom_tools: [],
        credentials: [{ name: "Tracker secret", kind: "static_secret" }],
    });
    // Only the names of credentials, and of an endpoint only the host: its path or query may carry a secret.
    expect(setup.text).not.toContain("s3cr3t");
    expect(setup.text).not.toContain("team=7");
    expect(JSON.stringify(activity())).not.toContain("s3cr3t");
});

test("agents can not pull stored secrets or start commands on other machines", async () => {
    const laptop = await agent();
    const buildServer = createMachine(laptop.user, { name: "Build server" });
    createProject(buildServer, { projectKey: "acme-api" });
    const website = createProject(laptop.machine, { projectKey: "website" });

    const created = await manage(laptop, "create_local_server", {
        name: "Notes",
        command: " notes-mcp ",
        args: ["--stdio"],
        env: { NOTES_DIR: "/tmp/notes" },
        cwd: " ",
    });
    expect(JSON.parse(created.text)).toEqual({
        server: "notes",
        added_to: "this machine",
        next: "mcp-manager-bridge starts it at its next tool listing.",
    });
    const notes = server("notes")!;
    expect(notes).toMatchObject({
        transportMode: "local_stdio",
        endpointUrl: "",
        authMode: "none",
        credentialId: null,
        localConfig: { command: "notes-mcp", args: ["--stdio"], env: { NOTES_DIR: "/tmp/notes" }, localOnly: false },
    });
    expect(assignments()).toMatchObject([{ mcpServerId: notes.id, machineId: laptop.machine.id, projectId: null }]);

    // Its command may only be started where the agent already runs.
    for (const scope of [{ machine: "build-server" }, { machine: "build-server", project: "acme-api" }]) {
        expect(await manage(laptop, "assign", { server: "notes", ...scope })).toEqual({
            failed: true,
            text: "`notes` is a local server. Through these tools it can only be added to the machine this agent runs on, or its projects.",
        });
    }
    expect((await manage(laptop, "assign", { server: "notes", machine: "laptop" })).failed).toBe(false);
    expect((await manage(laptop, "unassign", { server: "notes", machine: "laptop" })).failed).toBe(false);
    expect((await manage(laptop, "assign", { server: "notes", project: "website" })).failed).toBe(false);
    expect(assignments()).toMatchObject([{ mcpServerId: notes.id, projectId: website.id }]);

    // A secret the agent brings itself may go to its own machine, as part of the server it belongs to.
    const withSecret = await manage(laptop, "create_local_server", {
        name: "Private Notes",
        slug: "private",
        command: "notes-mcp",
        secret_env: "NOTES_KEY",
        secret: "n0tes-s3cr3t",
        local_only: true,
    });
    expect(withSecret.failed).toBe(false);
    const privateNotes = server("private")!;
    expect(privateNotes.localConfig).toEqual({ command: "notes-mcp", args: [], secretEnv: "NOTES_KEY", localOnly: true });
    expect(staticSecretValue(db.select().from(credentials).where(eq(credentials.id, privateNotes.credentialId!)).get()!)).toBe(
        "n0tes-s3cr3t",
    );
    expect(JSON.stringify(activity())).not.toContain("n0tes-s3cr3t");

    // A local server that injects a stored secret would hand that secret to the agent's machine.
    const vaultKey = db
        .insert(credentials)
        .values({
            userId: laptop.user.id,
            name: "Vault key",
            slug: "vault-key",
            kind: "static_secret",
            secretPayload: sealPayload({ type: "static_secret", value: "vault-s3cr3t" }),
        })
        .returning()
        .get();
    createLocalServer(laptop.user, {
        slug: "vault",
        credentialId: vaultKey.id,
        localConfig: { command: "vault-mcp", args: [], secretEnv: "VAULT_KEY" },
    });
    for (const scope of [{ machine: "laptop" }, { project: "website" }]) {
        expect(await manage(laptop, "assign", { server: "vault", ...scope })).toEqual({
            failed: true,
            text: "`vault` injects a stored credential. Add it in the web UI.",
        });
    }
    expect(assignments()).toHaveLength(2);

    // What a local server is started with has to be something a shell-less launch can take.
    const refusals = [
        [{ name: "Bad", command: "run\nrm -rf /" }, "`command` must be a single non-empty line."],
        [{ name: "Bad", command: "run", env: { "NOT VALID": "1" } }, "`NOT VALID` is not a valid environment variable name."],
        [{ name: "Bad", command: "run", secret_env: "1KEY", secret: "x" }, "`1KEY` is not a valid environment variable name."],
        [{ name: "Bad", command: "run", secret: "x" }, "Give `secret` and `secret_env` together, or neither."],
        [{ name: "Bad", command: "run", secret_env: "KEY" }, "Give `secret` and `secret_env` together, or neither."],
        [{ name: "custom", command: "run" }, "Slug `custom` is reserved."],
        [{ name: "Notes", command: "run" }, "There already is an MCP server with the slug `notes`. Pass a different `slug`."],
    ] as const;
    for (const [args, reason] of refusals)
        expect(await manage(laptop, "create_local_server", args)).toEqual({ failed: true, text: reason });
    expect(db.select().from(mcpServers).all()).toHaveLength(3);

    // Another account's servers are out of reach.
    const stranger = await createUser();
    createServer(stranger, { slug: "theirs" });
    expect(await manage(laptop, "set_server_enabled", { server: "theirs", enabled: false })).toEqual({
        failed: true,
        text: "There is no MCP server `theirs`. Call mcp_manager__get_setup to see what exists.",
    });
    expect((await manage(laptop, "sync_server", { server: "theirs" })).failed).toBe(true);
    expect((await manage(laptop, "assign", { server: "theirs", machine: "laptop" })).failed).toBe(true);
    expect(server("theirs")!.isEnabled).toBe(true);
    const setup = (await manage(laptop, "get_setup")).text;
    expect(setup).not.toContain("theirs");
    expect(setup).not.toContain("s3cr3t");
    expect(
        JSON.parse(setup).mcp_servers.map((listed: { slug: string; kind: string; command: string }) => [
            listed.slug,
            listed.kind,
            listed.command,
        ]),
    ).toEqual([
        ["notes", "local", "notes-mcp"],
        ["private", "local", "notes-mcp"],
        ["vault", "local", "vault-mcp"],
    ]);
});

test("servers and custom tools are placed on machines and projects by their names", async () => {
    const laptop = await agent();
    const devbox = createMachine(laptop.user, { name: "Devbox" });
    const onDevbox = createProject(devbox, { projectKey: "acme-api" });
    const onLaptop = createProject(laptop.machine, { projectKey: "acme-api" });
    const tracker = createServer(laptop.user, { slug: "tracker" });
    const summarize = createCustomTool(laptop.user, { slug: "summarize", exposedName: "custom__summarize" });

    // The same project key exists on both machines: without a machine it is the agent's, with one it is that machine's.
    await manage(laptop, "assign", { custom_tool: "summarize", project: "acme-api" });
    await manage(laptop, "assign", { custom_tool: "summarize", project: "acme-api", machine: "devbox" });
    await manage(laptop, "assign", { server: "tracker", machine: "devbox" });
    expect(
        assignments().map((assignment) => [assignment.mcpServerId, assignment.customToolId, assignment.machineId, assignment.projectId]),
    ).toEqual([
        [null, summarize.id, null, onLaptop.id],
        [null, summarize.id, null, onDevbox.id],
        [tracker.id, null, devbox.id, null],
    ]);

    const setup = JSON.parse((await manage(laptop, "get_setup")).text);
    expect(setup.custom_tools).toEqual([
        {
            slug: "summarize",
            name: "summarize",
            tool: "custom__summarize",
            enabled: true,
            added_to_machines: [],
            added_to_projects: [
                { project: "acme-api", machine: "laptop" },
                { project: "acme-api", machine: "devbox" },
            ],
        },
    ]);
    expect(setup.mcp_servers[0]).toMatchObject({ added_to_machines: ["devbox"], added_to_projects: [] });

    expect((await manage(laptop, "unassign", { custom_tool: "summarize", project: "acme-api", machine: "devbox" })).failed).toBe(false);
    expect(assignments().map((assignment) => assignment.projectId)).toEqual([onLaptop.id, null]);

    // A custom tool is switched by the name the gateway lists it under.
    expect((await manage(laptop, "set_tool_enabled", { tool: "custom__summarize", enabled: false })).failed).toBe(false);
    expect(db.select().from(customTools).where(eq(customTools.id, summarize.id)).get()!.isEnabled).toBe(false);

    const refusals = [
        [{ machine: "laptop" }, "Give exactly one of `server` or `custom_tool`."],
        [{ server: "tracker", custom_tool: "summarize", machine: "laptop" }, "Give exactly one of `server` or `custom_tool`."],
        [{ server: "tracker" }, "Give a `machine`, a `project`, or both."],
        [{ server: "nope", machine: "laptop" }, "There is no MCP server `nope`. Call mcp_manager__get_setup to see what exists."],
        [{ custom_tool: "nope", machine: "laptop" }, "There is no custom tool `nope`. Call mcp_manager__get_setup to see what exists."],
        [{ server: "tracker", machine: "nope" }, "There is no machine `nope`. Call mcp_manager__get_setup to see what exists."],
        [{ server: "tracker", project: "nope" }, "There is no project `nope`. Call mcp_manager__get_setup to see what exists."],
        [{ server: "tracker", project: "not a key!" }, "There is no project `not a key!`. Call mcp_manager__get_setup to see what exists."],
    ] as const;
    for (const [args, reason] of refusals) expect(await manage(laptop, "assign", args)).toEqual({ failed: true, text: reason });

    expect((await manage(laptop, "set_tool_enabled", { tool: "nope", enabled: true })).text).toBe(
        "There is no tool `nope`. Call mcp_manager__get_setup to see what exists.",
    );
    const invalid = await manage(laptop, "set_tool_enabled", { tool: "custom__summarize", enabled: "yes" });
    expect(invalid.failed).toBe(true);
    expect(invalid.text).toStartWith("Invalid arguments: enabled");
    expect(lastActivity()).toMatchObject({ status: "error", toolName: "mcp_manager__set_tool_enabled" });
});

test("remote servers are registered with the authentication the gateway can inject", async () => {
    const laptop = await agent();
    const create = (args: Record<string, unknown>) =>
        manage(laptop, "create_remote_server", { endpoint_url: "https://api.example.com/mcp", ...args });

    expect((await create({ name: "Open" })).failed).toBe(false);
    expect(server("open")).toMatchObject({ authMode: "none", credentialId: null });

    // A secret given for a server without authentication is not stored.
    expect((await create({ name: "Also open", secret: "unused-s3cr3t" })).failed).toBe(false);
    expect(db.select().from(credentials).all()).toEqual([]);

    expect(
        (
            await create({
                name: "Header",
                slug: "By Header",
                auth_mode: "custom_header",
                header_name: " X-API-Key ",
                scheme: " Token ",
                secret: "k",
            })
        ).failed,
    ).toBe(false);
    expect(server("by_header")).toMatchObject({
        authMode: "custom_header",
        authInjectionConfig: { headerName: "X-API-Key", scheme: "Token" },
    });

    expect((await create({ name: "Query", auth_mode: "query_param", query_param: "api_key", secret: "k" })).failed).toBe(false);
    expect(server("query")).toMatchObject({ authMode: "query_param", authInjectionConfig: { queryParam: "api_key" } });

    const refusals = [
        [{ name: "A", auth_mode: "bearer_token" }, "`secret` is required for auth_mode `bearer_token`."],
        [{ name: "A", auth_mode: "bearer_token", secret: "  " }, "`secret` is required for auth_mode `bearer_token`."],
        [{ name: "A", auth_mode: "custom_header", secret: "k" }, "`header_name` is required for auth_mode `custom_header`."],
        [{ name: "A", auth_mode: "custom_header", secret: "k", header_name: "Host" }, "`Host` can not be used as the header name."],
        [{ name: "A", auth_mode: "custom_header", secret: "k", header_name: "X Key" }, "`X Key` can not be used as the header name."],
        [
            { name: "A", auth_mode: "custom_header", secret: "k", header_name: "X-Key", scheme: "Bad\nScheme" },
            "`scheme` contains characters that are not allowed in a header.",
        ],
        [{ name: "A", auth_mode: "query_param", secret: "k" }, "`query_param` is required for auth_mode `query_param`."],
        [{ name: "A", auth_mode: "oauth2" }, "auth_mode `oauth2` is not supported here. OAuth servers are connected in the web UI."],
        [{ name: "9 lives" }, "Slug must start with a lowercase letter."],
    ] as const;
    for (const [args, reason] of refusals) expect(await create(args)).toEqual({ failed: true, text: reason });
    expect((await manage(laptop, "create_remote_server", { name: "No URL" })).text).toStartWith("Invalid arguments: endpoint_url");
    expect(db.select().from(mcpServers).all()).toHaveLength(4);
});

test("credentials are stored by name, and OAuth credentials are left to the web UI", async () => {
    const laptop = await agent();

    expect(JSON.parse((await manage(laptop, "set_credential", { name: " Deploy Key ", secret: "first-s3cr3t" })).text)).toEqual({
        credential: "Deploy Key",
        stored: "created",
    });
    // The same credential, whether named exactly or by what its name comes down to.
    expect(JSON.parse((await manage(laptop, "set_credential", { name: "deploy key", secret: "second-s3cr3t" })).text)).toEqual({
        credential: "Deploy Key",
        stored: "replaced",
    });
    const stored = db.select().from(credentials).all();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ name: "Deploy Key", slug: "deploy-key", kind: "static_secret", allowedHosts: [] });
    expect(staticSecretValue(stored[0]!)).toBe("second-s3cr3t");

    expect(await manage(laptop, "set_credential", { name: " ", secret: "x" })).toEqual({
        failed: true,
        text: "`name` and `secret` must not be empty.",
    });

    db.insert(credentials)
        .values({
            userId: laptop.user.id,
            name: "Tracker sign-in",
            slug: "tracker-sign-in",
            kind: "oauth2",
            secretPayload: sealPayload({ type: "oauth2", stored: null }),
        })
        .run();
    expect(await manage(laptop, "set_credential", { name: "Tracker sign-in", secret: "x" })).toEqual({
        failed: true,
        text: "`Tracker sign-in` is an OAuth credential. It is managed by connecting its server in the web UI.",
    });

    // Another user's credential of the same name is another credential.
    const other = await agent();
    expect(JSON.parse((await manage(other, "set_credential", { name: "Deploy Key", secret: "theirs" })).text).stored).toBe("created");
    expect(staticSecretValue(stored[0]!)).toBe("second-s3cr3t");
    expect(JSON.stringify(activity())).not.toContain("s3cr3t");
});

test("the kill switches stop management tools too", async () => {
    const laptop = await agent();
    const disabled = { ...laptop, ...createToken(createMachine(laptop.user, { isEnabled: false }), { boundAgentSlug: "codex" }) };

    expect(await manage(disabled, "create_local_server", { name: "Notes", command: "notes-mcp" })).toEqual({
        failed: true,
        text: "This machine is currently disabled in mcp-manager.",
    });
    expect(db.select().from(mcpServers).all()).toEqual([]);
    expect(lastActivity()).toMatchObject({ status: "denied", toolName: "mcp_manager__create_local_server" });
    expect((await manage(laptop, "create_local_server", { name: "Notes", command: "notes-mcp" })).failed).toBe(false);
});

test("an agent connects a real MCP server and uses it", async () => {
    setEnv(testEnv({ allowPrivateUpstreamUrls: true }));
    mock.restore();
    const upstream = startUpstream();
    const laptop = await agent();

    try {
        expect((await manage(laptop, "create_remote_server", { name: "Tracker", endpoint_url: upstream.url })).failed).toBe(false);
        await scheduledSyncsSettled();
        expect(server("tracker")).toMatchObject({ syncStatus: "ok", lastSyncError: null });

        expect(JSON.parse((await manage(laptop, "sync_server", { server: "tracker" })).text)).toEqual({
            server: "tracker",
            status: "ok",
            tool_count: 1,
            error: null,
        });
        expect((await manage(laptop, "assign", { server: "tracker", machine: "laptop" })).failed).toBe(false);
        expect(await listedToolNames(laptop)).toContain("get_issue");
        expect(await callTool(laptop, "get_issue", { issue_id: "PROJ-9" })).toMatchObject({ failed: false, text: "Issue PROJ-9 OK" });

        // Switched off, the server is gone for the agent at once.
        expect((await manage(laptop, "set_server_enabled", { server: "tracker", enabled: false })).failed).toBe(false);
        expect(await callTool(laptop, "get_issue", { issue_id: "PROJ-9" })).toMatchObject({
            failed: true,
            text: "MCP server `tracker` is currently disabled.",
        });
    } finally {
        await sessionPool.evictServer(server("tracker")!.id);
        await upstream.stop();
    }
});

test("ambiguous credential names cannot replace either secret, even with different casing", async () => {
    const laptop = await agent();
    for (const slug of ["ci-key", "ci-key-2"]) {
        db.insert(credentials)
            .values({
                name: "CI Key",
                slug,
                userId: laptop.user.id,
                kind: "static_secret",
                secretPayload: sealPayload({ type: "static_secret", value: slug }),
            })
            .run();
    }
    for (const name of ["CI Key", "ci key", "CI_key"]) {
        expect((await manage(laptop, "set_credential", { name, secret: "wrong" })).failed).toBe(true);
    }
    expect(
        db
            .select()
            .from(credentials)
            .all()
            .map((row) => staticSecretValue(row)),
    ).toEqual(["ci-key", "ci-key-2"]);
    expect((await manage(laptop, "set_credential", { name: "ci-key-2", secret: "chosen" })).failed).toBe(false);
    expect(
        db
            .select()
            .from(credentials)
            .all()
            .map((row) => staticSecretValue(row)),
    ).toEqual(["ci-key", "chosen"]);
});

test("an agent rotating a credential refreshes enabled remotes immediately and disabled ones when re-enabled", async () => {
    const laptop = await agent();
    await manage(laptop, "set_credential", { name: "Deploy Key", secret: "first" });
    const credentialId = db.select().from(credentials).get()!.id;
    const source = createServer(laptop.user, { credentialId, authMode: "bearer_token", syncStatus: "ok", offerPrompts: true });
    const disabled = createServer(laptop.user, { credentialId, authMode: "bearer_token", syncStatus: "ok", isEnabled: false });
    const local = createLocalServer(laptop.user, { credentialId, isEnabled: false });
    const linked = createServer(laptop.user, { linkedServerId: source.id, isEnabled: false });
    for (const previous of [source, disabled]) {
        db.insert(mcpCatalogs)
            .values({ mcpServerId: previous.id, userId: laptop.user.id, prompts: [{ name: "private" }], resources: [], templates: [] })
            .run();
    }
    expect((await manage(laptop, "set_credential", { name: "Deploy Key", secret: "second" })).failed).toBeFalse();
    expect(db.select().from(mcpCatalogs).all()).toEqual([]);
    expect(server(source.slug)?.syncStatus).toBe("pending");
    expect(server(disabled.slug)?.syncStatus).toBe("pending");
    expect(core.scheduleSync.mock.calls).toEqual([[source.id]]);
    for (const target of [local, linked, disabled, disabled]) {
        expect((await manage(laptop, "set_server_enabled", { server: target.slug, enabled: true })).failed).toBeFalse();
    }
    expect(core.scheduleSync.mock.calls).toEqual([[source.id], [disabled.id]]);
});

test("agents can add a server for a limited time and are told when they can not change an existing limit", async () => {
    const laptop = await agent();
    const tracker = createServer(laptop.user, { slug: "tracker" });
    const place = { server: "tracker", machine: "laptop" };

    const added = JSON.parse((await manage(laptop, "assign", { ...place, expires_in_minutes: 30 })).text);
    const [stored] = assignments();
    expect(added).toEqual({ added: "tracker", to: "machine `laptop`", expires_at: stored!.expiresAt!.toISOString() });
    expect(Math.abs(stored!.expiresAt!.getTime() - Date.now() - 30 * 60_000)).toBeLessThan(10_000);
    const setup = JSON.parse((await manage(laptop, "get_setup")).text);
    expect(setup.mcp_servers[0]).toMatchObject({
        added_to_machines: ["laptop"],
        temporary_access: [{ machine: "laptop", project: null, expires_at: added.expires_at }],
    });

    // Neither a longer time nor none at all replaces the limit, and the answer says so.
    for (const args of [place, { ...place, expires_in_minutes: 600 }]) {
        expect(await manage(laptop, "assign", args)).toEqual({
            failed: true,
            text: `\`tracker\` is already added to machine \`laptop\` until ${added.expires_at}. The account owner can change that in the web UI.`,
        });
    }
    expect((await manage(laptop, "assign", { ...place, expires_in_minutes: 0 })).failed).toBe(true);
    expect(assignments()).toEqual([stored!]);

    // One that has ended counts as not added.
    db.update(mcpAssignments)
        .set({ expiresAt: new Date(0) })
        .where(eq(mcpAssignments.mcpServerId, tracker.id))
        .run();
    expect((await manage(laptop, "unassign", place)).text).toBe("`tracker` is not added to machine `laptop`.");
    expect((await manage(laptop, "assign", place)).failed).toBe(false);
    expect(assignments()).toMatchObject([{ mcpServerId: tracker.id, expiresAt: null }]);
});
