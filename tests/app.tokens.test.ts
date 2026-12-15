import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { db, machineTokens } from "../src/server/db";
import { generateMachineToken, hashToken } from "../src/server/domain/tokens";
import { caller, createMachine, createProject, createUser } from "./helpers";
import { createToken, expectInvalid, expectNotFound, failure, unusedUserId } from "./helpers.app";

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
