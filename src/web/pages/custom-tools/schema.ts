/** What the custom tool editor starts from and how its visual schema builder reads and writes JSON Schema. */

/** One argument of a tool in the visual builder. `key` only tells the rows apart. */
export interface BuilderParam {
    key: string;
    name: string;
    type: "string" | "number" | "integer" | "boolean";
    description: string;
    required: boolean;
    isUpload: boolean;
}

let lastRowKey = 0;

/** A key for a new row of the editor's lists, unique within the page. */
export const rowKey = () => String(++lastRowKey);

export const DEFAULT_CODE = `export default async function (args, ctx) {
  console.log("Running custom tool");
  return { ok: true, echo: args };
}
`;

const YOUTRACK_TEMPLATE_CODE = `const YOUTRACK_URL = "https://youtrack.example.com";

export default async function (args, ctx) {
  const file = ctx.uploads.get(args.upload_id);
  if (!file) {
    throw new Error("Staged upload not found. Call mcp_manager__create_upload first.");
  }

  const issueId = encodeURIComponent(args.issue_id);
  const url = \`\${YOUTRACK_URL}/api/issues/\${issueId}/attachments?fields=id,name,url,size\`;

  const response = await ctx.fetch(url, {
    method: "POST",
    headers: {
      Accept: "application/json",
      Authorization: "Bearer " + ctx.secret("YOUTRACK_TOKEN"),
    },
    multipart: [
      {
        name: "file",
        uploadId: args.upload_id,
        filename: file.filename,
        contentType: file.mimeType,
      },
    ],
  });

  if (!response.ok) {
    throw new Error(\`YouTrack upload failed (HTTP \${response.status})\`);
  }

  return {
    uploaded: true,
    issue_id: args.issue_id,
    filename: file.filename,
    response: await response.json(),
  };
}
`;

/** A complete example tool: attaches a staged upload to a YouTrack issue. */
export const YOUTRACK_TEMPLATE = {
    name: "YouTrack Upload Attachment",
    slug: "youtrack_upload_attachment",
    description: "Attach a staged local file to a YouTrack issue without exposing credentials to agents.",
    allowedHosts: "youtrack.example.com",
    code: YOUTRACK_TEMPLATE_CODE,
    schema: {
        type: "object",
        properties: {
            issue_id: {
                type: "string",
                description: "Target YouTrack issue ID (e.g. PROJ-42)",
            },
            upload_id: {
                type: "string",
                description: "Staged upload ID returned by mcp_manager__create_upload",
                "x-mcp-upload": true,
            },
        },
        required: ["issue_id", "upload_id"],
    },
    alias: "YOUTRACK_TOKEN",
};

export interface ToolTemplate {
    name: string;
    slug: string;
    description: string;
    allowedHosts: string;
    schema: Record<string, unknown>;
    code: string;
    alias?: string;
}

export const TOOL_TEMPLATES: ToolTemplate[] = [
    {
        name: "GitHub repository",
        slug: "github_repository",
        description: "Read a public repository's description and open issue count.",
        allowedHosts: "api.github.com",
        schema: {
            type: "object",
            properties: {
                owner: { type: "string", description: "Organization or user" },
                repository: { type: "string", description: "Repository name" },
            },
            required: ["owner", "repository"],
        },
        code: `export default async function (args, ctx) {
  const owner = encodeURIComponent(args.owner);
  const repo = encodeURIComponent(args.repository);
  const response = await ctx.fetch("https://api.github.com/repos/" + owner + "/" + repo, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "mcp-manager" },
  });
  if (!response.ok) throw new Error("GitHub returned HTTP " + response.status);
  const data = await response.json();
  return { description: data.description, openIssues: data.open_issues_count };
}
`,
    },
    {
        name: "Issue lookup with Basic auth",
        slug: "issue_lookup",
        description: "Look up an issue by its key using a service account.",
        allowedHosts: "tickets.example.com",
        alias: "API_TOKEN",
        schema: {
            type: "object",
            properties: { issue: { type: "string", description: "Issue key, for example WEB-42" } },
            required: ["issue"],
        },
        code: `export default async function (args, ctx) {
  const url = "https://tickets.example.com/api/issues/" + encodeURIComponent(args.issue);
  const response = await ctx.fetch(url, {
    headers: { Authorization: ctx.basicAuth("bot", ctx.secret("API_TOKEN")) },
  });
  if (!response.ok) throw new Error("Issue lookup returned HTTP " + response.status);
  const data = await response.json();
  return { title: data.title, status: data.status };
}
`,
    },
    YOUTRACK_TEMPLATE,
];

