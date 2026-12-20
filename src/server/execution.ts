import { and, eq } from "drizzle-orm";
import { failureKind, recordActivity } from "./audit";
import { checkSchema, executeCustomTool, JsToolError } from "./custom-tools/runtime";
import { type CustomTool, db, type ErrorKind, type McpTool, mcpServers, type User } from "./db";
import { connectionServer, denialMessage, isLocalServer, toolInputSchema } from "./domain/policy";
import { callWithSummary, UpstreamMcpError } from "./upstream/client";

export interface ToolExecutionOutput {
    toolName: string;
    serverSlug: string | null;
    isError: boolean;
    durationMs: number;
    content: unknown;
    structuredContent: unknown;
    consoleOutput: string | null;
}

/** Why a tool could not be run at all. `message` is shown to the user. */
export class ToolExecutionError extends Error {}

type Target = { mcpServerId: number; serverSlug: string } | { customToolId: number };

/** Records one run from the tool tester. A log that cannot be written must not fail the run itself. */
function logRun(
    user: User,
    toolName: string,
    target: Target,
    run: { ok: boolean; errorKind?: ErrorKind; args: unknown; response: unknown; consoleOutput?: string | null; durationMs: number },
): void {
    try {
        recordActivity({
            userId: user.id,
            source: "web_playground",
            agentSlug: "web-playground",
            mcpMethod: "tools/call",
            ...("customToolId" in target
                ? { targetKind: "custom_tool", serverSlug: "custom", customToolId: target.customToolId }
                : { targetKind: "mcp_server", serverSlug: target.serverSlug, mcpServerId: target.mcpServerId }),
            toolName,
            status: run.ok ? "ok" : "error",
            errorKind: run.errorKind,
            requestSummary: run.args,
            responseSummary: run.response,
            consoleOutput: run.consoleOutput ?? null,
            durationMs: run.durationMs,
        });
    } catch (error) {
        console.error("Failed to record tool tester activity:", error);
    }
}

/** @throws ToolExecutionError */
export async function executeUpstreamTool(
    user: User,
    tool: McpTool,
    args: Record<string, unknown>,
    signal?: AbortSignal,
): Promise<ToolExecutionOutput> {
    if (tool.userId !== user.id) throw new ToolExecutionError("Tool not found");
    if (tool.isRemovedUpstream) throw new ToolExecutionError("Tool is no longer available on the upstream MCP server");

    try {
        await checkSchema(user.id, toolInputSchema(tool.rawDefinition), args, signal);
    } catch (error) {
        if (!(error instanceof JsToolError)) throw error;
        throw new ToolExecutionError(error.kind === "timeout" ? "Argument validation timed out" : error.message);
    }

    const server = db
        .select()
        .from(mcpServers)
        .where(and(eq(mcpServers.id, tool.mcpServerId), eq(mcpServers.userId, user.id)))
        .get();
    if (!server) throw new ToolExecutionError("MCP server not found");
    if (!server.isEnabled) throw new ToolExecutionError("MCP server is currently disabled");
    if (isLocalServer(server)) {
        throw new ToolExecutionError("This tool runs on your machine through `mcp-manager-bridge` and cannot be run from the web UI");
    }

    // A linked server is called through the server its owner shares, with the owner's credentials.
    const connection = connectionServer(server, tool.upstreamName);
    if (!connection) throw new ToolExecutionError(denialMessage({ reason: "no_longer_shared", slug: server.slug }));

    const target = { mcpServerId: server.id, serverSlug: server.slug };
    const started = Date.now();
    try {
        const { result, summary } = await callWithSummary(connection, user.id, tool.upstreamName, args, signal);
        const durationMs = Date.now() - started;
        const isError = result.isError === true;

        logRun(user, tool.exposedName, target, { ok: !isError, args, response: summary, durationMs });
        return {
            toolName: tool.exposedName,
            serverSlug: server.slug,
            isError,
            durationMs,
            content: result.content,
            structuredContent: result.structuredContent ?? null,
            consoleOutput: null,
        };
    } catch (error) {
        if (!(error instanceof UpstreamMcpError)) throw error;
        logRun(user, tool.exposedName, target, {
            ok: false,
            errorKind: failureKind(error),
            args,
            response: { error: error.message },
            durationMs: Date.now() - started,
        });
        throw new ToolExecutionError(error.message);
    }
}

/** @throws ToolExecutionError */
export async function executeCustomToolAction(
    user: User,
    tool: CustomTool,
    args: Record<string, unknown>,
    signal?: AbortSignal,
): Promise<ToolExecutionOutput> {
    if (tool.userId !== user.id) throw new ToolExecutionError("Tool not found");
    if (!tool.isEnabled) throw new ToolExecutionError("Custom tool is currently disabled");

    const target = { customToolId: tool.id };
    const started = Date.now();
    try {
        const run = await executeCustomTool(tool, args, signal);
        const durationMs = Date.now() - started;
        const text = run.text;

        logRun(user, tool.exposedName, target, {
            ok: true,
            args,
            response: { is_error: false, bytes: Buffer.byteLength(text) },
            consoleOutput: run.consoleOutput,
            durationMs,
        });
        return {
            toolName: tool.exposedName,
            serverSlug: "custom",
            isError: false,
            durationMs,
            content: [{ type: "text", text }],
            structuredContent: run.value,
            consoleOutput: run.consoleOutput,
        };
    } catch (error) {
        if (!(error instanceof JsToolError)) throw error;
        logRun(user, tool.exposedName, target, {
            ok: false,
            errorKind: failureKind(error),
            args,
            response: { error: error.message },
            durationMs: Date.now() - started,
        });
        throw new ToolExecutionError(error.message);
    }
}
