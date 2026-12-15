import { eq } from "drizzle-orm";
import { z } from "zod";
import { auth, copyCookies, hasPassword } from "../auth/session";
import { configuredSsoProviders } from "../auth/sso";
import { db, type User, users } from "../db";
import { consume, rateLimiter } from "../rate-limit";
import { invalid, publicProcedure, router } from "../trpc";

const loginAttempts = rateLimiter(5);

/** The signed-in user as the browser may know them. */
export function publicUser(user: User) {
    return {
        id: user.id,
        name: user.name,
        email: user.email,
        gatewayPaused: user.gatewayPaused,
        agentManagementEnabled: user.agentManagementEnabled,
        hasPassword: hasPassword(user.id),
    };
}

export const authRouter = router({
    /** Who is signed in, and how a visitor can sign in. */
    session: publicProcedure.query(({ ctx }) => ({
        user: ctx.user ? publicUser(ctx.user) : null,
        ssoProviders: configuredSsoProviders(),
    })),

    login: publicProcedure
        .input(z.object({ email: z.email().transform((email) => email.toLowerCase()), password: z.string().min(1) }))
        .mutation(async ({ ctx, input }) => {
            const key = `login:${input.email}|${ctx.clientIp}`;
            if ((await consume(loginAttempts, key)) !== null) invalid("email", "Too many sign-in attempts. Try again in a minute.");

            const response = await auth().api.signInEmail({ body: input, headers: ctx.request.headers, asResponse: true });
            if (response.status === 401 || response.status === 400) invalid("email", "These credentials do not match our records.");
            if (!response.ok) throw new Error("Could not sign in");
            const user = db.select().from(users).where(eq(users.email, input.email)).get();
            if (!user) invalid("email", "These credentials do not match our records.");
            await loginAttempts.delete(key);
            copyCookies(response.headers, ctx.responseHeaders);
            return publicUser(user);
        }),

    logout: publicProcedure.mutation(async ({ ctx }) => {
        const { headers } = await auth().api.signOut({ headers: ctx.request.headers, returnHeaders: true });
        copyCookies(headers, ctx.responseHeaders);
    }),
});
