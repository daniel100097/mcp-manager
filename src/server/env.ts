import { z } from "zod";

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
    toolSyncIntervalHours: number;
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

// The spellings that have always meant true, and their opposites. Any other word stops the start: zod's own
// list would also read `y` and `enabled` as true, which meant false here.
const flag = z
    .string()
    .trim()
    .pipe(z.stringbool({ truthy: ["1", "true", "yes", "on"], falsy: ["0", "false", "no", "off"] }));
const count = z.coerce.number().int().min(0);
const port = count.max(65535);
const optionalText = z.string().optional();

/** Every variable but `APP_KEY`, which `parseAppKey` decodes. `readEnv` drops empty values first, so they count as unset. */
const variables = z.object({
    APP_NAME: z.string().default("mcp-manager"),
    // Without the protocol, `z.url()` passes `localhost:8000` and `mailto:a@b.c`: both have a scheme.
    APP_URL: z
        .url({ protocol: /^https?$/, error: "Must be an http:// or https:// URL, such as https://mcp.example.com" })
        .refine((raw) => {
            const url = URL.parse(raw);
            if (!url) return false;
            return !url.username && !url.password && !url.search && !url.hash && /^\/+$/.test(url.pathname);
        }, "Use an origin without credentials, path, query or fragment.")
        .default("http://localhost:8000"),
    SERVER_HOST: z.string().default("0.0.0.0"),
    SERVER_PORT: port.optional(),
    PORT: port.default(8000),
    DATABASE_PATH: z.string().default("storage/database.sqlite"),
    STORAGE_DIR: z.string().default("storage"),
    ALLOW_REGISTRATION: flag.default(true),
    ALLOWED_REGISTRATION_DOMAINS: z.string().default(""),
    ALLOW_PRIVATE_UPSTREAM_URLS: flag.default(false),
    MCP_REQUIRE_2026: flag.default(false),
    AUDIT_LOG_RETENTION_DAYS: count.min(1).max(36500).default(90),
    TOOL_SYNC_INTERVAL_HOURS: count.max(8760).default(24),
    TRUSTED_PROXY_HOPS: count.default(0),
    GOOGLE_CLIENT_ID: optionalText,
    GOOGLE_CLIENT_SECRET: optionalText,
    GITHUB_CLIENT_ID: optionalText,
    GITHUB_CLIENT_SECRET: optionalText,
    MICROSOFT_CLIENT_ID: optionalText,
    MICROSOFT_CLIENT_SECRET: optionalText,
    MICROSOFT_TENANT: z.string().default("common"),
    OIDC_CLIENT_ID: optionalText,
    OIDC_CLIENT_SECRET: optionalText,
    OIDC_DISPLAY_NAME: z.string().default("SSO"),
    OIDC_ISSUER_URL: optionalText,
    OIDC_AUTHORIZE_URL: optionalText,
    OIDC_TOKEN_URL: optionalText,
    OIDC_USERINFO_URL: optionalText,
    OIDC_JWKS_URL: optionalText,
});

const client = (clientId?: string, clientSecret?: string): OAuthClientEnv | undefined =>
    clientId && clientSecret ? { clientId, clientSecret } : undefined;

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
    const appKey = parseAppKey(source.APP_KEY);

    // docker-compose.yml passes unset variables as empty strings, and `.env.example` has bare `KEY=` lines.
    const set = Object.fromEntries(Object.entries(source).filter(([, value]) => value !== ""));
    const parsed = variables.safeParse(set);
    if (!parsed.success) throw new Error(`Invalid environment variables:\n${z.prettifyError(parsed.error)}`);
    const vars = parsed.data;

    const microsoft = client(vars.MICROSOFT_CLIENT_ID, vars.MICROSOFT_CLIENT_SECRET);
    const oidc = client(vars.OIDC_CLIENT_ID, vars.OIDC_CLIENT_SECRET);

    return {
        appName: vars.APP_NAME,
        appUrl: vars.APP_URL.replace(/\/+$/, ""),
        appKey,
        host: vars.SERVER_HOST,
        port: vars.SERVER_PORT ?? vars.PORT,
        databasePath: vars.DATABASE_PATH,
        storageDir: vars.STORAGE_DIR,
        allowRegistration: vars.ALLOW_REGISTRATION,
        allowedRegistrationDomains: vars.ALLOWED_REGISTRATION_DOMAINS.split(",")
            .map((domain) => domain.trim().toLowerCase())
            .filter(Boolean),
        allowPrivateUpstreamUrls: vars.ALLOW_PRIVATE_UPSTREAM_URLS,
        mcpRequire2026: vars.MCP_REQUIRE_2026,
        auditLogRetentionDays: vars.AUDIT_LOG_RETENTION_DAYS,
        toolSyncIntervalHours: vars.TOOL_SYNC_INTERVAL_HOURS,
        trustedProxyHops: vars.TRUSTED_PROXY_HOPS,
        sso: {
            google: client(vars.GOOGLE_CLIENT_ID, vars.GOOGLE_CLIENT_SECRET),
            github: client(vars.GITHUB_CLIENT_ID, vars.GITHUB_CLIENT_SECRET),
            microsoft: microsoft && { ...microsoft, tenant: vars.MICROSOFT_TENANT },
            oidc:
                oidc && vars.OIDC_ISSUER_URL
                    ? {
                          ...oidc,
                          displayName: vars.OIDC_DISPLAY_NAME,
                          issuerUrl: vars.OIDC_ISSUER_URL,
                          authorizeUrl: vars.OIDC_AUTHORIZE_URL,
                          tokenUrl: vars.OIDC_TOKEN_URL,
                          userinfoUrl: vars.OIDC_USERINFO_URL,
                          jwksUrl: vars.OIDC_JWKS_URL,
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
