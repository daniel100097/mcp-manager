import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { readEnv } from "../src/server/env";
import { TEST_APP_KEY } from "./setup";

const read = (variables: Record<string, string> = {}) => readEnv({ APP_KEY: TEST_APP_KEY, ...variables });
const shipped = (file: string) => readFileSync(join(import.meta.dir, "..", file), "utf8");

test("the defaults apply when nothing but the key is set", () => {
    expect(read()).toEqual({
        appName: "mcp-manager",
        appUrl: "http://localhost:8000",
        appKey: Buffer.alloc(32, 7),
        host: "0.0.0.0",
        port: 8000,
        databasePath: "storage/database.sqlite",
        storageDir: "storage",
        allowRegistration: true,
        allowedRegistrationDomains: [],
        allowPrivateUpstreamUrls: false,
        mcpRequire2026: false,
        auditLogRetentionDays: 90,
        toolSyncIntervalHours: 24,
        trustedProxyHops: 0,
        sso: {},
    });
});

test("a setting that cannot be read stops the start and names its variable", () => {
    expect(() => read({ AUDIT_LOG_RETENTION_DAYS: "90d" })).toThrow("at AUDIT_LOG_RETENTION_DAYS");
    expect(() => read({ TRUSTED_PROXY_HOPS: "1.5" })).toThrow("at TRUSTED_PROXY_HOPS");
    expect(() => read({ ALLOW_REGISTRATION: "enabled" })).toThrow("at ALLOW_REGISTRATION");
    expect(() => read({ SERVER_PORT: "http" })).toThrow("at SERVER_PORT");

    for (const url of [
        "mcp.example.com",
        "localhost:8000",
        "mailto:admin@example.com",
        "ftp://mcp.example.com",
        "https://example.com/nested",
        "https://user@host",
        "https://example.com/?token=test",
    ]) {
        expect(() => read({ APP_URL: url })).toThrow("at APP_URL");
    }
    expect(() => readEnv({ APP_URL: "mcp.example.com" })).toThrow("APP_KEY is not set");
});

test("an empty value counts as unset, as docker-compose.yml and .env.example pass it", () => {
    const names = [
        ...Object.keys(parseEnv(shipped(".env.example"))),
        ...Array.from(shipped("docker-compose.yml").matchAll(/^ +([A-Z0-9_]+): /gm), (match) => match[1]!),
        "PORT",
    ].filter((name) => name !== "APP_KEY");
    expect(names).toContain("OIDC_ISSUER_URL");
    expect(names).toContain("TRUSTED_PROXY_HOPS");

    expect(read(Object.fromEntries(names.map((name) => [name, ""])))).toEqual(read());
});

test("the values .env.example and docker-compose.yml ship are the defaults", () => {
    expect(read({ ...parseEnv(shipped(".env.example")), APP_KEY: TEST_APP_KEY })).toEqual(read());

    const composeDefaults = Array.from(shipped("docker-compose.yml").matchAll(/^ +([A-Z0-9_]+): '\$\{\1:-([^$}]*)\}'$/gm), (match) => [
        match[1]!,
        match[2]!,
    ]);
    expect(composeDefaults).toContainEqual(["AUDIT_LOG_RETENTION_DAYS", "90"]);
    expect(composeDefaults).toContainEqual(["OIDC_ISSUER_URL", ""]);
    expect(read(Object.fromEntries(composeDefaults))).toEqual(read());
});

test("switches read the usual spellings, whatever their case and the space around them", () => {
    for (const on of ["1", "true", "TRUE", "yes", "On", " true "]) expect(read({ MCP_REQUIRE_2026: on }).mcpRequire2026).toBe(true);
    for (const off of ["0", "false", "No", "OFF"]) expect(read({ ALLOW_REGISTRATION: off }).allowRegistration).toBe(false);
});

test("the address, port and sign-in providers are read as before", () => {
    expect(read({ APP_URL: "https://mcp.example.com//" }).appUrl).toBe("https://mcp.example.com");
    expect(read({ APP_URL: "http://127.0.0.1" }).appUrl).toBe("http://127.0.0.1");

    expect(read({ SERVER_PORT: "0", PORT: "3000" }).port).toBe(0);
    expect(read({ SERVER_PORT: "", PORT: "3000" }).port).toBe(3000);

    const settings = read({
        ALLOWED_REGISTRATION_DOMAINS: " Example.com, ,example.org",
        GOOGLE_CLIENT_ID: "google-id",
        GITHUB_CLIENT_ID: "github-id",
        GITHUB_CLIENT_SECRET: "github-secret",
        MICROSOFT_CLIENT_ID: "microsoft-id",
        MICROSOFT_CLIENT_SECRET: "microsoft-secret",
        OIDC_CLIENT_ID: "oidc-id",
        OIDC_CLIENT_SECRET: "oidc-secret",
        OIDC_ISSUER_URL: "https://id.example.com",
        OIDC_JWKS_URL: "",
    });
    expect(settings.allowedRegistrationDomains).toEqual(["example.com", "example.org"]);
    // A provider counts only with both its id and its secret, and OIDC only with an issuer as well.
    expect(settings.sso).toEqual({
        github: { clientId: "github-id", clientSecret: "github-secret" },
        microsoft: { clientId: "microsoft-id", clientSecret: "microsoft-secret", tenant: "common" },
        oidc: { clientId: "oidc-id", clientSecret: "oidc-secret", displayName: "SSO", issuerUrl: "https://id.example.com" },
    });
    expect(read({ OIDC_CLIENT_ID: "oidc-id", OIDC_CLIENT_SECRET: "oidc-secret" }).sso.oidc).toBeUndefined();
});
