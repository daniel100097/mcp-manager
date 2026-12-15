import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { ToolExecutionError } from "../src/server/execution";
import { caller, createUser } from "./helpers";
import { createCustomTool, createServer, createTool, expectNotFound, failure, stubExecutionCore, unusedUserId } from "./helpers.app";

let core: ReturnType<typeof stubExecutionCore>;
beforeEach(() => {
    core = stubExecutionCore();
});
afterEach(() => mock.restore());

test("the tool tester runs an MCP tool with the arguments exactly as typed", async () => {
    const user = await createUser();
    const tool = createTool(createServer(user), "echo-exact", { exposedName: "echo_exact" });

    const result = await caller(user).toolExecutions.run({
        targetKind: "mcp_tool",
        targetId: tool.id,
        argumentsJson: '{"message":"  keep spaces  ","prefix":""}',
    });
    expect(result).toMatchObject({ toolName: "echo_exact", isError: false });

    // Neither the padding nor the empty string is touched on the way to the tool.
    const [asUser, called, args] = core.executeUpstreamTool.mock.calls[0]!;
    expect(asUser.id).toBe(user.id);
    expect(called.id).toBe(tool.id);
    expect(args).toEqual({ message: "  keep spaces  ", prefix: "" });
    expect(core.executeCustomToolAction).not.toHaveBeenCalled();
});

test("the tool tester runs a custom tool", async () => {
    const user = await createUser();
    const tool = createCustomTool(user, { slug: "yt_helper" });

    const result = await caller(user).toolExecutions.run({
        targetKind: "custom_tool",
        targetId: tool.id,
        argumentsJson: '{"msg":"  keep spaces  "}',
    });
    expect(result.structuredContent).toEqual({ msg: "  keep spaces  " });
    expect(core.executeCustomToolAction.mock.calls[0]![1].id).toBe(tool.id);

    // No arguments typed means none.
    await caller(user).toolExecutions.run({ targetKind: "custom_tool", targetId: tool.id });
    await caller(user).toolExecutions.run({ targetKind: "custom_tool", targetId: tool.id, argumentsJson: "  \n" });
    expect(core.executeCustomToolAction.mock.calls.slice(1).map((call) => call[2])).toEqual([{}, {}]);
});

test("arguments must be a JSON object, and a tool that cannot run says why", async () => {
    const user = await createUser();
    const api = caller(user);
    const tool = createCustomTool(user);
    const run = (argumentsJson: string) => api.toolExecutions.run({ targetKind: "custom_tool", targetId: tool.id, argumentsJson });

    expect((await failure(run("{not json"))).message).toStartWith("Invalid JSON arguments: ");
    expect((await failure(run("[1, 2]"))).message).toBe("Tool arguments must be a JSON object");
    expect((await failure(run('"text"'))).message).toBe("Tool arguments must be a JSON object");
    expect(core.executeCustomToolAction).not.toHaveBeenCalled();

    core.executeCustomToolAction.mockRejectedValueOnce(new ToolExecutionError("Custom tool is currently disabled"));
    const refused = await failure(run("{}"));
    expect(refused).toMatchObject({ code: "BAD_REQUEST", message: "Custom tool is currently disabled" });

    // Anything else that goes wrong is ours, not the user's.
    core.executeCustomToolAction.mockRejectedValueOnce(new Error("sandbox crashed"));
    await expect(run("{}")).rejects.toThrow("sandbox crashed");

    await expect(api.toolExecutions.run({ targetKind: "prompt" as never, targetId: tool.id })).rejects.toThrow();
});

test("users cannot run another user's tools", async () => {
    const owner = await createUser();
    const mcpTool = createTool(createServer(owner), "echo");
    const customTool = createCustomTool(owner);
    const other = caller(await createUser());

    await expectNotFound(other.toolExecutions.run({ targetKind: "mcp_tool", targetId: mcpTool.id, argumentsJson: '{"message":"hi"}' }));
    await expectNotFound(other.toolExecutions.run({ targetKind: "custom_tool", targetId: customTool.id, argumentsJson: '{"msg":"hi"}' }));
    // An MCP tool's id is not a custom tool's id.
    await expectNotFound(caller(owner).toolExecutions.run({ targetKind: "custom_tool", targetId: customTool.id + 100 }));
    expect(core.executeUpstreamTool).not.toHaveBeenCalled();
    expect(core.executeCustomToolAction).not.toHaveBeenCalled();
});

test("the tool tester is limited to 60 runs a minute", async () => {
    const user = await createUser({ id: unusedUserId() });
    const tool = createCustomTool(user);
    const run = () => caller(user).toolExecutions.run({ targetKind: "custom_tool", targetId: tool.id });

    for (let i = 0; i < 60; i++) await run();
    expect((await failure(run())).code).toBe("TOO_MANY_REQUESTS");
    expect(core.executeCustomToolAction).toHaveBeenCalledTimes(60);
});
