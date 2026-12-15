import { env } from "./env";

export const MAX_REQUEST_BYTES = 64 * 1024 * 1024;

/** What every HTTP handler outside tRPC gets besides the request. */
export interface RequestInfo {
    clientIp: string;
}

/** The caller's address: the socket's, or the one a trusted reverse proxy reports. */
export function clientIp(request: Request, socketAddress: string | undefined): string {
    const hops = env().trustedProxyHops;
    const forwarded = (request.headers.get("x-forwarded-for") ?? "")
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean);
    if (hops > 0 && forwarded.length >= hops) return forwarded[forwarded.length - hops]!;
    return socketAddress ?? "unknown";
}

export function json(body: unknown, init: ResponseInit = {}): Response {
    return Response.json(body, init);
}
