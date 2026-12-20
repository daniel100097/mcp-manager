import { and, eq, lt } from "drizzle-orm";
import * as oidc from "openid-client";
import { constantTimeEqual, decryptJson, encryptJson } from "../crypto";
import { db, isUniqueViolation, oauthFlows, type User, userIdentities, users } from "../db";
import { env, type OAuthClientEnv } from "../env";
import type { RequestInfo } from "../request";
import { authCookie, cookieValue, createSession, sessionUser } from "./session";

/** An SSO provider a visitor can sign in with. */
export interface SsoProviderOption {
    id: string;
    label: string;
}

/**
 * Signing in to mcp-manager with Google, GitHub, Microsoft or a generic OpenID Connect provider:
 * authorization code with PKCE. A sign-in that has left for the provider is kept in `oauth_flows`
 * and tied to the browser by a cookie, so a callback only works in the browser that started it.
 */

type SsoFetch = (url: string, init?: RequestInit) => Promise<Response>;

let ssoFetch: SsoFetch = (url, init) => fetch(url, init);
const providerFetch: oidc.CustomFetch = (url, init) => ssoFetch(url, init as RequestInit);
let configurations = new WeakMap<OAuthClientEnv, oidc.Configuration>();

/** Replaces the HTTP client that talks to the providers, so tests need no network. */
export function setSsoFetch(next: SsoFetch): void {
    ssoFetch = next;
    configurations = new WeakMap();
}

const FLOW_LIFETIME_MS = 10 * 60 * 1000;
const PROVIDER_TIMEOUT_MS = 15_000;
/** The tenant of personal Microsoft accounts, whose email addresses Microsoft verifies. */
const MICROSOFT_CONSUMERS = "9188040d-6c67-4c5b-b112-36a304b66dad";

/** The provider reported an error, or sent something that cannot be trusted. Its message is logged, never shown. */
class ProviderError extends Error {}

/** Who the provider says signed in. */
export interface SsoProfile {
    /** The user's id at the provider, which never changes. */
    id: string;
    name: string | null;
    email: { address: string; verified: boolean } | null;
}

interface Provider extends SsoProviderOption {
    client: OAuthClientEnv;
    scope: string;
    configure(): Promise<oidc.Configuration>;
}

async function configuration(provider: Provider) {
    const cached = configurations.get(provider.client);
    if (cached) return cached;
    const config = await provider.configure();
    config.timeout = PROVIDER_TIMEOUT_MS / 1000;
    config[oidc.customFetch] = providerFetch;
    if (provider.id !== "github") oidc.enableNonRepudiationChecks(config);
    configurations.set(provider.client, config);
    return config;
}

function fixed(client: OAuthClientEnv, metadata: oidc.ServerMetadata) {
    return new oidc.Configuration(metadata, client.clientId, client.clientSecret);
}

function discover(client: OAuthClientEnv, issuer: string) {
    return oidc.discovery(new URL(issuer), client.clientId, client.clientSecret, undefined, {
        [oidc.customFetch]: providerFetch,
        timeout: PROVIDER_TIMEOUT_MS / 1000,
    });
}

async function generic(config: NonNullable<ReturnType<typeof env>["sso"]["oidc"]>) {
    const issuer = config.issuerUrl.trim();
    const manual = config.authorizeUrl && config.tokenUrl && config.userinfoUrl && config.jwksUrl;
    const metadata: oidc.ServerMetadata = manual ? { issuer } : (await discover(config, issuer)).serverMetadata();
    return fixed(config, {
        ...metadata,
        authorization_endpoint: config.authorizeUrl ?? metadata.authorization_endpoint,
        token_endpoint: config.tokenUrl ?? metadata.token_endpoint,
        userinfo_endpoint: config.userinfoUrl ?? metadata.userinfo_endpoint,
        jwks_uri: config.jwksUrl ?? metadata.jwks_uri,
    });
}

