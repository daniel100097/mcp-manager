import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { db, type Machine, mcpAssignments, mcpServers, type Project, type User } from "../src/server/db";
import { authorizeToolCall, denialMessage, resolveEffectiveTools } from "../src/server/domain/policy";
import { caller, createMachine, createProject, createUser } from "./helpers";
import { assign, createCustomTool, createServer, createTool, expectInvalid, expectNotFound } from "./helpers.app";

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
