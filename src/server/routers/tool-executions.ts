import { TRPCError } from "@trpc/server";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db, mcpTools } from "../db";
import { executeCustomToolAction, executeUpstreamTool, ToolExecutionError } from "../execution";
import { rateLimiter } from "../rate-limit";
import { invalid, notFound, protectedProcedure, router } from "../trpc";
import { MAX_SINGLE_UPLOAD_BYTES, StagedUploadError, storeWebUpload } from "../uploads/service";
import { ownedCustomTool, recordId, throttle } from "./shared";

const executions = rateLimiter(60);
const uploads = rateLimiter(60);
const uploading = new Map<number, number>();

function refuse(message: string): never {
    throw new TRPCError({ code: "BAD_REQUEST", message });
}

const fileTooLarge = () => new TRPCError({ code: "PAYLOAD_TOO_LARGE", message: "File exceeds the 50 MB upload limit." });

/** The arguments as the tester's JSON editor holds them. Nothing typed there means no arguments. */
function parseArguments(raw: string): Record<string, unknown> {
    if (!raw.trim()) return {};

    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (error) {
        refuse(`Invalid JSON arguments: ${error instanceof Error ? error.message : error}`);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) refuse("Tool arguments must be a JSON object");
    return parsed as Record<string, unknown>;
}

export const toolExecutionsRouter = router({
    /** Runs one of the user's MCP tools or custom tools from the web tool tester. */
    run: protectedProcedure
        .input(
            z.object({
                targetKind: z.enum(["mcp_tool", "custom_tool"]),
                targetId: recordId,
                // A string, so that the arguments reach the tool exactly as typed.
                argumentsJson: z.string().default(""),
            }),
        )
        .mutation(async ({ ctx, input }) => {
            await throttle(executions, ctx.user.id);

            try {
                if (input.targetKind === "custom_tool") {
                    const tool = ownedCustomTool(ctx.user.id, input.targetId);
                    return await executeCustomToolAction(ctx.user, tool, parseArguments(input.argumentsJson), ctx.request.signal);
                }

                const tool = db
                    .select()
                    .from(mcpTools)
                    .where(and(eq(mcpTools.id, input.targetId), eq(mcpTools.userId, ctx.user.id)))
                    .get();
                if (!tool) notFound("Tool");
                return await executeUpstreamTool(ctx.user, tool, parseArguments(input.argumentsJson), ctx.request.signal);
            } catch (error) {
                // The tool could not be run at all; a tool that ran and failed comes back with `isError`.
                if (error instanceof ToolExecutionError) refuse(error.message);
                throw error;
            }
        }),

    /** Stores a file picked in the web tool tester, as a multipart form with a `file` field. A tool takes it by its upload id. */
    upload: protectedProcedure
        .use(async ({ ctx, next }) => {
            // tRPC buffers each multipart body before the mutation can check storage quotas.
            if (Number(ctx.request.headers.get("content-length") ?? 0) > MAX_SINGLE_UPLOAD_BYTES + 1024 * 1024) throw fileTooLarge();
            const userId = ctx.user.id;
            await throttle(uploads, userId);
            const mine = uploading.get(userId) ?? 0;
            const total = [...uploading.values()].reduce((sum, count) => sum + count, 0);
            if (mine >= 2 || total >= 4) {
                throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "Too many uploads in progress. Try again shortly." });
            }
            uploading.set(userId, mine + 1);
            try {
                return await next();
            } finally {
                const remaining = uploading.get(userId)! - 1;
                if (remaining > 0) uploading.set(userId, remaining);
                else uploading.delete(userId);
            }
        })
        .input(z.instanceof(FormData))
        .mutation(async ({ ctx, input }) => {
            const file = input.get("file");
            if (!(file instanceof File)) invalid("file", "The file field is required.");

            try {
                const upload = await storeWebUpload(ctx.user.id, file);
                return {
                    uploadId: upload.publicId,
                    filename: upload.filename,
                    mimeType: upload.mimeType,
                    sizeBytes: upload.actualSizeBytes ?? 0,
                };
            } catch (error) {
                if (error instanceof StagedUploadError && error.kind === "file_too_large") throw fileTooLarge();
                if (error instanceof StagedUploadError && error.kind === "quota_exceeded") {
                    throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: error.detail });
                }
                // Other failures name paths on the server; `handleTrpc` logs the cause.
                throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Failed to stage uploaded file.", cause: error });
            }
        }),
});
