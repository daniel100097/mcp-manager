import { initTRPC, TRPCError } from "@trpc/server";
import superjson from "superjson";
import { ZodError } from "zod";
import type { User } from "./db";

export interface Context {
    request: Request;
    /** Headers added to the HTTP response, e.g. `Set-Cookie`. */
    responseHeaders: Headers;
    user: User | null;
    clientIp: string;
}

const t = initTRPC.context<Context>().create({
    transformer: superjson,
    // Keeps stack traces, which name server files, out of responses. Failures are logged on the server.
    isDev: false,
    errorFormatter({ shape, error }) {
        return {
            ...shape,
            data: {
                ...shape.data,
                /** Messages per input field, for forms to show next to the field. */
                fieldErrors: fieldErrors(error),
            },
        };
    },
});

function fieldErrors(error: TRPCError): Record<string, string> {
    if (error.cause instanceof FieldError) return { [error.cause.field]: error.cause.message };
    if (!(error.cause instanceof ZodError)) return {};

    const errors: Record<string, string> = {};
    for (const issue of error.cause.issues) {
        const field = issue.path.join(".");
        errors[field] ??= issue.message;
    }
    return errors;
}

/** A user mistake tied to one input field. Reaches the client as `data.fieldErrors[field]`. */
export class FieldError extends Error {
    constructor(
        public readonly field: string,
        message: string,
    ) {
        super(message);
    }
}

/** Refuses the request because `field` is wrong, with a message the form shows beside it. */
export function invalid(field: string, message: string): never {
    throw new TRPCError({ code: "BAD_REQUEST", message, cause: new FieldError(field, message) });
}

/** Answers as if it did not exist: for records missing or owned by another user. */
export function notFound(what = "Record"): never {
    throw new TRPCError({ code: "NOT_FOUND", message: `${what} not found.` });
}

export const router = t.router;
export const publicProcedure = t.procedure;
export const protectedProcedure = t.procedure.use(({ ctx, next }) => {
    if (!ctx.user) throw new TRPCError({ code: "UNAUTHORIZED", message: "Sign in to continue." });
    return next({ ctx: { ...ctx, user: ctx.user } });
});
