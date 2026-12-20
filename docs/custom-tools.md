# Writing custom tools

In **Custom Tools → Create custom tool**, choose **Load example** or write a module. Save it, then use
**Test tool** with real inputs. Testing can change data on the destination service. Assign the tool to a
machine or project when it is ready for agents.

Each call starts a fresh QuickJS environment in a separate Bun process. Export one default function.
It receives the validated JSON object as `args` and an immutable `ctx`. It can return a JSON value
directly or through a promise. Throw an error when the operation fails. Agents see its message.

```js
export default async function (args, ctx) {
    return { greeting: "Hello, " + args.name };
}
```

For this example add a **required string** parameter named `name`. The visual builder handles simple
object schemas. Switch to JSON for arrays, nested objects and other constraints. The default dialect is
JSON Schema 2020-12. References must resolve within the schema. External schemas are never fetched.
The sandbox has no module imports, timers, global `fetch`, filesystem or process access.

## Calling an HTTP service

Add the exact hostname to **Allowed Hosts**, including a nondefault port when needed. Use a public
HTTPS URL and encode each variable path component. Private addresses and IP literals are unavailable
to custom tools, including on installations that allow private MCP servers.

`await ctx.fetch(url, options)` makes one request. The default method is GET. Pass string-valued
`headers`, a `method`, and either `body` or `multipart`. A non-string body is JSON-encoded. Set
`Content-Type` yourself for JSON. For multipart the runtime sets the boundary and content type.

The response has `ok`, `status`, `headers` and a string `body`. Use `await response.text()` or
`await response.json()` to read the body. An HTTP error still returns a response. Check `ok` before
using the payload. Redirects are returned to the tool without being followed. A network or policy
failure rejects the promise.

### Read a public GitHub repository

Allow `api.github.com`. Add required strings `owner` and `repository`, for example `oven-sh` and `bun`.

```js
export default async function (args, ctx) {
    const owner = encodeURIComponent(args.owner);
    const repo = encodeURIComponent(args.repository);
    const response = await ctx.fetch("https://api.github.com/repos/" + owner + "/" + repo, {
        headers: { Accept: "application/vnd.github+json", "User-Agent": "mcp-manager" },
    });
    if (!response.ok) throw new Error("GitHub returned HTTP " + response.status);
    const data = await response.json();
    return { description: data.description, openIssues: data.open_issues_count };
}
```

### Look up an issue with Basic authentication

Replace `tickets.example.com` with your service in the code and in **Allowed Hosts**. Add a required
string `issue`. Create a static credential for the service password or API token, allow the same host
on the credential, and bind it as `API_TOKEN`. Replace `bot` with your service account name.

```js
export default async function (args, ctx) {
    const url = "https://tickets.example.com/api/issues/" + encodeURIComponent(args.issue);
    const response = await ctx.fetch(url, {
        headers: { Authorization: ctx.basicAuth("bot", ctx.secret("API_TOKEN")) },
    });
    if (!response.ok) throw new Error("Issue lookup returned HTTP " + response.status);
    const data = await response.json();
    return { title: data.title, status: data.status };
}
```

`ctx.secret(alias)` returns an opaque handle. `ctx.basicAuth(username, handle)` makes another handle
for the entire Basic authorization value. The runtime substitutes credentials only in request header
values, and both host lists must allow the destination. Never hard-code secrets or include them in
URLs, bodies, multipart fields, return values, error messages or logs. Keep each credential's allowed
hosts as narrow as possible. A service can echo data back, so return only the fields you need.

### Attach a file to a YouTrack issue

Replace `youtrack.example.com` with your actual host, allow that host on both the tool and a static
credential, and bind the credential as `YOUTRACK_TOKEN`. Add required strings `issue_id` and
`upload_id`. Check **Staged file upload** for `upload_id`, or specify
`{ "type": "string", "x-mcp-upload": true }` in its schema.

```js
export default async function (args, ctx) {
    const file = ctx.uploads.get(args.upload_id);
    if (!file) throw new Error("Staged upload not found. Call mcp_manager__create_upload first.");
    const id = encodeURIComponent(args.issue_id);
    const response = await ctx.fetch("https://youtrack.example.com/api/issues/" + id + "/attachments?fields=id,name,url,size", {
        method: "POST",
        headers: { Accept: "application/json", Authorization: "Bearer " + ctx.secret("YOUTRACK_TOKEN") },
        multipart: [{ name: "file", uploadId: file.uploadId, filename: file.filename, contentType: file.mimeType }],
    });
    if (!response.ok) throw new Error("YouTrack upload failed (HTTP " + response.status + ")");
    return { uploaded: true, issue_id: args.issue_id, filename: file.filename, response: await response.json() };
}
```

The tester has a file picker. Agents can call `mcp_manager__create_upload`, upload the bytes with the
returned command, then pass the returned ID. The ticket is single-use and expires after five minutes.
Each staged file expires 15 minutes after reservation. A successful forwarding request consumes the
file. A failed request leaves it available for retry until expiry.

`ctx.uploads.get(id)` returns `{ uploadId, filename, mimeType, sizeBytes }` or `null`. It sees only
completed uploads owned by the tool's user and supplied in marked top-level arguments. Multipart
file parts stream from disk. For text use `{ name: "comment", value: "See attachment" }`.

## Limits and troubleshooting

| Resource | Limit |
| --- | --- |
| JavaScript source and stored schema | 64 KiB each |
| Concurrent runs and schema checks | 4 per user, 16 per server process |
| Deadline including network calls | 1–30 seconds, default 15 seconds |
| QuickJS memory and stack | 4–64 MiB configured memory, default 16 MiB, 128 KiB stack |
| Bound credentials | 16 static credentials |
| Basic authentication | 16 distinct handles per call, username up to 256 bytes without colon or line breaks |
| HTTP | 10 requests per run, 4 MiB each for options and response body, 64 KiB of request headers |
| Multipart | 100 fields per request, one occurrence of each file per request, 200 MiB of file data per run |
| Staged files | 10 distinct IDs per run, 50 MiB per file, 200 MiB per account, 2 GiB globally |
| Result | 4 MiB as JSON, 32 levels deep. JSON over 64 KiB uses compact formatting |
| Diagnostics | 16 KiB for an error message, 16 KiB of console output per run, first 8 KiB retained in Activity |

Use `console.log`, `info`, `warn` or `error` for short progress messages. The tester and the
activity detail page show captured output for successful runs.

- **Argument validation failed** means the input did not match the saved schema. Check the named field.
- **Unknown credential alias** means the JavaScript name does not match a binding on the saved tool.
- **Blocked fetch URL** or a host restriction means the URL, DNS result or allowed hosts need attention.
- **Execution timed out** means the deadline covered the entire call, including any network waits.
  Check the destination before retrying a request with side effects.
