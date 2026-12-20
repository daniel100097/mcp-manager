import { and, asc, desc, eq, ne } from "drizzle-orm";
import { z } from "zod";
import { checkSchema, JsToolError } from "../custom-tools/runtime";
import { type CustomTool, credentials, customToolCredentials, customTools, db, isUniqueViolation, mcpAssignments, mcpTools } from "../db";
import { placements } from "../domain/assignments";
import { extractUploadFields } from "../domain/custom-tools";
import { customToolExposedName, MAX_EXPOSED_NAME_LEN } from "../domain/naming";
import { normalizeAllowedHosts, normalizeCredentialAlias, normalizeCustomToolSlug, normalizeServerSlug } from "../domain/slugs";
import { rateLimiter } from "../rate-limit";
import { invalid, protectedProcedure, router } from "../trpc";
import { refreshToolNames } from "../upstream/sync";
import { ownedCustomTool, recordId, staticCredentialOptions, throttle } from "./shared";

const schemaChecks = rateLimiter(60);
const MAX_CODE_BYTES = 65_536;
const MAX_SCHEMA_BYTES = 65_536;
const MAX_BINDINGS = 16;

const NAME_RULE = "Name is required and must be at most 120 characters.";
const DESCRIPTION_RULE = "Description is required and must be at most 1000 characters.";
const TIMEOUT_RULE = "Timeout must be between 1,000 and 30,000 ms.";
const MEMORY_RULE = "Memory limit must be between 4 and 64 MB.";
const SCHEMA_RULE = "Input schema must be at most 64 KB.";

const credentialBinding = z.object({ alias: z.string(), credentialId: recordId });
type CredentialBinding = z.infer<typeof credentialBinding>;

/** What `create` and `update` check alike before looking at a tool's slug, prefix, code, schema, hosts and bindings. */
const field = {
    name: z.string(NAME_RULE).trim().min(1, NAME_RULE).max(120, NAME_RULE),
    description: z.string(DESCRIPTION_RULE).trim().min(1, DESCRIPTION_RULE).max(1000, DESCRIPTION_RULE),
    // The limit is on the schema as stored (see parseInputSchema). This only refuses a huge text before it is parsed.
    inputSchemaJson: z.string().max(4 * MAX_SCHEMA_BYTES, SCHEMA_RULE),
    allowedHosts: z.string().max(4096, "Allowed hosts must be at most 4,096 characters."),
    timeoutMs: z.number().int().min(1_000, TIMEOUT_RULE).max(30_000, TIMEOUT_RULE),
    memoryLimitMb: z.number().int().min(4, MEMORY_RULE).max(64, MEMORY_RULE),
    credentialBindings: z.array(credentialBinding).max(MAX_BINDINGS, `A custom tool can bind at most ${MAX_BINDINGS} credentials.`),
};

/** The source is stored exactly as written. */
function validCode(code: string): string {
    if (!code.trim() || Buffer.byteLength(code) > MAX_CODE_BYTES) {
        invalid("code", "JavaScript source code is required and must be at most 64 KB.");
    }
    return code;
}

function validAllowedHosts(raw: string): string[] {
    const hosts = normalizeAllowedHosts(raw);
    if (!hosts.ok) invalid("allowedHosts", hosts.message);
    return hosts.value;
}

async function parseInputSchema(userId: number, raw: string): Promise<Record<string, unknown>> {
    if (!raw.trim()) return { type: "object", properties: {} };

    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (error) {
        invalid("inputSchemaJson", `Invalid JSON Schema: ${error instanceof Error ? error.message : error}`);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        invalid("inputSchemaJson", "Input schema must be a JSON object.");
    }
    const schema = parsed as Record<string, unknown>;
    // Measured as stored: the editor sends a saved schema back indented, which must not push it over the limit.
    if (Buffer.byteLength(JSON.stringify(schema)) > MAX_SCHEMA_BYTES) invalid("inputSchemaJson", SCHEMA_RULE);

    await throttle(schemaChecks, userId);
    try {
        await checkSchema(userId, schema);
    } catch (error) {
        if (!(error instanceof JsToolError) || error.kind === "internal") throw error;
        if (error.kind === "timeout") invalid("inputSchemaJson", "Input schema is too complex to validate.");
        invalid("inputSchemaJson", error.message);
    }

    return schema;
}

