import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { activityLogs, db, machines, stagedUploads, users } from "../src/server/db";
import { handleApiRequest } from "../src/server/http";
import {
    cleanupStagedUploads,
    createStagedUploadForGateway,
    createWebStagedUpload,
    handleUploadPut,
    markUploadsConsumed,
    resolveUploadsForUser,
    StagedUploadError,
    uploadsDir,
} from "../src/server/uploads/service";
import { caller, createMachine, createUser } from "./helpers";
import { sessionCookie, setUpCoreTests } from "./helpers.core";

setUpCoreTests();

const INFO = { clientIp: "203.0.113.7" };
const MB = 1024 * 1024;

function put(uploadId: string, ticket: string | null, body: BodyInit, method = "PUT"): Promise<Response> {
    const request = new Request(`http://localhost:8000/uploads/${uploadId}`, {
        method,
        headers: ticket === null ? {} : { authorization: `Bearer ${ticket}` },
        body,
    });
    return handleUploadPut(request, INFO, uploadId);
}

const row = (uploadId: string) => db.select().from(stagedUploads).where(eq(stagedUploads.publicId, uploadId)).get();

function quotaError(work: () => unknown): StagedUploadError {
    try {
        work();
    } catch (error) {
        expect(error).toBeInstanceOf(StagedUploadError);
        return error as StagedUploadError;
    }
    throw new Error("expected the upload to be refused");
}

