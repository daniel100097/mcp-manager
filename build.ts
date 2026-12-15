import { build } from "bun";

const RELEASE_TARGETS: Bun.Build.CompileTarget[] = [
    "bun-linux-x64",
    "bun-linux-arm64",
    "bun-darwin-x64",
    "bun-darwin-arm64",
    "bun-windows-x64",
];

async function buildBridge(target: Bun.Build.CompileTarget | undefined, outfile: string): Promise<void> {
    const result = await build({
        entrypoints: ["./src/bridge/main.ts"],
        // The bridge runs inside other people's repositories. Their `.env` and `bunfig.toml` are none of its
        // business: a preload script or `NODE_TLS_REJECT_UNAUTHORIZED` from there must not reach the process that
        // holds the machine token.
        compile: { ...(target && { target }), outfile, autoloadDotenv: false, autoloadBunfig: false },
        minify: true,
        define: { "process.env.NODE_ENV": JSON.stringify("production") },
    });

    for (const log of result.logs) console.log(log);
    if (!result.success) process.exit(1);
    console.log(`Built ${outfile}${target ? ` for ${target}` : ""}`);
}

const [target, outfile] = process.argv.slice(2);

if (target === "--all") {
    for (const target of RELEASE_TARGETS) await buildBridge(target, `dist/mcp-manager-bridge-${target.replace(/^bun-/, "")}`);
} else {
    await buildBridge(target as Bun.Build.CompileTarget | undefined, outfile ?? "dist/mcp-manager-bridge");
}
