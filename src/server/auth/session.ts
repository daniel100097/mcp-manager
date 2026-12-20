import { createHmac } from "node:crypto";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { betterAuth } from "better-auth/minimal";
import { and, eq, isNull, lt, ne } from "drizzle-orm";
import { z } from "zod";
import { db, oauthFlows, sessions, type User, userIdentities, users, verifications } from "../db";
import { env } from "../env";
import { MAX_REQUEST_BYTES } from "../request";

function configureAuth() {
    const config = env();
    return betterAuth({
        baseURL: config.appUrl,
        secret: createHmac("sha256", config.appKey).update("mcpm-browser-sessions").digest("base64url"),
        database: drizzleAdapter(db, {
            provider: "sqlite",
            schema: { user: users, account: userIdentities, session: sessions, verification: verifications },
        }),
        account: { fields: { providerId: "provider", accountId: "providerSubject" } },
        advanced: { database: { generateId: "serial" }, cookies: { session_token: { name: "mcpm_session" } } },
        session: { expiresIn: 30 * 24 * 3600, disableSessionRefresh: true },
        emailAndPassword: {
            enabled: true,
            disableSignUp: true,
            // Existing Bun accounts can have passphrases longer than Better Auth’s 128-character default.
            maxPasswordLength: MAX_REQUEST_BYTES,
            password: {
                hash: (password) => Bun.password.hash(password),
                verify: ({ hash, password }) => Bun.password.verify(password, hash),
            },
        },
        plugins: [
            {
                id: "mcpm-sso",
                endpoints: {
                    // Only trusted server code can issue a session after the provider and account policy checks.
                    completeSSO: createAuthEndpoint.serverOnly({ method: "POST", body: z.object({ userId: z.string() }) }, async (ctx) => {
                        const adapter = ctx.context.internalAdapter;
                        const user = await adapter.findUserById(ctx.body.userId);
                        if (
                            !user ||
                            !db
                                .select({ id: users.id })
                                .from(users)
                                .where(and(eq(users.id, Number(user.id)), isNull(users.disabledAt)))
                                .get()
                        )
                            throw new Error("Unknown account");
                        const session = await adapter.createSession(user.id);
                        await setSessionCookie(ctx, { session, user });
                        return ctx.json({ success: true });
                    }),
                },
            },
        ],
    });
}

let cached: { database: typeof db; config: ReturnType<typeof env>; instance: ReturnType<typeof configureAuth> } | undefined;
export function auth() {
    if (!cached || cached.database !== db || cached.config !== env()) cached = { database: db, config: env(), instance: configureAuth() };
    return cached.instance;
}

export function ssoAccounts(userId: number) {
    return and(eq(userIdentities.userId, userId), ne(userIdentities.provider, "credential"));
}

export function hasPassword(userId: number) {
    return !!db
        .select({ id: userIdentities.id })
        .from(userIdentities)
        .where(and(eq(userIdentities.userId, userId), eq(userIdentities.provider, "credential")))
        .get();
}

export async function createSession(userId: number): Promise<string> {
    const { headers } = await auth().api.completeSSO({ body: { userId: String(userId) }, returnHeaders: true });
    const cookie = headers.getSetCookie()[0];
    if (!cookie) throw new Error("Could not start a session");
    return cookie;
}

export async function sessionUser(request: Request): Promise<User | null> {
    if (!request.headers.has("cookie")) return null;
    const session = await auth().api.getSession({ headers: request.headers });
    if (!session) return null;
    return (
        db
            .select()
            .from(users)
            .where(and(eq(users.id, Number(session.user.id)), isNull(users.disabledAt)))
            .get() ?? null
    );
}

export function copyCookies(source: Headers, target: Headers) {
    for (const cookie of source.getSetCookie()) target.append("set-cookie", cookie);
}

export function authCookie(name: string, value: string, path: string, maxAge: number): string {
    return new Bun.Cookie(name, value, {
        path,
        httpOnly: true,
        sameSite: "lax",
        maxAge,
        secure: env().appUrl.startsWith("https://"),
    }).toString();
}

export function cookieValue(request: Request, name: string) {
    return new Bun.CookieMap(request.headers.get("cookie") ?? "").get(name);
}

export function pruneExpiredSessions(): void {
    const now = new Date();
    db.delete(sessions).where(lt(sessions.expiresAt, now)).run();
    db.delete(verifications).where(lt(verifications.expiresAt, now)).run();
    db.delete(oauthFlows).where(lt(oauthFlows.expiresAt, now)).run();
}