describe("staged uploads", () => {
    test("go from a ticket to a file, once, and are cleaned up when they expire", async () => {
        const user = await createUser();
        const machine = createMachine(user);

        const created = createStagedUploadForGateway(user.id, machine.id, "../evil/report.txt", "text/plain", 11);
        expect(created.uploadId).toStartWith("upl_");
        expect(created.uploadTicket).toStartWith("mcpm_ut_");
        expect(created.uploadUrl).toBe(`http://localhost:8000/uploads/${created.uploadId}`);
        expect(created.curlCommand).toBe(
            `curl -sfS -H "Authorization: Bearer ${created.uploadTicket}" -T <LOCAL_FILE> "${created.uploadUrl}"`,
        );
        expect(created.expiresInSeconds).toBe(300);
        expect(row(created.uploadId)).toMatchObject({
            filename: "report.txt",
            mimeType: "text/plain",
            reservedSizeBytes: 11,
            status: "reserved",
        });
        // Only the ticket's hash is stored.
        expect(JSON.stringify(row(created.uploadId))).not.toContain(created.uploadTicket);

        const missing = await put(created.uploadId, null, "hello world");
        expect(missing.status).toBe(401);
        expect(missing.headers.get("www-authenticate")).toBe("Bearer");

        const wrong = await put(created.uploadId, "mcpm_ut_wrong_ticket", "hello world");
        expect(wrong.status).toBe(401);
        expect(wrong.headers.get("www-authenticate")).toBe("Bearer");
        expect(await wrong.json()).toEqual({ error: "Invalid or expired upload ticket" });

        expect((await put(created.uploadId, created.uploadTicket, "hello world", "POST")).status).toBe(405);

        // A paused gateway takes no files, and says so in the activity log.
        db.update(users).set({ gatewayPaused: true }).where(eq(users.id, user.id)).run();
        const paused = await put(created.uploadId, created.uploadTicket, "hello world");
        expect(paused.status).toBe(403);
        expect(db.select().from(activityLogs).all()).toMatchObject([
            { mcpMethod: "upload_put", status: "denied", machineId: machine.id, toolName: created.uploadId, clientIp: "203.0.113.7" },
        ]);
        db.update(users).set({ gatewayPaused: false }).where(eq(users.id, user.id)).run();

        const stored = await put(created.uploadId, created.uploadTicket, "hello world");
        expect(stored.status).toBe(200);
        expect(await stored.json()).toEqual({
            upload_id: created.uploadId,
            status: "uploaded",
            filename: "report.txt",
            mime_type: "text/plain",
            actual_size_bytes: 11,
            sha256: "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9",
        });
        const diskPath = join(uploadsDir(), created.uploadId);
        expect(readFileSync(diskPath, "utf8")).toBe("hello world");
        expect(db.select().from(activityLogs).where(eq(activityLogs.status, "ok")).get()).toMatchObject({
            mcpMethod: "upload_put",
            requestSummary: { filename: "report.txt", mime_type: "text/plain", bytes: 11 },
        });
        expect(JSON.stringify(db.select().from(activityLogs).all())).not.toContain(created.uploadTicket);

        // The ticket worked once.
        const replay = await put(created.uploadId, created.uploadTicket, "again");
        expect(replay.status).toBe(409);
        expect(readFileSync(diskPath, "utf8")).toBe("hello world");

        const web = await createWebStagedUpload(user.id, new File(["web-upload-bytes"], "note.txt", { type: "text/plain" }));
        const webPath = join(uploadsDir(), web.uploadId);
        expect(row(web.uploadId)).toMatchObject({ ticketHash: null, machineId: null, status: "uploaded", actualSizeBytes: 16 });
        expect(existsSync(webPath)).toBe(true);

        cleanupStagedUploads();
        expect(row(created.uploadId)).toBeDefined();

        const past = new Date(Date.now() - 20 * 60 * 1000);
        db.update(stagedUploads).set({ expiresAt: past }).run();
        cleanupStagedUploads();

        expect(row(created.uploadId)).toBeUndefined();
        expect(row(web.uploadId)).toBeUndefined();
        expect(existsSync(diskPath)).toBe(false);
        expect(existsSync(webPath)).toBe(false);
    });

    test("hold a file to its declared size, let a failed upload be retried, and stay with their owner", async () => {
        const user = await createUser();
        const stranger = await createUser();
        const machine = createMachine(user);

        const small = createStagedUploadForGateway(user.id, machine.id, "small.txt", "text/plain", 5);
        const oversized = await put(small.uploadId, small.uploadTicket, "01234567890123456789");
        expect(oversized.status).toBe(413);
        expect(row(small.uploadId)!.status).toBe("reserved");
        expect(db.select().from(activityLogs).where(eq(activityLogs.status, "error")).all()).toHaveLength(1);

        // More than the reservation is refused also when the size is not announced up front.
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(new TextEncoder().encode("0123456789"));
                controller.close();
            },
        });
        expect((await put(small.uploadId, small.uploadTicket, stream)).status).toBe(413);
        expect(existsSync(join(uploadsDir(), small.uploadId))).toBe(false);

        expect((await put(small.uploadId, small.uploadTicket, "12345")).status).toBe(200);
        expect(resolveUploadsForUser(user.id, [small.uploadId]).get(small.uploadId)).toMatchObject({
            publicId: small.uploadId,
            filename: "small.txt",
            mimeType: "text/plain",
            sizeBytes: 5,
        });
        expect(resolveUploadsForUser(stranger.id, [small.uploadId]).size).toBe(0);
        expect(resolveUploadsForUser(user.id, []).size).toBe(0);

        const large = createStagedUploadForGateway(user.id, machine.id, "large.bin", null, null);
        expect(row(large.uploadId)).toMatchObject({ mimeType: "application/octet-stream", reservedSizeBytes: 50 * MB });
        const largeResponse = await put(large.uploadId, large.uploadTicket, new Uint8Array(2_500_000).fill(65));
        expect(largeResponse.status).toBe(200);
        expect((await largeResponse.json()).actual_size_bytes).toBe(2_500_000);
        // Once the file is there, only its real size counts against the quotas.
        expect(row(large.uploadId)!.reservedSizeBytes).toBe(2_500_000);

        const blocked = createStagedUploadForGateway(user.id, machine.id, "blocked.txt", "text/plain", 10);
        db.update(machines).set({ isEnabled: false }).where(eq(machines.id, machine.id)).run();
        const disabled = await put(blocked.uploadId, blocked.uploadTicket, "hello");
        expect(disabled.status).toBe(403);
        expect(await disabled.json()).toEqual({ error: "This machine is currently disabled in mcp-manager." });

        // A ticket is no good after its five minutes.
        db.update(machines).set({ isEnabled: true }).where(eq(machines.id, machine.id)).run();
        db.update(stagedUploads)
            .set({ uploadExpiresAt: new Date(Date.now() - 1000) })
            .where(eq(stagedUploads.publicId, blocked.uploadId))
            .run();
        expect((await put(blocked.uploadId, blocked.uploadTicket, "hello")).status).toBe(401);

        // A consumed upload loses its file and can not be used again.
        markUploadsConsumed(stranger.id, [small.uploadId]);
        expect(row(small.uploadId)!.status).toBe("uploaded");
        markUploadsConsumed(user.id, [small.uploadId]);
        expect(row(small.uploadId)).toMatchObject({ status: "consumed", storagePath: null });
        expect(existsSync(join(uploadsDir(), small.uploadId))).toBe(false);
        expect(resolveUploadsForUser(user.id, [small.uploadId]).size).toBe(0);
    });

    test("normalizes unusable MIME types and refuses a ticket after its owner is disabled", async () => {
        const user = await createUser();
        const machine = createMachine(user);
        const upload = createStagedUploadForGateway(user.id, machine.id, "example", "image", 5);
        expect(row(upload.uploadId)?.mimeType).toBe("application/octet-stream");
        db.update(users).set({ disabledAt: new Date() }).where(eq(users.id, user.id)).run();
        const denied = await put(upload.uploadId, upload.uploadTicket, "hello");
        expect(denied.status).toBe(401);
        expect(row(upload.uploadId)?.status).toBe("reserved");
    });

    test("are limited per file, per machine and per user", async () => {
        const user = await createUser();
        const machine = createMachine(user);
        const otherMachine = createMachine(user);

        expect(quotaError(() => createStagedUploadForGateway(user.id, machine.id, "big.bin", null, 50 * MB + 1)).kind).toBe(
            "file_too_large",
        );
        expect(quotaError(() => createStagedUploadForGateway(user.id, machine.id, "neg.bin", null, -1)).kind).toBe("file_too_large");

        for (let i = 0; i < 10; i++) createStagedUploadForGateway(user.id, machine.id, `f${i}.txt`, null, 1);
        const tooMany = quotaError(() => createStagedUploadForGateway(user.id, machine.id, "f10.txt", null, 1));
        expect(tooMany.kind).toBe("quota_exceeded");
        expect(tooMany.message).toBe("Upload quota exceeded: Too many pending uploads for this machine (max 10).");

        // Without a declared size the full 50 MB is reserved, so four fit into a user's 200 MB.
        for (let i = 0; i < 3; i++) createStagedUploadForGateway(user.id, otherMachine.id, `r${i}.bin`, null, null);
        createStagedUploadForGateway(user.id, otherMachine.id, "r3.bin", null, 50 * MB - 10);
        const overQuota = quotaError(() => createStagedUploadForGateway(user.id, otherMachine.id, "r4.bin", null, 1));
        expect(overQuota.kind).toBe("quota_exceeded");
        expect(overQuota.message).toContain("Per-user active staged upload quota (200 MB) exceeded.");

        await expect(createWebStagedUpload(user.id, new File(["x"], "x.txt"))).rejects.toMatchObject({ kind: "quota_exceeded" });

        // Another user is not held back by it.
        const other = await createUser();
        createStagedUploadForGateway(other.id, createMachine(other).id, "ok.bin", null, null);
    });

    test("delete files that no upload accounts for, once they are old", async () => {
        const orphan = join(uploadsDir(), "upl_orphan");
        const recent = join(uploadsDir(), ".tmp_upl_recent_1");
        writeFileSync(orphan, "left behind");
        writeFileSync(recent, "still arriving");
        const old = new Date(Date.now() - 21 * 60 * 1000);
        utimesSync(orphan, old, old);

        cleanupStagedUploads();
        expect(existsSync(orphan)).toBe(false);
        expect(existsSync(recent)).toBe(true);
    });
});

