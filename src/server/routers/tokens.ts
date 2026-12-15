import { and, desc, eq, isNull } from "drizzle-orm";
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

    const generated = generateMachineToken();
    const token = db
        .insert(machineTokens)
        .values({
            userId: user.id,
            machineId: machine.id,
            name: input.name,
            tokenPrefix: generated.prefix,
            tokenHash: generated.hash,
            secret: encrypt(generated.plaintext),
            boundAgentSlug,
            boundProjectId: input.boundProjectId ?? null,
            expiresAt: input.expiresAt ?? null,
        })
        .returning()
        .get();

    return { token, plaintext: generated.plaintext };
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
                expiresInDays: z.number().int().min(1).max(3650).nullish(),
            }),
        )
        .mutation(({ ctx, input }) => {
            const machine = ownedMachine(ctx.user.id, input.machineId);

            const { token, plaintext } = issueMachineToken(ctx.user, machine, {
                name: input.name,
                boundAgentSlug: input.boundAgentSlug?.trim() ? input.boundAgentSlug : null,
                boundProjectId: input.boundProjectId,
                expiresAt: input.expiresInDays ? new Date(Date.now() + input.expiresInDays * DAY_MS) : null,
            });

            const boundProject = token.boundProjectId
                ? db.select({ projectKey: projects.projectKey }).from(projects).where(eq(projects.id, token.boundProjectId)).get()
                : undefined;

            return {
                id: token.id,
                machineId: machine.id,
                machineName: machine.name,
                name: token.name,
                plaintext,
                boundAgentSlug: token.boundAgentSlug,
                boundProjectKey: boundProject?.projectKey ?? null,
                message: "Machine token created.",
            };
        }),

    /** Revokes a token for good and erases its stored secret. */
    revoke: protectedProcedure.input(z.object({ id: recordId })).mutation(({ ctx, input }) => {
        const token = db
            .select()
            .from(machineTokens)
            .where(and(eq(machineTokens.id, input.id), eq(machineTokens.userId, ctx.user.id)))
            .get();
        if (!token) notFound("Token");

        if (!token.revokedAt) {
            db.update(machineTokens).set({ revokedAt: new Date(), secret: null }).where(eq(machineTokens.id, token.id)).run();
        }

        return { message: `Token "${token.name}" revoked.` };
    }),

    /**
     * The user's usable tokens in full, keyed by token id. Fetched only when the user asks to see a token,
     * so secrets stay out of the page data browsers cache. Tokens issued before secrets were stored have none.
     */
    secrets: protectedProcedure.query(async ({ ctx }) => {
        await throttle(secretReads, ctx.user.id);

        const usable = db
            .select({ id: machineTokens.id, secret: machineTokens.secret })
            .from(machineTokens)
            .where(and(eq(machineTokens.userId, ctx.user.id), isNull(machineTokens.revokedAt)))
            .all();

        const secrets: Record<number, string> = {};
        for (const token of usable) if (token.secret) secrets[token.id] = decrypt(token.secret);
        return { secrets };
    }),
});
