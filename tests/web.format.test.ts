import { expect, test } from "bun:test";
import { formatTimeLeft } from "../src/web/lib/format";

test("time left is rounded up and shown in its two largest units", () => {
    const minutes = (count: number) => formatTimeLeft(count * 60_000);
    expect(minutes(0)).toBe("Ending");
    expect(minutes(0.1)).toBe("1m left");
    expect(minutes(59.5)).toBe("1h left");
    expect(minutes(200)).toBe("3h 20m left");
    expect(minutes(1440)).toBe("1d left");
    expect(minutes(1445)).toBe("1d left");
    expect(minutes(3000)).toBe("2d 2h left");
});
