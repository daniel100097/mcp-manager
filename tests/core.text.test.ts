import { expect, test } from "bun:test";
import { truncate } from "../src/server/domain/text";

test("truncate keeps the first characters and leaves shorter text alone", () => {
    expect(truncate("abcdef", 4)).toBe("abcd");
    expect(truncate("abc", 3)).toBe("abc");
    expect(truncate("abc", 10)).toBe("abc");
    expect(truncate("abc", 0)).toBe("");
    expect(truncate("", 10)).toBe("");
});

test("truncate counts an astral character as one and never splits it", () => {
    expect(truncate("a😀b😀c", 2)).toBe("a😀");
    expect(truncate("a😀b😀c", 3)).toBe("a😀b");
    expect(truncate("😀😀😀", 1)).toBe("😀");
    expect(truncate("😀".repeat(3000), 2000)).toBe("😀".repeat(2000));

    // Whatever the text, the result is what spreading the whole text into characters gave.
    const texts = ["aa😀", "aaa😀", "a😀😀a", "é漢😀", "éé", "\ud83dabc\ude00", "a\ud83d", "\ude00😀\ud83d"];
    for (const text of texts) {
        for (let count = 0; count <= text.length + 1; count++) {
            expect(truncate(text, count)).toBe(Array.from(text).slice(0, count).join(""));
        }
    }
});

test("truncate does not walk the text beyond what it keeps", () => {
    const text = "a".repeat(60_000_000);

    const started = performance.now();
    expect(truncate(text, 2000)).toHaveLength(2000);
    // Spreading these 60 MB into characters takes most of a second.
    expect(performance.now() - started).toBeLessThan(100);
});
