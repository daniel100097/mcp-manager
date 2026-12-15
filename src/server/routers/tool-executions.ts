import { TRPCError } from "@trpc/server";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db, mcpTools } from "../db";
import { executeCustomToolAction, executeUpstreamTool, ToolExecutionError } from "../execution";
import { rateLimiter } from "../rate-limit";
import { notFound, protectedProcedure, router } from "../trpc";
import { ownedCustomTool, recordId, throttle } from "./shared";

const executions = rateLimiter(60);

function refuse(message: string): never {
    throw new TRPCError({ code: "BAD_REQUEST", message });
}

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
                    return await executeCustomToolAction(ctx.user, tool, parseArguments(input.argumentsJson));
                }

                const tool = db
                    .select()
                    .from(mcpTools)
                    .where(and(eq(mcpTools.id, input.targetId), eq(mcpTools.userId, ctx.user.id)))
                    .get();
                if (!tool) notFound("Tool");
                return await executeUpstreamTool(ctx.user, tool, parseArguments(input.argumentsJson));
            } catch (error) {
                // The tool could not be run at all; a tool that ran and failed comes back with `isError`.
                if (error instanceof ToolExecutionError) refuse(error.message);
                throw error;
            }
        }),
});
