/** Settings read from the environment once, at first use. Tests replace them with `setEnv`. */
export interface Env {
    appName: string;
    /** Public base URL without a trailing slash, as browsers and agents reach this instance. */
    appUrl: string;
    /** 32-byte key that encrypts stored secrets. */
    appKey: Buffer;
    host: string;
    port: number;
    /** SQLite file, or `:memory:`. */
    databasePath: string;
    /** Directory for staged uploads. */
    storageDir: string;
    allowRegistration: boolean;
    allowedRegistrationDomains: string[];
    /** Lets MCP servers live on private or LAN addresses. Never applies to custom tool `ctx.fetch`. */
    allowPrivateUpstreamUrls: boolean;
    mcpRequire2026: boolean;
    auditLogRetentionDays: number;
    /** Number of reverse proxies in front, whose `X-Forwarded-For` entries are trusted. */
    trustedProxyHops: number;
    sso: SsoEnv;
}

export interface OAuthClientEnv {
    clientId: string;
    clientSecret: string;
}

export interface SsoEnv {
    google?: OAuthClientEnv;
    github?: OAuthClientEnv;
    microsoft?: OAuthClientEnv & { tenant: string };
    oidc?: OAuthClientEnv & {
        displayName: string;
        issuerUrl: string;
        authorizeUrl?: string;
        tokenUrl?: string;
        userinfoUrl?: string;
        jwksUrl?: string;
    };
}

function flag(value: string | undefined, fallback: boolean): boolean {
    if (value === undefined || value === "") return fallback;
    return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

function client(prefix: string, source: NodeJS.ProcessEnv): OAuthClientEnv | undefined {
    const clientId = source[`${prefix}_CLIENT_ID`];
    const clientSecret = source[`${prefix}_CLIENT_SECRET`];
    return clientId && clientSecret ? { clientId, clientSecret } : undefined;
}

/** Decodes `APP_KEY`: `base64:<32 bytes>`, as `docker run --rm mcp-manager:local key:generate` prints it. */
export function parseAppKey(raw: string | undefined): Buffer {
    if (!raw) {
        throw new Error("APP_KEY is not set. Generate one with `docker run --rm mcp-manager:local key:generate`.");
    }
    const key = Buffer.from(raw.replace(/^base64:/, ""), "base64");
    if (key.length !== 32) {
        throw new Error("APP_KEY must be 32 bytes, base64 encoded. Generate one with `docker run --rm mcp-manager:local key:generate`.");
    }
    return key;
}

export function readEnv(source: NodeJS.ProcessEnv = process.env): Env {
    const google = client("GOOGLE", source);
    const github = client("GITHUB", source);
    const microsoft = client("MICROSOFT", source);
    const oidc = client("OIDC", source);

    return {
        appName: source.APP_NAME || "mcp-manager",
        appUrl: (source.APP_URL || "http://localhost:8000").replace(/\/+$/, ""),
        appKey: parseAppKey(source.APP_KEY),
        host: source.SERVER_HOST || "0.0.0.0",
        port: Number(source.SERVER_PORT || source.PORT || 8000),
        databasePath: source.DATABASE_PATH || "storage/database.sqlite",
        storageDir: source.STORAGE_DIR || "storage",
        allowRegistration: flag(source.ALLOW_REGISTRATION, true),
        allowedRegistrationDomains: (source.ALLOWED_REGISTRATION_DOMAINS || "")
            .split(",")
            .map((domain) => domain.trim().toLowerCase())
            .filter(Boolean),
        allowPrivateUpstreamUrls: flag(source.ALLOW_PRIVATE_UPSTREAM_URLS, false),
        mcpRequire2026: flag(source.MCP_REQUIRE_2026, false),
        auditLogRetentionDays: Number(source.AUDIT_LOG_RETENTION_DAYS || 90),
        trustedProxyHops: Number(source.TRUSTED_PROXY_HOPS || 0),
        sso: {
            google,
            github,
            microsoft: microsoft && { ...microsoft, tenant: source.MICROSOFT_TENANT || "common" },
            oidc:
                oidc && source.OIDC_ISSUER_URL
                    ? {
                          ...oidc,
                          displayName: source.OIDC_DISPLAY_NAME || "SSO",
                          issuerUrl: source.OIDC_ISSUER_URL,
                          authorizeUrl: source.OIDC_AUTHORIZE_URL || undefined,
                          tokenUrl: source.OIDC_TOKEN_URL || undefined,
                          userinfoUrl: source.OIDC_USERINFO_URL || undefined,
                          jwksUrl: source.OIDC_JWKS_URL || undefined,
                      }
                    : undefined,
        },
    };
}

let current: Env | undefined;

export function env(): Env {
    current ??= readEnv();
    return current;
}

export function setEnv(next: Env): void {
    current = next;
}
