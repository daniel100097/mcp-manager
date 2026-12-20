import { type CallToolResult, SERVER_INFO_META_KEY, type Server, UriTemplate } from "@modelcontextprotocol/server";

/** Match only advertised templates. Limit the SDK's generated expression to independent path segments. */
export function matchesResourceTemplate(template: string, uri: string): boolean {
    if (template.length > 2048 || uri.length > 4096 || !/^[a-z][a-z0-9+.-]*:/i.test(template)) return false;
    if (/[\s\\{}]/.test(uri) || /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$|[?#])|%(?:2f|5c|00)/i.test(uri)) return false;
    const expressions = [...template.matchAll(/\{([^{}]+)\}/g)];
    if (!expressions.length || expressions.length > 16) return false;
    let end = 0;
    for (const { index, 0: expression, 1: variable } of expressions) {
        const literal = template.slice(end, index);
        if (/[{}]/.test(literal)) return false;
        const query = /^[?&][\w.%-]+(?:,[\w.%-]+)*$/.test(variable!);
        if (!query && !/^[+#./]?[\w.%-]+\*?$/.test(variable!)) return false;
        if (end && !literal.includes("/") && !expression.startsWith("{/") && !query) return false;
        end = index + expression.length;
        if ((query || expression.startsWith("{+") || expression.startsWith("{#")) && end !== template.length) return false;
    }
    if (/[{}]/.test(template.slice(end))) return false;
    try {
        return !!new UriTemplate(template).match(uri);
    } catch {
        return false;
    }
}

/** Each hop identifies itself to its own client. Keep the tool's application metadata. */
export function forwardToolResult(server: Server, result: CallToolResult): CallToolResult {
    if (result._meta && SERVER_INFO_META_KEY in result._meta) {
        const { [SERVER_INFO_META_KEY]: _upstream, ...meta } = result._meta;
        result = { ...result, _meta: Object.keys(meta).length ? meta : undefined };
    }
    return server.projectCallToolResult(result, undefined);
}
