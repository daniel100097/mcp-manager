import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { activityLogs, db, machineTokens } from "../src/server/db";
import { generateMachineToken, hashToken } from "../src/server/domain/tokens";
import { caller, createMachine, createProject, createUser } from "./helpers";
import { createToken, expectInvalid, expectNotFound, failure, unusedUserId } from "./helpers.app";
import { mcp } from "./helpers.gateway";

test("users issue and revoke machine tokens", async () => {
    const user = await createUser();
    const api = caller(user);
    const machine = createMachine(user, { name: "Laptop" });
    const project = createProject(machine, { projectKey: "acme-api" });
    const elsewhere = createProject(createMachine(user));

    // A token can only be locked to a project on its own machine.
    await expectInvalid(api.tokens.create({ machineId: machine.id, name: "Elsewhere", boundProjectId: elsewhere.id }), "boundProjectId");

    const created = await api.tokens.create({
        machineId: machine.id,
        name: "Claude Code",
        boundAgentSlug: "Claude Code",
        boundProjectId: project.id,
        expiresInDays: 30,
    });
    expect(created.plaintext).toStartWith("mcpm_mt_");
    expect(created).toMatchObject({ machineName: "Laptop", boundAgentSlug: "claude-code", boundProjectKey: "acme-api" });

    const token = db.select().from(machineTokens).where(eq(machineTokens.id, created.id)).get()!;
    expect(token.boundAgentSlug).toBe("claude-code");
    expect(token.boundProjectId).toBe(project.id);
    expect(token.tokenPrefix).toBe(created.plaintext.slice(0, 12));
    expect(token.tokenHash).toBe(hashToken(created.plaintext));
    expect(token.secret).not.toContain(created.plaintext);
    expect(token.revokedAt).toBeNull();
    expect(token.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 29 * 86_400_000);

    const { tokens } = await api.tokens.list();
    expect(tokens).toHaveLength(1);
    expect(tokens[0]?.machine?.name).toBe("Laptop");
    expect(tokens[0]?.boundProject?.projectKey).toBe("acme-api");
    expect(JSON.stringify(tokens)).not.toContain(created.plaintext);
    expect(JSON.stringify(tokens)).not.toContain(token.tokenHash);

    expect((await api.tokens.revoke({ id: token.id })).message).toBe('Token "Claude Code" revoked.');
    const revoked = db.select().from(machineTokens).where(eq(machineTokens.id, token.id)).get()!;
    expect(revoked.revokedAt).not.toBeNull();
    expect(revoked.secret).toBeNull();
});

test("a blank agent means any agent, and an unusable one is refused", async () => {
    const user = await createUser();
    const machine = createMachine(user);

    const any = await caller(user).tokens.create({ machineId: machine.id, name: "Generic", boundAgentSlug: "" });
    expect(any.boundAgentSlug).toBeNull();

    await expectInvalid(caller(user).tokens.create({ machineId: machine.id, name: "Bad Agent", boundAgentSlug: "!!!" }), "boundAgentSlug");
    expect(db.select().from(machineTokens).all()).toHaveLength(1);
});

test("users cannot lock a token to another user's project", async () => {
    const alice = await createUser();
    const bob = await createUser();
    const aliceMachine = createMachine(alice);
    const bobProject = createProject(createMachine(bob));

    await expectInvalid(
        caller(alice).tokens.create({ machineId: aliceMachine.id, name: "Attempt", boundProjectId: bobProject.id }),
        "boundProjectId",
    );
    expect(db.select().from(machineTokens).all()).toHaveLength(0);
});

test("another user's machines and tokens are not found, and the database refuses mixed owners", async () => {
    const alice = await createUser();
    const bob = await createUser();
    const aliceMachine = createMachine(alice);
    const { token } = createToken(aliceMachine);

    await expectNotFound(caller(bob).tokens.create({ machineId: aliceMachine.id, name: "Hijack" }));
    await expectNotFound(caller(bob).tokens.revoke({ id: token.id }));
    expect((await caller(bob).tokens.list()).tokens).toEqual([]);
    expect(db.select().from(machineTokens).where(eq(machineTokens.id, token.id)).get()?.revokedAt).toBeNull();

    const generated = generateMachineToken();
    expect(() =>
        db
            .insert(machineTokens)
            .values({
                userId: bob.id,
                machineId: aliceMachine.id,
                name: "Cross tenant",
                tokenPrefix: generated.prefix,
                tokenHash: generated.hash,
            })
            .run(),
    ).toThrow(/FOREIGN KEY/);
});

