import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { sessionUser } from "../src/server/auth/session";
import { resolveOrRegisterSsoUser } from "../src/server/auth/sso";
import { db, users } from "../src/server/db";
import { caller, callerWithHeaders, createUser } from "./helpers";

test("users sign in with their password and out again", async () => {
    const user = await createUser({ email: "daniel@example.com" });

    const { api: visitor, responseHeaders } = callerWithHeaders();
    expect((await visitor.auth.session()).user).toBeNull();
    await expect(visitor.auth.login({ email: "daniel@example.com", password: "wrong" })).rejects.toThrow("do not match");

    const signedIn = await visitor.auth.login({ email: "Daniel@Example.com", password: "password" });
    expect(signedIn.id).toBe(user.id);
    expect(responseHeaders.get("set-cookie")).toContain("mcpm_session=");
    expect(responseHeaders.get("set-cookie")).toContain("HttpOnly");

    const cookie = responseHeaders.getSetCookie()[0]!.split(";")[0]!;
    const request = new Request("http://localhost:8000", { headers: { cookie } });
    expect((await sessionUser(request))?.id).toBe(user.id);
    expect(await sessionUser(new Request(request.url, { headers: { cookie: `${cookie}invalid` } }))).toBeNull();
    const browser = callerWithHeaders(user, cookie);
    await browser.api.auth.logout();
    expect(browser.responseHeaders.getSetCookie().some((c) => c.startsWith("mcpm_session=") && c.includes("Max-Age=0"))).toBe(true);
    expect(await sessionUser(request)).toBeNull();
});

test("login attempts are limited per address, and successful sign-in clears the count", async () => {
    const user = await createUser();
    const visitor = caller();
    const attempt = (password: string) => visitor.auth.login({ email: user.email, password });
    for (let i = 0; i < 4; i++) await expect(attempt("wrong")).rejects.toThrow("do not match");
    expect((await attempt("password")).id).toBe(user.id);
    for (let i = 0; i < 5; i++) await expect(attempt("wrong")).rejects.toThrow("do not match");
    await expect(attempt("password")).rejects.toThrow("Too many sign-in attempts");
    const other = await createUser();
    expect((await visitor.auth.login({ email: other.email, password: "password" })).id).toBe(other.id);
});

test("failed logins are limited independently by email and client IP", async () => {
    const user = await createUser();
    const wrong = (ip: string, email: string) => callerWithHeaders(null, undefined, ip).api.auth.login({ email, password: "invalid" });
    for (let i = 1; i <= 5; i++) await expect(wrong(`192.0.2.${i}`, user.email)).rejects.toThrow("do not match");
    await expect(wrong("192.0.2.6", user.email.toUpperCase())).rejects.toThrow("Too many sign-in attempts");
    for (let i = 0; i < 30; i++) {
        const target = await createUser({ disabledAt: new Date(), passwordHash: null });
        await expect(wrong("203.0.113.33", target.email)).rejects.toThrow("do not match");
    }
    await expect(wrong("203.0.113.33", "new-account@example.com")).rejects.toThrow("Too many sign-in attempts");
});

test("disabling a user stops an existing browser, password sign-in and SSO linking", async () => {
    const user = await createUser();
    const browser = callerWithHeaders();
    const credentials = { email: user.email, password: "password" };
    await browser.api.auth.login(credentials);
    const cookie = browser.responseHeaders.getSetCookie()[0]!.split(";")[0]!;
    db.update(users).set({ disabledAt: new Date() }).where(eq(users.id, user.id)).run();
    await expect(caller().auth.login(credentials)).rejects.toThrow("do not match");
    expect(await sessionUser(new Request("http://localhost:8000", { headers: { cookie } }))).toBeNull();
    expect(resolveOrRegisterSsoUser("github", { id: "existing", email: { address: user.email, verified: true }, name: user.name })).toEqual(
        { refusal: "account_disabled" },
    );
});
