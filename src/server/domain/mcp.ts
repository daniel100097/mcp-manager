import { type CallToolResult, SERVER_INFO_META_KEY, type Server } from "@modelcontextprotocol/server";

/** Each hop identifies itself to its own client. Keep the tool's application metadata. */
export function forwardToolResult(server: Server, result: CallToolResult): CallToolResult {
    if (result._meta && SERVER_INFO_META_KEY in result._meta) {
        const { [SERVER_INFO_META_KEY]: _upstream, ...meta } = result._meta;
        result = { ...result, _meta: Object.keys(meta).length ? meta : undefined };
    }
    return server.projectCallToolResult(result, undefined);
}
