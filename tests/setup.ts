import { beforeEach } from "bun:test";
import { openDatabase, setDatabase } from "../src/server/db";
import { readEnv, setEnv } from "../src/server/env";

/** Every test runs against its own empty in-memory database and a fixed test configuration. */
export const TEST_APP_KEY = `base64:${Buffer.alloc(32, 7).toString("base64")}`;

export function testEnv(overrides: Partial<ReturnType<typeof readEnv>> = {}) {
    return {
        ...readEnv({
            APP_KEY: TEST_APP_KEY,
            APP_URL: "http://localhost:8000",
            DATABASE_PATH: ":memory:",
            STORAGE_DIR: "/tmp/mcpm-test-storage",
        }),
        ...overrides,
    };
}

beforeEach(() => {
    setEnv(testEnv());
    setDatabase(openDatabase(":memory:"));
});
