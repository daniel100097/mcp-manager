import { rmSync } from "node:fs";
import tailwind from "bun-plugin-tailwind";

// Bundle the web assets, API and sandbox process as JavaScript for the Bun runtime in Docker.
rmSync("./dist/server", { recursive: true, force: true });
await Bun.build({
    target: "bun",
    entrypoints: ["./src/server/main.ts", "./src/server/custom-tools/sandbox-worker.ts"],
    outdir: "./dist/server",
    publicPath: "/",
    naming: { entry: "[name].[ext]" },
    minify: true,
    plugins: [tailwind],
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
});
