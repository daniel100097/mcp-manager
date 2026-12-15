import { createDecipheriv, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { sealPayload } from "../domain/credentials";
import type { OAuthServerConfig } from "./schema";

export function rustKeys(current: string | undefined, previous: string | undefined, fallback: Buffer): Buffer[] {
    const decode = (value: string) => {
        const key = value.startsWith("base64:") ? Buffer.from(value.slice(7), "base64") : Buffer.from(value);
        if (key.length !== 16 && key.length !== 32) throw new Error("A Rust application key must decode to 16 or 32 bytes.");
        return key;
    };
    return [
        current ? decode(current) : fallback,
        ...(previous ?? "")
            .split(",")
            .map((k) => k.trim())
            .filter(Boolean)
            .map(decode),
    ];
}

const envelope = z.object({ iv: z.base64(), value: z.base64(), mac: z.string(), tag: z.base64().default("") });

/** laravel-rust encrypts strings as UTF-8 and structured columns as JSON inside the same authenticated envelope. */
export function decryptRust(value: string, keys: Buffer[]): string {
    const payload = envelope.parse(JSON.parse(Buffer.from(value, "base64").toString("utf8")));
    const iv = Buffer.from(payload.iv, "base64");
    const ciphertext = Buffer.from(payload.value, "base64");
    const tag = Buffer.from(payload.tag, "base64");
    for (const key of keys) {
        const bits = key.length * 8;
        if (iv.length === 16 && !tag.length && /^[a-f0-9]{64}$/i.test(payload.mac)) {
            const mac = createHmac("sha256", key).update(payload.iv).update(payload.value).digest();
            if (!timingSafeEqual(mac, Buffer.from(payload.mac, "hex"))) continue;
            const cipher = createDecipheriv(`aes-${bits}-cbc`, key, iv);
            return Buffer.concat([cipher.update(ciphertext), cipher.final()]).toString("utf8");
        }
        if (iv.length === 12 && tag.length === 16 && payload.mac === "") {
            const cipher = createDecipheriv(bits === 256 ? "aes-256-gcm" : "aes-128-gcm", key, iv);
            cipher.setAuthTag(tag);
            try {
                return Buffer.concat([cipher.update(ciphertext), cipher.final()]).toString("utf8");
            } catch {
                // Older rows can still be encrypted with a previous key.
            }
        }
    }
    throw new Error("Invalid Laravel ciphertext");
}

const rustPayload = z.discriminatedUnion("type", [
    z.object({ type: z.literal("static_secret"), value: z.string() }),
    z.object({
        type: z.literal("oauth2"),
        stored: z
            .object({
                client_id: z.string(),
                issuer: z.string().nullish(),
                granted_scopes: z.array(z.string()).default([]),
                token_received_at: z.number().int().nullish(),
                token_response: z
                    .looseObject({
                        access_token: z.string().min(1),
                        token_type: z.string(),
                        refresh_token: z.string().nullish(),
                        expires_in: z.number().int().nullish(),
                        scope: z.string().nullish(),
                    })
                    .nullable(),
            })
            .nullable(),
    }),
]);

export function convertCredential(plaintext: string, kind: string, config: OAuthServerConfig | null) {
    const value = JSON.parse(plaintext);
    // serde's snake_case conversion of the Rust OAuth2 variant is "o_auth2".
    if (value?.type === "o_auth2") value.type = "oauth2";
    const payload = rustPayload.parse(value);
    if (payload.type !== kind) throw new Error("Mismatched credential kind");
    if (payload.type === "static_secret" || !payload.stored)
        return { sealed: sealPayload(payload), expiresAt: null, needsReconnect: false };

    const { client_id, issuer, token_response: tokens, granted_scopes, token_received_at } = payload.stored;
    if (config?.clientId && config.clientId !== client_id) throw new Error("OAuth client mismatch");
    if (issuer && config?.issuer && issuer !== config.issuer) throw new Error("OAuth issuer mismatch");
    const tokenEndpoint = config?.tokenEndpoint;
    const authorizationServerUrl = issuer ?? config?.issuer ?? (tokenEndpoint ? new URL(tokenEndpoint).origin : undefined);
    const discovery =
        tokenEndpoint && authorizationServerUrl
            ? {
                  authorizationServerUrl,
                  authorizationServerMetadata: {
                      issuer: authorizationServerUrl,
                      token_endpoint: tokenEndpoint,
                      authorization_endpoint: config?.authorizationEndpoint,
                      registration_endpoint: config?.registrationEndpoint,
                  },
              }
            : undefined;
    const stored = {
        client: { client_id, issuer: authorizationServerUrl },
        tokens: tokens ? { ...tokens, scope: tokens.scope ?? granted_scopes.join(" ") } : undefined,
        discovery,
        resource: config?.resource,
    };
    const expiresAt = token_received_at != null && tokens?.expires_in != null ? (token_received_at + tokens.expires_in) * 1000 : null;
    return { sealed: sealPayload({ type: "oauth2", stored }), expiresAt, needsReconnect: Boolean(tokens?.refresh_token && !discovery) };
}
