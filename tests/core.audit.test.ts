import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
    finishActivity,
    lastSeenBuffer,
    pruneActivityLogs,
    recordActivity,
    redactAndSummarize,
    truncateConsoleOutput,
} from "../src/server/audit";
import { activityLogs, db, machines, machineTokens, projects } from "../src/server/db";
import { generateMachineToken } from "../src/server/domain/tokens";
import { setEnv } from "../src/server/env";
import { createMachine, createProject, createUser } from "./helpers";
import { coreEnv, setUpCoreTests } from "./helpers.core";

setUpCoreTests();

const DAY_MS = 86_400_000;

describe("activity summaries", () => {
    test("replace the values of secret-looking keys at any depth", () => {
        const redacted = redactAndSummarize({
            query: "is:open",
            Authorization: "Bearer abc",
            nested: [{ api_key: "k", upload_ticket: "mcpm_ut_1", clientSecret: "s", note: "fine" }],
            password: { not: "even objects survive" },
        });

        expect(redacted).toEqual({
            query: "is:open",
            Authorization: "[REDACTED]",
            nested: [{ api_key: "[REDACTED]", upload_ticket: "[REDACTED]", clientSecret: "[REDACTED]", note: "fine" }],
            password: "[REDACTED]",
        });
    });

    test("summarize long strings, long arrays, deep nesting and large values", () => {
        expect(redactAndSummarize({ file: "x".repeat(5000), short: "x".repeat(4096) })).toEqual({
            file: "[omitted: 5000 bytes]",
            short: "x".repeat(4096),
        });
        expect((redactAndSummarize(Array.from({ length: 100 }, (_, i) => i)) as number[]).length).toBe(64);

        let deep: unknown = "bottom";
        for (let i = 0; i < 20; i++) deep = { deep };
        expect(JSON.stringify(redactAndSummarize(deep))).toContain("[truncated: max depth]");

        const large = redactAndSummarize(Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`field${i}`, "y".repeat(4000)])));
        expect(large).toMatchObject({ _truncated: true, bytes: expect.any(Number) });
        expect((large as { preview: string }).preview).toHaveLength(1024);
    });

    test("cut console output at 8 KB without splitting a character", () => {
        expect(truncateConsoleOutput("short")).toBe("short");

        const truncated = truncateConsoleOutput("é".repeat(5000));
        expect(truncated).toEndWith("…\n[truncated: 10000 total bytes]");
        expect(truncated).not.toContain("�");
        expect(Buffer.byteLength(truncated.split("…")[0]!)).toBe(8192);
    });
});

describe("the activity log", () => {
    test("stores an entry redacted and lets a two-step call finish it later", async () => {
        const user = await createUser();
        const entry = recordActivity({
            userId: user.id,
            source: "bridge",
            mcpMethod: "tools/call",
            targetKind: "mcp_server",
            toolName: "t".repeat(300),
            agentRaw: "a".repeat(300),
            status: "pending",
            requestSummary: { token: "secret-value", title: "ok" },
            durationMs: 12.6,
            clientIp: "203.0.113.9",
        });

        expect(entry.requestSummary).toEqual({ token: "[REDACTED]", title: "ok" });
        expect(entry.toolName).toHaveLength(255);
        expect(entry.agentRaw).toHaveLength(255);
        expect(entry.durationMs).toBe(13);
        expect(entry.responseSummary).toBeNull();
        expect(entry.createdAt).toBeInstanceOf(Date);

        finishActivity(entry.id, {
            status: "error",
            responseSummary: { error: "boom", authorization: "Bearer x" },
            consoleOutput: "z".repeat(9000),
            durationMs: 40,
        });

        const finished = db.select().from(activityLogs).where(eq(activityLogs.id, entry.id)).get()!;
        expect(finished.status).toBe("error");
        expect(finished.responseSummary).toEqual({ error: "boom", authorization: "[REDACTED]" });
        expect(finished.consoleOutput).toContain("[truncated: 9000 total bytes]");
        expect(finished.durationMs).toBe(40);
        expect(finished.requestSummary).toEqual({ token: "[REDACTED]", title: "ok" });
    });

    test("is pruned of entries older than the retention period, however many there are", async () => {
        const user = await createUser();
        const entry = (createdAt: Date) => ({
            userId: user.id,
            source: "gateway" as const,
            mcpMethod: "tools/call",
            status: "ok" as const,
            durationMs: 5,
            createdAt,
        });

        const old = new Date(Date.now() - 120 * DAY_MS);
        db.insert(activityLogs)
            .values(Array.from({ length: 2300 }, () => entry(old)))
            .run();
        const fresh = db.insert(activityLogs).values(entry(new Date())).returning().get();
        const recent = db
            .insert(activityLogs)
            .values(entry(new Date(Date.now() - 80 * DAY_MS)))
            .returning()
            .get();

        pruneActivityLogs();
        expect(
            db
                .select({ id: activityLogs.id })
                .from(activityLogs)
                .all()
                .map((row) => row.id)
                .sort(),
        ).toEqual([fresh.id, recent.id].sort());

        setEnv(coreEnv({ auditLogRetentionDays: 30 }));
        pruneActivityLogs();
        expect(db.select({ id: activityLogs.id }).from(activityLogs).all()).toEqual([{ id: fresh.id }]);
    });
});

describe("last-seen timestamps", () => {
    test("are held in memory until they are flushed", async () => {
        const user = await createUser();
        const machine = createMachine(user);
        const project = createProject(machine);
        const generated = generateMachineToken();
        const token = db
            .insert(machineTokens)
            .values({ userId: user.id, machineId: machine.id, name: "CLI", tokenPrefix: generated.prefix, tokenHash: generated.hash })
            .returning()
            .get();

        const before = Date.now();
        lastSeenBuffer.record(token.id, machine.id, null, "198.51.100.1");
        lastSeenBuffer.record(token.id, machine.id, project.id, "198.51.100.2");

        const tokenRow = () => db.select().from(machineTokens).where(eq(machineTokens.id, token.id)).get()!;
        expect(tokenRow().lastUsedAt).toBeNull();

        lastSeenBuffer.flush();
        expect(tokenRow().lastUsedAt!.getTime()).toBeGreaterThanOrEqual(before);
        expect(tokenRow().lastUsedIp).toBe("198.51.100.2");
        expect(db.select().from(machines).where(eq(machines.id, machine.id)).get()!.lastSeenAt).not.toBeNull();
        expect(db.select().from(projects).where(eq(projects.id, project.id)).get()!.lastSeenAt).not.toBeNull();

        // Nothing is buffered now, so a second flush leaves what a later request would overwrite.
        db.update(machineTokens).set({ lastUsedIp: "changed" }).where(eq(machineTokens.id, token.id)).run();
        lastSeenBuffer.flush();
        expect(tokenRow().lastUsedIp).toBe("changed");
    });
});

test("audit summaries redact recognizable tokens even in free text", () => {
    const values = [
        "mcpm_mt_123456789012345",
        "ghp_abcdefghijklmnopqrstuvwxyz",
        "Bearer something.private",
        "sk-proj-1234567890",
        "password=unexpected",
        "-----BEGIN PRIVATE KEY-----\nSENSITIVE\n-----END PRIVATE KEY-----",
    ];
    for (const value of values) {
        const redacted = redactAndSummarize({ error: `Failed with ${value}` });
        expect(JSON.stringify(redacted)).not.toContain(value);
        expect(JSON.stringify(redacted)).toContain("[REDACTED]");
    }
});
