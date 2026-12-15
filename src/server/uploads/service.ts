import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { and, eq, gt, inArray, lte, or, sql } from "drizzle-orm";
import { recordActivity } from "../audit";
import { sessionUser } from "../auth/session";
import { sha256Hex } from "../crypto";
import { db, machines, type StagedUpload, stagedUploads, users } from "../db";
import { env } from "../env";
import { json, type RequestInfo } from "../request";

export type StagedUploadErrorKind = "file_too_large" | "quota_exceeded" | "unauthorized" | "denied" | "conflict" | "stream_failed";

export class StagedUploadError extends Error {
    constructor(
        public readonly kind: StagedUploadErrorKind,
        message: string,
        /** The reason on its own, where `message` puts words in front of it. */
        public readonly detail: string = message,
    ) {
        super(message);
    }
}

export interface CreatedStagedUpload {
    uploadId: string;
    uploadUrl: string;
    uploadTicket: string;
    curlCommand: string;
    expiresInSeconds: number;
    note: string;
}

/** An uploaded file a custom tool may send on. */
export interface ResolvedUploadFile {
    publicId: string;
    filename: string;
    mimeType: string;
    sizeBytes: number;
    diskPath: string;
}

export const MAX_SINGLE_UPLOAD_BYTES = 50 * 1024 * 1024;
const MAX_USER_ACTIVE_UPLOAD_BYTES = 200 * 1024 * 1024;
const MAX_GLOBAL_ACTIVE_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_MACHINE_PENDING_UPLOADS = 10;

const UPLOAD_PUT_WINDOW_SECS = 5 * 60;
const UPLOAD_RETENTION_SECS = 15 * 60;
const ORPHAN_FILE_MAX_AGE_MS = 20 * 60 * 1000;
const CLEANUP_CHUNK = 500;

const fileTooLarge = () => new StagedUploadError("file_too_large", "File size exceeds the 50 MB upload limit");
const quotaExceeded = (detail: string) => new StagedUploadError("quota_exceeded", `Upload quota exceeded: ${detail}`, detail);
const unauthorized = () => new StagedUploadError("unauthorized", "Invalid or expired upload ticket");
const streamFailed = (detail: string) => new StagedUploadError("stream_failed", `Upload stream failed: ${detail}`, detail);

/** Where uploaded files are kept: one file per upload, named by its public id. */
export function uploadsDir(): string {
    const dir = join(env().storageDir, "uploads");
    mkdirSync(dir, { recursive: true });
    return dir;
}

const tempPath = (publicId: string) => join(uploadsDir(), `.tmp_${publicId}_${randomBytes(4).toString("hex")}`);

function sanitizeFilename(raw: string): string {
    const base = (raw.split(/[/\\]/).pop() ?? "").trim();
    const cleaned = [...base]
        .filter((ch) => !/\p{Cc}/u.test(ch) && ch !== '"')
        .slice(0, 200)
        .join("");
    return cleaned === "" || cleaned === "." || cleaned === ".." ? "upload.bin" : cleaned;
}

function sanitizeMimeType(raw: string | null | undefined): string {
    const candidate = (raw ?? "").trim();
    return !candidate || candidate.length > 120 || /[\p{Cc};]/u.test(candidate) ? "application/octet-stream" : candidate;
}

/** Bytes reserved by uploads that are waiting for their file or for a tool to use it. */
function activeReservedBytes(userId: number | null, now: Date): number {
    const active = and(inArray(stagedUploads.status, ["reserved", "uploaded"]), gt(stagedUploads.expiresAt, now));
    const row = db
        .select({ total: sql<number>`COALESCE(SUM(${stagedUploads.reservedSizeBytes}), 0)` })
        .from(stagedUploads)
        .where(userId === null ? active : and(eq(stagedUploads.userId, userId), active))
        .get();
    return row?.total ?? 0;
}

