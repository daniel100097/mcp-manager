import { lookup } from "node:dns/promises";
import ipaddr from "ipaddr.js";
import { urlMatchesAllowedHosts } from "../domain/slugs";

export type UrlCheck = { ok: true; url: URL } | { ok: false; message: string };

/** An outbound request refused because of where it would go. */
export class SsrfError extends Error {}

/** An outbound request that got no response in time. */
export class OutboundTimeoutError extends Error {}

const CLOUD_METADATA_HOSTS = ["metadata", "metadata.google.internal", "metadata.azure.internal", "instance-data"];

const cidrs = (...ranges: string[]) => ranges.map((range) => ipaddr.parseCIDR(range));

// Blocked even with ALLOW_PRIVATE_UPSTREAM_URLS: unspecified, link-local (cloud metadata), protocol
// assignments, multicast, reserved and broadcast.
const IPV4_ALWAYS_BLOCKED = cidrs("0.0.0.0/8", "169.254.0.0/16", "192.0.0.0/24", "224.0.0.0/4", "240.0.0.0/4");
const IPV4_PRIVATE = cidrs("10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "198.18.0.0/15");

// Link-local, site-local, 6to4, multicast, Teredo, local-use NAT64 and documentation.
const IPV6_ALWAYS_BLOCKED = cidrs("fe80::/10", "fec0::/10", "2002::/16", "ff00::/8", "2001::/32", "64:ff9b:1::/48", "2001:db8::/32");
const IPV6_PRIVATE = cidrs("::1/128", "fc00::/7");

type Address = ipaddr.IPv4 | ipaddr.IPv6;
const inAny = (address: Address, ranges: [Address, number][]) =>
    ranges.some(([range, bits]) => range.kind() === address.kind() && address.match(range, bits));

function isIpv4Blocked(address: ipaddr.IPv4, allowPrivate: boolean): boolean {
    if (inAny(address, IPV4_ALWAYS_BLOCKED)) return true;
    return !allowPrivate && inAny(address, IPV4_PRIVATE);
}

/** The IPv4 address an IPv6 address stands for: mapped, translated, NAT64 or the deprecated compatible form. */
function embeddedIpv4(address: ipaddr.IPv6): ipaddr.IPv4 | null {
    const [a, b, c, d, e, f, g, h] = address.parts as [number, number, number, number, number, number, number, number];
    const low = new ipaddr.IPv4([g >> 8, g & 0xff, h >> 8, h & 0xff]);
    const head = [a, b, c, d, e, f].join(",");

    if (head === "0,0,0,0,0,65535" || head === "0,0,0,0,65535,0" || head === `${0x64},${0xff9b},0,0,0,0`) return low;
    if (head === "0,0,0,0,0,0" && !(g === 0 && h <= 1)) return low;
    return null;
}

function isIpv6Blocked(address: ipaddr.IPv6, allowPrivate: boolean): boolean {
    const embedded = embeddedIpv4(address);
    if (embedded) return isIpv4Blocked(embedded, allowPrivate);

    if (address.parts.every((part) => part === 0) || inAny(address, IPV6_ALWAYS_BLOCKED)) return true;
    return !allowPrivate && inAny(address, IPV6_PRIVATE);
}

/** Whether requests to this IP address are refused. `allowPrivate` opens loopback and LAN ranges only. */
export function isIpBlocked(ip: string, allowPrivate: boolean): boolean {
    if (!ipaddr.isValid(ip)) return true;
    const address = ipaddr.parse(ip);
    return address.kind() === "ipv4"
        ? isIpv4Blocked(address as ipaddr.IPv4, allowPrivate)
        : isIpv6Blocked(address as ipaddr.IPv6, allowPrivate);
}

export function isHostnameBlocked(host: string, allowPrivate: boolean): boolean {
    const normalized = host.trim().replace(/\.+$/, "").toLowerCase();
    if (!normalized || CLOUD_METADATA_HOSTS.includes(normalized)) return true;
    return !allowPrivate && (normalized === "localhost" || normalized.endsWith(".localhost"));
}

/** The IP address a URL names directly, or null when its host is a name. */
function ipLiteral(url: URL): string | null {
    const host = url.hostname.replace(/^\[|\]$/g, "");
    return ipaddr.isValid(host) ? host : null;
}

/** Accepts only http(s) URLs whose host is not loopback, private, link-local or otherwise internal. */
export function validateOutboundUrl(raw: string, allowPrivate: boolean): UrlCheck {
    const fail = (message: string): UrlCheck => ({ ok: false, message });

    let url: URL;
    try {
        url = new URL(raw.trim());
    } catch {
        return fail("Invalid URL: not an absolute URL");
    }

    if (url.protocol !== "https:" && !(url.protocol === "http:" && allowPrivate)) return fail("Only HTTPS URLs are allowed");
    if (url.username || url.password) return fail("URL must not contain embedded credentials");
    if (!url.hostname) return fail("Invalid URL: URL must include a host");

    const ip = ipLiteral(url);
    if (ip !== null) {
        if (isIpBlocked(ip, allowPrivate)) return fail(`Destination address \`${ip}\` is blocked by SSRF policy`);
    } else if (isHostnameBlocked(url.hostname, allowPrivate)) {
        return fail(`Destination host \`${url.hostname}\` is not allowed`);
    }

    return { ok: true, url };
}

/** `appUrl` when it is a public HTTPS origin, which OAuth client metadata documents need. Else null. */
export function publicHttpsBaseUrl(appUrl: string): string | null {
    const check = validateOutboundUrl(appUrl, false);
    if (!check.ok || check.url.protocol !== "https:") return null;
    return check.url.href.replace(/\/+$/, "");
}

/**
 * Whether `url` may receive what `allowedHosts` guards: HTTPS only, a host name (never an IP address),
 * and the exact host and port of one entry.
 */
export function httpsUrlOnAllowlist(url: URL, allowedHosts: string[]): boolean {
    return url.protocol === "https:" && ipLiteral(url) === null && urlMatchesAllowedHosts(url, allowedHosts);
}

/** Removes the query string of every URL in `message`, where a `query_param` credential would be. */
export function stripUrlQueryParams(message: string): string {
    return message.replace(/https?:\/\/[^\s)\]"',;]*/g, (url) => {
        const query = url.indexOf("?");
        return query === -1 ? url : `${url.slice(0, query)}?<redacted>`;
    });
}

