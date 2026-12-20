/** Staging and forwarding must agree on what is safe to put into a multipart header. */
export const isUploadMimeType = (value: string): boolean => value.length <= 120 && /^[\w.+-]+\/[\w.+-]+$/.test(value);

type Schema = Record<string, unknown>;

function properties(schema: Schema): Record<string, Schema> {
    const props = schema.properties;
    return props && typeof props === "object" && !Array.isArray(props) ? (props as Record<string, Schema>) : {};
}

/** Top-level parameters that take a staged file upload. */
export function extractUploadFields(schema: Schema): string[] {
    return Object.entries(properties(schema))
        .filter(([, definition]) => definition?.["x-mcp-upload"] === true)
        .map(([name]) => name)
        .sort();
}

/** The schema as agents see it: without the internal upload markers. */
export function wireInputSchema(schema: Schema): Schema {
    const props = properties(schema);
    if (Object.keys(props).length === 0) return schema;

    const stripped = Object.fromEntries(
        Object.entries(props).map(([name, definition]) => {
            if (!definition || typeof definition !== "object") return [name, definition];
            const { "x-mcp-upload": _marker, ...rest } = definition;
            return [name, rest];
        }),
    );
    return { ...schema, properties: stripped };
}
