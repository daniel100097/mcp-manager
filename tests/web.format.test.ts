import { expect, test } from "bun:test";
import { formatEnd, formatTimeLeft } from "../src/web/lib/format";

test("time left is rounded up and shown in its two largest units, with seconds only near the end", () => {
    const minutes = (count: number) => formatTimeLeft(count * 60_000);
    expect(minutes(0)).toBe("Ending");
    expect(formatTimeLeft(1)).toBe("1s left");
    expect(minutes(0.1)).toBe("6s left");
    expect(minutes(4.5)).toBe("4m 30s left");
    expect(minutes(4.999)).toBe("5m left");
    expect(minutes(5.1)).toBe("6m left");
    expect(minutes(59.5)).toBe("1h left");
    expect(minutes(200)).toBe("3h 20m left");
    expect(minutes(1440)).toBe("1d left");
    expect(minutes(1445)).toBe("1d left");
    expect(minutes(3000)).toBe("2d 2h left");
});

test("an end time names the day unless it is today", () => {
    const now = new Date(2026, 11, 28, 23, 30);
    const time = (end: Date) => end.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
    const at = (day: number, hour: number) => new Date(2026, 11, day, hour, 45);
    expect(formatEnd(at(28, 23), now)).toBe(time(at(28, 23)));
    expect(formatEnd(at(29, 0), now)).toBe(`Tue ${time(at(29, 0))}`);
    expect(formatEnd(at(35, 23), now)).toBe(`Jan 4 ${time(at(35, 23))}`);
});
