import { afterEach, expect, setSystemTime, test } from "bun:test";
import { eq } from "drizzle-orm";
import { db, type Machine, mcpAssignments, mcpServers, type Project, type User } from "../src/server/db";
import { removeExpiredAssignments } from "../src/server/domain/assignments";
import { authorizeToolCall, denialMessage, resolveEffectiveTools } from "../src/server/domain/policy";
import { caller, createMachine, createProject, createUser } from "./helpers";
import { assign, createCustomTool, createLocalServer, createServer, createTool, expectInvalid, expectNotFound } from "./helpers.app";

afterEach(() => {
    setSystemTime();
});

const MINUTE = 60_000;
const minutesLater = (minutes: number) => setSystemTime(new Date(Date.now() + minutes * MINUTE));

function tracker(user: User) {
    const server = createServer(user, { name: "YouTrack", slug: "yt", endpointUrl: "https://yt.example.com/mcp" });
    createTool(server, "get_issue");
    createTool(server, "delete_issue", { isEnabled: false });
    return server;
}

function toolNames(user: User, machine: Machine, project: Project | null = null): string[] {
    return resolveEffectiveTools({ userId: user.id, machineId: machine.id, projectId: project?.id ?? null }).map(
        (tool) => tool.exposedName,
    );
}

test("projects get everything their machine has plus their own servers", async () => {
    const user = await createUser();
    const laptop = createMachine(user);
    const devbox = createMachine(user);
    const api = createProject(laptop);
    const website = createProject(laptop);
    const server = tracker(user);

    // Unassigned, the server reaches nobody.
    expect(toolNames(user, laptop)).toEqual([]);

    // Added to one project, it is there only while working on that project.
    assign(server, api);
    expect(toolNames(user, laptop, api)).toEqual(["get_issue"]);
    expect(toolNames(user, laptop, website)).toEqual([]);
    expect(toolNames(user, laptop)).toEqual([]);

    // Added to the laptop, its enabled tools are there in every project; the devbox still has none.
    assign(server, laptop);
    expect(toolNames(user, laptop)).toEqual(["get_issue"]);
    expect(toolNames(user, laptop, website)).toEqual(["get_issue"]);
    expect(toolNames(user, devbox)).toEqual([]);

    const onLaptop = { userId: user.id, machineId: laptop.id, projectId: null };
    expect(authorizeToolCall(onLaptop, "get_issue").ok).toBe(true);

    // A tool is on or off on its server, for every machine and project alike.
    const denied = authorizeToolCall(onLaptop, "delete_issue");
    expect(denied.ok ? null : denialMessage(denied.denial)).toBe("Tool `delete_issue` is disabled on its MCP server.");

    // The server's own switch takes all of its tools away.
    db.update(mcpServers).set({ isEnabled: false }).where(eq(mcpServers.id, server.id)).run();
    expect(toolNames(user, laptop)).toEqual([]);
    expect(authorizeToolCall(onLaptop, "get_issue").ok).toBe(false);
});

test("a server is added to a machine or one of its projects but never both", async () => {
    const user = await createUser();
    const api = caller(user);
    const machine = createMachine(user);
    const project = createProject(machine);
    const server = tracker(user);
    const onProject = () => db.select().from(mcpAssignments).where(eq(mcpAssignments.projectId, project.id)).get();

    expect((await api.assignments.create({ mcpServerId: server.id, projectId: project.id })).message).toBe("MCP server assigned.");
    expect(onProject()).toBeDefined();

    // Added to the machine, the project inherits it and loses its own assignment.
    const onMachine = await api.assignments.create({ mcpServerId: server.id, machineId: machine.id });
    expect(onProject()).toBeUndefined();

    expect(await expectInvalid(api.assignments.create({ mcpServerId: server.id, projectId: project.id }), "mcpServerId")).toBe(
        "The project's machine already has this, so the project has it too.",
    );
    expect(await expectInvalid(api.assignments.create({ mcpServerId: server.id, machineId: machine.id }), "mcpServerId")).toBe(
        "That target is already assigned to this scope.",
    );

    const stranger = caller(await createUser());
    await expectNotFound(stranger.assignments.delete({ id: onMachine.id }));
    await expectInvalid(stranger.assignments.create({ mcpServerId: server.id, machineId: machine.id }), "mcpServerId");
    expect(db.select().from(mcpAssignments).all()).toHaveLength(1);

    expect((await api.assignments.delete({ id: onMachine.id })).message).toBe("Assignment removed.");
    expect(db.select().from(mcpAssignments).all()).toHaveLength(0);
});