function providers(): Provider[] {
    const { google, github, microsoft, oidc: custom } = env().sso;
    const list: Provider[] = [];
    if (google)
        list.push({
            id: "google",
            label: "Google",
            client: google,
            scope: "openid email profile",
            configure: async () =>
                fixed(google, {
                    issuer: "https://accounts.google.com",
                    authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
                    token_endpoint: "https://oauth2.googleapis.com/token",
                    jwks_uri: "https://www.googleapis.com/oauth2/v3/certs",
                }),
        });
    if (github)
        list.push({
            id: "github",
            label: "GitHub",
            client: github,
            scope: "read:user user:email",
            configure: async () =>
                fixed(github, {
                    issuer: "https://github.com",
                    authorization_endpoint: "https://github.com/login/oauth/authorize",
                    token_endpoint: "https://github.com/login/oauth/access_token",
                }),
        });
    if (microsoft)
        list.push({
            id: "microsoft",
            label: "Microsoft",
            client: microsoft,
            scope: "openid email profile",
            configure: () => discover(microsoft, `https://login.microsoftonline.com/${microsoft.tenant}/v2.0`),
        });
    if (custom)
        list.push({
            id: "oidc",
            label: custom.displayName,
            client: custom,
            scope: "openid profile email",
            configure: () => generic(custom),
        });
    return list;
}

const text = (claims: Record<string, unknown>, name: string) => (typeof claims[name] === "string" ? (claims[name] as string) : null);

function subject(claims: Record<string, unknown>, name: string): string | null {
    const value = claims[name];
    return typeof value === "string" ? value : typeof value === "number" ? String(value) : null;
}

/** The OpenID Connect `email` claim, verified when `email_verified` is `true`. */
function emailClaim(claims: Record<string, unknown>): SsoProfile["email"] {
    const address = text(claims, "email");
    return address ? { address, verified: claims.email_verified === true } : null;
}

async function getJson(label: string, url: string, headers: Record<string, string>): Promise<unknown> {
    const response = await ssoFetch(url, { headers: { accept: "application/json", ...headers }, signal: timeout() });
    if (!response.ok) throw new ProviderError(`${label} answered ${url} with HTTP ${response.status}`);
    return response.json();
}

const timeout = () => AbortSignal.timeout(PROVIDER_TIMEOUT_MS);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function requiredClaim(label: string, claims: Record<string, unknown>, name: string): string {
    const value = text(claims, name);
    if (!value) throw new ProviderError(`${label}'s ID token has no \`${name}\``);
    return value;
}

async function githubProfile(accessToken: string): Promise<SsoProfile> {
    const headers = { authorization: `Bearer ${accessToken}`, accept: "application/vnd.github+json", "user-agent": env().appName };
    const profile = await getJson("GitHub", "https://api.github.com/user", headers);
    const id = isObject(profile) ? subject(profile, "id") : null;
    if (!isObject(profile) || !id) throw new ProviderError("GitHub's profile has no `id`");

    // The profile's own email is whatever the user chose to show; only the email list says what is verified.
    const emails = await getJson("GitHub", "https://api.github.com/user/emails", headers).catch(() => null);
    const primary = Array.isArray(emails) ? emails.find((email) => isObject(email) && email.primary === true) : null;
    const publicEmail = text(profile, "email");
    const email = isObject(primary)
        ? { address: String(primary.email), verified: primary.verified === true }
        : publicEmail
          ? { address: publicEmail, verified: false }
          : null;

    return { id, name: text(profile, "name"), email };
}