/**
 * Normalizes a submitted tool prefix like a server's; empty means none. `custom` stays available here,
 * since custom tools have always been named `custom__<slug>`.
 */
function validToolPrefix(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed) return "";
    if (trimmed.toLowerCase() === "custom") return "custom";

    const normalized = normalizeServerSlug(trimmed);
    if (!normalized.ok) invalid("toolPrefix", normalized.message.replace("Slug", "Prefix"));
    return normalized.value;
}

/** The gateway name for `toolPrefix` and `slug`, as long as no MCP tool or other custom tool of the user goes by it. */
function availableExposedName(userId: number, toolPrefix: string, slug: string, customToolId?: number): string {
    const exposedName = customToolExposedName(toolPrefix, slug);
    if (exposedName.length > MAX_EXPOSED_NAME_LEN) {
        invalid("toolPrefix", `Prefix and slug together make \`${exposedName}\`, longer than ${MAX_EXPOSED_NAME_LEN} characters.`);
    }

    const mcpTool = db
        .select({ id: mcpTools.id })
        .from(mcpTools)
        .where(and(eq(mcpTools.userId, userId), eq(mcpTools.exposedName, exposedName)))
        .get();
    const otherCustomTool = db
        .select({ id: customTools.id })
        .from(customTools)
        .where(
            and(
                eq(customTools.userId, userId),
                eq(customTools.exposedName, exposedName),
                customToolId === undefined ? undefined : ne(customTools.id, customToolId),
            ),
        )
        .get();
    if (mcpTool || otherCustomTool) invalid("toolPrefix", `A tool named \`${exposedName}\` already exists. Pick another prefix.`);

    return exposedName;
}

/**
 * Checks the credentials a tool's code may use by alias. Only static secrets that name the hosts they may
 * be sent to can be bound, and only to a tool that names its hosts too.
 */
function validBindings(userId: number, bindings: CredentialBinding[], toolHasAllowedHosts: boolean): CredentialBinding[] {
    if (bindings.length === 0) return [];
    if (!toolHasAllowedHosts) {
        invalid("allowedHosts", "Configure at least one allowed host when binding credentials to a custom tool.");
    }

    const aliases = new Set<string>();
    return bindings.map((binding) => {
        const alias = normalizeCredentialAlias(binding.alias);
        if (!alias.ok) invalid("credentialBindings", alias.message);
        if (aliases.has(alias.value)) invalid("credentialBindings", `Duplicate credential alias \`${alias.value}\`.`);
        aliases.add(alias.value);

        const credential = db
            .select()
            .from(credentials)
            .where(and(eq(credentials.id, binding.credentialId), eq(credentials.userId, userId)))
            .get();
        if (!credential) invalid("credentialBindings", `Credential for alias \`${alias.value}\` was not found.`);
        if (credential.kind !== "static_secret") {
            invalid(
                "credentialBindings",
                `Credential \`${credential.name}\` is an OAuth credential; only static credentials can be bound to custom tools.`,
            );
        }
        if (credential.allowedHosts.length === 0) {
            invalid(
                "credentialBindings",
                `Credential \`${credential.name}\` must define Allowed Hosts before it can be bound to a custom tool.`,
            );
        }

        return { alias: alias.value, credentialId: credential.id };
    });
}

function toolSummary(tool: CustomTool) {
    return {
        id: tool.id,
        name: tool.name,
        slug: tool.slug,
        toolPrefix: tool.toolPrefix,
        exposedName: tool.exposedName,
        description: tool.description,
        inputSchema: tool.inputSchema,
        allowedHosts: tool.allowedHosts,
        timeoutMs: tool.timeoutMs,
        memoryLimitMb: tool.memoryLimitMb,
        isEnabled: tool.isEnabled,
        uploadFields: extractUploadFields(tool.inputSchema),
        updatedAt: tool.updatedAt,
    };
}

