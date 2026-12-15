import { TRPCError } from "@trpc/server";
import { and, asc, count, eq } from "drizzle-orm";
import { z } from "zod";
import { auth, copyCookies, createSession, hasPassword, ssoAccounts } from "../auth/session";
import { configuredSsoProviders } from "../auth/sso";
import { db, sessions, userIdentities, users } from "../db";
import { rateLimiter } from "../rate-limit";
import { invalid, notFound, protectedProcedure, router } from "../trpc";
import { recordId, requiredText, throttle } from "./shared";

const passwordChanges = rateLimiter(5);

export const settingsRouter = router({
    /** The account page: profile, linked SSO accounts, and the providers that can still be linked. */
    profile: protectedProcedure.query(({ ctx }) => ({
        profile: { name: ctx.user.name, email: ctx.user.email, hasPassword: hasPassword(ctx.user.id) },
        identities: db
            .select({
                id: userIdentities.id,
                provider: userIdentities.provider,
                providerSubject: userIdentities.providerSubject,
                providerEmail: userIdentities.providerEmail,
                createdAt: userIdentities.createdAt,
            })
            .from(userIdentities)
            .where(ssoAccounts(ctx.user.id))
            .orderBy(asc(userIdentities.createdAt), asc(userIdentities.id))
            .all(),
        ssoProviders: configuredSsoProviders(),
    })),

    /** Renames the user. The email address is how the account is found, so it never changes. */
    updateProfile: protectedProcedure.input(z.object({ name: requiredText(255) })).mutation(({ ctx, input }) => {
        db.update(users).set({ name: input.name }).where(eq(users.id, ctx.user.id)).run();
        return { message: "Profile updated." };
    }),

    updatePassword: protectedProcedure
        .input(
            z.object({
                currentPassword: z.string().nullish(),
                password: z.string().min(8, "The password must be at least 8 characters."),
                passwordConfirmation: z.string(),
            }),
        )
        .mutation(async ({ ctx, input }) => {
            await throttle(passwordChanges, ctx.user.id);

            if (input.password !== input.passwordConfirmation) invalid("password", "The password confirmation does not match.");
            const headers = ctx.request.headers;
            if (hasPassword(ctx.user.id)) {
                if (!input.currentPassword) invalid("currentPassword", "Please enter your current password.");
                const response = await auth().api.changePassword({
                    headers,
                    body: { currentPassword: input.currentPassword, newPassword: input.password, revokeOtherSessions: true },
                    asResponse: true,
                });
                if (response.status === 400) invalid("currentPassword", "Your current password is incorrect.");
                if (!response.ok) throw new TRPCError({ code: "UNAUTHORIZED", message: "Please sign in again." });
                copyCookies(response.headers, ctx.responseHeaders);
            } else {
                await auth().api.setPassword({ headers, body: { newPassword: input.password } });
                db.delete(sessions).where(eq(sessions.userId, ctx.user.id)).run();
                ctx.responseHeaders.append("set-cookie", await createSession(ctx.user.id));
            }

            return { message: "Password updated." };
        }),

    unlinkIdentity: protectedProcedure.input(z.object({ id: recordId })).mutation(({ ctx, input }) => {
        const owned = and(eq(userIdentities.id, input.id), ssoAccounts(ctx.user.id));
        if (!db.select({ id: userIdentities.id }).from(userIdentities).where(owned).get()) notFound("SSO account");

        const unlinked = db.transaction((tx) => {
            const linked = tx.select({ total: count() }).from(userIdentities).where(ssoAccounts(ctx.user.id)).get();
            if (!hasPassword(ctx.user.id) && (linked?.total ?? 0) <= 1) return false;

            tx.delete(userIdentities).where(owned).run();
            return true;
        });
        if (!unlinked) {
            throw new TRPCError({ code: "BAD_REQUEST", message: "Set a password before unlinking your only SSO sign-in method." });
        }

        return { message: "SSO account unlinked." };
    }),

    /** Whether agents get the built-in tools that change this account's setup. */
    setAgentManagement: protectedProcedure.input(z.object({ enabled: z.boolean() })).mutation(({ ctx, input }) => {
        db.update(users).set({ agentManagementEnabled: input.enabled }).where(eq(users.id, ctx.user.id)).run();
        return {
            message: input.enabled ? "Agents can now manage mcp-manager through the gateway." : "Agents can no longer manage mcp-manager.",
        };
    }),

    /** Pausing blocks every tool call of the account until it is resumed. */
    setGatewayPaused: protectedProcedure.input(z.object({ paused: z.boolean() })).mutation(({ ctx, input }) => {
        db.update(users).set({ gatewayPaused: input.paused }).where(eq(users.id, ctx.user.id)).run();
        return { message: input.paused ? "Gateway paused. All MCP tool calls are now blocked." : "Gateway resumed." };
    }),
});
