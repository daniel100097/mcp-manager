import { afterEach, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { eq, ne } from "drizzle-orm";
import { createSession, sessionUser, ssoAccounts } from "../src/server/auth/session";
import { configuredSsoProviders, setSsoFetch } from "../src/server/auth/sso";
import { db, oauthFlows, type User, userIdentities, users } from "../src/server/db";
import { type Env, setEnv } from "../src/server/env";
import { handleApiRequest } from "../src/server/http";
import { caller, createUser } from "./helpers";
import { testEnv } from "./setup";

const APP = "http://localhost:8000";
const CLIENT = { clientId: "test-client", clientSecret: "test-secret" };
const OIDC = {
    ...CLIENT,
    displayName: "Corp SSO",
    issuerUrl: "https://IdP.Example.COM/realms/main/",
    authorizeUrl: "https://idp.example.com/auth",
    tokenUrl: "https://idp.example.com/token",
    userinfoUrl: "https://idp.example.com/userinfo",
    jwksUrl: "https://idp.example.com/keys",
};

afterEach(() => setSsoFetch((url, init) => fetch(url, init)));

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const keys = { keys: [{ ...publicKey.export({ format: "jwk" }), kid: "test", alg: "RS256", use: "sig" }] };
let nonce: string | null;
const idToken = (claims: Record<string, unknown>) => () => {
    const now = Math.floor(Date.now() / 1000);
    const encode = (part: unknown) => Buffer.from(JSON.stringify(part)).toString("base64url");
    const payload = `${encode({ alg: "RS256", kid: "test" })}.${encode({ iat: now, exp: now + 60, nonce, aud: CLIENT.clientId, ...claims })}`;
    return `${payload}.${sign("sha256", Buffer.from(payload), privateKey).toString("base64url")}`;
};

const googleClaims = (sub: string, email: string, extra: Record<string, unknown> = {}) => ({
    iss: "https://accounts.google.com",
    aud: CLIENT.clientId,
    sub,
    email,
    email_verified: true,
    name: "Google User",
    ...extra,
});

interface ProviderCall {
    url: string;
    method: string;
    form: URLSearchParams;
    authorization: string | null;
}

/** Answers the providers' HTTP calls from `routes`, by URL, and records them. */
function fakeProviders(routes: Record<string, unknown>): ProviderCall[] {
    const calls: ProviderCall[] = [];
    setSsoFetch(async (url, init) => {
        const headers = new Headers(init?.headers);
        calls.push({
            url,
            method: init?.method ?? "GET",
            form: new URLSearchParams(init?.body?.toString()),
            authorization: headers.get("authorization"),
        });
        if (url === "https://www.googleapis.com/oauth2/v3/certs" || url === OIDC.jwksUrl) return Response.json(keys);
        if (url === "https://login.microsoftonline.com/common/v2.0/.well-known/openid-configuration")
            return Response.json({
                issuer: "https://login.microsoftonline.com/{tenantid}/v2.0",
                authorization_endpoint: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
                token_endpoint: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
                jwks_uri: OIDC.jwksUrl,
            });
        if (!(url in routes)) return new Response("not found", { status: 404 });
        const body = routes[url] as Record<string, unknown>;
        if (body.access_token)
            return Response.json({
                token_type: "Bearer",
                ...body,
                id_token: typeof body.id_token === "function" ? body.id_token() : body.id_token,
            });
        return Response.json(body);
    });
    return calls;
}

const google = (claims: Record<string, unknown>) =>
    fakeProviders({ "https://oauth2.googleapis.com/token": { access_token: "google-access", id_token: idToken(claims) } });

function get(path: string, cookies: string[] = []): Promise<Response> {
    const request = new Request(`${APP}${path}`, { headers: { cookie: cookies.join("; ") } });
    return handleApiRequest(request, { clientIp: "127.0.0.1" }) as Promise<Response>;
}

const cookiePair = (setCookie: string) => setCookie.split(";")[0]!;
const sessionCookie = async (user: User) => cookiePair(await createSession(user.id));

/** Leaves for the provider and returns what the browser holds while it is away. */
async function start(provider: string, options: { link?: boolean; cookies?: string[] } = {}) {
    const response = await get(`/auth/${provider}/redirect${options.link ? "?link=1" : ""}`, options.cookies);
    expect(response.status).toBe(302);
    const authorizeUrl = new URL(response.headers.get("location")!);
    nonce = authorizeUrl.searchParams.get("nonce");
    return {
        authorizeUrl,
        state: authorizeUrl.searchParams.get("state")!,
        cookie: cookiePair(response.headers.getSetCookie()[0]!),
    };
}

/** Comes back from the provider with a code, in the browser that left for it. */
async function signIn(provider: string, options: { link?: boolean; cookies?: string[] } = {}): Promise<Response> {
    const flow = await start(provider, options);
    return get(`/auth/${provider}/callback?code=the-code&state=${flow.state}`, [...(options.cookies ?? []), flow.cookie]);
}

function landing(response: Response) {
    expect(response.status).toBe(302);
    const url = new URL(response.headers.get("location")!, APP);
    return { path: url.pathname, status: url.searchParams.get("status") };
}

async function signedInUser(response: Response): Promise<User | null> {
    const session = response.headers.getSetCookie().find((cookie) => cookie.startsWith("mcpm_session="));
    return session ? sessionUser(new Request(APP, { headers: { cookie: cookiePair(session) } })) : null;
}

const withSso = (sso: Env["sso"], overrides: Partial<Env> = {}) => setEnv(testEnv({ sso, ...overrides }));

test("only providers with a client are offered", () => {
    expect(configuredSsoProviders()).toEqual([]);

    withSso({ google: CLIENT, github: CLIENT, microsoft: { ...CLIENT, tenant: "common" }, oidc: OIDC });
    expect(configuredSsoProviders()).toEqual([
        { id: "google", label: "Google" },
        { id: "github", label: "GitHub" },
        { id: "microsoft", label: "Microsoft" },
        { id: "oidc", label: "Corp SSO" },
    ]);
});

test("a first sign-in with Google creates the account, and the next one finds it again", async () => {
    withSso({ google: CLIENT });
    const calls = google(googleClaims("google-sub-1", "New.Person@Example.com", { name: "New Person" }));

    const flow = await start("google");
    expect(flow.authorizeUrl.origin + flow.authorizeUrl.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    const asked = flow.authorizeUrl.searchParams;
    expect(asked.get("client_id")).toBe("test-client");
    expect(asked.get("redirect_uri")).toBe(`${APP}/auth/google/callback`);
    expect(asked.get("response_type")).toBe("code");
    expect(asked.get("scope")).toBe("openid email profile");
    expect(asked.get("code_challenge_method")).toBe("S256");

    const response = await get(`/auth/google/callback?code=the-code&state=${flow.state}`, [flow.cookie]);
    expect(landing(response)).toEqual({ path: "/", status: null });

    // The code is exchanged with the verifier whose hash went to the provider, which is what PKCE proves.
    expect(calls.map((call) => call.url)).toEqual(["https://oauth2.googleapis.com/token", "https://www.googleapis.com/oauth2/v3/certs"]);
    const exchange = calls[0]!.form;
    expect(calls[0]!.method).toBe("POST");
    expect(exchange.get("grant_type")).toBe("authorization_code");
    expect(exchange.get("code")).toBe("the-code");
    expect(exchange.get("redirect_uri")).toBe(`${APP}/auth/google/callback`);
    expect(exchange.get("client_secret")).toBe("test-secret");
    expect(createHash("sha256").update(exchange.get("code_verifier")!).digest("base64url")).toBe(asked.get("code_challenge")!);

    const user = (await signedInUser(response))!;
    expect(user).toMatchObject({ name: "New Person", email: "new.person@example.com" });
    expect(user.emailVerifiedAt).not.toBeNull();
    expect(db.select().from(userIdentities).where(ne(userIdentities.provider, "credential")).all()).toMatchObject([
        { userId: user.id, provider: "google", providerSubject: "google-sub-1", providerEmail: "new.person@example.com" },
    ]);
    expect(db.select().from(oauthFlows).all()).toEqual([]);

    expect((await signedInUser(await signIn("google")))?.id).toBe(user.id);
    expect(db.select().from(users).all()).toHaveLength(1);
    expect(db.select().from(userIdentities).where(ne(userIdentities.provider, "credential")).all()).toHaveLength(1);
});

test("an identity is found by its subject, whatever its email address is today", async () => {
    withSso({ google: CLIENT });
    const user = await createUser();
    db.insert(userIdentities).values({ userId: user.id, provider: "google", providerSubject: "google-sub-1" }).run();
    google(googleClaims("google-sub-1", "renamed@example.com", { email_verified: false }));

    expect((await signedInUser(await signIn("google")))?.id).toBe(user.id);
});

test("a verified email address signs in to the existing account with that address", async () => {
    withSso({ google: CLIENT });
    const existing = await createUser({ email: "ada@example.com" });
    google(googleClaims("google-sub-ada", "Ada@Example.com"));

    const response = await signIn("google");
    expect((await signedInUser(response))?.id).toBe(existing.id);
    expect(db.select().from(users).all()).toHaveLength(1);
    expect(db.select().from(userIdentities).where(ssoAccounts(existing.id)).all()).toHaveLength(1);
    // Linking leaves the password alone: the account's owner proved the address to us before.
    expect((await caller().auth.login({ email: existing.email, password: "password" })).id).toBe(existing.id);
});

test("SSO refuses to claim an account whose email address was never verified", async () => {
    withSso({ google: CLIENT });
    const unverified = await createUser({ email: "victim@example.com", emailVerifiedAt: null });
    google(googleClaims("victim-google-sub", "victim@example.com", { name: "Real Owner" }));

    const response = await signIn("google");
    expect(landing(response)).toEqual({
        path: "/login",
        status: "An unverified account with that email already exists. Sign in directly and link SSO in Account Settings.",
    });
    expect(await signedInUser(response)).toBeNull();
    expect(db.select().from(userIdentities).where(ssoAccounts(unverified.id)).all()).toEqual([]);
});

test("an email address the provider did not verify signs nobody in", async () => {
    withSso({ google: CLIENT });
    await createUser({ email: "ada@example.com" });
    google(googleClaims("google-sub-ada", "ada@example.com", { email_verified: false }));

    const response = await signIn("google");
    expect(landing(response)).toEqual({ path: "/login", status: "Your SSO provider did not confirm your email address." });
    expect(await signedInUser(response)).toBeNull();
    expect(db.select().from(userIdentities).where(ne(userIdentities.provider, "credential")).all()).toEqual([]);
});

test("creating accounts through SSO can be switched off", async () => {
    withSso({ google: CLIENT }, { allowRegistration: false });
    google(googleClaims("google-blocked", "sso-blocked@example.com"));

    const response = await signIn("google");
    expect(landing(response)).toEqual({ path: "/login", status: "New account registration is currently disabled." });
    expect(await signedInUser(response)).toBeNull();
    expect(db.select().from(users).all()).toEqual([]);
});

test("SSO sign-up respects the allowed email domains, read from GitHub's verified primary address", async () => {
    withSso({ github: CLIENT }, { allowedRegistrationDomains: ["acme.dev"] });
    const github = (email: string) =>
        fakeProviders({
            "https://github.com/login/oauth/access_token": { access_token: "github-access" },
            "https://api.github.com/user": { id: 4242, login: "octo", name: "Octo Cat", email: "public@other.com" },
            "https://api.github.com/user/emails": [
                { email: "secondary@acme.dev", primary: false, verified: true },
                { email, primary: true, verified: true },
            ],
        });

    github("outsider@other.com");
    const refused = await signIn("github");
    expect(landing(refused)).toEqual({ path: "/login", status: "Sign-up is not permitted for your email domain." });
    expect(db.select().from(users).all()).toEqual([]);

    const calls = github("insider@acme.dev");
    const user = (await signedInUser(await signIn("github")))!;
    expect(user).toMatchObject({ name: "Octo Cat", email: "insider@acme.dev" });
    expect(db.select().from(userIdentities).get()).toMatchObject({ provider: "github", providerSubject: "4242" });
    expect(calls.map((call) => call.authorization)).toEqual([null, "Bearer github-access", "Bearer github-access"]);
});

test("OIDC identities are namespaced by their normalized issuer and read from the user info endpoint", async () => {
    withSso({ oidc: OIDC });
    const calls = fakeProviders({
        "https://idp.example.com/token": {
            access_token: "oidc-access",
            id_token: idToken({ iss: OIDC.issuerUrl, sub: "sub-42", email: "ignored@example.com" }),
        },
        "https://idp.example.com/userinfo": { sub: "sub-42", name: "Corp User", email: "corp@example.com", email_verified: true },
    });

    const flow = await start("oidc");
    expect(flow.authorizeUrl.origin + flow.authorizeUrl.pathname).toBe("https://idp.example.com/auth");
    expect(flow.authorizeUrl.searchParams.get("scope")).toBe("openid profile email");

    const response = await get(`/auth/oidc/callback?code=the-code&state=${flow.state}`, [flow.cookie]);
    expect(landing(response).path).toBe("/");
    expect((await signedInUser(response))?.email).toBe("corp@example.com");
    expect(db.select().from(userIdentities).get()).toMatchObject({
        provider: "oidc:https://idp.example.com/realms/main",
        providerSubject: "sub-42",
    });
    expect(calls.at(-1)).toMatchObject({ url: "https://idp.example.com/userinfo", authorization: "Bearer oidc-access" });
});

test("an OIDC provider without configured endpoints is discovered from its issuer", async () => {
    withSso({ oidc: { ...CLIENT, displayName: "SSO", issuerUrl: "https://idp.example.com/realms/main/" } });
    fakeProviders({
        "https://idp.example.com/realms/main/.well-known/openid-configuration": {
            issuer: new URL(OIDC.issuerUrl).href,
            jwks_uri: OIDC.jwksUrl,
            authorization_endpoint: "https://idp.example.com/found/auth",
            token_endpoint: "https://idp.example.com/found/token",
            userinfo_endpoint: "https://idp.example.com/found/userinfo",
        },
        "https://idp.example.com/found/token": {
            access_token: "oidc-access",
            id_token: idToken({ iss: new URL(OIDC.issuerUrl).href, sub: "sub-7" }),
        },
        "https://idp.example.com/found/userinfo": { sub: "sub-7", email: "found@example.com", email_verified: true },
    });

    const flow = await start("oidc");
    expect(flow.authorizeUrl.pathname).toBe("/found/auth");
    const response = await get(`/auth/oidc/callback?code=the-code&state=${flow.state}`, [flow.cookie]);
    // Without a name the address stands in for it.
    expect(await signedInUser(response)).toMatchObject({ email: "found@example.com", name: "found@example.com" });
});

test("Microsoft only vouches for the addresses of personal accounts and of tenants that say so", async () => {
    withSso({ microsoft: { ...CLIENT, tenant: "common" } });
    const tenant = "11111111-2222-3333-4444-555555555555";
    const microsoft = (claims: Record<string, unknown>) =>
        fakeProviders({
            "https://login.microsoftonline.com/common/oauth2/v2.0/token": {
                access_token: "ms-access",
                id_token: idToken({
                    aud: CLIENT.clientId,
                    tid: tenant,
                    sub: "ms-sub",
                    iss: `https://login.microsoftonline.com/${tenant}/v2.0`,
                    oid: "ms-oid-1",
                    name: "Work User",
                    email: "worker@corp.example",
                    ...claims,
                }),
            },
        });

    microsoft({});
    expect(landing(await signIn("microsoft")).status).toBe("Your SSO provider did not confirm your email address.");

    microsoft({ xms_edov: true });
    const response = await signIn("microsoft");
    expect((await signedInUser(response))?.email).toBe("worker@corp.example");
    expect(db.select().from(userIdentities).get()).toMatchObject({ provider: "microsoft", providerSubject: "ms-oid-1" });
});

test("an ID token for another client or from another issuer is not trusted", async () => {
    withSso({ google: CLIENT });

    google(googleClaims("google-sub-1", "ada@example.com", { aud: "someone-elses-client" }));
    expect(landing(await signIn("google"))).toEqual({ path: "/login", status: "Signing in with Google failed. Please try again." });

    google(googleClaims("google-sub-1", "ada@example.com", { iss: "https://accounts.evil.example" }));
    expect(landing(await signIn("google")).path).toBe("/login");

    fakeProviders({ "https://oauth2.googleapis.com/token": { error: "invalid_grant" } });
    expect(landing(await signIn("google")).path).toBe("/login");

    expect(db.select().from(users).all()).toEqual([]);
});

test("SSO rejects bad signatures, expired tokens, incorrect nonces and mismatched UserInfo subjects", async () => {
    withSso({ google: CLIENT });
    const claims = googleClaims("google-sub", "ada@example.com");
    fakeProviders({
        "https://oauth2.googleapis.com/token": { access_token: "access", id_token: () => idToken(claims)().replace(/\.[^.]+$/, ".YmFk") },
    });
    expect(landing(await signIn("google")).path).toBe("/login");
    for (const override of [{ exp: 10 }, { nonce: "wrong" }]) {
        google({ ...claims, ...override });
        expect(landing(await signIn("google")).path).toBe("/login");
    }
    withSso({ oidc: OIDC });
    fakeProviders({
        [OIDC.tokenUrl]: { access_token: "access", id_token: idToken({ iss: OIDC.issuerUrl, sub: "signed" }) },
        [OIDC.userinfoUrl]: { sub: "other", email: "ada@example.com", email_verified: true },
    });
    expect(landing(await signIn("oidc")).path).toBe("/login");
    expect(db.select().from(users).all()).toEqual([]);
});

test("a callback only works once, and only in the browser that started the sign-in", async () => {
    withSso({ google: CLIENT });
    const calls = google(googleClaims("google-sub-1", "ada@example.com"));
    const expired = { path: "/login", status: "The login has expired. Please try again." };

    // Someone else's browser: it has the link, but not the cookie.
    const stolen = await start("google");
    expect(landing(await get(`/auth/google/callback?code=the-code&state=${stolen.state}`))).toEqual(expired);
    // Trying burned the state, also for the browser that started it.
    expect(landing(await get(`/auth/google/callback?code=the-code&state=${stolen.state}`, [stolen.cookie]))).toEqual(expired);

    const flow = await start("google");
    expect(landing(await get(`/auth/google/callback?state=${flow.state}`, [flow.cookie]))).toEqual(expired);
    expect(landing(await get("/auth/google/callback?code=the-code&state=made-up", ["mcpm_sso_google=made-up"]))).toEqual(expired);

    const stale = await start("google");
    db.update(oauthFlows)
        .set({ expiresAt: new Date(Date.now() - 1000) })
        .where(eq(oauthFlows.state, stale.state))
        .run();
    expect(landing(await get(`/auth/google/callback?code=the-code&state=${stale.state}`, [stale.cookie]))).toEqual(expired);

    expect(calls).toEqual([]);
    expect(db.select().from(users).all()).toEqual([]);
});

test("cancelling at the provider leads back to the login page", async () => {
    withSso({ google: CLIENT });
    const flow = await start("google");

    const response = await get(`/auth/google/callback?error=access_denied&state=${flow.state}`, [flow.cookie]);
    expect(landing(response)).toEqual({ path: "/login", status: "Sign-in was cancelled." });
});

test("signed-in users link further SSO accounts from their settings", async () => {
    withSso({ google: CLIENT });
    const user = await createUser({ email: "ada@example.com" });
    const session = await sessionCookie(user);
    google(googleClaims("google-sub-ada", "ada.private@gmail.example"));

    // The sign-in entry is for visitors; linking needs to be asked for.
    expect(landing(await get("/auth/google/redirect", [session]))).toEqual({ path: "/", status: null });
    expect(landing(await get("/auth/google/redirect?link=1"))).toEqual({ path: "/login", status: null });

    const response = await signIn("google", { link: true, cookies: [session] });
    expect(landing(response)).toEqual({ path: "/settings/profile", status: "SSO account linked." });
    expect(db.select().from(userIdentities).where(ne(userIdentities.provider, "credential")).all()).toMatchObject([
        { userId: user.id, provider: "google", providerSubject: "google-sub-ada", providerEmail: "ada.private@gmail.example" },
    ]);
    expect(db.select().from(users).all()).toHaveLength(1);

    // Linking the same account again changes nothing.
    expect(landing(await signIn("google", { link: true, cookies: [session] })).status).toBe("SSO account linked.");
    expect(db.select().from(userIdentities).where(ne(userIdentities.provider, "credential")).all()).toHaveLength(1);

    const someoneElse = await createUser();
    const refused = await signIn("google", { link: true, cookies: [await sessionCookie(someoneElse)] });
    expect(landing(refused).status).toBe("That SSO account is already linked to a different user.");
    expect(db.select().from(userIdentities).where(ne(userIdentities.provider, "credential")).all()).toHaveLength(1);
});

test("a pending sign-in cannot switch an already signed-in browser to another account", async () => {
    withSso({ google: CLIENT });
    const user = await createUser();
    const calls = google(googleClaims("other", "other@example.com"));
    const flow = await start("google");
    const response = await get(`/auth/google/callback?code=the-code&state=${flow.state}`, [await sessionCookie(user), flow.cookie]);
    expect(landing(response)).toEqual({ path: "/settings/profile", status: "The login has expired. Please try again." });
    expect(calls).toEqual([]);
});

test("a link started by one user cannot be finished as another", async () => {
    withSso({ google: CLIENT });
    const alice = await createUser();
    const bob = await createUser();
    google(googleClaims("attacker-google-sub", "attacker@example.com"));

    const flow = await start("google", { link: true, cookies: [await sessionCookie(alice)] });
    const response = await get(`/auth/google/callback?code=the-code&state=${flow.state}`, [await sessionCookie(bob), flow.cookie]);

    expect(landing(response).status).toBe("The login has expired. Please try again.");
    expect(db.select().from(userIdentities).where(ne(userIdentities.provider, "credential")).all()).toEqual([]);
});

test("unknown and unconfigured providers do not exist", async () => {
    withSso({ google: CLIENT });

    expect((await get("/auth/github/redirect")).status).toBe(404);
    expect((await get("/auth/github/callback?code=x&state=y")).status).toBe(404);
    expect((await get("/auth/nonsense/redirect")).status).toBe(404);
    expect((await get("/auth/google/elsewhere")).status).toBe(404);
});
