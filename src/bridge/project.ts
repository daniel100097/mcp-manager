import { readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { normalizeProjectKey } from "../server/domain/slugs";

/**
 * Works out which project a bridge serves from the git repository it was started in, so that a
 * repository is one project no matter which of its worktrees an agent works in.
 */

/** The project a directory belongs to: its repository's name and main working tree. */
export interface DetectedProject {
    key: string;
    path: string;
}

/**
 * Finds the repository containing `directory`. A linked worktree resolves to the repository it was
 * added from, not to its own directory.
 */
export function detectProject(directory: string): DetectedProject | null {
    const path = repositoryRoot(directory);
    const key = path && projectKey(basename(path));

    return path && key ? { key, path } : null;
}

function repositoryRoot(directory: string): string | null {
    let candidate = resolve(directory);
    while (true) {
        const dotGit = join(candidate, ".git");
        const stat = statSync(dotGit, { throwIfNoEntry: false });
        if (stat?.isDirectory()) return candidate;
        if (stat?.isFile()) return mainWorkingTree(candidate, dotGit) ?? candidate;

        const parent = dirname(candidate);
        if (parent === candidate) return null;
        candidate = parent;
    }
}

/** Follows a linked worktree's `.git` file back to the repository that owns it. */
function mainWorkingTree(worktree: string, dotGitFile: string): string | null {
    const pointer = readOrNull(dotGitFile)
        ?.split("\n")
        .find((line) => line.startsWith("gitdir:"))
        ?.slice("gitdir:".length)
        .trim();
    if (!pointer) return null;
    // Joined without normalizing, so the file system resolves `..` the way git does across symlinks.
    const gitDir = isAbsolute(pointer) ? pointer : worktree + sep + pointer;

    // Only a linked worktree has a `commondir`. A submodule's `.git` file has none, and a submodule is
    // a repository of its own.
    const pointerToCommonDir = readOrNull(join(gitDir, "commondir"))?.trim();
    if (!pointerToCommonDir) return null;
    const commonDir = canonical(isAbsolute(pointerToCommonDir) ? pointerToCommonDir : gitDir + sep + pointerToCommonDir);

    // A bare repository is its own root, such as `/srv/git/app.git`.
    return basename(commonDir) === ".git" ? dirname(commonDir) : commonDir;
}

function readOrNull(path: string): string | null {
    try {
        return readFileSync(path, "utf8");
    } catch {
        return null;
    }
}

function canonical(path: string): string {
    try {
        return realpathSync(path);
    } catch {
        return resolve(path);
    }
}

/** Turns a directory name into a project key the gateway accepts (`^[a-z0-9._-]{1,128}$`). */
function projectKey(directoryName: string): string | null {
    const name = directoryName.endsWith(".git") ? directoryName.slice(0, -".git".length) : directoryName;
    const key = Array.from(name, (ch) => (/[a-zA-Z0-9._-]/.test(ch) ? ch.toLowerCase() : "-"))
        .slice(0, 128)
        .join("")
        .replace(/^-+|-+$/g, "");

    return normalizeProjectKey(key);
}
