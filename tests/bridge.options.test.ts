import { expect, test } from "bun:test";
import { parseOptions, USAGE } from "../src/bridge/options";
import { identityHeaders } from "../src/bridge/remote";

const noEnv = () => undefined;

test("bridge options prefer flags over environment and accept the mcp endpoint url", () => {
    const env = (name: string) =>
        ({
            MCP_MANAGER_URL: "https://mcp.example.com/mcp/",
            MCP_MANAGER_TOKEN: "mcpm_mt_from_env",
            MCP_MANAGER_PROJECT: "acme-api",
        })[name];

    const options = parseOptions(["--token=mcpm_mt_flag", "--agent", "codex"], env);
    expect(options).toEqual({
        url: "https://mcp.example.com",
        token: "mcpm_mt_flag",
        agent: "codex",
        project: "acme-api",
        projectPath: null,
    });

    expect(() => parseOptions([], noEnv)).toThrow("Set --url or MCP_MANAGER_URL");

    // The remote refuses clients it cannot name, so the bridge does not start without an agent name.
    expect(() => parseOptions(["--token=mcpm_mt_flag"], env)).toThrow("--agent");
    expect(() => parseOptions(["--agent", "codex", "--url", "ftp://mcp.example.com"], env)).toThrow("must be an http(s) URL");
    expect(() => parseOptions(["--agent", "codex", "--url", "not a url"], env)).toThrow("is not a valid URL");
});

test("bridge options explain what is wrong with the command line", () => {
    expect(() => parseOptions(["--verbose"], noEnv)).toThrow(`Unknown option \`--verbose\`.\n\n${USAGE}`);
    expect(() => parseOptions(["--url"], noEnv)).toThrow(`Option \`--url\` needs a value.\n\n${USAGE}`);
    expect(() => parseOptions(["--url", "https://mcp.example.com"], noEnv)).toThrow("Set --token or MCP_MANAGER_TOKEN");
    expect(() => parseOptions(["--url", "https://mcp.example.com", "--token", "mcpm_mt_x"], noEnv)).toThrow(
        "Set --agent or MCP_MANAGER_AGENT to the name of the connecting agent, e.g. claude-code.",
    );
});

test("bridge options trim values, ignore blank ones and keep a base path", () => {
    const base = ["--token", " mcpm_mt_x ", "--agent=claude-code", "--project", "  "];
    const url = (raw: string) => parseOptions([...base, "--url", raw], noEnv).url;

    expect(parseOptions([...base, "--url", "http://localhost:8000"], noEnv)).toEqual({
        url: "http://localhost:8000",
        token: "mcpm_mt_x",
        agent: "claude-code",
        project: null,
        projectPath: null,
    });
    expect(url("https://example.com:8443/tools/mcp?agent=codex")).toBe("https://example.com:8443/tools");
    expect(url("https://example.com:443/tools/")).toBe("https://example.com/tools");
    expect(url("HTTPS://Example.com/mcp")).toBe("https://example.com");
    // Only the first `=` separates a flag from its value.
    expect(parseOptions([...base, "--url=https://example.com/base?x=y"], noEnv).url).toBe("https://example.com/base");
});

test("bridge identifies itself with the machine token, agent and project", () => {
    const options = {
        url: "https://mcp.example.com",
        token: "mcpm_mt_x",
        agent: "codex",
        project: "acme-api",
        projectPath: "/work/acme-api",
    };

    expect(identityHeaders(options)).toEqual({
        authorization: "Bearer mcpm_mt_x",
        "user-agent": expect.stringMatching(/^mcp-manager-bridge\/\d+\.\d+\.\d+$/),
        "x-mcp-bridge": expect.stringMatching(/^\d+\.\d+\.\d+$/),
        "x-mcp-agent": "codex",
        "x-mcp-project": "acme-api",
        "x-mcp-project-path": "/work/acme-api",
    });

    // A path that cannot be a header value is only a display hint, so it is left out.
    const unnamed = identityHeaders({ ...options, project: null, projectPath: "/work/grüße" });
    expect(Object.keys(unnamed)).toEqual(["authorization", "user-agent", "x-mcp-bridge", "x-mcp-agent"]);
    expect(() => identityHeaders({ ...options, token: "mcpm_mt_\n" })).toThrow("the machine token contains invalid characters");
});