/** The addresses to connect to for `url`, all of them allowed. @throws SsrfError */
async function vettedAddresses(url: URL, allowPrivate: boolean): Promise<string[] | null> {
    // Checked by `validateOutboundUrl` already, and connected to as written.
    if (ipLiteral(url) !== null) return null;

    let resolved: { address: string; family: number }[];
    try {
        resolved = await lookup(url.hostname, { all: true });
    } catch {
        throw new Error(`Could not resolve host \`${url.hostname}\``);
    }
    if (resolved.length === 0) throw new Error(`Could not resolve host \`${url.hostname}\``);

    for (const { address } of resolved) {
        if (isIpBlocked(address, allowPrivate)) throw new SsrfError(`Destination address \`${address}\` is blocked by SSRF policy`);
    }
    // IPv4 first: it is the one that works when a host has both and only one is routed.
    return resolved.sort((a, b) => a.family - b.family).map(({ address }) => address);
}

const REDIRECT_STATUSES = [301, 302, 303, 307, 308];
const MAX_REDIRECTS = 5;
/** Headers that say nothing about the caller, so they may follow a redirect to another origin. */
const HEADERS_KEPT_ACROSS_ORIGINS = ["accept", "accept-language", "content-type", "user-agent"];

function failureReason(error: unknown): string {
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code === "string" && code) return code;

    const message = error instanceof Error ? error.message : String(error);
    // Bun names the URL it fetched, which here is the pinned address plus the query string.
    return stripUrlQueryParams(message.replace(/ fetching "[^"]*"\.?/, "").replace(/\s*For more information.*$/s, "")).trim();
}

const isConnectFailure = (error: unknown) =>
    ["ConnectionRefused", "ECONNREFUSED", "FailedToOpenSocket", "EHOSTUNREACH", "ENETUNREACH"].includes(
        String((error as { code?: unknown } | null)?.code),
    );

