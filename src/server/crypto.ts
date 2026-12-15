import { createCipheriv, createDecipheriv, createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { env } from "./env";

const VERSION = "v1";

/** Encrypts `plaintext` with the application key (AES-256-GCM). */
export function encrypt(plaintext: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", env().appKey, iv);
    const sealed = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final(), cipher.getAuthTag()]);
    return `${VERSION}.${iv.toString("base64url")}.${sealed.toString("base64url")}`;
}

export function decrypt(ciphertext: string): string {
    const [version, iv, sealed] = ciphertext.split(".");
    if (version !== VERSION || !iv || !sealed) throw new Error("Stored secret has an unknown format.");

    const data = Buffer.from(sealed, "base64url");
    const decipher = createDecipheriv("aes-256-gcm", env().appKey, Buffer.from(iv, "base64url"));
    decipher.setAuthTag(data.subarray(data.length - 16));
    return Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]).toString("utf8");
}

export function encryptJson(value: unknown): string {
    return encrypt(JSON.stringify(value));
}

export function decryptJson<T>(ciphertext: string): T {
    return JSON.parse(decrypt(ciphertext)) as T;
}

export function sha256Hex(value: string | Uint8Array): string {
    return createHash("sha256").update(value).digest("hex");
}

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

export function randomBase62(length: number): string {
    let out = "";
    for (let i = 0; i < length; i++) out += BASE62[randomInt(BASE62.length)];
    return out;
}

export function constantTimeEqual(a: string, b: string): boolean {
    const left = Buffer.from(a);
    const right = Buffer.from(b);
    return left.length === right.length && timingSafeEqual(left, right);
}
