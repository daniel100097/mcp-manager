import { ProtocolError, type Tool } from "@modelcontextprotocol/client";
import { version } from "../../package.json";

export const BRIDGE_NAME = "mcp-manager-bridge";
export const BRIDGE_VERSION: string = version;

export type ToolDefinition = Tool;

export function describeError(error: unknown): string {
    if (error instanceof ProtocolError) return `Mcp error: ${error.code}: ${error.message.replace(/^MCP error -?\d+: /, "")}`;
    return error instanceof Error ? error.message : String(error);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
