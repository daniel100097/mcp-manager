import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inDirectory, parseOptions } from "../src/bridge/options";
import { detectProject } from "../src/bridge/project";

const root = mkdtempSync(join(realpathSync(tmpdir()), "mcpm-bridge-projects-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]): void {
    const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "protocol.file.allow=always"];
    const result = Bun.spawnSync(["git", ...identity, ...args], {
        cwd,
        env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
        stderr: "pipe",
    });
    if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
}

function directory(...segments: string[]): string {
    const path = join(root, ...segments);
    mkdirSync(path, { recursive: true });
    return path;
}

function repository(...segments: string[]): string {
    const path = directory(...segments);
    git(path, "init", "-q");
    git(path, "commit", "-q", "--allow-empty", "-m", "Initial commit");
    return path;
}

const options = (...args: string[]) =>
    parseOptions(["--url", "https://mcp.example.com", "--token", "mcpm_mt_x", "--agent", "codex", ...args], () => undefined);

test("bridge treats every worktree of a repository as the same project", () => {
    const app = repository("real", "My App");
    const worktree = join(root, "real", "worktrees", "feature-x");
    git(app, "worktree", "add", "-q", worktree);
    directory("real", "My App", "src");
    directory("real", "worktrees", "feature-x", "src");

    expect(detectProject(join(app, "src"))).toEqual({ key: "my-app", path: app });
    expect(detectProject(join(worktree, "src"))).toEqual({ key: "my-app", path: app });

    // A submodule is a repository of its own, and a plain directory is no project at all.
    const library = repository("real", "library");
    git(app, "submodule", "add", "-q", library, "vendor/lib");
    expect(detectProject(join(app, "vendor", "lib"))).toEqual({ key: "lib", path: join(app, "vendor", "lib") });
    expect(detectProject(directory("real", "plain"))).toBeNull();

    expect(inDirectory(options(), worktree)).toMatchObject({ project: "my-app", projectPath: app });
    expect(inDirectory(options(), join(root, "real", "plain"))).toMatchObject({ project: null, projectPath: null });
    // A project given explicitly is kept; the path still says where the repository is.
    expect(inDirectory(options("--project", "other"), worktree)).toMatchObject({ project: "other", projectPath: app });
    expect(inDirectory(options("--project", "other"), join(root, "real", "plain"))).toMatchObject({
        project: "other",
        projectPath: join(root, "real", "plain"),
    });
});

test("bridge names a worktree of a bare repository after that repository", () => {
    const source = repository("bare", "source");
    const bare = join(root, "bare", "Acme.API.git");
    git(source, "clone", "-q", "--bare", source, bare);
    const worktree = join(root, "bare", "checkout");
    git(bare, "worktree", "add", "-q", worktree);

    expect(detectProject(worktree)).toEqual({ key: "acme.api", path: bare });
});

test("bridge follows the layout git gives worktrees and submodules", () => {
    // A repository with one linked worktree elsewhere on disk, laid out the way `git worktree add` does.
    const app = directory("layout", "My App");
    const worktree = directory("layout", "worktrees", "feature-x");
    directory("layout", "My App", ".git", "worktrees", "feature-x");
    writeFileSync(join(app, ".git", "worktrees", "feature-x", "commondir"), "../..\n");
    writeFileSync(join(worktree, ".git"), `gitdir: ${join(app, ".git", "worktrees", "feature-x")}\n`);

    expect(detectProject(directory("layout", "worktrees", "feature-x", "src"))).toEqual({ key: "my-app", path: app });

    const submodule = directory("layout", "My App", "vendor", "lib");
    directory("layout", "My App", ".git", "modules", "lib");
    writeFileSync(join(submodule, ".git"), "gitdir: ../../.git/modules/lib\n");
    expect(detectProject(submodule)).toEqual({ key: "lib", path: submodule });

    // A `.git` file that leads nowhere still marks its directory as a repository.
    const broken = directory("layout", "broken");
    writeFileSync(join(broken, ".git"), "gitdir: /nonexistent/gitdir\n");
    expect(detectProject(broken)).toEqual({ key: "broken", path: broken });
});

test("bridge turns directory names into project keys the gateway accepts", () => {
    const keyOf = (name: string) => {
        const path = directory("names", name);
        mkdirSync(join(path, ".git"), { recursive: true });
        return detectProject(path)?.key ?? null;
    };

    expect(keyOf("Acme_API.v2")).toBe("acme_api.v2");
    expect(keyOf("(Über) Projekt!")).toBe("ber--projekt");
    expect(keyOf("tools.git")).toBe("tools");
    expect(keyOf("a".repeat(140))).toBe("a".repeat(128));
    // A name without a single usable character is no project.
    expect(keyOf("+++")).toBeNull();
});
