import Ajv from "ajv";
import Ajv2019 from "ajv/dist/2019";
import Ajv2020 from "ajv/dist/2020";

const MAX_REPORTED_ERRORS = 5;

/** Rejects JSON Schemas that reference anything outside themselves (`$ref` not starting with `#/`). Returns the problem or null. */
export function rejectExternalSchemaRefs(schema: unknown): string | null {
    if (Array.isArray(schema)) {
        for (const item of schema) {
            const problem = rejectExternalSchemaRefs(item);
            if (problem) return problem;
        }
        return null;
    }
    if (schema === null || typeof schema !== "object") return null;

    const fields = schema as Record<string, unknown>;
    if ("$ref" in fields) {
        const ref = fields.$ref;
        if (typeof ref !== "string") return "`$ref` must be a local JSON Pointer string starting with `#/`.";
        if (ref !== "#" && !ref.startsWith("#/")) {
            return `External \`$ref\` \`${ref}\` is not allowed; only local \`#/...\` references are permitted.`;
        }
    }
    for (const value of Object.values(fields)) {
        const problem = rejectExternalSchemaRefs(value);
        if (problem) return problem;
    }
    return null;
}

/** The validator for the JSON Schema dialect a schema declares. Tools that declare none use 2020-12, as MCP does. */
function validatorFor(schema: Record<string, unknown>) {
    const dialect = typeof schema.$schema === "string" ? schema.$schema : "";
    const options = { strict: false, allErrors: true, validateFormats: false } as const;

    if (dialect.includes("draft-07") || dialect.includes("draft-06") || dialect.includes("draft-04")) return new Ajv(options);
    if (dialect.includes("2019-09")) return new Ajv2019(options);
    return new Ajv2020(options);
}

/**
 * Checks tool arguments against the tool's input schema. Returns what is wrong, or null.
 *
 * A schema that cannot be used (one with outside references, which are never fetched, or one that does
 * not compile) is skipped: the server that published it is the one to judge its arguments.
 */
export function validateArguments(schema: Record<string, unknown>, args: Record<string, unknown>): string | null {
    if (rejectExternalSchemaRefs(schema) !== null) return null;

    let validate: ReturnType<Ajv["compile"]>;
    try {
        validate = validatorFor(schema).compile(schema);
    } catch {
        return null;
    }
    if (validate(args)) return null;

    return (validate.errors ?? [])
        .slice(0, MAX_REPORTED_ERRORS)
        .map((error) => `${error.instancePath || "arguments"} ${error.message ?? "is invalid"}`)
        .join("; ");
}
