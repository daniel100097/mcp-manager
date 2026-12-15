import { expect, test } from "bun:test";
import { sessionUser } from "../src/server/auth/session";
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