/** One request to `url`, connected to an address that was checked, so a second DNS answer cannot redirect it. */
async function pinnedFetch(url: URL, addresses: string[] | null, init: RequestInit): Promise<Response> {
    const options = { ...init, redirect: "manual", proxy: false } as const;
    if (addresses === null) return fetch(url, options);

    const headers = new Headers(init.headers);
    headers.set("host", url.host);
    const replayable = !(init.body instanceof ReadableStream);

    for (const [index, address] of addresses.entries()) {
        const pinned = new URL(url);
        pinned.hostname = address.includes(":") ? `[${address}]` : address;
        try {
            const response = await fetch(pinned, {
                ...options,
                headers,
                ...(url.protocol === "https:" ? { tls: { serverName: url.hostname } } : {}),
            });
            Object.defineProperty(response, "url", { value: url.href });
            return response;
        } catch (error) {
            const last = index === addresses.length - 1;
            if (last || !replayable || !isConnectFailure(error)) throw error;
        }
    }
    throw new Error("unreachable");
}

/** Rejects once `signal` aborts. */
function aborted(signal: AbortSignal): Promise<never> {
    return new Promise((_, reject) => {
        const abort = () => reject(signal.reason);
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
    });
}

/** The request that follows `response`'s redirect from `from`, or null when it is not a redirect to follow. */
function redirectedRequest(from: URL, init: RequestInit, response: Response): { url: string; init: RequestInit } | null {
    const location = REDIRECT_STATUSES.includes(response.status) ? response.headers.get("location") : null;
    if (!location) return null;

    let target: URL;
    try {
        target = new URL(location, from);
    } catch {
        throw new Error("Redirect to an invalid location");
    }

    const method = (init.method ?? "GET").toUpperCase();
    const becomesGet =
        (response.status === 303 && method !== "HEAD") || ((response.status === 301 || response.status === 302) && method === "POST");
    if (!becomesGet && init.body instanceof ReadableStream) throw new Error("Redirect of a streamed request body is not followed");

    const headers = new Headers(init.headers);
    if (becomesGet) headers.delete("content-type");
    if (target.origin !== from.origin) {
        for (const name of [...headers.keys()]) {
            if (!HEADERS_KEPT_ACROSS_ORIGINS.includes(name)) headers.delete(name);
        }
    }

    return {
        url: target.href,
        init: { ...init, headers, ...(becomesGet ? { method: "GET", body: undefined } : {}) },
    };
}

/**
 * `fetch` that resolves the host itself and refuses blocked addresses, also after redirects, so a DNS
 * answer cannot point a validated URL at an internal address.
 *
 * `timeoutMs` (default 30 s) is the time allowed until the response headers arrive; pass a `signal` to
 * bound reading the body as well. With `redirect: "manual"` a redirect is returned as it is.
 *
 * @throws SsrfError for a refused destination, OutboundTimeoutError, or an Error whose message names no
 * query string.
 */
export async function safeFetch(url: string | URL, init: RequestInit & { allowPrivate: boolean; timeoutMs?: number }): Promise<Response> {
    const { allowPrivate, timeoutMs = 30_000, redirect = "follow", signal, ...request } = init;

    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), timeoutMs);
    const signals = signal ? AbortSignal.any([timeout.signal, signal]) : timeout.signal;

    let next: { url: string; init: RequestInit } = { url: String(url), init: request };
    try {
        for (let hop = 0; ; hop++) {
            const check = validateOutboundUrl(next.url, allowPrivate);
            if (!check.ok) throw new SsrfError(check.message);

            // A name lookup can not be cancelled, so the wait for it is what ends.
            const addresses = await Promise.race([vettedAddresses(check.url, allowPrivate), aborted(signals)]);
            const response = await pinnedFetch(check.url, addresses, { ...next.init, signal: signals });
            if (redirect === "manual") return response;

            const following = redirectedRequest(check.url, next.init, response);
            if (!following) return response;
            if (redirect === "error") throw new Error("Redirect refused");
            if (hop === MAX_REDIRECTS) throw new Error("Too many redirects");

            await response.body?.cancel();
            next = following;
        }
    } catch (error) {
        if (error instanceof SsrfError) throw error;
        if (timeout.signal.aborted) throw new OutboundTimeoutError(`Request timed out after ${timeoutMs} ms`);
        if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("Request aborted");
        throw new Error(`HTTP request failed: ${failureReason(error)}`);
    } finally {
        clearTimeout(timer);
    }
}
