import { TRPCError } from "@trpc/server";
import { and, desc, eq, gt, isNull, or } from "drizzle-orm";
import { z } from "zod";
import { decrypt, encrypt } from "../crypto";
import { db, type Machine, type MachineToken, machineTokens, projects, type User } from "../db";
import { normalizeAgentSlug } from "../domain/slugs";
import { generateMachineToken } from "../domain/tokens";
import { rateLimiter } from "../rate-limit";
import { invalid, notFound, protectedProcedure, router } from "../trpc";
import { machinesByName, mcpEndpointUrl, ownedMachine, projectsByName, publicToken, recordId, requiredText, throttle } from "./shared";

const secretReads = rateLimiter(60);
const DAY_MS = 86_400_000;
const expiresInDays = z.number().int().min(1).max(3650).nullish();
const ownsToken = (userId: number, id: number) => and(eq(machineTokens.userId, userId), eq(machineTokens.id, id));

function ownedToken(userId: number, id: number) {
    return db.select().from(machineTokens).where(ownsToken(userId, id)).get() ?? notFound("Token");
}

export interface IssueTokenInput {
    name: string;
    /** Pins the token to one agent, such as `Claude Code`. */
    boundAgentSlug?: string | null;
    /** Locks the token to one project, which must be on the token's machine. */
    boundProjectId?: number | null;
    expiresAt?: Date | null;
}

/** Issues a token for `machine`. The plaintext is returned once and kept encrypted for its owner to show again. */
export function issueMachineToken(user: User, machine: Machine, input: IssueTokenInput): { token: MachineToken; plaintext: string } {
    if (machine.userId !== user.id) notFound("Machine");
    if (input.boundProjectId != null) {
        const onMachine = db
            .select({ id: projects.id })
            .from(projects)
            .where(and(eq(projects.id, input.boundProjectId), eq(projects.userId, user.id), eq(projects.machineId, machine.id)))
            .get();
        if (!onMachine) invalid("boundProjectId", "The selected project was not found on this machine.");
    }

    let boundAgentSlug: string | null = null;
    if (input.boundAgentSlug != null) {
        boundAgentSlug = normalizeAgentSlug(input.boundAgentSlug);
        if (!boundAgentSlug) invalid("boundAgentSlug", "Enter a valid agent identifier.");
    }

    return storeToken(machine, { ...input, boundAgentSlug });
}

function storeToken(machine: Machine, input: IssueTokenInput) {
    const generated = generateMachineToken();
    const token = db
        .insert(machineTokens)
        .values({
            userId: machine.userId,
            machineId: machine.id,
            name: input.name,
            tokenPrefix: generated.prefix,
            tokenHash: generated.hash,
            secret: encrypt(generated.plaintext),
            boundAgentSlug: input.boundAgentSlug,
            boundProjectId: input.boundProjectId ?? null,
            expiresAt: input.expiresAt ?? null,
        })
        .returning()
        .get();

    return { token, plaintext: generated.plaintext };
}

function issued(machine: Machine, { token, plaintext }: ReturnType<typeof issueMachineToken>, message: string) {
    const project = token.boundProjectId
        ? db
              .select({ key: projects.projectKey })
              .from(projects)
              .where(and(eq(projects.userId, machine.userId), eq(projects.id, token.boundProjectId)))
              .get()
        : undefined;
    return {
        id: token.id,
        machineId: machine.id,
        machineName: machine.name,
        name: token.name,
        plaintext,
        boundAgentSlug: token.boundAgentSlug,
        boundProjectKey: project?.key ?? null,
        expiresAt: token.expiresAt,
        message,
    };
}

