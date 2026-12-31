import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { eq } from "drizzle-orm";
import { ZodError } from "zod";
import { customToolCredentials, customTools, db, mcpAssignments } from "../src/server/db";
import { authorizeToolCall } from "../src/server/domain/policy";
import { caller, createMachine, createUser } from "./helpers";
import {
    assign,
    createCredential,
    createCustomTool,
    createServer,
    createTool,
    expectInvalid,
    expectNotFound,
    failure,
    stubExecutionCore,
} from "./helpers.app";

let core: ReturnType<typeof stubExecutionCore>;
beforeEach(() => {
    core = stubExecutionCore();
});
afterEach(() => mock.restore());

const stored = (id: number) => db.select().from(customTools).where(eq(customTools.id, id)).get()!;
const CODE = "export default async function (args) {\n    return { echoed: args.msg };\n}\n";
const newTool = (slug: string, overrides: Record<string, unknown> = {}) => ({
    name: slug,
    slug,
    description: "Test",
    inputSchemaJson: '{"type":"object","properties":{}}',
    code: CODE,
    ...overrides,
});

/** What the form shows beside each field the input schema refuses. */
async function shownBesideFields(call: Promise<unknown>): Promise<Record<string, string>> {
    const { cause } = await failure(call);
    expect(cause).toBeInstanceOf(ZodError);
    return Object.fromEntries((cause as ZodError).issues.map((issue) => [issue.path.join("."), issue.message]));
}

