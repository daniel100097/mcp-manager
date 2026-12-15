import { createHash } from "node:crypto";
import { RESERVED_SLUGS } from "./slugs";

/** Names tools for the gateway: `^[a-z0-9_]{1,40}$`, unique per user. */

export const MAX_EXPOSED_NAME_LEN = 40;
/** Length of the `_` and six hash characters that keep a cut-off tool name unique. */
const HASH_SUFFIX_LEN = 7;
/** A shorter server prefix would no longer tell servers apart. */
const MIN_TOOL_PREFIX_LEN = 4;
/** Prefix length left to a tool whose own name is too long to keep whole. */
const CUT_NAME_PREFIX_LEN = 12;

export function sanitizeToolSegment(raw: string): string {
    const out = raw
        .replace(/[^a-zA-Z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "")
        .toLowerCase();
    return out || "tool";
}

/** A tool to name: its server's slug and tool prefix, and the name that server gave it. */
export interface NamedTool {
    serverSlug: string;
    toolPrefix: string;
    upstreamName: string;
}

/**
 * A server with a tool prefix has its tools named `<prefix>__<tool>`. Without one, a tool keeps its own
 * name, unless several unprefixed tools share that name: then each gets its server's slug in front.
 * `taken` holds names in use elsewhere, such as the user's custom tools.
 */
export function exposedToolNames(tools: NamedTool[], taken: ReadonlySet<string>): string[] {
    const ownNames = tools.map((tool) => sanitizeToolSegment(tool.upstreamName));

    const unprefixedWithName = new Map<string, number>();
    tools.forEach((tool, i) => {
        if (!tool.toolPrefix) unprefixedWithName.set(ownNames[i]!, (unprefixedWithName.get(ownNames[i]!) ?? 0) + 1);
    });

    const used = new Set(taken);
    return tools.map((tool, i) => {
        const ownName = ownNames[i]!;
        const keepsOwnName =
            !tool.toolPrefix && unprefixedWithName.get(ownName) === 1 && ownName.length <= MAX_EXPOSED_NAME_LEN && !used.has(ownName);
        const name = keepsOwnName ? ownName : generateExposedName(tool.toolPrefix || tool.serverSlug, tool.upstreamName, used);
        used.add(name);
        return name;
    });
}

/** A deterministic prefixed name (`<prefix>__<tool>`) of at most 40 characters that is not in `existing`. */
export function generateExposedName(toolPrefix: string, upstreamName: string, existing: ReadonlySet<string>): string {
    const sanitized = sanitizeToolSegment(upstreamName);
    const candidate = `${toolPrefix}__${sanitized}`;
    if (candidate.length <= MAX_EXPOSED_NAME_LEN && !existing.has(candidate)) return candidate;

    // A long server prefix gives way before the tool name does, because the tool name is what agents read.
    if (candidate.length > MAX_EXPOSED_NAME_LEN) {
        const shorter = shortenToolPrefix(toolPrefix, Math.max(0, MAX_EXPOSED_NAME_LEN - sanitized.length - 2));
        if (shorter && !existing.has(`${shorter}__${sanitized}`)) return `${shorter}__${sanitized}`;
    }

    const digest = createHash("sha256").update(`${toolPrefix}::${upstreamName}`).digest("hex");
    const room = Math.max(0, MAX_EXPOSED_NAME_LEN - sanitized.length - 2 - HASH_SUFFIX_LEN);
    const hashedPrefix = shortenToolPrefix(toolPrefix, Math.max(room, CUT_NAME_PREFIX_LEN)) ?? toolPrefix;
    const head = `${hashedPrefix}__${sanitized}`.slice(0, MAX_EXPOSED_NAME_LEN - HASH_SUFFIX_LEN).replace(/_+$/, "");

    for (let offset = 0; offset <= 56; offset += 2) {
        const hashed = `${head}_${digest.slice(offset, offset + 6)}`;
        if (!existing.has(hashed)) return hashed;
    }
    return `${head}_${digest.slice(0, 6)}`;
}

/** Cuts a server prefix down to `maxLen`, at a word boundary when that leaves enough to recognize it. */
function shortenToolPrefix(toolPrefix: string, maxLen: number): string | null {
    if (toolPrefix.length <= maxLen) return toolPrefix;
    if (maxLen < MIN_TOOL_PREFIX_LEN) return null;

    const cut = toolPrefix.slice(0, maxLen);
    const wholeWords = toolPrefix[maxLen] === "_" ? cut : cut.slice(0, Math.max(0, cut.lastIndexOf("_")));
    const shortened = (wholeWords.length >= MIN_TOOL_PREFIX_LEN ? wholeWords : cut).replace(/_+$/, "");

    // `custom__` and `mcp_manager__` are how the gateway recognizes its own tools.
    return shortened.length >= MIN_TOOL_PREFIX_LEN && !RESERVED_SLUGS.includes(shortened) ? shortened : null;
}

/** The gateway name of a custom tool: `<prefix>__<slug>`, or the bare slug without a prefix. */
export function customToolExposedName(toolPrefix: string, slug: string): string {
    return toolPrefix ? `${toolPrefix}__${slug}` : slug;
}