export const customToolsRouter = router({
    list: protectedProcedure.query(({ ctx }) => {
        const bindingCounts = new Map<number, number>();
        const bindings = db
            .select({ customToolId: customToolCredentials.customToolId })
            .from(customToolCredentials)
            .where(eq(customToolCredentials.userId, ctx.user.id))
            .all();
        for (const binding of bindings) bindingCounts.set(binding.customToolId, (bindingCounts.get(binding.customToolId) ?? 0) + 1);

        return {
            tools: db
                .select()
                .from(customTools)
                .where(eq(customTools.userId, ctx.user.id))
                .orderBy(desc(customTools.createdAt), desc(customTools.id))
                .all()
                .map((tool) => ({ ...toolSummary(tool), credentialCount: bindingCounts.get(tool.id) ?? 0 })),
        };
    }),

    /** What the "new custom tool" form needs: the credentials a tool can bind. */
    createForm: protectedProcedure.query(({ ctx }) => ({ credentials: staticCredentialOptions(ctx.user.id) })),

    /** A custom tool's editor: its source, bound credentials, and where it is added. */
    get: protectedProcedure.input(z.object({ id: recordId })).query(({ ctx, input }) => {
        const tool = ownedCustomTool(ctx.user.id, input.id);

        return {
            tool: { ...toolSummary(tool), code: tool.code },
            bindings: db
                .select({
                    id: customToolCredentials.id,
                    alias: customToolCredentials.alias,
                    credentialId: customToolCredentials.credentialId,
                })
                .from(customToolCredentials)
                .where(and(eq(customToolCredentials.userId, ctx.user.id), eq(customToolCredentials.customToolId, tool.id)))
                .orderBy(asc(customToolCredentials.alias))
                .all(),
            credentials: staticCredentialOptions(ctx.user.id),
            placements: placements(ctx.user.id, { customToolId: tool.id }),
        };
    }),

    /** Creates a tool. `code` and `inputSchemaJson` are taken exactly as written. */
    create: protectedProcedure
        .input(
            z.object({
                name: field.name,
                slug: z.string().default(""),
                toolPrefix: z.string().default(""),
                description: field.description,
                inputSchemaJson: field.inputSchemaJson.default(""),
                code: z.string().default(""),
                allowedHosts: field.allowedHosts.default(""),
                timeoutMs: field.timeoutMs.default(15_000),
                memoryLimitMb: field.memoryLimitMb.default(16),
                isEnabled: z.boolean().default(true),
                credentialBindings: field.credentialBindings.default([]),
            }),
        )
        .mutation(async ({ ctx, input }) => {
            const userId = ctx.user.id;
            const slug = normalizeCustomToolSlug(input.slug);
            if (!slug.ok) invalid("slug", slug.message);
            const toolPrefix = validToolPrefix(input.toolPrefix);
            const code = validCode(input.code);
            const inputSchema = await parseInputSchema(userId, input.inputSchemaJson);
            const exposedName = availableExposedName(userId, toolPrefix, slug.value);
            const allowedHosts = validAllowedHosts(input.allowedHosts);
            const bindings = validBindings(userId, input.credentialBindings, allowedHosts.length > 0);

            try {
                const tool = db.transaction((tx) => {
                    const created = tx
                        .insert(customTools)
                        .values({
                            userId,
                            name: input.name,
                            slug: slug.value,
                            toolPrefix,
                            exposedName,
                            description: input.description,
                            inputSchema,
                            code,
                            allowedHosts,
                            timeoutMs: input.timeoutMs,
                            memoryLimitMb: input.memoryLimitMb,
                            isEnabled: input.isEnabled,
                        })
                        .returning()
                        .get();
                    for (const binding of bindings) {
                        tx.insert(customToolCredentials)
                            .values({ userId, customToolId: created.id, ...binding })
                            .run();
                    }
                    return created;
                });
                return { id: tool.id, message: `Custom tool "${tool.name}" created.` };
            } catch (error) {
                if (isUniqueViolation(error)) invalid("slug", "You already have a custom tool with this slug or name.");
                throw error;
            }
        }),

    /** Changes the fields that are given. The slug never changes; `credentialBindings` replaces all bindings. */
    update: protectedProcedure
        .input(
            z.object({
                id: recordId,
                name: field.name.optional(),
                toolPrefix: z.string().optional(),
                description: field.description.optional(),
                inputSchemaJson: field.inputSchemaJson.optional(),
                code: z.string().optional(),
                allowedHosts: field.allowedHosts.optional(),
                timeoutMs: field.timeoutMs.optional(),
                memoryLimitMb: field.memoryLimitMb.optional(),
                isEnabled: z.boolean().optional(),
                credentialBindings: field.credentialBindings.optional(),
            }),
        )
        .mutation(async ({ ctx, input }) => {
            const userId = ctx.user.id;
            let tool = ownedCustomTool(userId, input.id);
            let inputSchema = tool.inputSchema;
            if (input.inputSchemaJson !== undefined) {
                inputSchema = await parseInputSchema(userId, input.inputSchemaJson);
                // Another request may have edited or deleted the tool during validation.
                tool = ownedCustomTool(userId, input.id);
            }

            const toolPrefix = input.toolPrefix === undefined ? tool.toolPrefix : validToolPrefix(input.toolPrefix);
            const exposedName = availableExposedName(userId, toolPrefix, tool.slug, tool.id);
            const code = input.code === undefined ? tool.code : validCode(input.code);
            const allowedHosts = input.allowedHosts === undefined ? tool.allowedHosts : validAllowedHosts(input.allowedHosts);

            const ownBindings = and(eq(customToolCredentials.userId, userId), eq(customToolCredentials.customToolId, tool.id));
            const bindings = input.credentialBindings && validBindings(userId, input.credentialBindings, allowedHosts.length > 0);
            if (!bindings && allowedHosts.length === 0) {
                const bound = db.select({ id: customToolCredentials.id }).from(customToolCredentials).where(ownBindings).get();
                if (bound) invalid("allowedHosts", "Allowed hosts cannot be empty while credentials are bound.");
            }

            db.transaction((tx) => {
                tx.update(customTools)
                    .set({
                        name: input.name ?? tool.name,
                        toolPrefix,
                        exposedName,
                        description: input.description ?? tool.description,
                        inputSchema,
                        code,
                        allowedHosts,
                        timeoutMs: input.timeoutMs ?? tool.timeoutMs,
                        memoryLimitMb: input.memoryLimitMb ?? tool.memoryLimitMb,
                        isEnabled: input.isEnabled ?? tool.isEnabled,
                    })
                    .where(and(eq(customTools.userId, userId), eq(customTools.id, tool.id)))
                    .run();

                if (bindings) {
                    tx.delete(customToolCredentials).where(ownBindings).run();
                    for (const binding of bindings) {
                        tx.insert(customToolCredentials)
                            .values({ userId, customToolId: tool.id, ...binding })
                            .run();
                    }
                }
            });
            // A name this tool gave up may now go back to an MCP tool that was named around it.
            refreshToolNames(userId);

            return { message: "Custom tool updated." };
        }),

    delete: protectedProcedure.input(z.object({ id: recordId })).mutation(({ ctx, input }) => {
        const tool = ownedCustomTool(ctx.user.id, input.id);

        db.transaction((tx) => {
            tx.delete(mcpAssignments)
                .where(and(eq(mcpAssignments.userId, ctx.user.id), eq(mcpAssignments.customToolId, tool.id)))
                .run();
            tx.delete(customTools)
                .where(and(eq(customTools.userId, ctx.user.id), eq(customTools.id, tool.id)))
                .run();
        });
        refreshToolNames(ctx.user.id);

        return { message: `Custom tool "${tool.name}" deleted.` };
    }),
});
