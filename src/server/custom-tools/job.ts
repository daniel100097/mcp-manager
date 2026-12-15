import type { ResolvedUploadFile } from "../uploads/service";

export type JsToolErrorKind = "invalid_arguments" | "config_error" | "concurrency_limit" | "timeout" | "runtime" | "internal";

export class JsToolError extends Error {
    constructor(
        public readonly kind: JsToolErrorKind,
        message: string,
    ) {
        super(message);
    }
}

export interface JsToolExecutionResult {
    value: unknown;
    consoleOutput: string | null;
    durationMs: number;
}

export interface SandboxJob {
    code: string;
    args: Record<string, unknown>;
    inputSchema: Record<string, unknown>;
    allowedHosts: string[];
    secrets: Map<string, { plaintext: string; allowedHosts: string[] }>;
    uploads: Map<string, ResolvedUploadFile>;
    allowLoopback: boolean;
    memoryLimitMb: number;
    timeoutMs: number;
    started: number;
}

export type SandboxMessage =
    | { type: "consumed"; ids: string[] }
    | { type: "result"; result: JsToolExecutionResult }
    | { type: "error"; kind: JsToolErrorKind; message: string };

export const configError = (message: string) => new JsToolError("config_error", `Custom tool configuration error: ${message}`);
export const runtimeError = (message: string) => new JsToolError("runtime", `Custom tool execution failed: ${message}`);
export const timeoutError = (timeoutMs: number) => new JsToolError("timeout", `Custom tool execution timed out after ${timeoutMs} ms`);