test("custom tools are created with their code and schema exactly as written", async () => {
    const alice = await createUser();
    const api = caller(alice);
    const unscoped = createCredential(alice, { name: "Unscoped Token" });
    const scoped = createCredential(alice, { name: "YouTrack Token", allowedHosts: ["youtrack.example.com"] });
    const oauth = createCredential(alice, { name: "OAuth", kind: "oauth2", allowedHosts: ["youtrack.example.com"] });
    const bound = (credentialId: number, alias = "YT") => ({
        allowedHosts: "youtrack.example.com",
        credentialBindings: [{ alias, credentialId }],
    });

    // A schema may only refer to itself.
    await expectInvalid(
        api.customTools.create(newTool("bad_schema", { inputSchemaJson: '{"$ref": "https://evil.example/schema.json"}' })),
        "inputSchemaJson",
    );
    await expectInvalid(api.customTools.create(newTool("bad_schema", { inputSchemaJson: "{not json" })), "inputSchemaJson");
    await expectInvalid(api.customTools.create(newTool("bad_schema", { inputSchemaJson: "[]" })), "inputSchemaJson");
    await expectInvalid(api.customTools.create(newTool("bad_schema", { inputSchemaJson: '{"type":"no-such-type"}' })), "inputSchemaJson");

    // Only a static secret that names its hosts can be bound, and only to a tool that names its hosts too.
    await expectInvalid(api.customTools.create(newTool("binds", bound(unscoped.id))), "credentialBindings");
    await expectInvalid(api.customTools.create(newTool("binds", bound(oauth.id))), "credentialBindings");
    await expectInvalid(api.customTools.create(newTool("binds", bound(scoped.id, "not an alias"))), "credentialBindings");
    await expectInvalid(
        api.customTools.create(
            newTool("binds", {
                allowedHosts: "youtrack.example.com",
                credentialBindings: [
                    { alias: "YT", credentialId: scoped.id },
                    { alias: "YT", credentialId: scoped.id },
                ],
            }),
        ),
        "credentialBindings",
    );
    await expectInvalid(api.customTools.create(newTool("binds", { ...bound(scoped.id), allowedHosts: "" })), "allowedHosts");
    const foreign = createCredential(await createUser(), { allowedHosts: ["youtrack.example.com"] });
    await expectInvalid(api.customTools.create(newTool("binds", bound(foreign.id))), "credentialBindings");

    await expectInvalid(api.customTools.create(newTool("ok", { name: "  " })), "name");
    await expectInvalid(api.customTools.create(newTool("9 lives")), "slug");
    await expectInvalid(api.customTools.create(newTool("ok", { description: "" })), "description");
    await expectInvalid(api.customTools.create(newTool("ok", { code: "   " })), "code");
    await expectInvalid(api.customTools.create(newTool("ok", { code: "x".repeat(65_537) })), "code");
    await expectInvalid(api.customTools.create(newTool("ok", { allowedHosts: "https://example.com" })), "allowedHosts");
    await expectInvalid(api.customTools.create(newTool("ok", { timeoutMs: 60_000 })), "timeoutMs");
    await expectInvalid(api.customTools.create(newTool("ok", { memoryLimitMb: 2 })), "memoryLimitMb");
    expect(db.select().from(customTools).all()).toEqual([]);

    const schema =
        '{\n  "type": "object",\n  "properties": { "msg": { "type": "string", "default": "  keep  " }, "file": { "type": "string", "x-mcp-upload": true } }\n}';
    const created = await api.customTools.create({
        name: " YouTrack Helper ",
        slug: "YT Helper",
        description: " Helper tool ",
        inputSchemaJson: schema,
        code: CODE,
        allowedHosts: "youtrack.example.com",
        timeoutMs: 5000,
        memoryLimitMb: 16,
        credentialBindings: [{ alias: "YOUTRACK_TOKEN", credentialId: scoped.id }],
    });
    expect(created.message).toBe('Custom tool "YouTrack Helper" created.');

    const tool = stored(created.id);
    expect(tool).toMatchObject({
        name: "YouTrack Helper",
        slug: "yt_helper",
        toolPrefix: "",
        // Without a prefix a custom tool goes by its slug.
        exposedName: "yt_helper",
        description: "Helper tool",
        allowedHosts: ["youtrack.example.com"],
        timeoutMs: 5000,
        memoryLimitMb: 16,
        isEnabled: true,
    });
    // Whitespace inside the source and the schema's values is the author's.
    expect(tool.code).toBe(CODE);
    expect(tool.inputSchema).toEqual(JSON.parse(schema));
    expect(db.select().from(customToolCredentials).all()).toMatchObject([
        { userId: alice.id, customToolId: tool.id, credentialId: scoped.id, alias: "YOUTRACK_TOKEN" },
    ]);

    expect(await expectInvalid(api.customTools.create(newTool("yt_helper")), "toolPrefix")).toBe(
        "A tool named `yt_helper` already exists. Pick another prefix.",
    );
    // The same slug under another prefix is still the same slug.
    await expectInvalid(api.customTools.create(newTool("yt_helper", { toolPrefix: "other" })), "slug");

    // An empty schema means a tool without parameters.
    const bare = await api.customTools.create(newTool("bare", { inputSchemaJson: "" }));
    expect(stored(bare.id).inputSchema).toEqual({ type: "object", properties: {} });

    const listed = await api.customTools.list();
    expect(listed.tools.map((item) => [item.slug, item.credentialCount, item.uploadFields])).toEqual([
        ["bare", 0, []],
        ["yt_helper", 1, ["file"]],
    ]);
    expect(listed.tools[0]).not.toHaveProperty("code");

    const page = await api.customTools.get({ id: tool.id });
    expect(page.tool).toMatchObject({ slug: "yt_helper", code: CODE, uploadFields: ["file"] });
    expect(page.bindings).toMatchObject([{ alias: "YOUTRACK_TOKEN", credentialId: scoped.id }]);
    expect(page.credentials.map((credential) => credential.name)).toEqual(["Unscoped Token", "YouTrack Token"]);
    expect(page.placements).toEqual({ usedIn: [], inherited: [], available: [] });
    expect(JSON.stringify(page)).not.toContain("secret-test-value");
    expect((await api.customTools.createForm()).credentials).toEqual(page.credentials);
});