function checkQuotas(userId: number, bytes: number, now: Date, busyHint = ""): void {
    if (activeReservedBytes(userId, now) + bytes > MAX_USER_ACTIVE_UPLOAD_BYTES) {
        throw quotaExceeded("Per-user active staged upload quota (200 MB) exceeded.");
    }
    if (activeReservedBytes(null, now) + bytes > MAX_GLOBAL_ACTIVE_UPLOAD_BYTES) {
        throw quotaExceeded(`Server staged upload storage quota (2 GB) reached.${busyHint}`);
    }
}

/** Allocates a single-use upload ticket for an agent calling `mcp_manager__create_upload`. @throws StagedUploadError */
export function createStagedUploadForGateway(
    userId: number,
    machineId: number,
    filename: string,
    mimeType: string | null,
    sizeBytes: number | null,
): CreatedStagedUpload {
    if (sizeBytes !== null && !(sizeBytes >= 0 && sizeBytes <= MAX_SINGLE_UPLOAD_BYTES)) throw fileTooLarge();

    const reserved = sizeBytes === null ? MAX_SINGLE_UPLOAD_BYTES : Math.floor(sizeBytes);
    const now = new Date();

    const pending = db
        .select({ count: sql<number>`COUNT(*)` })
        .from(stagedUploads)
        .where(
            and(
                eq(stagedUploads.userId, userId),
                eq(stagedUploads.machineId, machineId),
                eq(stagedUploads.status, "reserved"),
                gt(stagedUploads.uploadExpiresAt, now),
            ),
        )
        .get();
    if ((pending?.count ?? 0) >= MAX_MACHINE_PENDING_UPLOADS) {
        throw quotaExceeded("Too many pending uploads for this machine (max 10).");
    }
    checkQuotas(userId, reserved, now, " Try again shortly.");

    const publicId = `upl_${randomBytes(16).toString("hex")}`;
    const ticket = `mcpm_ut_${randomBytes(24).toString("hex")}`;

    db.insert(stagedUploads)
        .values({
            publicId,
            ticketHash: sha256Hex(ticket),
            userId,
            machineId,
            filename: sanitizeFilename(filename),
            mimeType: sanitizeMimeType(mimeType),
            reservedSizeBytes: reserved,
            status: "reserved",
            uploadExpiresAt: new Date(now.getTime() + UPLOAD_PUT_WINDOW_SECS * 1000),
            expiresAt: new Date(now.getTime() + UPLOAD_RETENTION_SECS * 1000),
        })
        .run();

    const uploadUrl = `${env().appUrl}/uploads/${publicId}`;
    return {
        uploadId: publicId,
        uploadUrl,
        uploadTicket: ticket,
        curlCommand: `curl -sfS -H "Authorization: Bearer ${ticket}" -T <LOCAL_FILE> "${uploadUrl}"`,
        expiresInSeconds: UPLOAD_PUT_WINDOW_SECS,
        note: "Upload the local file using the curl command above (if your sandbox blocks outbound network, ask the user to approve the curl command), then pass upload_id to the target tool.",
    };
}

/** Writes `body` to `path`, refusing more than `maxBytes`. Returns the size and SHA-256 of what was written. */
async function writeStream(
    path: string,
    body: ReadableStream<Uint8Array> | null,
    maxBytes: number,
): Promise<{ bytes: number; sha256: string }> {
    const hash = createHash("sha256");
    const sink = Bun.file(path).writer();
    let bytes = 0;

    try {
        if (body) {
            for await (const chunk of body) {
                bytes += chunk.byteLength;
                if (bytes > maxBytes) throw fileTooLarge();
                hash.update(chunk);
                sink.write(chunk);
                await sink.flush();
            }
        }
        await sink.end();
    } catch (error) {
        await Promise.resolve(sink.end()).catch(() => {});
        throw error instanceof StagedUploadError ? error : streamFailed(error instanceof Error ? error.message : String(error));
    }

    return { bytes, sha256: hash.digest("hex") };
}

/** Stores a file picked in the web tool tester and returns its upload id. @throws StagedUploadError */
export async function createWebStagedUpload(userId: number, file: File): Promise<{ uploadId: string }> {
    const upload = await storeWebUpload(userId, file);
    return { uploadId: upload.publicId };
}