test("an assignment names one target and one place, all of them the user's own", async () => {
    const user = await createUser();
    const api = caller(user);
    const machine = createMachine(user);
    const project = createProject(machine);
    const server = tracker(user);
    const tool = createCustomTool(user);

    const stranger = await createUser();
    const foreignMachine = createMachine(stranger);
    const foreignProject = createProject(foreignMachine);
    const foreignTool = createCustomTool(stranger);

    await expectInvalid(api.assignments.create({ machineId: machine.id }), "mcpServerId");
    await expectInvalid(api.assignments.create({ mcpServerId: server.id, customToolId: tool.id, machineId: machine.id }), "mcpServerId");
    await expectInvalid(api.assignments.create({ mcpServerId: server.id }), "scope");
    await expectInvalid(api.assignments.create({ mcpServerId: server.id, machineId: machine.id, projectId: project.id }), "scope");
    await expectInvalid(api.assignments.create({ customToolId: foreignTool.id, machineId: machine.id }), "customToolId");
    await expectInvalid(api.assignments.create({ mcpServerId: server.id, machineId: foreignMachine.id }), "machineId");
    await expectInvalid(api.assignments.create({ mcpServerId: server.id, projectId: foreignProject.id }), "projectId");
    expect(db.select().from(mcpAssignments).all()).toHaveLength(0);

    expect((await api.assignments.create({ customToolId: tool.id, projectId: project.id })).message).toBe("Custom tool assigned.");
    expect(toolNames(user, machine, project)).toEqual([tool.exposedName]);
    expect(toolNames(user, machine)).toEqual([]);
});

test("temporary access ends on time, without waiting for cleanup, and can be given again", async () => {
    setSystemTime(new Date("2026-12-26T12:00:00Z"));
    const user = await createUser();
    const api = caller(user);
    const machine = createMachine(user);
    const server = tracker(user);
    const permanent = createCustomTool(user);
    assign(permanent, machine);
    const call = () => authorizeToolCall({ userId: user.id, machineId: machine.id, projectId: null }, "get_issue");

    const added = await api.assignments.create({ mcpServerId: server.id, machineId: machine.id, expiresInMinutes: 60 });
    expect(added.message).toBe("MCP server assigned temporarily.");
    const expiresAt = new Date("2026-12-26T13:00:00Z");
    expect((await api.mcpServers.get({ id: server.id })).placements.usedIn).toMatchObject([{ machineId: machine.id, expiresAt }]);

    minutesLater(59);
    expect(toolNames(user, machine)).toEqual(["get_issue", permanent.exposedName]);
    expect(call().ok).toBe(true);

    minutesLater(1);
    expect(toolNames(user, machine)).toEqual([permanent.exposedName]);
    expect(call()).toEqual({ ok: false, denial: { reason: "not_assigned", slug: "yt" } });
    expect((await api.machines.get({ id: machine.id })).assignments.map((listed) => listed.customToolId)).toEqual([permanent.id]);
    expect((await api.mcpServers.list()).servers[0]!.usedIn).toEqual([]);
    const { placements } = await api.mcpServers.get({ id: server.id });
    expect(placements).toMatchObject({ usedIn: [], inherited: [], available: [{ machineId: machine.id }] });
    // Too late to extend it: that would bring back access that has ended.
    await expectNotFound(api.assignments.setTimeLimit({ id: added.id, expiresInMinutes: 60 }));

    // The ended assignment is still stored, and neither blocks a new one nor survives cleanup.
    expect(db.select().from(mcpAssignments).all()).toHaveLength(2);
    await api.assignments.create({ mcpServerId: server.id, machineId: machine.id, expiresInMinutes: 15 });
    expect(call().ok).toBe(true);
    removeExpiredAssignments();
    expect(db.select().from(mcpAssignments).all()).toHaveLength(2);
    minutesLater(15);
    removeExpiredAssignments();
    expect(db.select().from(mcpAssignments).all()).toMatchObject([{ customToolId: permanent.id }]);
});

test("a time limit can be set, restarted and lifted by the owner only", async () => {
    const user = await createUser();
    const api = caller(user);
    const machine = createMachine(user);
    const server = tracker(user);
    const { id } = await api.assignments.create({ mcpServerId: server.id, machineId: machine.id });

    expect((await api.assignments.setTimeLimit({ id, expiresInMinutes: 30 })).message).toBe("Time limit set.");
    minutesLater(20);
    await api.assignments.setTimeLimit({ id, expiresInMinutes: 30 });
    minutesLater(20);
    expect(toolNames(user, machine)).toEqual(["get_issue"]);

    await expectNotFound(caller(await createUser()).assignments.setTimeLimit({ id, expiresInMinutes: null }));
    await expect(api.assignments.setTimeLimit({ id, expiresInMinutes: 0 })).rejects.toThrow();
    await expect(
        api.assignments.create({ mcpServerId: server.id, machineId: createMachine(user).id, expiresInMinutes: 0.5 }),
    ).rejects.toThrow();

    expect((await api.assignments.setTimeLimit({ id, expiresInMinutes: null })).message).toBe("Time limit removed.");
    minutesLater(600);
    expect(toolNames(user, machine)).toEqual(["get_issue"]);
});

