import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { db, machines, machineTokens, users } from "../src/server/db";
import { caller, createMachine, createProject, createUser } from "./helpers";
import { assign, createServer, createToken, createTool, expectNotFound } from "./helpers.app";

test("users manage their machines and pause the gateway", async () => {
    const user = await createUser();
    const api = caller(user);

    const created = await api.machines.create({ name: "MacBook Pro", description: "Primary laptop" });
    const machine = db.select().from(machines).where(eq(machines.id, created.id)).get()!;
    expect(machine.slug).toBe("macbook-pro");
    expect(machine.isEnabled).toBe(true);
    expect(machine.allowProjectAutoDiscovery).toBe(true);

    // A second machine of the same name gets a slug of its own.
    const twin = await api.machines.create({ name: "MacBook Pro" });
    expect(db.select().from(machines).where(eq(machines.id, twin.id)).get()?.slug).toBe("macbook-pro-2");

    await api.machines.update({ id: machine.id, isEnabled: false, allowProjectAutoDiscovery: false });
    const updated = db.select().from(machines).where(eq(machines.id, machine.id)).get()!;
    expect(updated.isEnabled).toBe(false);
    expect(updated.allowProjectAutoDiscovery).toBe(false);
    expect(updated.name).toBe("MacBook Pro");
    expect(updated.description).toBe("Primary laptop");

    // A blank name keeps the current one; an explicit null clears the description.
    await api.machines.update({ id: machine.id, name: "  ", description: null });
    const kept = db.select().from(machines).where(eq(machines.id, machine.id)).get()!;
    expect(kept.name).toBe("MacBook Pro");
    expect(kept.description).toBeNull();

    await api.settings.setGatewayPaused({ paused: true });
    expect(db.select().from(users).where(eq(users.id, user.id)).get()?.gatewayPaused).toBe(true);
    await api.settings.setGatewayPaused({ paused: false });
    expect(db.select().from(users).where(eq(users.id, user.id)).get()?.gatewayPaused).toBe(false);

    expect((await api.machines.delete({ id: machine.id })).message).toBe('Machine "MacBook Pro" deleted.');
    expect(db.select().from(machines).where(eq(machines.id, machine.id)).get()).toBeUndefined();
});

test("the machine list counts each machine's tokens", async () => {
    const user = await createUser();
    const laptop = createMachine(user, { name: "Laptop" });
    createMachine(user, { name: "Devbox" });
    createToken(laptop);
    createToken(laptop, { revokedAt: new Date() });
    createToken(createMachine(await createUser()));

    const { machines: listed } = await caller(user).machines.list();
    expect(listed.map((machine) => [machine.name, machine.tokensCount])).toEqual([
        ["Devbox", 0],
        ["Laptop", 2],
    ]);
});

test("a machine's page shows its tokens, projects, what is added to it and the tools agents get", async () => {
    const user = await createUser();
    const machine = createMachine(user);
    const project = createProject(machine, { name: "Website" });
    const { token } = createToken(machine, { name: "CI", boundProjectId: project.id });
    const server = createServer(user, { name: "Tracker", slug: "tracker" });
    createTool(server, "get_issue");
    createTool(server, "delete_issue", { isEnabled: false });
    const assignment = assign(server, machine);

    const page = await caller(user).machines.get({ id: machine.id });
    expect(page.machine.id).toBe(machine.id);
    expect(page.projects.map((listed) => listed.id)).toEqual([project.id]);
    expect(page.assignments.map((listed) => listed.id)).toEqual([assignment.id]);
    expect(page.mcpServers.map((listed) => listed.slug)).toEqual(["tracker"]);
    expect(page.effectiveTools.map((tool) => [tool.exposedName, tool.sourceScope])).toEqual([["get_issue", "machine"]]);

    expect(page.tokens).toHaveLength(1);
    expect(page.tokens[0]?.boundProject?.name).toBe("Website");
    // The token itself never leaves the server with the page.
    expect(page.tokens[0]).not.toHaveProperty("tokenHash");
    expect(page.tokens[0]).not.toHaveProperty("secret");
    expect(JSON.stringify(page)).not.toContain(token.tokenHash);
    expect(page.mcpServers[0]).not.toHaveProperty("oauthClientSecret");
});

test("deleting a machine revokes the tokens of other machines that are locked to its projects", async () => {
    const user = await createUser();
    const laptop = createMachine(user);
    const devbox = createMachine(user);
    const project = createProject(laptop);
    // Only the database allows this; the API never locks a token to a project on another machine.
    const { token: foreign } = createToken(devbox, { boundProjectId: project.id });
    const { token: unrelated } = createToken(devbox);

    await caller(user).machines.delete({ id: laptop.id });

    const revoked = db.select().from(machineTokens).where(eq(machineTokens.id, foreign.id)).get()!;
    expect(revoked.revokedAt).not.toBeNull();
    expect(revoked.boundProjectId).toBeNull();
    expect(revoked.secret).toBeNull();
    expect(db.select().from(machineTokens).where(eq(machineTokens.id, unrelated.id)).get()?.revokedAt).toBeNull();
});

test("the connect page lists the machine's usable tokens and normalizes the project key", async () => {
    const user = await createUser();
    const machine = createMachine(user);
    createProject(machine, { projectKey: "acme-api" });
    const { token: usable } = createToken(machine, { name: "Usable" });
    createToken(machine, { name: "Revoked", revokedAt: new Date() });
    createToken(machine, { name: "Expired", expiresAt: new Date(Date.now() - 1000) });
    createToken(machine, { name: "Not yet expired", expiresAt: new Date(Date.now() + 60_000) });

    const page = await caller(user).machines.connect({ id: machine.id, project: " Acme-API " });
    expect(page.tokens.map((token) => token.name).sort()).toEqual(["Not yet expired", "Usable"]);
    expect(page.tokens[0]).not.toHaveProperty("secret");
    expect(JSON.stringify(page)).not.toContain(usable.tokenHash);
    expect(page.projects.map((project) => project.projectKey)).toEqual(["acme-api"]);
    expect(page.initialProjectKey).toBe("acme-api");
    expect(page.mcpUrl).toBe("http://localhost:8000/mcp");

    expect((await caller(user).machines.connect({ id: machine.id, project: "not a key!" })).initialProjectKey).toBeNull();
});

test("users cannot reach another user's machine", async () => {
    const owner = await createUser();
    const other = caller(await createUser());
    const machine = createMachine(owner);

    await expectNotFound(other.machines.get({ id: machine.id }));
    await expectNotFound(other.machines.connect({ id: machine.id }));
    await expectNotFound(other.machines.update({ id: machine.id, name: "Hijacked" }));
    await expectNotFound(other.machines.delete({ id: machine.id }));
    expect((await other.machines.list()).machines).toEqual([]);
    expect(db.select().from(machines).where(eq(machines.id, machine.id)).get()?.name).toBe(machine.name);
});

test("visitors are turned away", async () => {
    await expect(caller().machines.list()).rejects.toThrow("Sign in to continue.");
});
