import { afterAll, describe, expect, mock, test } from "bun:test";
import * as realDns from "node:dns/promises";
import { rejectExternalSchemaRefs } from "../src/server/execution";
import { classifyTransportError } from "../src/server/upstream/client";
import {
    httpsUrlOnAllowlist,
    isIpBlocked,
    OutboundTimeoutError,
    publicHttpsBaseUrl,
    SsrfError,
    safeFetch,
    stripUrlQueryParams,
    validateOutboundUrl,
} from "../src/server/upstream/ssrf";
import { serve, setUpCoreTests } from "./helpers.core";

setUpCoreTests();

/** Names these tests resolve themselves, so that none of them needs a DNS server. */
const HOSTS: Record<string, { address: string; family: number }[]> = {
    "pinned.test": [{ address: "127.0.0.1", family: 4 }],
    "rebind.test": [
        { address: "93.184.216.34", family: 4 },
        { address: "10.0.0.5", family: 4 },
    ],
    "metadata-alias.test": [{ address: "169.254.169.254", family: 4 }],
    "mapped.test": [{ address: "::ffff:127.0.0.1", family: 6 }],
};

const originalLookup = realDns.lookup;
mock.module("node:dns/promises", () => ({
    ...realDns,
    lookup: async (host: string, options: unknown) => HOSTS[host] ?? originalLookup(host, options as never),
}));
afterAll(() => {
    mock.module("node:dns/promises", () => ({ ...realDns, lookup: originalLookup }));
});

const blocked = (url: string, allowPrivate = false) => !validateOutboundUrl(url, allowPrivate).ok;

async function failure(work: Promise<unknown>): Promise<Error> {
    const error = await work.then(
        () => null,
        (thrown) => thrown,
    );
    expect(error).toBeInstanceOf(Error);
    return error;
}

describe("validating outbound URLs", () => {
    test("blocks plain HTTP, embedded credentials, IP literals in private ranges and internal host names", () => {
        const refused = [
            "http://mcp.example.com/mcp",
            "ftp://mcp.example.com/mcp",
            "https://user:pass@mcp.example.com/mcp",
            "https://127.0.0.1/mcp",
            "https://10.0.0.5/mcp",
            "https://172.16.0.1/mcp",
            "https://192.168.1.10/mcp",
            "https://100.64.0.1/mcp",
            "https://198.18.0.1/mcp",
            "https://192.0.0.8/mcp",
            "https://169.254.169.254/latest/meta-data/",
            "https://0.0.0.0/mcp",
            "https://224.0.0.1/mcp",
            "https://255.255.255.255/mcp",
            "https://[::]/mcp",
            "https://[::1]/mcp",
            "https://[::ffff:10.0.0.5]/mcp",
            "https://[::ffff:169.254.169.254]/mcp",
            "https://[64:ff9b::10.0.0.1]/mcp",
            "https://[64:ff9b:1::1]/mcp",
            "https://[2002:0a00:0001::1]/mcp",
            "https://[2002:0808:0808::1]/mcp",
            "https://[2001:0::1]/mcp",
            "https://[2001:db8::1]/mcp",
            "https://[fec0::1]/mcp",
            "https://[::ffff:0:10.0.0.1]/mcp",
            "https://[::10.0.0.1]/mcp",
            "https://[fe80::1]/mcp",
            "https://[fc00::1]/mcp",
            "https://[fd12:3456::1]/mcp",
            "https://[ff02::1]/mcp",
            "https://localhost/mcp",
            "https://sub.localhost/mcp",
            "https://LOCALHOST./mcp",
            "https://metadata.google.internal/computeMetadata/v1/",
            "https://metadata/",
            // Other spellings of 127.0.0.1, which URL parsing turns into the address.
            "https://2130706433/mcp",
            "https://0x7f.0.0.1/mcp",
            "https://127.1/mcp",
            "not a url",
        ];
        for (const url of refused) expect(blocked(url), url).toBe(true);

        expect(blocked("https://mcp.example.com/mcp")).toBe(false);
        expect(blocked("https://8.8.8.8/mcp")).toBe(false);
        expect(blocked("https://[2606:4700:4700::1111]/mcp")).toBe(false);
        expect(blocked("https://[64:ff9b::8.8.8.8]/mcp")).toBe(false);
    });

    test("allowing private addresses opens loopback and LAN, never link-local or cloud metadata", () => {
        expect(blocked("http://127.0.0.1:8080/mcp", true)).toBe(false);
        expect(blocked("http://localhost:8080/mcp", true)).toBe(false);
        expect(blocked("https://10.0.0.5/mcp", true)).toBe(false);
        expect(blocked("https://[::1]/mcp", true)).toBe(false);
        expect(blocked("https://[fd12:3456::1]/mcp", true)).toBe(false);

        expect(blocked("https://169.254.169.254/latest/meta-data/", true)).toBe(true);
        expect(blocked("https://[::ffff:169.254.169.254]/", true)).toBe(true);
        expect(blocked("https://[fe80::1]/", true)).toBe(true);
        expect(blocked("https://0.0.0.0/", true)).toBe(true);
        expect(blocked("https://metadata.google.internal/", true)).toBe(true);
        expect(blocked("ftp://127.0.0.1/", true)).toBe(true);
    });

    test("says why a URL is refused", () => {
        const message = (url: string) => {
            const check = validateOutboundUrl(url, false);
            return check.ok ? null : check.message;
        };
        expect(message("http://mcp.example.com")).toBe("Only HTTPS URLs are allowed");
        expect(message("https://a:b@mcp.example.com")).toBe("URL must not contain embedded credentials");
        expect(message("https://localhost")).toBe("Destination host `localhost` is not allowed");
        expect(message("https://10.0.0.5")).toBe("Destination address `10.0.0.5` is blocked by SSRF policy");
        expect(message("nope")).toStartWith("Invalid URL: ");
    });

    test("judges resolved addresses the same way", () => {
        expect(isIpBlocked("10.0.0.5", false)).toBe(true);
        expect(isIpBlocked("10.0.0.5", true)).toBe(false);
        expect(isIpBlocked("::ffff:10.0.0.5", false)).toBe(true);
        expect(isIpBlocked("93.184.216.34", false)).toBe(false);
        expect(isIpBlocked("not-an-address", true)).toBe(true);
    });

    test("only a public HTTPS APP_URL is a base for OAuth client metadata", () => {
        expect(publicHttpsBaseUrl("http://localhost:8000")).toBeNull();
        expect(publicHttpsBaseUrl("https://127.0.0.1:8443")).toBeNull();
        expect(publicHttpsBaseUrl("http://mcp.example.com")).toBeNull();
        expect(publicHttpsBaseUrl("https://mcp.example.com/")).toBe("https://mcp.example.com");
    });

    test("host allowlists match HTTPS, exact host and port, and never an IP address", () => {
        const allow = ["tickets.example.com", "api.example.com:8443", "127.0.0.1"];
        const matches = (url: string) => httpsUrlOnAllowlist(new URL(url), allow);

        expect(matches("https://tickets.example.com/api/issues")).toBe(true);
        expect(matches("https://api.example.com:8443/v1")).toBe(true);
        expect(matches("http://tickets.example.com/api/issues")).toBe(false);
        expect(matches("https://tickets.example.com:8443/api")).toBe(false);
        expect(matches("https://sub.tickets.example.com/")).toBe(false);
        expect(matches("https://127.0.0.1/")).toBe(false);
    });
});