test("temporary access on a machine never cuts short what its projects have for longer", async () => {
    const user = await createUser();
    const api = caller(user);
    const machine = createMachine(user);
    const [kept, brief, later] = [createProject(machine), createProject(machine), createProject(machine)];
    const server = tracker(user);
    const projectIds = () =>
        db
            .select()
            .from(mcpAssignments)
            .all()
            .flatMap((assignment) => assignment.projectId ?? []);
    assign(server, kept);
    await api.assignments.create({ mcpServerId: server.id, projectId: brief.id, expiresInMinutes: 15 });

    // The machine has it for an hour: longer than one project, not as long as the other.
    const onMachine = await api.assignments.create({ mcpServerId: server.id, machineId: machine.id, expiresInMinutes: 60 });
    expect(projectIds()).toEqual([kept.id]);

    // A project can still get it for longer than its machine, but not for less.
    expect(
        await expectInvalid(api.assignments.create({ mcpServerId: server.id, projectId: later.id, expiresInMinutes: 30 }), "mcpServerId"),
    ).toBe("The project's machine already has this, so the project has it too.");
    const { placements } = await api.mcpServers.get({ id: server.id });
    expect(placements.available.map((place) => place.projectId)).toEqual([brief.id, later.id]);
    const { expiresAt } = placements.usedIn[0]!;
    expect(expiresAt).toBeInstanceOf(Date);
    expect(placements.inherited).toMatchObject([
        { projectId: brief.id, expiresAt },
        { projectId: later.id, expiresAt },
    ]);
    await api.assignments.create({ mcpServerId: server.id, projectId: later.id, expiresInMinutes: 120 });

    minutesLater(60);
    expect(toolNames(user, machine)).toEqual([]);
    expect(toolNames(user, machine, brief)).toEqual([]);
    expect(toolNames(user, machine, kept)).toEqual(["get_issue"]);
    expect(toolNames(user, machine, later)).toEqual(["get_issue"]);

    // For good on the machine, the projects need none of their own.
    setSystemTime();
    await api.assignments.setTimeLimit({ id: onMachine.id, expiresInMinutes: null });
    expect(projectIds()).toEqual([]);
});

test("machine and project pages say why a server does not work, whether it is added yet or not", async () => {
    const user = await createUser();
    const machine = createMachine(user);
    const project = createProject(machine);
    assign(createServer(user, { slug: "working", syncStatus: "ok" }), project);
    assign(createServer(user, { slug: "off", isEnabled: false, syncStatus: "error" }), project);
    createServer(user, { slug: "off_unassigned", isEnabled: false });
    createServer(user, { slug: "signed_out", syncStatus: "auth_required" });
    createServer(user, { slug: "down", syncStatus: "error" });
    // Its last report may come from another machine, so a failure there says nothing about this one.
    createLocalServer(user, { slug: "local", syncStatus: "error" });
    createLocalServer(user, { slug: "local_off", isEnabled: false });

    const expected = {
        working: null,
        off: "disabled",
        off_unassigned: "disabled",
        signed_out: "auth_required",
        down: "sync_error",
        local: null,
        local_off: "disabled",
    } as const;
    for (const page of [await caller(user).machines.get({ id: machine.id }), await caller(user).projects.get({ id: project.id })]) {
        expect(Object.fromEntries(page.mcpServers.map((server) => [server.slug, server.problem]))).toEqual(expected);
    }
});

test("a linked server has the problems of the shared server behind it, without its owner's error text", async () => {
    const owner = await createUser();
    const source = createServer(owner, { shareMode: "with_credentials", syncStatus: "ok" });
    const user = await createUser();
    const machine = createMachine(user);
    const linked = createServer(user, { endpointUrl: "", linkedServerId: source.id, syncStatus: "ok" });
    assign(linked, machine);

    const pageAfter = async (changes: Partial<typeof mcpServers.$inferInsert>) => {
        db.update(mcpServers).set(changes).where(eq(mcpServers.id, source.id)).run();
        return caller(user).machines.get({ id: machine.id });
    };
    expect((await pageAfter({ syncStatus: "ok" })).mcpServers[0]?.problem).toBeNull();

    const failing = await pageAfter({ syncStatus: "error", lastSyncError: "owner-only detail" });
    expect(failing.mcpServers[0]?.problem).toBe("sync_error");
    expect(JSON.stringify(failing)).not.toContain("owner-only detail");

    expect((await pageAfter({ isEnabled: false })).mcpServers[0]?.problem).toBe("no_longer_shared");
});

test("adding something that is disabled says so", async () => {
    const user = await createUser();
    const machine = createMachine(user);
    const api = caller(user);
    const server = createServer(user, { isEnabled: false });
    const tool = createCustomTool(user, { isEnabled: false });

    expect((await api.assignments.create({ mcpServerId: server.id, machineId: machine.id })).message).toBe(
        "MCP server assigned, but it is disabled. Agents cannot use it until you enable it.",
    );
    expect((await api.assignments.create({ customToolId: tool.id, machineId: machine.id, expiresInMinutes: 15 })).message).toBe(
        "Custom tool assigned temporarily, but it is disabled. Agents cannot use it until you enable it.",
    );
});
