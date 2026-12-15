import { expect, test } from "bun:test";
import { eq, ne } from "drizzle-orm";
import { createSession, sessionUser, ssoAccounts } from "../src/server/auth/session";
import { db, userIdentities, users } from "../src/server/db";
import { setEnv } from "../src/server/env";
import { caller, callerWithHeaders, createUser } from "./helpers";
import { expectInvalid, expectNotFound, failure, unusedUserId } from "./helpers.app";
import { testEnv } from "./setup";

function linkIdentity(userId: number, provider: string, subject: string) {
    return db
        .insert(userIdentities)
        .values({ userId, provider, providerSubject: subject, providerEmail: "sso@example.com" })
        .returning()
        .get();
}

const requestWith = (cookie: string) => new Request("http://localhost:8000/trpc", { headers: { cookie: cookie.split(";")[0]! } });

test("the account page shows the profile, linked SSO accounts and the providers that can be linked", async () => {
    setEnv(testEnv({ sso: { google: { clientId: "id", clientSecret: "secret" } } }));
    const user = await createUser({ name: "Ada Lovelace", email: "ada@example.com" });
    linkIdentity(user.id, "google", "google-1");
    linkIdentity((await createUser()).id, "github", "someone-else");

    const page = await caller(user).settings.profile();
    expect(page.profile).toEqual({ name: "Ada Lovelace", email: "ada@example.com", hasPassword: true });
    expect(page.identities.map((identity) => [identity.provider, identity.providerSubject])).toEqual([["google", "google-1"]]);
    expect(page.ssoProviders).toEqual([{ id: "google", label: "Google" }]);
    const credential = db.select().from(userIdentities).where(eq(userIdentities.provider, "credential")).get()!;
    expect(JSON.stringify(page)).not.toContain(credential.password!);
    await expectNotFound(caller(user).settings.unlinkIdentity({ id: credential.id }));
    expect((await caller().auth.login({ email: user.email, password: "password" })).id).toBe(user.id);
});

test("updating the profile changes the name and leaves the email alone", async () => {
    const user = await createUser({ email: "original@example.com" });

    // Fields the form does not have are dropped, so the email cannot be changed this way.
    const sneaky = { name: "  Updated Name ", email: "attempted-change@example.com" };
    await caller(user).settings.updateProfile(sneaky);

    const updated = db.select().from(users).where(eq(users.id, user.id)).get()!;
    expect(updated.name).toBe("Updated Name");
    expect(updated.email).toBe("original@example.com");

    await expectInvalid(caller(user).settings.updateProfile({ name: "   " }), "name");
});

test("changing the password needs the current one and signs every other device out", async () => {
    const user = await createUser({ id: unusedUserId() });
    const otherDevice = await createSession(user.id);
    const { api, responseHeaders } = callerWithHeaders(user, await createSession(user.id));
    const change = { password: "a-much-better-password", passwordConfirmation: "a-much-better-password" };

    await expectInvalid(api.settings.updatePassword(change), "currentPassword");
    await expectInvalid(api.settings.updatePassword({ ...change, currentPassword: "wrong" }), "currentPassword");
    await expectInvalid(api.settings.updatePassword({ ...change, currentPassword: "password", passwordConfirmation: "typo" }), "password");
    await expectInvalid(
        api.settings.updatePassword({ currentPassword: "password", password: "short", passwordConfirmation: "short" }),
        "password",
    );

    expect((await api.settings.updatePassword({ ...change, currentPassword: "password" })).message).toBe("Password updated.");

    expect((await caller().auth.login({ email: user.email, password: "a-much-better-password" })).id).toBe(user.id);
    expect(await sessionUser(requestWith(otherDevice))).toBeNull();
    expect((await sessionUser(requestWith(responseHeaders.get("set-cookie")!)))?.id).toBe(user.id);
});

test("an account that only signs in through SSO sets its first password without a current one", async () => {
    const user = await createUser({ id: unusedUserId(), passwordHash: null });

    await callerWithHeaders(user, await createSession(user.id)).api.settings.updatePassword({
        password: "first-password",
        passwordConfirmation: "first-password",
    });

    expect((await caller().auth.login({ email: user.email, password: "first-password" })).id).toBe(user.id);
});

test("password changes are limited to five a minute", async () => {
    const user = await createUser({ id: unusedUserId() });
    const { api } = callerWithHeaders(user, await createSession(user.id));
    const attempt = () =>
        api.settings.updatePassword({ currentPassword: "wrong", password: "long-enough", passwordConfirmation: "long-enough" });

    for (let i = 0; i < 5; i++) await expectInvalid(attempt(), "currentPassword");
    expect((await failure(attempt())).code).toBe("TOO_MANY_REQUESTS");
});

test("the last sign-in method of an account without a password cannot be unlinked", async () => {
    const user = await createUser({ passwordHash: null });
    const only = linkIdentity(user.id, "google", "google-only-1");

    const refused = await failure(caller(user).settings.unlinkIdentity({ id: only.id }));
    expect(refused.message).toBe("Set a password before unlinking your only SSO sign-in method.");
    expect(db.select().from(userIdentities).where(ne(userIdentities.provider, "credential")).all()).toHaveLength(1);

    // With a second identity, or with a password, there is another way in.
    const second = linkIdentity(user.id, "github", "github-1");
    expect((await caller(user).settings.unlinkIdentity({ id: second.id })).message).toBe("SSO account unlinked.");
    expect(db.select().from(userIdentities).where(ne(userIdentities.provider, "credential")).all()).toHaveLength(1);

    const withPassword = await createUser();
    const linked = linkIdentity(withPassword.id, "google", "google-2");
    await caller(withPassword).settings.unlinkIdentity({ id: linked.id });
    expect(db.select().from(userIdentities).where(ssoAccounts(withPassword.id)).all()).toHaveLength(0);
});

test("users cannot see or unlink another user's SSO accounts", async () => {
    const owner = await createUser();
    const identity = linkIdentity(owner.id, "google", "google-1");
    const other = caller(await createUser());

    await expectNotFound(other.settings.unlinkIdentity({ id: identity.id }));
    expect((await other.settings.profile()).identities).toEqual([]);
    expect(db.select().from(userIdentities).where(ne(userIdentities.provider, "credential")).all()).toHaveLength(1);
});

test("agent management is switched on and off for the account", async () => {
    const user = await createUser();
    const enabled = () => db.select().from(users).where(eq(users.id, user.id)).get()?.agentManagementEnabled;

    expect((await caller(user).settings.setAgentManagement({ enabled: true })).message).toContain("can now manage");
    expect(enabled()).toBe(true);
    await caller(user).settings.setAgentManagement({ enabled: false });
    expect(enabled()).toBe(false);
});

test("the sidebar counts what the user has", async () => {
    const user = await createUser();
    await caller(user).machines.create({ name: "Laptop" });
    await caller(await createUser()).machines.create({ name: "Someone else's" });

    expect(await caller(user).dashboard.counts()).toEqual({ machines: 1, projects: 0, mcpServers: 0, customTools: 0 });
});