async function storeWebUpload(userId: number, file: File): Promise<StagedUpload> {
    if (file.size > MAX_SINGLE_UPLOAD_BYTES) throw fileTooLarge();

    const now = new Date();
    checkQuotas(userId, file.size, now);

    const publicId = `upl_${randomBytes(16).toString("hex")}`;
    const temp = tempPath(publicId);
    const finalPath = join(uploadsDir(), publicId);

    let written: { bytes: number; sha256: string };
    try {
        written = await writeStream(temp, file.stream(), MAX_SINGLE_UPLOAD_BYTES);
        await rename(temp, finalPath);
    } catch (error) {
        await rm(temp, { force: true });
        throw error instanceof StagedUploadError ? error : streamFailed(error instanceof Error ? error.message : String(error));
    }

    const expiresAt = new Date(now.getTime() + UPLOAD_RETENTION_SECS * 1000);
    return db
        .insert(stagedUploads)
        .values({
            publicId,
            ticketHash: null,
            userId,
            machineId: null,
            filename: sanitizeFilename(file.name),
            // Without parameters such as `charset`, which say nothing a tool passing the file on needs.
            mimeType: sanitizeMimeType(file.type.split(";")[0]),
            reservedSizeBytes: written.bytes,
            actualSizeBytes: written.bytes,
            storagePath: finalPath,
            sha256: written.sha256,
            status: "uploaded",
            uploadExpiresAt: expiresAt,
            expiresAt,
        })
        .returning()
        .get();
}

/**
 * Uploads whose file is arriving right now. The schema has no status for it, and one process serves
 * all requests, so holding the claim in memory keeps a ticket single-use just the same.
 */
const receiving = new Set<number>();

function logUploadPut(
    upload: StagedUpload,
    machineName: string | null,
    info: RequestInfo,
    started: number,
    status: "ok" | "denied" | "error",
    requestSummary: unknown,
    responseSummary: unknown,
): void {
    try {
        recordActivity({
            userId: upload.userId,
            source: "gateway",
            machineId: upload.machineId,
            machineName,
            mcpMethod: "upload_put",
            targetKind: "builtin",
            toolName: upload.publicId,
            status,
            requestSummary,
            responseSummary,
            durationMs: Date.now() - started,
            clientIp: info.clientIp,
        });
    } catch (error) {
        console.error("Failed to record upload activity:", error);
    }
}

/** Receives the file for `publicId`, authorized by its ticket. @throws StagedUploadError */
async function receiveUpload(publicId: string, ticket: string, request: Request, info: RequestInfo): Promise<StagedUpload> {
    const started = Date.now();
    if (!ticket.startsWith("mcpm_ut_")) throw unauthorized();

    const upload = db
        .select()
        .from(stagedUploads)
        .where(and(eq(stagedUploads.publicId, publicId), eq(stagedUploads.ticketHash, sha256Hex(ticket))))
        .get();
    if (!upload) throw unauthorized();

    const user = db.select().from(users).where(eq(users.id, upload.userId)).get();
    if (!user) throw unauthorized();

    let machineName: string | null = null;
    let denied: string | null = null;
    if (user.gatewayPaused) {
        denied = "Gateway is currently paused by the account owner.";
    } else if (upload.machineId !== null) {
        const machine = db
            .select()
            .from(machines)
            .where(and(eq(machines.id, upload.machineId), eq(machines.userId, user.id)))
            .get();
        machineName = machine?.name ?? null;
        if (!machine) denied = "Machine no longer exists.";
        else if (!machine.isEnabled) denied = "This machine is currently disabled in mcp-manager.";
    }
    if (denied) {
        logUploadPut(upload, machineName, info, started, "denied", { filename: upload.filename }, { error: denied });
        throw new StagedUploadError("denied", `Upload rejected: ${denied}`, denied);
    }

    if (upload.uploadExpiresAt <= new Date()) throw unauthorized();
    if (upload.status !== "reserved" || receiving.has(upload.id)) {
        throw new StagedUploadError("conflict", "Upload is already in progress or completed");
    }
    receiving.add(upload.id);

    const temp = tempPath(upload.publicId);
    const finalPath = join(uploadsDir(), upload.publicId);
    const maxBytes = Math.min(Math.max(upload.reservedSizeBytes, 0), MAX_SINGLE_UPLOAD_BYTES);

    try {
        // A body that announces more than the reservation is refused before any of it is read.
        if (Number(request.headers.get("content-length") ?? 0) > maxBytes) throw fileTooLarge();

        const written = await writeStream(temp, request.body, maxBytes);
        await rename(temp, finalPath);

        const stored = db
            .update(stagedUploads)
            .set({
                actualSizeBytes: written.bytes,
                reservedSizeBytes: written.bytes,
                storagePath: finalPath,
                sha256: written.sha256,
                status: "uploaded",
            })
            .where(eq(stagedUploads.id, upload.id))
            .returning()
            .get();

        logUploadPut(
            upload,
            machineName,
            info,
            started,
            "ok",
            { filename: upload.filename, mime_type: upload.mimeType, bytes: written.bytes, sha256: written.sha256 },
            { status: "uploaded" },
        );
        return stored;
    } catch (error) {
        await rm(temp, { force: true });
        const failure = error instanceof StagedUploadError ? error : streamFailed(error instanceof Error ? error.message : String(error));
        // The upload stays reserved, so the agent can try again until its ticket expires.
        logUploadPut(upload, machineName, info, started, "error", { filename: upload.filename }, { error: failure.message });
        throw failure;
    } finally {
        receiving.delete(upload.id);
    }
}