export const tokensRouter = router({
    /** Every token of the user, newest first, with the machine it belongs to and the project it is locked to. */
    list: protectedProcedure.query(({ ctx }) => {
        const userId = ctx.user.id;
        const userMachines = machinesByName(userId);
        const userProjects = projectsByName(userId);

        const tokens = db
            .select()
            .from(machineTokens)
            .where(eq(machineTokens.userId, userId))
            .orderBy(desc(machineTokens.createdAt), desc(machineTokens.id))
            .all()
            .map((token) => ({
                ...publicToken(token),
                machine: userMachines.find((machine) => machine.id === token.machineId) ?? null,
                boundProject: userProjects.find((project) => project.id === token.boundProjectId) ?? null,
            }));

        return { tokens, machines: userMachines, projects: userProjects, mcpUrl: mcpEndpointUrl() };
    }),

    /** Issues a token. `plaintext` is the only time this call returns it. */
    create: protectedProcedure
        .input(
            z.object({
                machineId: recordId,
                name: requiredText(120),
                // A blank value means the token works for any agent.
                boundAgentSlug: z.string().max(64).nullish(),
                boundProjectId: recordId.nullish(),
                expiresInDays,
            }),
        )
        .mutation(({ ctx, input }) => {
            const machine = ownedMachine(ctx.user.id, input.machineId);

            const created = issueMachineToken(ctx.user, machine, {
                name: input.name,
                boundAgentSlug: input.boundAgentSlug?.trim() ? input.boundAgentSlug : null,
                boundProjectId: input.boundProjectId,
                expiresAt: input.expiresInDays ? new Date(Date.now() + input.expiresInDays * DAY_MS) : null,
            });

            return issued(machine, created, "Machine token created.");
        }),

    rotate: protectedProcedure
        .input(z.object({ id: recordId, graceHours: z.number().int().min(0).max(168).default(0), expiresInDays }))
        .mutation(({ ctx, input }) =>
            db.transaction(
                (tx) => {
                    const old = ownedToken(ctx.user.id, input.id);
                    const now = new Date();
                    if (old.rotatedAt || old.revokedAt || (old.expiresAt && old.expiresAt <= now)) {
                        throw new TRPCError({
                            code: "CONFLICT",
                            message: "Only an active token that has not already been rotated can be rotated.",
                        });
                    }
                    const machine = ownedMachine(ctx.user.id, old.machineId);
                    const end = new Date(now.getTime() + input.graceHours * 3_600_000);
                    const expiresAt = old.expiresAt && old.expiresAt < end ? old.expiresAt : end;
                    tx.update(machineTokens).set({ rotatedAt: now, expiresAt, secret: null }).where(ownsToken(ctx.user.id, old.id)).run();
                    // Copy stored bindings verbatim, including slugs imported from older releases.
                    const lifetime = input.expiresInDays;
                    const replacement = storeToken(machine, {
                        name: old.name,
                        boundAgentSlug: old.boundAgentSlug,
                        boundProjectId: old.boundProjectId,
                        expiresAt: lifetime === undefined ? old.expiresAt : lifetime ? new Date(now.getTime() + lifetime * DAY_MS) : null,
                    });
                    return issued(machine, replacement, "Token rotated. Update the agents using it.");
                },
                { behavior: "immediate" },
            ),
        ),

    delete: protectedProcedure.input(z.object({ id: recordId })).mutation(({ ctx, input }) => {
        const token = ownedToken(ctx.user.id, input.id);
        if (!token.revokedAt && (!token.expiresAt || token.expiresAt > new Date())) {
            throw new TRPCError({ code: "CONFLICT", message: "Revoke this token before deleting it." });
        }
        db.delete(machineTokens).where(ownsToken(ctx.user.id, token.id)).run();
        return { message: "Token deleted." };
    }),

    /** Revokes a token for good and erases its stored secret. */
    revoke: protectedProcedure.input(z.object({ id: recordId })).mutation(({ ctx, input }) => {
        const token = ownedToken(ctx.user.id, input.id);
        if (!token.revokedAt) {
            db.update(machineTokens).set({ revokedAt: new Date(), secret: null }).where(ownsToken(ctx.user.id, token.id)).run();
        }

        return { message: `Token "${token.name}" revoked.` };
    }),

    /**
     * The user's usable tokens in full, keyed by token id. Fetched only when the user asks to see a token,
     * so secrets stay out of the page data browsers cache. Tokens issued before secrets were stored have none.
     */
    secrets: protectedProcedure.input(z.object({ id: recordId }).optional()).query(async ({ ctx, input }) => {
        await throttle(secretReads, ctx.user.id);

        const usable = db
            .select({ id: machineTokens.id, secret: machineTokens.secret })
            .from(machineTokens)
            .where(
                and(
                    eq(machineTokens.userId, ctx.user.id),
                    input ? eq(machineTokens.id, input.id) : undefined,
                    isNull(machineTokens.revokedAt),
                    or(isNull(machineTokens.expiresAt), gt(machineTokens.expiresAt, new Date())),
                ),
            )
            .all();

        const secrets: Record<number, string> = {};
        for (const token of usable) if (token.secret) secrets[token.id] = decrypt(token.secret);
        return { secrets };
    }),
});
