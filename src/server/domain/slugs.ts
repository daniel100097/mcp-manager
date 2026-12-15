/** Normalizers for the identifiers users and agents type. Each returns the stored form or says what is wrong. */

export type Normalized = { ok: true; value: string } | { ok: false; message: string };

const ok = (value: string): Normalized => ({ ok: true, value });
const fail = (message: string): Normalized => ({ ok: false, message });

/** Lowercases ASCII letters and digits and joins every other run of characters with `separator`. */
function collapse(raw: string, separator: string, keep: (ch: string) => boolean = () => true): string {
    let out = "";
    let pendingSeparator = false;
    for (const ch of raw.trim()) {
        if (/[a-zA-Z0-9]/.test(ch)) {
            if (pendingSeparator && out) out += separator;
            pendingSeparator = false;
            out += ch.toLowerCase();
        } else if (keep(ch)) {
            pendingSeparator = true;
        }
    }
    return out;
}

export const RESERVED_SLUGS = ["custom", "mcp_manager"];

export function slugifyMachine(name: string): string {
    return collapse(name, "-").slice(0, 100) || "machine";
}

export function slugifyCredential(name: string): string {
    return collapse(name, "-").slice(0, 100) || "credential";
}

/** Agent names such as `Claude Code` become `claude-code`. Null when nothing usable is left. */
export function normalizeAgentSlug(raw: string): string | null {
    return collapse(raw, "-", (ch) => ch === "-" || ch === "_" || ch === " ").slice(0, 64) || null;
}

/** Project keys: 1-128 of `a-z 0-9 . _ -`, lowercased. Null when invalid. */
export function normalizeProjectKey(raw: string): string | null {
    const key = raw.trim().toLowerCase();
    return /^[a-z0-9._-]{1,128}$/.test(key) ? key : null;
}

/** MCP server slugs and tool prefixes: `^[a-z][a-z0-9_]{0,23}$`, no `__`, not reserved. */
export function normalizeServerSlug(raw: string): Normalized {
    const slug = collapse(raw, "_", (ch) => ch === "_" || ch === "-" || ch === " ");
    if (!slug) {
        return fail("Slug must start with a letter and contain only lowercase letters, numbers, and underscores.");
    }
    if (slug.length > 24) return fail("Slug may not be longer than 24 characters.");
    if (!/^[a-z]/.test(slug)) return fail("Slug must start with a lowercase letter.");
    if (RESERVED_SLUGS.includes(slug)) return fail(`Slug \`${slug}\` is reserved.`);
    return ok(slug);
}

/** Custom tool slugs: `^[a-z][a-z0-9_]{0,31}$`, no `__`. */
export function normalizeCustomToolSlug(raw: string): Normalized {
    const slug = collapse(raw, "_", (ch) => ch === "_" || ch === "-" || ch === " ");
    if (!slug) {
        return fail("Slug must start with a letter and contain only lowercase letters, numbers, and underscores.");
    }
    if (slug.length > 32) return fail("Slug may not be longer than 32 characters.");
    if (!/^[a-z]/.test(slug)) return fail("Slug must start with a lowercase letter.");
    return ok(slug);
}

/** Aliases a custom tool reads its credentials by: 1-64 letters, numbers, `_` or `-`. */
export function normalizeCredentialAlias(raw: string): Normalized {
    const alias = raw.trim();
    if (!alias || alias.length > 64) return fail("Credential alias must be between 1 and 64 characters.");
    if (!/^[A-Za-z0-9_-]+$/.test(alias)) {
        return fail(`Invalid alias \`${alias}\`: use letters, numbers, underscores, or hyphens.`);
    }
    return ok(alias);
}

/** One allowlist entry: an exact lowercase hostname with optional `:port`. No scheme, path, wildcard or IP. */
export function normalizeAllowedHost(raw: string): Normalized {
    const entry = raw.trim().toLowerCase();
    if (!entry) return fail("Host entry cannot be empty.");
    if (/[*/?]|:\/\//.test(entry)) {
        return fail(`Invalid host \`${raw}\`: use an exact hostname with optional \`:port\` (no scheme, path, or wildcards).`);
    }

    let url: URL;
    try {
        url = new URL(`https://${entry}`);
    } catch {
        return fail(`Invalid host \`${raw}\`: must be a valid hostname (optionally with \`:port\`).`);
    }
    if (url.username || url.password || url.pathname !== "/") return fail(`Invalid host \`${raw}\`.`);

    const host = url.hostname.replace(/\.$/, "");
    if (/^\[|^\d+\.\d+\.\d+\.\d+$/.test(host)) return fail(`Invalid host \`${raw}\`: IP literals are not allowed.`);
    if (!host || host === "localhost" || host.endsWith(".localhost")) return fail(`Host \`${raw}\` is not allowed.`);

    return ok(url.port && url.port !== "443" ? `${host}:${url.port}` : host);
}

/** Normalizes a comma- or newline-separated allowlist, dropping blanks and duplicates. */
export function normalizeAllowedHosts(raw: string | string[]): { ok: true; value: string[] } | { ok: false; message: string } {
    const entries = (Array.isArray(raw) ? raw : [raw]).flatMap((item) => item.split(/[,\n]/)).filter((item) => item.trim());
    const hosts: string[] = [];
    for (const entry of entries) {
        const host = normalizeAllowedHost(entry);
        if (!host.ok) return host;
        if (!hosts.includes(host.value)) hosts.push(host.value);
    }
    return { ok: true, value: hosts };
}

/** Whether `url`'s host (and port, when the entry names one) is on `allowedHosts`. */
export function urlMatchesAllowedHosts(url: URL, allowedHosts: string[]): boolean {
    const host = url.hostname.replace(/\.$/, "").toLowerCase();
    const port = url.port || (url.protocol === "http:" ? "80" : "443");
    return allowedHosts.some((entry) => {
        const [entryHost, entryPort = "443"] = entry.split(":");
        return entryHost === host && entryPort === port;
    });
}

/**
 * The allowlist for a secret pasted for one server: that server's endpoint, where an allowlist can name it.
 * Entries are HTTPS host names, so an `http://` endpoint or one addressed by IP gets no restriction.
 */
export function allowedHostsForEndpoint(endpointUrl: string): string[] {
    let url: URL;
    try {
        url = new URL(endpointUrl.trim());
    } catch {
        return [];
    }
    if (url.protocol !== "https:") return [];

    const host = normalizeAllowedHost(url.host);
    return host.ok ? [host.value] : [];
}