function uploadErrorResponse(error: StagedUploadError): Response {
    switch (error.kind) {
        case "unauthorized":
            return json({ error: error.message }, { status: 401, headers: { "www-authenticate": "Bearer" } });
        case "denied":
            return json({ error: error.detail }, { status: 403 });
        case "conflict":
            return json({ error: "Upload ticket has already been used or is currently in progress." }, { status: 409 });
        case "file_too_large":
            return json({ error: "File exceeds the allowed upload size limit." }, { status: 413 });
        case "quota_exceeded":
            return json({ error: error.detail }, { status: 429 });
        case "stream_failed":
            return json({ error: error.message }, { status: 400 });
    }
}

/** Handles `PUT /uploads/:publicId`, authorized by the upload ticket. */
export async function handleUploadPut(request: Request, info: RequestInfo, publicId: string): Promise<Response> {
    if (request.method !== "PUT") return json({ error: "Method not allowed" }, { status: 405, headers: { allow: "PUT" } });

    const ticket = /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1]?.trim();
    if (!ticket) return json({ error: "Missing Bearer upload ticket" }, { status: 401, headers: { "www-authenticate": "Bearer" } });

    try {
        const upload = await receiveUpload(publicId, ticket, request, info);
        return json({
            upload_id: upload.publicId,
            status: upload.status,
            filename: upload.filename,
            mime_type: upload.mimeType,
            actual_size_bytes: upload.actualSizeBytes,
            sha256: upload.sha256,
        });
    } catch (error) {
        if (error instanceof StagedUploadError) return uploadErrorResponse(error);
        console.error("Staged upload PUT failed:", error);
        return json({ error: "Internal server error" }, { status: 500 });
    }
}

