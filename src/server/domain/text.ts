/**
 * The first `count` characters of `text`, counted in code points, so a surrogate pair is never split.
 * The work depends on `count`, not on the length of `text`, which callers do not control.
 */
export function truncate(text: string, count: number): string {
    // A code point is at most two UTF-16 units, so the first `count` of them lie within the first `2 * count` units.
    return Array.from(text.slice(0, count * 2))
        .slice(0, count)
        .join("");
}