/** The gateway name of a custom tool: `<prefix>__<slug>`, or the bare slug without a prefix. */
export function exposedName(toolPrefix: string, slug: string): string {
    const prefix = toolPrefix.trim().toLowerCase();
    return prefix ? `${prefix}__${slug || "<slug>"}` : slug || "<slug>";
}

export function slugifyCustom(name: string): string {
    return name
        .toLowerCase()
        .replace(/[^a-z0-9_]+/g, "_")
        .replace(/^[^a-z]+/, "")
        .replace(/_+/g, "_")
        .replace(/_$/, "")
        .slice(0, 32);
}

const BUILDER_ROOT_KEYS = new Set(["type", "properties", "required"]);
const BUILDER_PROPERTY_KEYS = new Set(["type", "description", "x-mcp-upload"]);
const BUILDER_TYPES = new Set(["string", "number", "integer", "boolean"]);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether the visual builder can show `schema` without losing anything: flat, with plain typed properties. */
export function isBuilderCompatible(schema: Record<string, unknown>): boolean {
    if (schema.type !== undefined && schema.type !== "object") return false;
    if (Object.keys(schema).some((key) => !BUILDER_ROOT_KEYS.has(key))) return false;
    const properties = schema.properties === undefined ? {} : schema.properties;
    if (!isRecord(properties)) return false;
    if (
        schema.required !== undefined &&
        (!Array.isArray(schema.required) || !schema.required.every((name) => typeof name === "string" && Object.hasOwn(properties, name)))
    )
        return false;

    return Object.values(properties).every(
        (definition) =>
            isRecord(definition) &&
            Object.keys(definition).every((key) => BUILDER_PROPERTY_KEYS.has(key)) &&
            typeof definition.type === "string" &&
            BUILDER_TYPES.has(definition.type) &&
            (definition["x-mcp-upload"] === undefined || (definition["x-mcp-upload"] === true && definition.type === "string")),
    );
}

export function schemaToParams(schema: Record<string, unknown>): BuilderParam[] {
    if (!isRecord(schema.properties)) return [];
    const required = new Set(Array.isArray(schema.required) ? schema.required.filter((name) => typeof name === "string") : []);

    const params: BuilderParam[] = [];
    for (const [name, definition] of Object.entries(schema.properties)) {
        if (!isRecord(definition)) continue;
        const type = definition.type;
        params.push({
            key: rowKey(),
            name,
            type: type === "number" || type === "integer" || type === "boolean" ? type : "string",
            description: typeof definition.description === "string" ? definition.description : "",
            required: required.has(name),
            isUpload: definition["x-mcp-upload"] === true,
        });
    }
    return params;
}

export function paramsToSchemaJson(params: BuilderParam[]): string {
    const properties: Record<string, Record<string, unknown>> = Object.create(null);
    const required: string[] = [];
    for (const param of params) {
        const name = param.name.trim();
        if (!name) continue;

        const definition: Record<string, unknown> = { type: param.isUpload ? "string" : param.type };
        if (param.description.trim()) definition.description = param.description.trim();
        if (param.isUpload) definition["x-mcp-upload"] = true;
        properties[name] = definition;
        if (param.required) required.push(name);
    }

    return JSON.stringify({ type: "object", properties, ...(required.length > 0 ? { required } : {}) }, null, 2);
}
