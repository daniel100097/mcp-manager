import { writeFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/server";
import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio";

/**
 * Minimal stdio MCP server for bridge tests: one `echo` tool that answers with $ECHO_GREETING, or, without
 * a greeting, with how it was started. `delay_ms` makes it answer late.
 */
if (process.env.ECHO_PID_FILE) writeFileSync(process.env.ECHO_PID_FILE, String(process.pid));

function echoServer() {
    const server = new Server({ name: "echo", version: "1.0.0" }, { capabilities: { tools: {} } });

    server.setRequestHandler("tools/list", async () => ({
        tools: [
            {
                name: process.env.ECHO_TOOL_NAME ?? "echo",
                description: "Echo a greeting",
                inputSchema: { type: "object", properties: { delay_ms: { type: "number" } } },
                annotations: { readOnlyHint: true },
            },
        ],
    }));

    server.setRequestHandler("tools/call", async (request) => {
        const delay = Number(request.params.arguments?.delay_ms ?? 0);
        if (delay > 0) await Bun.sleep(delay);

        const inherited = process.env.MCPM_BRIDGE_TEST_INHERITED ?? null;
        const startedAs = JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2), inherited });
        return { content: [{ type: "text", text: process.env.ECHO_GREETING ?? startedAs }] };
    });

    return server;
}

if (process.env.ECHO_MODERN_ONLY) serveStdio(echoServer, { legacy: "reject" });
else await echoServer().connect(new StdioServerTransport());
