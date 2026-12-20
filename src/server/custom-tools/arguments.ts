import Ajv, { MissingRefError } from "ajv";
import Ajv2019 from "ajv/dist/2019";
import Ajv2020 from "ajv/dist/2020";
import { configError, JsToolError, type SandboxJob, type SchemaJob } from "./job";

const MAX_REPORTED_ERRORS = 5;

/** Only synchronous compilation is allowed. Ajv resolves references inside the schema without fetching anything. */
export function checkArguments(job: SchemaJob | SandboxJob): void {
    const { inputSchema, args } = job;
    const upstream = !("code" in job) && args !== undefined;
    const draft = typeof inputSchema.$schema === "string" ? inputSchema.$schema : "";
    const Validator = /draft-0[467]/.test(draft) ? Ajv : draft.includes("2019-09") ? Ajv2019 : Ajv2020;
    let validate: ReturnType<Ajv["compile"]>;
    try {
        validate = new Validator({ strict: false, allErrors: !upstream, validateFormats: false }).compile(inputSchema);
        if ("$async" in validate) throw new Error("Async JSON Schemas are not supported.");
    } catch (error) {
        // A server whose schema the tester cannot compile still gets to validate its own arguments.
        if (upstream) return;
        if (error instanceof MissingRefError && !error.missingRef.startsWith("#")) {
            throw configError(`External \`$ref\` \`${error.missingRef}\` is not allowed; only local \`#/...\` references are permitted.`);
        }
        throw configError(error instanceof Error ? error.message : "Invalid JSON Schema definition.");
    }
    if (args === undefined || validate(args)) return;

    const problem = (validate.errors ?? [])
        .slice(0, MAX_REPORTED_ERRORS)
        .map((error) => `${error.instancePath || "arguments"} ${error.message ?? "is invalid"}`)
        .join("; ");
    throw new JsToolError("invalid_arguments", `Argument validation failed: ${problem}`);
}
