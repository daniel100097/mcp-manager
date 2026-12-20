import { writeFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/server";
import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio";

/**
 * Minimal stdio MCP server for bridge tests: one `echo` tool that answers with $ECHO_GREETING, or, without
 * a greeting, with how it was started. `delay_ms` makes it answer late.
 */
if (process.env.ECHO_PID_FILE) writeFileSync(process.env.ECHO_PID_FILE, String(process.pid));

function echoServer() {
    const catalog = !!process.env.ECHO_CATALOG;
    let name = process.env.ECHO_TOOL_NAME ?? "echo";
    const server = new Server(
        { name: "echo", version: "1.0.0" },
        {
            capabilities: {
                tools: { listChanged: true },
                ...(catalog && { prompts: {}, resources: {} }),
            },
            instructions: process.env.ECHO_INSTRUCTIONS,
        },
    );

    if (catalog) {
        const uri = process.env.ECHO_CATALOG!;
        server.setRequestHandler("prompts/list", async () => ({ prompts: [{ name: "guide" }] }));
        server.setRequestHandler("prompts/get", async ({ params }) => ({
            messages: [{ role: "user", content: { type: "text", text: `Local ${params.name} ${params.arguments?.topic}` } }],
        }));
        server.setRequestHandler("resources/list", async () => ({ resources: [{ name: "Notes", uri }] }));
        server.setRequestHandler("resources/templates/list", async () => ({
            resourceTemplates: [{ name: "Note", uriTemplate: `${uri}/{id}` }],
        }));
        server.setRequestHandler("resources/read", async ({ params }) => ({ contents: [{ uri: params.uri, text: "Local document" }] }));
    }

    server.setRequestHandler("tools/list", async () => ({
        tools: [
            {
                name,
                description: "Echo a greeting",
                inputSchema: { type: "object", properties: { delay_ms: { type: "number" } } },
                annotations: { readOnlyHint: true },
            },
        ],
    }));

    server.setRequestHandler("tools/call", async (request) => {
        const delay = Number(request.params.arguments?.delay_ms ?? 0);
        if (delay > 0) await Bun.sleep(delay);
        if (process.env.ECHO_NEXT_TOOL && name !== process.env.ECHO_NEXT_TOOL) {
            name = process.env.ECHO_NEXT_TOOL;
            await server.sendToolListChanged();
        }

        const inherited = process.env.MCPM_BRIDGE_TEST_INHERITED ?? null;
        const managerEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith("MCP_MANAGER_")));
        const startedAs = JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2), inherited, managerEnv });
        return { content: [{ type: "text", text: process.env.ECHO_GREETING ?? startedAs }] };
    });

    return server;
}

if (process.env.ECHO_MODERN_ONLY) serveStdio(echoServer, { legacy: "reject" });
else await echoServer().connect(new StdioServerTransport());