async function providerProfile(provider: Provider, flow: PendingFlow, query: URLSearchParams, state: string): Promise<SsoProfile> {
    const config = await configuration(provider);
    const callback = new URL(flow.callbackUrl);
    callback.search = query.toString();
    const tokens = await oidc.authorizationCodeGrant(config, callback, {
        pkceCodeVerifier: flow.verifier,
        expectedState: state,
        expectedNonce: flow.nonce,
        idTokenExpected: provider.id !== "github",
    });
    if (provider.id === "github") return githubProfile(tokens.access_token);

    const claims = tokens.claims();
    if (!claims) throw new ProviderError("Missing ID token");
    if (provider.id === "microsoft") {
        const tenant = requiredClaim("Microsoft", claims, "tid");
        // Work and school tenants only vouch for an address through xms_edov.
        const edov = claims.xms_edov;
        const verified = tenant === MICROSOFT_CONSUMERS || edov === true || edov === "1" || edov === "true";
        const address = text(claims, "email");
        return { id: requiredClaim("Microsoft", claims, "oid"), name: text(claims, "name"), email: address ? { address, verified } : null };
    }
    const profile = provider.id === "oidc" ? await oidc.fetchUserInfo(config, tokens.access_token, claims.sub) : claims;
    return { id: profile.sub, name: text(profile, "name"), email: emailClaim(profile) };
}

export function configuredSsoProviders(): SsoProviderOption[] {
    return providers().map(({ id, label }) => ({ id, label }));
}

/**
 * The name identities of `provider` are stored under. Generic OIDC is namespaced by its issuer, so the
 * `sub` values of two different issuers can never be taken for each other.
 */
export function identityProviderKey(provider: string): string {
    const issuerUrl = provider === "oidc" ? env().sso.oidc?.issuerUrl.trim().replace(/\/+$/, "") : undefined;
    if (!issuerUrl) return provider;

    try {
        // Parsing lowercases the host, which is not case sensitive.
        return `oidc:${new URL(issuerUrl).href.replace(/\/+$/, "")}`;
    } catch {
        return `oidc:${issuerUrl.toLowerCase()}`;
    }
}

export type SsoRefusal = "account_disabled" | "email_unverified" | "account_unverified" | "registration_disabled" | "domain_not_allowed";

const REFUSALS: Record<SsoRefusal, string> = {
    account_disabled: "This account is disabled.",
    email_unverified: "Your SSO provider did not confirm your email address.",
    account_unverified: "An unverified account with that email already exists. Sign in directly and link SSO in Account Settings.",
    registration_disabled: "New account registration is currently disabled.",
    domain_not_allowed: "Sign-up is not permitted for your email domain.",
};

const verifiedEmail = (profile: SsoProfile) => (profile.email?.verified ? profile.email.address.trim().toLowerCase() : null);

function identityOwner(providerKey: string, providerSubject: string): User | undefined {
    return db
        .select({ user: users })
        .from(userIdentities)
        .innerJoin(users, eq(users.id, userIdentities.userId))
        .where(and(eq(userIdentities.provider, providerKey), eq(userIdentities.providerSubject, providerSubject)))
        .get()?.user;
}

function emailDomainAllowed(email: string): boolean {
    const allowed = env().allowedRegistrationDomains;
    return allowed.length === 0 || allowed.includes(email.slice(email.lastIndexOf("@") + 1).toLowerCase());
}

/**
 * The account `profile` signs in to: the one the identity is linked to, the one with the same verified
 * email address, or a new one when registration is open to that address.
 */
