import { expect, test } from "bun:test";
import { executeCustomTool } from "../src/server/custom-tools/runtime";
import { createWebStagedUpload } from "../src/server/uploads/service";
import { isBuilderCompatible, paramsToSchemaJson, schemaToParams, TOOL_TEMPLATES } from "../src/web/pages/custom-tools/schema";
import { createUser } from "./helpers";
import { allowPrivateUpstreams, bindCredential, createCredential, createCustomTool, serve, setUpCoreTests } from "./helpers.core";

setUpCoreTests();

test("the builder preserves each example schema and leaves complex schemas in JSON mode", () => {
    for (const { schema } of TOOL_TEMPLATES) {
        expect(isBuilderCompatible(schema)).toBe(true);
        expect(JSON.parse(paramsToSchemaJson(schemaToParams(schema)))).toEqual(schema);
    }
    const field = { type: "string" };
    expect(isBuilderCompatible({ properties: { id: { ...field, minLength: 3 } } })).toBe(false);
    expect(isBuilderCompatible({ properties: { ids: { type: "array", items: field } } })).toBe(false);
    expect(isBuilderCompatible({ properties: { id: field }, required: ["id", "missing"] })).toBe(false);
    expect(isBuilderCompatible({ properties: { file: { type: "number", "x-mcp-upload": true } } })).toBe(false);
    const schema = { type: "object", properties: { ["__proto__"]: field } };
    expect(JSON.parse(paramsToSchemaJson(schemaToParams(schema)))).toEqual(schema);
});

test("the editor examples run with the documented inputs, authenticated headers and file upload", async () => {
    allowPrivateUpstreams();
    const user = await createUser();
    const secret = "demo-password";
    const credential = createCredential(user, secret, { allowedHosts: ["127.0.0.1"] });
    const requests: { path: string; auth: string | null; body: string }[] = [];
    const service = serve(async (request) => {
        requests.push({ path: new URL(request.url).pathname, auth: request.headers.get("authorization"), body: await request.text() });
        return Response.json({ description: "Demo", open_issues_count: 7, title: "Issue", status: "Open" });
    });
    const upload = await createWebStagedUpload(user.id, new File(["example bytes"], "report.txt"));
    const outputs = new Map<string, unknown>();
    for (const example of TOOL_TEMPLATES) {
        const tool = createCustomTool(user, {
            slug: example.slug,
            code: example.code.replaceAll(`https://${example.allowedHosts}`, service.url),
            inputSchema: example.schema,
            allowedHosts: ["127.0.0.1"],
        });
        if (example.alias) bindCredential(tool, credential, example.alias);
        const result = await executeCustomTool(tool, {
            owner: "oven-sh",
            repository: "bun",
            issue: "WEB-42",
            issue_id: "API-2",
            upload_id: upload.uploadId,
        });
        outputs.set(example.slug, result.value);
    }
    expect(outputs.get("github_repository")).toEqual({ description: "Demo", openIssues: 7 });
    expect(outputs.get("issue_lookup")).toEqual({ title: "Issue", status: "Open" });
    expect(outputs.get("youtrack_upload_attachment")).toMatchObject({ uploaded: true, filename: "report.txt" });
    expect(requests).toEqual([
        { path: "/repos/oven-sh/bun", auth: null, body: "" },
        { path: "/api/issues/WEB-42", auth: `Basic ${Buffer.from(`bot:${secret}`).toString("base64")}`, body: "" },
        { path: "/api/issues/API-2/attachments", auth: `Bearer ${secret}`, body: expect.stringContaining("example bytes") },
    ]);
});