describe("uploads from the web tool tester", () => {
    function fileForm(): FormData {
        const form = new FormData();
        form.append("file", new File(["web-upload-bytes"], "C:\\docs\\note.txt", { type: "text/plain" }));
        return form;
    }

    test("reserve space before parallel writes and release it after a failed write", async () => {
        const user = await createUser();
        const machine = createMachine(user);
        // Only one four-byte upload fits.
        for (let i = 0; i < 4; i++) createStagedUploadForGateway(user.id, machine.id, "reserved", null, 50 * MB - 1);
        const broken = new File(["test"], "broken");
        Object.defineProperty(broken, "stream", {
            value: () => {
                throw new Error("failed read");
            },
        });
        await expect(createWebStagedUpload(user.id, broken)).rejects.toMatchObject({ kind: "stream_failed" });
        const uploads = await Promise.allSettled(
            Array.from({ length: 4 }, () => createWebStagedUpload(user.id, new File(["test"], "test.txt"))),
        );
        expect(uploads.filter((result) => result.status === "fulfilled")).toHaveLength(1);
        for (const result of uploads) {
            if (result.status === "rejected") expect(result.reason).toMatchObject({ kind: "quota_exceeded" });
        }
        expect(db.select().from(stagedUploads).all()).toHaveLength(5);
    });

    test("need a signed-in user and a file, and answer with the upload id", async () => {
        const user = await createUser();

        await expect(caller().toolExecutions.upload(fileForm())).rejects.toMatchObject({ code: "UNAUTHORIZED" });
        await expect(caller(user).toolExecutions.upload(new FormData())).rejects.toMatchObject({
            code: "BAD_REQUEST",
            message: "The file field is required.",
        });

        const staged = await caller(user).toolExecutions.upload(fileForm());
        expect(staged).toEqual({
            uploadId: expect.stringMatching(/^upl_[0-9a-f]{32}$/),
            filename: "note.txt",
            mimeType: "text/plain",
            sizeBytes: 16,
        });

        const stored = row(staged.uploadId)!;
        expect(stored).toMatchObject({ userId: user.id, ticketHash: null, status: "uploaded" });
        expect(readFileSync(stored.storagePath!, "utf8")).toBe("web-upload-bytes");
        expect(resolveUploadsForUser(user.id, [staged.uploadId]).size).toBe(1);

        // With a user's 200 MB reserved, not even a small file fits.
        const full = await createUser();
        const machine = createMachine(full);
        for (let i = 0; i < 4; i++) createStagedUploadForGateway(full.id, machine.id, `r${i}.bin`, null, null);
        await expect(caller(full).toolExecutions.upload(fileForm())).rejects.toMatchObject({
            code: "TOO_MANY_REQUESTS",
            message: "Per-user active staged upload quota (200 MB) exceeded.",
        });
    });

    test("arrive as a multipart form over HTTP, which refuses other sites and a body far over the limit", async () => {
        const user = await createUser();
        const cookie = await sessionCookie(user);
        const request = (headers: Record<string, string>) =>
            new Request("http://localhost:8000/trpc/toolExecutions.upload", { method: "POST", headers, body: fileForm() });
        const post = async (headers: Record<string, string>) => (await handleApiRequest(request(headers), INFO))!;

        expect((await post({})).status).toBe(401);
        expect((await post({ cookie, origin: "https://evil.example" })).status).toBe(403);

        // Refused by the size it announces, before the body is read into memory.
        const oversized = request({ cookie, "content-length": String(52 * MB) });
        const refused = (await handleApiRequest(oversized, INFO))!;
        expect(refused.status).toBe(413);
        expect((await refused.json()).error.json.message).toBe("File exceeds the 50 MB upload limit.");
        expect(oversized.bodyUsed).toBe(false);
        expect(db.select().from(stagedUploads).all()).toEqual([]);

        const response = await post({ cookie, origin: "http://localhost:8000" });
        expect(response.status).toBe(200);
        const staged = (await response.json()).result.data.json;
        expect(staged).toMatchObject({ filename: "note.txt", mimeType: "text/plain", sizeBytes: 16 });
        expect(row(staged.uploadId)).toMatchObject({ userId: user.id, status: "uploaded" });
    });
});