export function resolveOrRegisterSsoUser(provider: string, profile: SsoProfile): { user: User } | { refusal: SsoRefusal } {
    const providerKey = identityProviderKey(provider);

    const known = identityOwner(providerKey, profile.id);
    if (known) return known.disabledAt ? { refusal: "account_disabled" } : { user: known };

    const email = verifiedEmail(profile);
    if (!email) return { refusal: "email_unverified" };

    const linkExisting = (user: User): { user: User } | { refusal: SsoRefusal } => {
        // An unverified local account is never linked by email, so an account someone registered with a
        // victim's address ahead of time can neither be handed to the victim nor taken over.
        if (user.disabledAt) return { refusal: "account_disabled" };
        if (!user.emailVerifiedAt) return { refusal: "account_unverified" };

        if (!identityOwner(providerKey, profile.id)) {
            db.insert(userIdentities)
                .values({ userId: user.id, provider: providerKey, providerSubject: profile.id, providerEmail: email })
                .run();
        }
        return { user };
    };

    const existing = db.select().from(users).where(eq(users.email, email)).get();
    if (existing) return linkExisting(existing);

    if (!env().allowRegistration) return { refusal: "registration_disabled" };
    if (!emailDomainAllowed(email)) return { refusal: "domain_not_allowed" };

    try {
        const user = db.transaction((tx) => {
            const created = tx
                .insert(users)
                .values({ name: profile.name?.trim() || email, email, emailVerifiedAt: new Date() })
                .returning()
                .get();
            tx.insert(userIdentities)
                .values({ userId: created.id, provider: providerKey, providerSubject: profile.id, providerEmail: email })
                .run();
            return created;
        });
        return { user };
    } catch (error) {
        if (!isUniqueViolation(error)) throw error;

        // Two callbacks for the same person raced; the other one created the account.
        const raced = identityOwner(providerKey, profile.id);
        if (raced) return raced.disabledAt ? { refusal: "account_disabled" } : { user: raced };
        const sameEmail = db.select().from(users).where(eq(users.email, email)).get();
        if (sameEmail) return linkExisting(sameEmail);
        throw error;
    }
}

/** Links `profile` to the signed-in `user`. Returns why not, when the identity belongs to someone else. */
export function linkSsoIdentity(user: User, provider: string, profile: SsoProfile): string | null {
    const providerKey = identityProviderKey(provider);

    const owner = identityOwner(providerKey, profile.id);
    if (owner) return owner.id === user.id ? null : "That SSO account is already linked to a different user.";

    db.insert(userIdentities)
        .values({ userId: user.id, provider: providerKey, providerSubject: profile.id, providerEmail: verifiedEmail(profile) })
        .run();
    return null;
}

/** What a sign-in that left for the provider needs when the browser comes back. Stored encrypted. */
interface PendingFlow {
    provider: string;
    verifier: string;
    nonce?: string;
    callbackUrl: string;
}

const stateCookieName = (provider: string) => `mcpm_sso_${provider}`;

function stateCookie(provider: string, state: string, maxAgeSeconds: number): string {
    return authCookie(stateCookieName(provider), state, "/auth", maxAgeSeconds);
}

function redirect(location: string, cookies: string[] = []): Response {
    const headers = new Headers({ location, "cache-control": "no-store" });
    for (const cookie of cookies) headers.append("set-cookie", cookie);
    return new Response(null, { status: 302, headers });
}

/** Sends the browser to a page of the web UI that shows `status` to the user. */
const redirectWithStatus = (path: string, status: string, cookies: string[] = []) =>
    redirect(`${path}?status=${encodeURIComponent(status)}`, cookies);

const LOGIN_PAGE = "/login";
const ACCOUNT_PAGE = "/settings/profile";
const notFound = () => new Response("Not Found", { status: 404 });

async function startFlow(request: Request, provider: Provider): Promise<Response> {
    const user = await sessionUser(request);
    const linking = new URL(request.url).searchParams.has("link");
    if (linking && !user) return redirect(LOGIN_PAGE);
    if (!linking && user) return redirect("/");

    const state = oidc.randomState();
    const flow: PendingFlow = {
        provider: provider.id,
        verifier: oidc.randomPKCECodeVerifier(),
        nonce: provider.id === "github" ? undefined : oidc.randomNonce(),
        callbackUrl: `${env().appUrl}/auth/${provider.id}/callback`,
    };

    let authorizeUrl: URL;
    try {
        authorizeUrl = oidc.buildAuthorizationUrl(await configuration(provider), {
            redirect_uri: flow.callbackUrl,
            response_type: "code",
            scope: provider.scope,
            state,
            ...(flow.nonce ? { nonce: flow.nonce } : {}),
            code_challenge: await oidc.calculatePKCECodeChallenge(flow.verifier),
            code_challenge_method: "S256",
        });
    } catch (error) {
        return providerFailed(provider, error, user);
    }

    db.delete(oauthFlows)
        .where(and(eq(oauthFlows.kind, "sso"), lt(oauthFlows.expiresAt, new Date())))
        .run();
    db.insert(oauthFlows)
        .values({
            state,
            kind: "sso",
            userId: linking && user ? user.id : null,
            payload: encryptJson(flow),
            expiresAt: new Date(Date.now() + FLOW_LIFETIME_MS),
        })
        .run();

    return redirect(authorizeUrl.href, [stateCookie(provider.id, state, FLOW_LIFETIME_MS / 1000)]);
}