describe("error messages", () => {
    test("lose the query strings of the URLs in them", () => {
        const raw =
            "error sending request for url (https://upstream.example.com/mcp?api_key=super-secret-123) and fallback http://other.test?k=abc: connection refused";
        const sanitized = stripUrlQueryParams(raw);

        expect(sanitized).not.toContain("super-secret-123");
        expect(sanitized).not.toContain("k=abc");
        expect(sanitized).toContain("https://upstream.example.com/mcp?<redacted>");
        expect(sanitized).toContain("http://other.test?<redacted>");
    });

    test("are classified as needing sign-in by what they say, not by a port number", () => {
        expect(classifyTransportError('Auth required: Bearer realm="mcp"', []).isAuthRequired).toBe(true);
        expect(classifyTransportError("HTTP 401: nope", []).isAuthRequired).toBe(true);
        expect(classifyTransportError("tcp connect error to host:8401", []).isAuthRequired).toBe(false);

        const scrubbed = classifyTransportError("server said: token abc-secret-xyz is wrong", ["abc-secret-xyz"]);
        expect(scrubbed.kind).toBe("transport");
        expect(scrubbed.message).toBe("Upstream MCP error: server said: token [REDACTED] is wrong");
    });
});

describe("JSON Schema references", () => {
    test("may only point inside the schema", () => {
        expect(
            rejectExternalSchemaRefs({
                type: "object",
                $defs: { id: { type: "string" } },
                properties: { issue: { $ref: "#/$defs/id" }, self: { $ref: "#" } },
            }),
        ).toBeNull();

        expect(rejectExternalSchemaRefs({ properties: { a: { $ref: "https://evil.example.com/schema.json" } } })).toContain(
            "External `$ref`",
        );
        expect(rejectExternalSchemaRefs({ properties: { a: { $ref: "file:///etc/passwd" } } })).toContain("file:///etc/passwd");
        expect(rejectExternalSchemaRefs({ anyOf: [{ $ref: 5 }] })).toContain("`$ref` must be");
    });
});

