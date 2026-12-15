import { Client, SdkHttpError, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { BRIDGE_NAME, BRIDGE_VERSION } from "./mcp";

// Above the gateway's own 90 second limit, so its timeout error reaches the agent instead of ours.
export const REQUEST_TIMEOUT_MS = 100_000;

export async function connectGateway(baseUrl: string, headers: Record<string, string>): Promise<Client> {
    const client = new Client({ name: BRIDGE_NAME, version: BRIDGE_VERSION }, { versionNegotiation: { mode: "auto" } });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers } });
    try {
        await client.connect(transport, { timeout: REQUEST_TIMEOUT_MS });
    } catch (error) {
        await client.close().catch(() => {});
        if (error instanceof SdkHttpError && error.status === 401 && typeof error.data.text === "string") {
            const reply = await new Response(error.data.text).json().catch(() => null);
            if (typeof reply?.error === "string") throw new Error(reply.error);
        }
        throw error;
    }
    return client;
}