function providerFailed(provider: Provider, error: unknown, user: User | null, cookies: string[] = []): Response {
    console.error(`SSO sign-in with ${provider.label} failed:`, error instanceof Error ? error.message : error);
    return redirectWithStatus(user ? ACCOUNT_PAGE : LOGIN_PAGE, `Signing in with ${provider.label} failed. Please try again.`, cookies);
}

async function finishFlow(request: Request, provider: Provider): Promise<Response> {
    const query = new URL(request.url).searchParams;
    const user = await sessionUser(request);
    const state = query.get("state") ?? "";
    const cookieState = cookieValue(request, stateCookieName(provider.id)) ?? "";
    const clearState = [stateCookie(provider.id, "", 0)];

    // A state works once, whatever the callback turns out to be.
    const stored = state
        ? db
              .delete(oauthFlows)
              .where(and(eq(oauthFlows.state, state), eq(oauthFlows.kind, "sso")))
              .returning()
              .get()
        : undefined;

    const error = query.get("error");
    if (error === "access_denied") {
        return user
            ? redirectWithStatus(ACCOUNT_PAGE, "SSO linking was cancelled.", clearState)
            : redirectWithStatus(LOGIN_PAGE, "Sign-in was cancelled.", clearState);
    }
    if (error) return providerFailed(provider, `${provider.label} returned \`${error}\` to the callback`, user, clearState);

    const flow = stored && stored.expiresAt > new Date() ? decryptJson<PendingFlow>(stored.payload) : null;
    const code = query.get("code");
    const startedHere = constantTimeEqual(state, cookieState);
    const sameAccount = stored?.userId == null ? user === null : stored.userId === user?.id;
    if (!flow || flow.provider !== provider.id || !startedHere || !sameAccount || !code) {
        return redirectWithStatus(user ? ACCOUNT_PAGE : LOGIN_PAGE, "The login has expired. Please try again.", clearState);
    }

    let profile: SsoProfile;
    try {
        profile = await providerProfile(provider, flow, query, cookieState);
        if (!profile.id) throw new ProviderError(`${provider.label}'s profile has no ID`);
    } catch (failure) {
        return providerFailed(provider, failure, user, clearState);
    }

    if (stored?.userId != null && user) {
        const refusal = linkSsoIdentity(user, provider.id, profile);
        return redirectWithStatus(ACCOUNT_PAGE, refusal ?? "SSO account linked.", clearState);
    }

    const outcome = resolveOrRegisterSsoUser(provider.id, profile);
    if ("refusal" in outcome) return redirectWithStatus(LOGIN_PAGE, REFUSALS[outcome.refusal], clearState);

    return redirect("/", [...clearState, await createSession(outcome.user.id)]);
}

/** Handles `GET /auth/:provider/redirect` and `GET /auth/:provider/callback`. */
export async function handleSso(request: Request, _info: RequestInfo, providerId: string, action: string): Promise<Response> {
    const provider = providers().find((candidate) => candidate.id === providerId);
    if (!provider || request.method !== "GET") return notFound();

    if (action === "redirect") return startFlow(request, provider);
    if (action === "callback") return finishFlow(request, provider);
    return notFound();
}