describe("safeFetch", () => {
    test("refuses a blocked address before connecting", async () => {
        let requests = 0;
        const target = serve(() => {
            requests++;
            return new Response("internal");
        });

        expect(await failure(safeFetch(target.url, { allowPrivate: false }))).toBeInstanceOf(SsrfError);
        expect(await failure(safeFetch("https://169.254.169.254/latest", { allowPrivate: true }))).toBeInstanceOf(SsrfError);
        expect(requests).toBe(0);

        expect(await (await safeFetch(target.url, { allowPrivate: true })).text()).toBe("internal");
    });

    test("refuses a host name when any address it resolves to is blocked", async () => {
        for (const host of ["pinned.test", "rebind.test", "metadata-alias.test", "mapped.test"]) {
            const error = await failure(safeFetch(`https://${host}/`, { allowPrivate: false }));
            expect(error, host).toBeInstanceOf(SsrfError);
            expect(error.message).toContain("blocked by SSRF policy");
        }
        expect(await failure(safeFetch("https://metadata-alias.test/", { allowPrivate: true }))).toBeInstanceOf(SsrfError);
    });

    test("connects to the address it checked and still names the host it was asked for", async () => {
        const seen: { host: string | null; url: string }[] = [];
        const target = serve((request) => {
            seen.push({ host: request.headers.get("host"), url: request.url });
            return new Response("pinned");
        });

        const response = await safeFetch(`http://pinned.test:${target.port}/path?x=1`, { allowPrivate: true, headers: { "x-test": "1" } });
        expect(await response.text()).toBe("pinned");
        expect(response.url).toBe(`http://pinned.test:${target.port}/path?x=1`);
        expect(seen).toEqual([{ host: `pinned.test:${target.port}`, url: `http://pinned.test:${target.port}/path?x=1` }]);
    });

    test("checks every redirect again and hands a manual one back untouched", async () => {
        const target = serve((request) => {
            const path = new URL(request.url).pathname;
            if (path === "/to-metadata") return Response.redirect("http://169.254.169.254/latest/meta-data/", 302);
            if (path === "/to-alias") return Response.redirect("http://metadata-alias.test/", 307);
            if (path === "/loop") return new Response(null, { status: 302, headers: { location: "/loop" } });
            if (path === "/hop") return new Response(null, { status: 302, headers: { location: "/landed" } });
            return new Response(`landed with ${request.method}`);
        });

        expect(await failure(safeFetch(`${target.url}/to-metadata`, { allowPrivate: true }))).toBeInstanceOf(SsrfError);
        expect(await failure(safeFetch(`${target.url}/to-alias`, { allowPrivate: true }))).toBeInstanceOf(SsrfError);
        expect((await failure(safeFetch(`${target.url}/loop`, { allowPrivate: true }))).message).toContain("Too many redirects");
        expect((await failure(safeFetch(`${target.url}/hop`, { allowPrivate: true, redirect: "error" }))).message).toContain(
            "Redirect refused",
        );

        const manual = await safeFetch(`${target.url}/to-metadata`, { allowPrivate: true, redirect: "manual" });
        expect(manual.status).toBe(302);
        expect(manual.headers.get("location")).toBe("http://169.254.169.254/latest/meta-data/");

        const followed = await safeFetch(`${target.url}/hop`, { allowPrivate: true, method: "POST", body: "data" });
        expect(await followed.text()).toBe("landed with GET");
    });

    test("does not carry credentials to another origin on a redirect", async () => {
        const received: Record<string, string | null>[] = [];
        const other = serve((request) => {
            received.push({
                authorization: request.headers.get("authorization"),
                apiKey: request.headers.get("x-api-key"),
                cookie: request.headers.get("cookie"),
                accept: request.headers.get("accept"),
            });
            return new Response("other origin");
        });
        const first = serve(() => Response.redirect(`${other.url}/collect`, 307));

        const response = await safeFetch(first.url, {
            allowPrivate: true,
            headers: { authorization: "Bearer secret", "x-api-key": "secret", cookie: "a=b", accept: "application/json" },
        });
        expect(await response.text()).toBe("other origin");
        expect(received).toEqual([{ authorization: null, apiKey: null, cookie: null, accept: "application/json" }]);
    });

    test("gives up on a server that sends no response", async () => {
        const silent = serve(() => new Promise<Response>(() => {}));
        const started = Date.now();

        expect(await failure(safeFetch(silent.url, { allowPrivate: true, timeoutMs: 150 }))).toBeInstanceOf(OutboundTimeoutError);
        expect(Date.now() - started).toBeLessThan(2000);
    });

    test("never repeats the query string in an error", async () => {
        const error = await failure(safeFetch("http://127.0.0.1:1/mcp?api_key=super-secret-123", { allowPrivate: true }));
        expect(error.message).toStartWith("HTTP request failed: ");
        expect(error.message).not.toContain("super-secret-123");

        const viaName = await failure(safeFetch("http://pinned.test:1/mcp?api_key=super-secret-123", { allowPrivate: true }));
        expect(viaName.message).not.toContain("super-secret-123");
        expect(viaName.message).not.toContain("api_key");
    });
});
