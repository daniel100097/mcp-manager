import { decryptJson, encryptJson } from "../crypto";
import { type Credential, credentials, db, isUniqueViolation } from "../db";
import { slugifyCredential } from "./slugs";

/** What a credential stores, encrypted in `credentials.secret_payload`. */
export type CredentialPayload =
    | { type: "static_secret"; value: string }
    /** `stored` holds the OAuth client registration and tokens once the user has signed in. */
    | { type: "oauth2"; stored: Record<string, unknown> | null };

export function readPayload(credential: Pick<Credential, "secretPayload">): CredentialPayload {
    return decryptJson<CredentialPayload>(credential.secretPayload);
}

export function sealPayload(payload: CredentialPayload): string {
    return encryptJson(payload);
}

/** The secret of a static credential. Null for an OAuth credential. */
export function staticSecretValue(credential: Pick<Credential, "secretPayload">): string | null {
    const payload = readPayload(credential);
    return payload.type === "static_secret" ? payload.value : null;
}

/** Stores `secret` as a new static secret, under a slug made unique among the user's credentials. */
export function createStaticSecret(userId: number, name: string, secret: string, allowedHosts: string[] = []): Credential {
    const baseSlug = slugifyCredential(name);

    for (let suffix = 1; ; suffix++) {
        try {
            return db
                .insert(credentials)
                .values({
                    userId,
                    name: name.trim(),
                    slug: suffix === 1 ? baseSlug : `${baseSlug}-${suffix}`,
                    kind: "static_secret",
                    allowedHosts,
                    secretPayload: sealPayload({ type: "static_secret", value: secret }),
                })
                .returning()
                .get();
        } catch (error) {
            if (!isUniqueViolation(error) || suffix > 50) throw error;
        }
    }
}