test("owners see their usable tokens in full", async () => {
    const alice = await createUser();
    const bob = await createUser();
    const machine = createMachine(alice);
    const api = caller(alice);

    await expect(caller().tokens.secrets()).rejects.toThrow("Sign in to continue.");

    const kept = await api.tokens.create({ machineId: machine.id, name: "Codex CLI" });
    const revoked = await api.tokens.create({ machineId: machine.id, name: "Claude Code" });
    // A token from before secrets were stored only exists as a hash, so there is nothing to show for it.
    const { token: hashOnly } = createToken(machine, { secret: null });
    await api.tokens.revoke({ id: revoked.id });

    const { secrets } = await api.tokens.secrets();
    expect(Object.keys(secrets)).toEqual([String(kept.id)]);
    expect(secrets[kept.id]).toBe(kept.plaintext);
    expect(secrets[hashOnly.id]).toBeUndefined();

    expect((await caller(bob).tokens.secrets()).secrets).toEqual({});
});

test("reading tokens in full is limited to 60 times a minute", async () => {
    const api = caller(await createUser({ id: unusedUserId() }));
    for (let i = 0; i < 60; i++) await api.tokens.secrets();

    expect((await failure(api.tokens.secrets())).code).toBe("TOO_MANY_REQUESTS");
    // The limit is per user.
    await caller(await createUser()).tokens.secrets();
});

test("rotation keeps agent and project locks, clamps the grace period and rejects repeat rotation", async () => {
    const owner = await createUser();
    const machine = createMachine(owner);
    const project = createProject(machine);
    const api = caller(owner);
    const { id, plaintext, expiresAt } = await api.tokens.create({
        name: "CI",
        machineId: machine.id,
        boundAgentSlug: "Codex",
        boundProjectId: project.id,
        expiresInDays: 1,
    });
    const foreign = caller(await createUser());
    await expectNotFound(foreign.tokens.rotate({ id }));
    await expectNotFound(foreign.tokens.delete({ id }));
    await expectInvalid(api.tokens.rotate({ id, graceHours: -1 }), "graceHours");
    await expectInvalid(api.tokens.rotate({ id, expiresInDays: 0 }), "expiresInDays");
    const replacement = await api.tokens.rotate({ id, graceHours: 48 });
    expect(replacement).toMatchObject({
        machineId: machine.id,
        name: "CI",
        boundAgentSlug: "codex",
        boundProjectKey: project.projectKey,
        expiresAt,
    });
    expect(replacement.plaintext).not.toBe(plaintext);
    expect((await api.tokens.list()).tokens.find((token) => token.id === id)?.expiresAt).toEqual(expiresAt);
    expect((await api.tokens.secrets()).secrets).toEqual({ [replacement.id]: replacement.plaintext });
    expect((await failure(api.tokens.rotate({ id }))).code).toBe("CONFLICT");
    expect((await failure(api.tokens.delete({ id }))).code).toBe("CONFLICT");
    expect((await api.tokens.list()).tokens).toHaveLength(2);
    for (const secret of [plaintext, replacement.plaintext]) {
        expect((await mcp({ authorization: `Bearer ${secret}` }, "tools/list")).status).toBe(200);
    }
    await api.tokens.revoke({ id });
    expect((await mcp({ authorization: `Bearer ${plaintext}` }, "tools/list")).status).toBe(401);
    await api.tokens.delete({ id });
    expect((await api.tokens.list()).tokens).toHaveLength(1);
});

test("immediate token rotation blocks the former token and deleting it keeps its activity", async () => {
    const owner = await createUser();
    const api = caller(owner);
    const machine = createMachine(owner);
    const original = await api.tokens.create({ name: "Laptop", machineId: machine.id, boundAgentSlug: "codex" });
    expect((await mcp({ authorization: `Bearer ${original.plaintext}` }, "tools/list")).status).toBe(200);
    const fresh = await api.tokens.rotate({ id: original.id, expiresInDays: 7 });
    expect(fresh.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 6 * 86_400_000);
    expect((await mcp({ authorization: `Bearer ${original.plaintext}` }, "tools/list")).status).toBe(401);
    expect((await mcp({ authorization: `Bearer ${fresh.plaintext}` }, "tools/list")).status).toBe(200);
    const spare = await api.tokens.create({ name: "Spare", machineId: machine.id });
    expect((await api.tokens.secrets({ id: spare.id })).secrets).toEqual({ [spare.id]: spare.plaintext });
    await api.tokens.delete({ id: original.id });
    expect(db.select().from(activityLogs).where(eq(activityLogs.machineTokenId, original.id)).get()).toBeDefined();
    await api.tokens.revoke({ id: fresh.id });
    expect((await failure(api.tokens.rotate({ id: fresh.id }))).code).toBe("CONFLICT");
    const { token } = createToken(machine, { expiresAt: new Date(1) });
    expect((await failure(api.tokens.rotate({ id: token.id }))).code).toBe("CONFLICT");
    await api.tokens.delete({ id: token.id });
});