/** Handles `POST /tool-executions/uploads`: a file the signed-in user picked in the web tool tester. */
export async function handleWebUpload(request: Request, _info: RequestInfo): Promise<Response> {
    if (request.method !== "POST") return json({ error: "Method not allowed" }, { status: 405, headers: { allow: "POST" } });

    // The session cookie authorizes this, so a form on another site must not be able to post here.
    const origin = request.headers.get("origin");
    if (origin !== null && origin !== new URL(env().appUrl).origin && origin !== new URL(request.url).origin) {
        return json({ error: "Cross-site request refused." }, { status: 403 });
    }

    const user = await sessionUser(request);
    if (!user) return json({ error: "Unauthenticated." }, { status: 401 });

    // The multipart body is read into memory, so one far over the limit is refused unread.
    if (Number(request.headers.get("content-length") ?? 0) > MAX_SINGLE_UPLOAD_BYTES + 1024 * 1024) {
        return json({ error: "File exceeds the 50 MB upload limit." }, { status: 413 });
    }

    let file: unknown;
    try {
        file = (await request.formData()).get("file");
    } catch {
        return json({ error: "Expected a multipart form with a `file` field." }, { status: 422 });
    }
    if (!(file instanceof File)) return json({ error: "The file field is required." }, { status: 422 });

    try {
        const upload = await storeWebUpload(user.id, file);
        return json(
            { upload_id: upload.publicId, filename: upload.filename, mime_type: upload.mimeType, size_bytes: upload.actualSizeBytes ?? 0 },
            { status: 201 },
        );
    } catch (error) {
        if (error instanceof StagedUploadError && error.kind === "file_too_large") {
            return json({ error: "File exceeds the 50 MB upload limit." }, { status: 413 });
        }
        if (error instanceof StagedUploadError && error.kind === "quota_exceeded") return json({ error: error.detail }, { status: 429 });
        console.error("Web staged upload failed:", error);
        return json({ error: "Failed to stage uploaded file." }, { status: 500 });
    }
}

/** The uploads among `publicIds` that `userId` owns, that have their file, and that have not expired. */
export function resolveUploadsForUser(userId: number, publicIds: string[]): Map<string, ResolvedUploadFile> {
    const resolved = new Map<string, ResolvedUploadFile>();
    if (publicIds.length === 0) return resolved;

    const rows = db
        .select()
        .from(stagedUploads)
        .where(
            and(
                inArray(stagedUploads.publicId, publicIds),
                eq(stagedUploads.userId, userId),
                eq(stagedUploads.status, "uploaded"),
                gt(stagedUploads.expiresAt, new Date()),
            ),
        )
        .all();

    for (const row of rows) {
        if (!row.storagePath || !existsSync(row.storagePath)) continue;
        resolved.set(row.publicId, {
            publicId: row.publicId,
            filename: row.filename,
            mimeType: row.mimeType,
            sizeBytes: Math.max(row.actualSizeBytes ?? 0, 0),
            diskPath: row.storagePath,
        });
    }
    return resolved;
}

/** Marks uploads as used and deletes their files. Called once the service a tool sent them to accepted them. */
export function markUploadsConsumed(userId: number, publicIds: string[]): void {
    if (publicIds.length === 0) return;

    const rows = db
        .select()
        .from(stagedUploads)
        .where(and(inArray(stagedUploads.publicId, publicIds), eq(stagedUploads.userId, userId)))
        .all();
    for (const row of rows) {
        if (row.storagePath) rmSync(row.storagePath, { force: true });
        db.update(stagedUploads).set({ status: "consumed", storagePath: null }).where(eq(stagedUploads.id, row.id)).run();
    }
}

/** Deletes expired uploads and their files. Called every few minutes. */
export function cleanupStagedUploads(): void {
    const now = new Date();
    const expired = db
        .select()
        .from(stagedUploads)
        .where(
            or(
                lte(stagedUploads.expiresAt, now),
                eq(stagedUploads.status, "consumed"),
                and(eq(stagedUploads.status, "reserved"), lte(stagedUploads.uploadExpiresAt, now)),
            ),
        )
        .limit(CLEANUP_CHUNK)
        .all()
        .filter((row) => !receiving.has(row.id));

    for (const row of expired) {
        if (row.storagePath) rmSync(row.storagePath, { force: true });
    }
    if (expired.length > 0) {
        db.delete(stagedUploads)
            .where(
                inArray(
                    stagedUploads.id,
                    expired.map((row) => row.id),
                ),
            )
            .run();
    }

    // Files without a row are left by deleted accounts and machines, and by uploads cut off midway.
    const dir = uploadsDir();
    const cutoff = now.getTime() - ORPHAN_FILE_MAX_AGE_MS;
    for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        try {
            const stats = statSync(path);
            if (stats.isFile() && stats.mtimeMs <= cutoff) rmSync(path, { force: true });
        } catch {
            // Gone already.
        }
    }
}
