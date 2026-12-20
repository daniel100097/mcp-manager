import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { BRIDGE_NAME, BRIDGE_VERSION, describeError } from "./mcp";
import { inDirectory, parseOptions, USAGE, UsageError } from "./options";
import { Remote } from "./remote";
import { Bridge, mcpServer } from "./server";

/**
 * Runs `mcp-manager-bridge`: a stdio MCP server for agents on a developer machine. It proxies the remote
 * gateway and runs the machine's local MCP servers under the remote's policy and audit log.
 *
 * Standard output carries the MCP conversation, so everything else is written to standard error.
 */
async function runBridge(args: string[]): Promise<number> {
    if (args.includes("-h") || args.includes("--help")) {
        console.log(USAGE);
        return 0;
    }
    if (args.includes("--version")) {
        console.log(`${BRIDGE_NAME} ${BRIDGE_VERSION}`);
        return 0;
    }

    try {
        const options = inDirectory(
            parseOptions(args, (name) => process.env[name]),
            process.cwd(),
        );
        if (options.project) console.error(`mcp-manager-bridge: project \`${options.project}\``);

        const bridge = new Bridge(await Remote.connect(options));
        if (options.check) {
            try {
                return (await bridge.check()) ? 0 : 1;
            } finally {
                await bridge.shutdown();
            }
        }
        await serve(bridge);
        return 0;
    } catch (error) {
        if (error instanceof UsageError) {
            console.error(error.message);
            return 2;
        }
        console.error(`mcp-manager-bridge: ${describeError(error)}`);
        return 1;
    }
}

/** Serves the agent until it closes standard input or the process is asked to stop. */
async function serve(bridge: Bridge): Promise<void> {
    // Start local servers right away so the agent's first `tools/list` finds them running.
    const launches = bridge.start();

    const server = serveStdio(async () => mcpServer(bridge, await launches));
    const finished = new Promise<void>((resolve) => {
        process.stdin.once("end", resolve);
        process.stdin.once("close", resolve);
        for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(signal, () => resolve());
    });

    await finished;
    await bridge.shutdown();
    await server.close().catch(() => {});
}

// Older agent configurations pass "bridge" as the first argument.
const args = process.argv.slice(2);
process.exit(await runBridge(args[0] === "bridge" ? args.slice(1) : args));
