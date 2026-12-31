import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { eq } from "drizzle-orm";
import { db, machineTokens, projects } from "../src/server/db";
import { caller, createMachine, createProject, createUser } from "./helpers";
import { assign, createCustomTool, createServer, createTool, expectInvalid, expectNotFound, stubExecutionCore } from "./helpers.app";

beforeEach(() => {
    stubExecutionCore();
});
afterEach(() => mock.restore());

test("users create, update and delete projects", async () => {
    const user = await createUser();
    const api = caller(user);
    const machine = createMachine(user, { name: "Laptop" });

    const created = await api.projects.create({ machineId: machine.id, name: "Acme API", projectKey: "Acme-API" });
    const project = db.select().from(projects).where(eq(projects.id, created.id)).get()!;
    expect(project.projectKey).toBe("acme-api");
    expect(project.machineId).toBe(machine.id);
    expect(project.autoDiscovered).toBe(false);

    // Keys are unique per machine, so the same repository may be a project on another machine too.
    await expectInvalid(api.projects.create({ machineId: machine.id, name: "Acme API again", projectKey: "acme-api" }), "projectKey");
    const devbox = createMachine(user, { name: "Devbox" });
    await api.projects.create({ machineId: devbox.id, name: "Acme API", projectKey: "acme-api" });

    await expectInvalid(api.projects.create({ machineId: machine.id, name: "Spaces", projectKey: "has spaces" }), "projectKey");

    const listed = await api.projects.list();
    expect(listed.projects).toHaveLength(2);
    expect(listed.machines.map((listedMachine) => listedMachine.name)).toEqual(["Devbox", "Laptop"]);

    await api.projects.update({ id: project.id, name: "Acme", pathHint: "/home/dev/acme" });
    await api.projects.update({ id: project.id, name: "" });
    const updated = db.select().from(projects).where(eq(projects.id, project.id)).get()!;
    expect(updated.name).toBe("Acme");
    expect(updated.pathHint).toBe("/home/dev/acme");

    // A token locked to the project is revoked with it rather than widened to every project.
    const token = await api.tokens.create({ machineId: machine.id, name: "CI", boundProjectId: project.id });
    expect((await api.projects.get({ id: project.id })).tokens.map((bound) => bound.id)).toEqual([token.id]);

    expect((await api.projects.delete({ id: project.id })).message).toBe('Project "Acme" deleted.');
    expect(db.select().from(projects).where(eq(projects.id, project.id)).get()).toBeUndefined();

    const orphaned = db.select().from(machineTokens).where(eq(machineTokens.id, token.id)).get()!;
    expect(orphaned.boundProjectId).toBeNull();
    expect(orphaned.revokedAt).not.toBeNull();
    expect((await api.tokens.secrets()).secrets).toEqual({});
});

test("a project needs a machine of the user's own", async () => {
    const user = await createUser();
    const foreignMachine = createMachine(await createUser());

    await expectInvalid(caller(user).projects.create({ machineId: foreignMachine.id, name: "Mine", projectKey: "mine" }), "machineId");
    expect(db.select().from(projects).all()).toHaveLength(0);
});

test("a project page shows what it gets from its machine", async () => {
    const user = await createUser();
    const machine = createMachine(user);
    const project = createProject(machine);
    const server = createServer(user, { name: "Tracker", slug: "tracker" });
    createTool(server, "get_issue");
    assign(server, machine);
    const ownTool = createCustomTool(user, { slug: "notes" });
    const ownAssignment = assign(ownTool, project);

    const page = await caller(user).projects.get({ id: project.id });
    expect(page.machine.id).toBe(machine.id);
    expect(page.machineAssignments.map((assignment) => assignment.mcpServerId)).toEqual([server.id]);
    expect(page.assignments.map((assignment) => assignment.id)).toEqual([ownAssignment.id]);
    expect(page.customTools.map((tool) => tool.exposedName)).toEqual(["notes"]);
    expect(page.effectiveTools.map((tool) => [tool.exposedName, tool.sourceScope])).toEqual([
        ["get_issue", "machine"],
        ["notes", "project"],
    ]);
    expect(page.mcpUrl).toBe("http://localhost:8000/mcp");

    const serverPage = await caller(user).mcpServers.get({ id: server.id });
    expect(serverPage.placements.usedIn.map((place) => place.machineId)).toEqual([machine.id]);
    expect(serverPage.placements.inherited).toMatchObject([{ projectId: project.id, assignmentId: null, machineIsEnabled: true }]);
    // The project already has it through its machine, so it is not offered a second time.
    expect(serverPage.placements.available).toEqual([]);
});

test("users cannot reach another user's project", async () => {
    const owner = await createUser();
    const other = caller(await createUser());
    const project = createProject(createMachine(owner));

    await expectNotFound(other.projects.get({ id: project.id }));
    await expectNotFound(other.projects.update({ id: project.id, name: "Hijacked" }));
    await expectNotFound(other.projects.delete({ id: project.id }));
    expect((await other.projects.list()).projects).toEqual([]);
    expect(db.select().from(projects).where(eq(projects.id, project.id)).get()?.name).toBe(project.name);
});