test("updating a custom tool changes what is given and replaces its bindings as a whole", async () => {
    const user = await createUser();
    const api = caller(user);
    const first = createCredential(user, { name: "First", allowedHosts: ["api.example.com"] });
    const second = createCredential(user, { name: "Second", allowedHosts: ["api.example.com"] });
    const created = await api.customTools.create(
        newTool("helper", { allowedHosts: "api.example.com", credentialBindings: [{ alias: "FIRST", credentialId: first.id }] }),
    );
    const bindings = () =>
        db
            .select()
            .from(customToolCredentials)
            .all()
            .map((binding) => [binding.alias, binding.credentialId]);

    await api.customTools.update({ id: created.id, isEnabled: false });
    expect(stored(created.id)).toMatchObject({ name: "helper", isEnabled: false, code: CODE, allowedHosts: ["api.example.com"] });
    expect(bindings()).toEqual([["FIRST", first.id]]);
    // A name this tool gives up may go back to an MCP tool that was named around it.
    expect(core.refreshToolNames).toHaveBeenCalledWith(user.id);

    const code = "export default async () => '  spaced  ';\n\n";
    await api.customTools.update({
        id: created.id,
        name: "Helper 2",
        description: "Does more",
        code,
        inputSchemaJson: '{"type":"object","properties":{"id":{"type":"string"}}}',
        timeoutMs: 2_000,
        memoryLimitMb: 32,
        credentialBindings: [
            { alias: "SECOND", credentialId: second.id },
            { alias: "ALSO_FIRST", credentialId: first.id },
        ],
    });
    expect(stored(created.id)).toMatchObject({
        name: "Helper 2",
        slug: "helper",
        description: "Does more",
        code,
        inputSchema: { type: "object", properties: { id: { type: "string" } } },
        timeoutMs: 2_000,
        memoryLimitMb: 32,
    });
    expect(bindings().sort()).toEqual([
        ["ALSO_FIRST", first.id],
        ["SECOND", second.id],
    ]);

    // Credentials may only go to hosts the tool names, so the hosts cannot go while credentials are bound.
    await expectInvalid(api.customTools.update({ id: created.id, allowedHosts: "" }), "allowedHosts");
    await expectInvalid(api.customTools.update({ id: created.id, timeoutMs: 500 }), "timeoutMs");
    await expectInvalid(api.customTools.update({ id: created.id, name: "" }), "name");
    await expectInvalid(api.customTools.update({ id: created.id, code: "" }), "code");
    await expectInvalid(
        api.customTools.update({ id: created.id, inputSchemaJson: '{"$ref":"https://evil.example/s.json"}' }),
        "inputSchemaJson",
    );

    await api.customTools.update({ id: created.id, allowedHosts: "", credentialBindings: [] });
    expect(stored(created.id).allowedHosts).toEqual([]);
    expect(bindings()).toEqual([]);
});

test("every field of a custom tool is bounded, and the form names each one that is wrong", async () => {
    const user = await createUser();
    const api = caller(user);
    const credential = createCredential(user, { allowedHosts: ["api.example.com"] });
    const bindings = (count: number) => Array.from({ length: count }, (_, i) => ({ alias: `KEY_${i}`, credentialId: credential.id }));
    const schemaOf = (chars: number) => `{"type":"object","description":"${"d".repeat(chars - 34)}"}`;
    expect(schemaOf(65_536)).toHaveLength(65_536);

    expect(
        await shownBesideFields(
            api.customTools.create(newTool("bounded", { name: "n".repeat(121), description: "  ", timeoutMs: 999, memoryLimitMb: 65 })),
        ),
    ).toEqual({
        name: "Name is required and must be at most 120 characters.",
        description: "Description is required and must be at most 1000 characters.",
        timeoutMs: "Timeout must be between 1,000 and 30,000 ms.",
        memoryLimitMb: "Memory limit must be between 4 and 64 MB.",
    });
    expect(
        await shownBesideFields(
            api.customTools.create(
                newTool("bounded", {
                    allowedHosts: `${"a".repeat(4_093)}.com`,
                    credentialBindings: bindings(17),
                }),
            ),
        ),
    ).toEqual({
        allowedHosts: "Allowed hosts must be at most 4,096 characters.",
        credentialBindings: "A custom tool can bind at most 16 credentials.",
    });
    expect(await expectInvalid(api.customTools.create(newTool("bounded", { inputSchemaJson: schemaOf(65_537) })), "inputSchemaJson")).toBe(
        "Input schema must be at most 64 KB.",
    );
    expect(db.select().from(customTools).all()).toEqual([]);

    const atTheLimits = {
        name: "n".repeat(120),
        description: "d".repeat(1000),
        inputSchemaJson: schemaOf(65_536),
        allowedHosts: "api.example.com",
        timeoutMs: 30_000,
        memoryLimitMb: 4,
        credentialBindings: bindings(16),
    };
    const created = await api.customTools.create(newTool("bounded", atTheLimits));
    expect(stored(created.id)).toMatchObject({
        name: atTheLimits.name,
        description: atTheLimits.description,
        timeoutMs: 30_000,
        memoryLimitMb: 4,
    });
    expect(db.select().from(customToolCredentials).all()).toHaveLength(16);

    // An update is held to the same bounds, and keeps what it does not name.
    expect(
        await shownBesideFields(
            api.customTools.update({
                id: created.id,
                name: " ",
                description: "d".repeat(1001),
                allowedHosts: `${"a".repeat(4_093)}.com`,
                timeoutMs: 30_001,
                memoryLimitMb: 3,
                credentialBindings: bindings(17),
            }),
        ),
    ).toEqual({
        name: "Name is required and must be at most 120 characters.",
        description: "Description is required and must be at most 1000 characters.",
        allowedHosts: "Allowed hosts must be at most 4,096 characters.",
        timeoutMs: "Timeout must be between 1,000 and 30,000 ms.",
        memoryLimitMb: "Memory limit must be between 4 and 64 MB.",
        credentialBindings: "A custom tool can bind at most 16 credentials.",
    });
    expect(await expectInvalid(api.customTools.update({ id: created.id, inputSchemaJson: schemaOf(65_537) }), "inputSchemaJson")).toBe(
        "Input schema must be at most 64 KB.",
    );
    // The editor sends a saved schema back indented. The limit is on what is stored, so that still saves.
    const indented = JSON.stringify(JSON.parse(schemaOf(65_536)), null, 4);
    expect(indented.length).toBeGreaterThan(65_536);
    await api.customTools.update({ id: created.id, inputSchemaJson: indented });
    await api.customTools.update({ id: created.id, name: " Renamed ", memoryLimitMb: 64 });
    expect(stored(created.id)).toMatchObject({
        name: "Renamed",
        description: atTheLimits.description,
        timeoutMs: 30_000,
        memoryLimitMb: 64,
    });
    expect(db.select().from(customToolCredentials).all()).toHaveLength(16);
});

