import { randomBase62, sha256Hex } from "../crypto";

export interface GeneratedToken {
    plaintext: string;
    /** The first characters, shown in lists in place of the token. */
    prefix: string;
    hash: string;
}

export function hashToken(token: string): string {
    return sha256Hex(token);
}

export function generateMachineToken(): GeneratedToken {
    const plaintext = `mcpm_mt_${randomBase62(32)}`;
    return { plaintext, prefix: plaintext.slice(0, 12), hash: hashToken(plaintext) };
}
