import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { eq } from "drizzle-orm";
import { db, mcpServers } from "../src/server/db";
import { customToolExposedName, exposedToolNames } from "../src/server/domain/naming";
import { caller, createUser } from "./helpers";
import { createServer, expectInvalid, expectNotFound, stubExecutionCore } from "./helpers.app";

let core: ReturnType<typeof stubExecutionCore>;
beforeEach(() => {
    core = stubExecutionCore();
});
afterEach(() => mock.restore());

/** Names tools given as `[server slug, tool prefix, tool]`. */
function namesWithPrefixes(tools: [string, string, string][], taken: string[] = []): string[] {
    return exposedToolNames(
        tools.map(([serverSlug, toolPrefix, upstreamName]) => ({ serverSlug, toolPrefix, upstreamName })),
        new Set(taken),
    );
}

/** Names tools of servers without a tool prefix, given as `[server slug, tool]`. */
function names(tools: [string, string][], taken: string[] = []): string[] {
    return namesWithPrefixes(
        tools.map(([serverSlug, tool]) => [serverSlug, "", tool]),
        taken,
    );
}

test("tools keep their own name unless several servers have it", () => {
    expect(
        names([
            ["hostunlimited_netbird", "netbird-api.request"],
            ["youtrack", "list_issues"],
            ["linear", "list_issues"],
            ["linear", "create_issue"],
        ]),
    ).toEqual(["netbird_api_request", "youtrack__list_issues", "linear__list_issues", "create_issue"]);

    // A name that is in use elsewhere counts like a second tool of that name.
    expect(names([["vault", "echo"]], ["echo"])).toEqual(["vault__echo"]);
});

test("a server with a tool prefix has all its tools named after it", () => {
    expect(
        namesWithPrefixes([
            ["playwright", "pw", "browser_navigate"],
            ["playwright", "pw", "browser_click"],
            // SigNoz names its tools itself, so it is left without a prefix.
            ["signoz", "", "signoz_aggregate_traces"],
            // A prefixed tool never competes with an unprefixed one of the same name.
            ["other_browser", "", "browser_click"],
        ]),
    ).toEqual(["pw__browser_navigate", "pw__browser_click", "signoz_aggregate_traces", "browser_click"]);

    // A long prefix gives way to the tool name like a slug does.
    expect(namesWithPrefixes([["nb", "hostunlimited_netbird", "netbird_api_request"]])).toEqual(["hostunlimited__netbird_api_request"]);
});

test("a prefix that does not fit is shortened before the tool name is", () => {
    const taken = ["netbird_api_request", "netbird_api_list_setup_keys"];

    // Two characters too long: the prefix falls back to its first whole word.
    expect(names([["hostunlimited_netbird", "netbird_api_request"]], taken)).toEqual(["hostunlimited__netbird_api_request"]);

    // A prefix without a usable word break is simply cut.
    expect(names([["hostunlimitednetbird", "netbird_api_list_setup_keys"]], taken)).toEqual(["hostunlimit__netbird_api_list_setup_keys"]);

    // A shortened prefix never becomes one the gateway reserves for its own tools.
    const [reserved] = names([["custom_search_engine", "a_tool_name_that_is_rather_long"]], ["a_tool_name_that_is_rather_long"]);
    expect(reserved).toStartWith("custom_search_engine__");
    expect(reserved!.length).toBeLessThanOrEqual(40);
});

test("a tool name too long to keep is cut and stays unique", () => {
    const long = "netbird_api_list_all_setup_keys_for_account";
    const [named] = names([["hostunlimited_netbird", long]]);

    expect(named).toHaveLength(40);
    expect(named).toStartWith("hostunlimite__netbird_api_list_al");
    expect(names([["hostunlimited_netbird", long]])).toEqual([named!]);

    // Two long names that start alike still end up apart.
    const [first, second] = names([
        ["hostunlimited_netbird", `${long}_one`],
        ["hostunlimited_netbird", `${long}_two`],
    ]);
    expect(first).not.toBe(second);
});

test("every name fits the gateway's pattern", () => {
    const named = names([
        ["srv", "Weird Name!! with — symbols"],
        ["srv", "___"],
        ["a_rather_long_server_slug", "x".repeat(80)],
    ]);
    for (const name of named) expect(name).toMatch(/^[a-z0-9_]{1,40}$/);
    expect(named[0]).toBe("weird_name_with_symbols");
    expect(named[1]).toBe("tool");
});

test("a custom tool goes by its slug, or by its prefix and slug", () => {
    expect(customToolExposedName("", "notes")).toBe("notes");
    expect(customToolExposedName("custom", "notes")).toBe("custom__notes");
});

test("a server's tool prefix is set, changed and cleared on the server", async () => {
    const user = await createUser();
    const api = caller(user);
    const playwright = createServer(user, { name: "Playwright", slug: "playwright" });
    const other = createServer(user, { name: "Tracker", slug: "tracker" });
    const prefix = (id: number) => db.select().from(mcpServers).where(eq(mcpServers.id, id)).get()?.toolPrefix;

    for (const rejected of ["custom", "9lives", "mcp-manager", "a".repeat(25)]) {
        const message = await expectInvalid(api.mcpServers.setToolPrefix({ id: playwright.id, toolPrefix: rejected }), "toolPrefix");
        expect(message).not.toContain("Slug");
    }
    expect(core.refreshToolNames).not.toHaveBeenCalled();

    const set = await api.mcpServers.setToolPrefix({ id: playwright.id, toolPrefix: "PW" });
    expect(set.message).toBe("Tools of Playwright are now named pw__….");
    expect(prefix(playwright.id)).toBe("pw");
    // The server's tools are renamed to match.
    expect(core.refreshToolNames).toHaveBeenCalledWith(user.id);

    // Saving the prefix a server already has is not a clash with itself.
    await api.mcpServers.setToolPrefix({ id: playwright.id, toolPrefix: "pw" });

    // A prefix tells servers apart, so two servers can not share one.
    expect(await expectInvalid(api.mcpServers.setToolPrefix({ id: other.id, toolPrefix: "pw" }), "toolPrefix")).toBe(
        "Another of your MCP servers already uses that prefix.",
    );
    await expectInvalid(
        api.mcpServers.createRemote({ name: "Third", endpointUrl: "https://third.example.com/mcp", authMode: "none", toolPrefix: "pw" }),
        "toolPrefix",
    );

    await expectNotFound(caller(await createUser()).mcpServers.setToolPrefix({ id: playwright.id, toolPrefix: "mine" }));
    expect(prefix(playwright.id)).toBe("pw");

    const cleared = await api.mcpServers.setToolPrefix({ id: playwright.id, toolPrefix: "" });
    expect(cleared.message).toBe("Tools of Playwright now go by their own names.");
    expect(prefix(playwright.id)).toBe("");
    expect(core.refreshToolNames).toHaveBeenCalledTimes(3);

    // The prefix can also be given when the server is added, and another user may use the same one.
    const grafana = await api.mcpServers.createRemote({
        name: "Grafana",
        endpointUrl: "https://grafana.example.com/mcp",
        authMode: "none",
        toolPrefix: "graf",
    });
    expect(prefix(grafana.id)).toBe("graf");
    const theirs = createServer(await createUser(), { toolPrefix: "graf" });
    expect(prefix(theirs.id)).toBe("graf");
});