test("custom tools take an optional prefix and never share a name with an MCP tool", async () => {
    const user = await createUser();
    const api = caller(user);
    const machine = createMachine(user);
    createTool(createServer(user, { slug: "tracker" }), "lookup");

    // The MCP tool already goes by `lookup`, so the custom tool needs a prefix to be told apart.
    await expectInvalid(api.customTools.create(newTool("lookup")), "toolPrefix");
    const lookup = await api.customTools.create(newTool("lookup", { toolPrefix: "Mine" }));
    expect(stored(lookup.id)).toMatchObject({ toolPrefix: "mine", exposedName: "mine__lookup" });

    // The prefix can be changed or dropped later; the reserved `mcp_manager` one is refused.
    await expectInvalid(api.customTools.update({ id: lookup.id, toolPrefix: "mcp_manager" }), "toolPrefix");
    await expectInvalid(api.customTools.update({ id: lookup.id, toolPrefix: "" }), "toolPrefix");
    await expectInvalid(api.customTools.create(newTool("a_slug_of_about_thirty_chars_xx", { toolPrefix: "a_long_prefix" })), "toolPrefix");

    const notes = await api.customTools.create(newTool("notes", { toolPrefix: "custom" }));
    expect(stored(notes.id).exposedName).toBe("custom__notes");
    await api.customTools.update({ id: notes.id, toolPrefix: "" });
    expect(stored(notes.id)).toMatchObject({ toolPrefix: "", exposedName: "notes" });

    // Another user's tools of the same name do not count.
    await caller(await createUser()).customTools.create(newTool("notes"));

    // Calls find a custom tool by its name, prefixed or not.
    await api.assignments.create({ customToolId: notes.id, machineId: machine.id });
    const call = authorizeToolCall({ userId: user.id, machineId: machine.id, projectId: null }, "notes");
    expect(call.ok && call.call.kind).toBe("custom");
});

test("deleting a custom tool takes it off every machine and project", async () => {
    const user = await createUser();
    const tool = createCustomTool(user, { name: "Uploader" });
    assign(tool, createMachine(user));

    expect((await caller(user).customTools.delete({ id: tool.id })).message).toBe('Custom tool "Uploader" deleted.');
    expect(db.select().from(customTools).all()).toEqual([]);
    expect(db.select().from(mcpAssignments).all()).toEqual([]);
    expect(core.refreshToolNames).toHaveBeenCalledWith(user.id);
});

test("users cannot reach another user's custom tools", async () => {
    const owner = await createUser();
    const tool = createCustomTool(owner, { name: "Owner's" });
    const other = caller(await createUser());

    await expectNotFound(other.customTools.get({ id: tool.id }));
    await expectNotFound(other.customTools.update({ id: tool.id, name: "Hijacked", code: "export default () => 'pwned'" }));
    await expectNotFound(other.customTools.update({ id: tool.id, inputSchemaJson: "{invalid json" }));
    await expectNotFound(other.customTools.delete({ id: tool.id }));
    expect((await other.customTools.list()).tools).toEqual([]);
    expect(stored(tool.id)).toMatchObject({ name: "Owner's", code: tool.code });
});
