use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use base64::Engine as _;
use futures::StreamExt;
use http::header::{HeaderName, HeaderValue};
use rand::RngExt;
use reqwest::multipart::{Form, Part};
use rquickjs::{CatchResultExt, Context, Function, Module, Object, Promise, Runtime, Value as JsValue};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use thiserror::Error;
use tokio::sync::Semaphore;
use tokio_util::io::ReaderStream;
use url::Url;

use crate::actions::tool_executions::{reject_external_schema_refs, validate_arguments_against_schema};
use crate::config::services::PlatformConfig;
use crate::models::{
    CREDENTIAL_KIND_STATIC_SECRET, Credential, CustomTool, CustomToolCredential, url_matches_allowed_hosts,
};
use crate::services::ssrf;
use crate::services::staged_uploads::{self, ResolvedUploadFile};

const MAX_GLOBAL_JS_CONCURRENCY: usize = 16;
const MAX_PER_USER_JS_CONCURRENCY: usize = 4;
const MAX_FETCH_CALLS_PER_INVOCATION: usize = 10;
const MAX_FETCH_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
const MAX_CONSOLE_RAW_BYTES: usize = 16 * 1024;
const MAX_BASIC_AUTH_HANDLES: usize = 16;
const MAX_BASIC_AUTH_USERNAME_BYTES: usize = 256;
const MAX_UPLOAD_IDS_PER_CALL: usize = 10;
const MIN_SCRUB_SECRET_LEN: usize = 6;
const FORBIDDEN_JS_HEADERS: &[&str] = &[
    "host",
    "content-length",
    "transfer-encoding",
    "connection",
    "proxy-authorization",
    "te",
    "upgrade",
    "expect",
];

#[derive(Debug, Error)]
pub enum JsToolError {
    #[error("Argument validation failed: {0}")]
    InvalidArguments(String),
    #[error("Custom tool configuration error: {0}")]
    ConfigError(String),
    #[error("Too many concurrent custom tool executions; please retry shortly")]
    ConcurrencyLimit,
    #[error("Custom tool execution timed out after {0} ms")]
    Timeout(i32),
    #[error("Custom tool execution failed: {0}")]
    Runtime(String),
    #[error("Database error: {0}")]
    Internal(String),
}

#[derive(Debug)]
pub struct JsToolExecutionResult {
    pub value: Value,
    pub console_output: Option<String>,
    pub duration_ms: u64,
}

#[derive(Clone)]
struct ResolvedSecret {
    plaintext: String,
    allowed_hosts: Vec<String>,
}

struct RuntimeConcurrency {
    global: Arc<Semaphore>,
    per_user: Mutex<HashMap<u64, Arc<Semaphore>>>,
}

impl RuntimeConcurrency {
    fn new() -> Self {
        Self {
            global: Arc::new(Semaphore::new(MAX_GLOBAL_JS_CONCURRENCY)),
            per_user: Mutex::new(HashMap::new()),
        }
    }

    fn user_semaphore(&self, user_id: u64) -> Arc<Semaphore> {
        let mut map = self.per_user.lock().unwrap_or_else(|e| e.into_inner());
        map.entry(user_id)
            .or_insert_with(|| Arc::new(Semaphore::new(MAX_PER_USER_JS_CONCURRENCY)))
            .clone()
    }
}

static CONCURRENCY: OnceLock<RuntimeConcurrency> = OnceLock::new();

fn concurrency() -> &'static RuntimeConcurrency {
    CONCURRENCY.get_or_init(RuntimeConcurrency::new)
}

#[derive(Debug, Deserialize)]
struct FetchRequestPayload {
    url: String,
    #[serde(default)]
    method: Option<String>,
    #[serde(default)]
    headers: HashMap<String, String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    multipart: Option<Vec<MultipartFieldPayload>>,
}

#[derive(Debug, Deserialize)]
struct MultipartFieldPayload {
    name: String,
    #[serde(default)]
    value: Option<String>,
    #[serde(rename = "uploadId", alias = "upload_id", default)]
    upload_id: Option<String>,
    #[serde(default)]
    filename: Option<String>,
    #[serde(rename = "mimeType", alias = "contentType", alias = "mime_type", default)]
    mime_type: Option<String>,
}

struct HostState {
    deadline: Instant,
    timed_out: bool,
    allow_test_loopback: bool,
    tool_allowed_hosts: Vec<String>,
    alias_to_handle: HashMap<String, String>,
    handle_to_secret: HashMap<String, ResolvedSecret>,
    basic_auth_cache: HashMap<(String, String), String>,
    scrub_patterns: Vec<String>,
    resolved_uploads: HashMap<String, ResolvedUploadFile>,
    consumed_uploads: HashSet<String>,
    fetch_count: usize,
    console_buf: String,
}

impl HostState {
    fn contains_any_sentinel(&self, text: &str) -> bool {
        self.handle_to_secret.keys().any(|handle| text.contains(handle))
    }

    fn contains_any_secret_value(&self, text: &str) -> bool {
        self.scrub_patterns.iter().any(|pat| text.contains(pat))
    }

    fn register_basic_auth(&mut self, username: &str, secret_handle: &str) -> Result<String, String> {
        if username.len() > MAX_BASIC_AUTH_USERNAME_BYTES {
            return Err(format!(
                "ctx.basicAuth() username may not exceed {MAX_BASIC_AUTH_USERNAME_BYTES} bytes"
            ));
        }
        if username.contains(':') || username.contains('\r') || username.contains('\n') {
            return Err("ctx.basicAuth() username may not contain `:`, CR, or LF".to_owned());
        }
        if self.contains_any_sentinel(username) {
            return Err("ctx.basicAuth() username may not contain secret handles".to_owned());
        }

        let cache_key = (username.to_owned(), secret_handle.to_owned());
        if let Some(existing) = self.basic_auth_cache.get(&cache_key) {
            return Ok(existing.clone());
        }
        if self.basic_auth_cache.len() >= MAX_BASIC_AUTH_HANDLES {
            return Err(format!(
                "Maximum of {MAX_BASIC_AUTH_HANDLES} distinct ctx.basicAuth() handles per invocation exceeded"
            ));
        }

        let Some(secret) = self.handle_to_secret.get(secret_handle).cloned() else {
            return Err("Unknown secret handle passed to ctx.basicAuth()".to_owned());
        };
        let encoded = base64::engine::general_purpose::STANDARD.encode(format!("{username}:{}", secret.plaintext));
        let header_value = format!("Basic {encoded}");
        let new_handle = generate_sentinel("BASIC", self.handle_to_secret.len());
        self.handle_to_secret.insert(
            new_handle.clone(),
            ResolvedSecret {
                plaintext: header_value.clone(),
                allowed_hosts: secret.allowed_hosts,
            },
        );
        self.basic_auth_cache.insert(cache_key, new_handle.clone());
        self.add_scrub_patterns(&header_value);
        self.add_scrub_patterns(&encoded);
        Ok(new_handle)
    }

    fn add_scrub_patterns(&mut self, secret: &str) {
        for pat in derive_secret_variants(secret) {
            if !self.scrub_patterns.contains(&pat) {
                self.scrub_patterns.push(pat);
            }
        }
    }
}

fn derive_secret_variants(secret: &str) -> Vec<String> {
    if secret.len() < MIN_SCRUB_SECRET_LEN {
        return Vec::new();
    }
    let mut seen = HashSet::new();
    let mut out = Vec::new();

    let mut push = |s: String| {
        if s.len() >= MIN_SCRUB_SECRET_LEN && seen.insert(s.clone()) {
            out.push(s);
        }
    };

    push(secret.to_owned());
    push(base64::engine::general_purpose::STANDARD.encode(secret));

    let url_encoded: String = url::form_urlencoded::byte_serialize(secret.as_bytes()).collect();
    push(url_encoded);

    if let Ok(json_quoted) = serde_json::to_string(secret)
        && json_quoted.len() >= 2
    {
        push(json_quoted[1..json_quoted.len() - 1].to_owned());
    }

    out
}

fn generate_sentinel(kind: &str, idx: usize) -> String {
    let mut bytes = [0u8; 12];
    let mut rng = rand::rng();
    for b in &mut bytes {
        *b = rng.random_range(0..=255);
    }
    format!("__MCPM_{kind}_{idx}_{}__", hex::encode(bytes))
}

/// Collects staged upload IDs ONLY from fields marked `"x-mcp-upload": true`,
/// bounded to `MAX_UPLOAD_IDS_PER_CALL` with O(1) deduplication.
fn collect_upload_ids_from_args(tool: &CustomTool, args: &Map<String, Value>) -> Vec<String> {
    let upload_fields = tool.upload_fields();
    if upload_fields.is_empty() {
        return Vec::new();
    }

    let mut seen = HashSet::new();
    let mut ids = Vec::new();
    for field in upload_fields {
        if ids.len() >= MAX_UPLOAD_IDS_PER_CALL {
            break;
        }
        if let Some(Value::String(s)) = args.get(&field)
            && s.starts_with("upl_")
            && s.len() <= 40
            && seen.insert(s.clone())
        {
            ids.push(s.clone());
        }
    }
    ids
}

fn scrub_string(input: &str, secrets: &[String]) -> String {
    let mut out = input.to_owned();
    for s in secrets {
        if s.len() >= MIN_SCRUB_SECRET_LEN {
            out = out.replace(s, "[REDACTED]");
        }
    }
    out
}

fn scrub_json(val: Value, secrets: &[String]) -> Value {
    match val {
        Value::String(s) => Value::String(scrub_string(&s, secrets)),
        Value::Array(items) => Value::Array(items.into_iter().map(|v| scrub_json(v, secrets)).collect()),
        Value::Object(map) => {
            let mut out = Map::with_capacity(map.len());
            for (k, v) in map {
                out.insert(scrub_string(&k, secrets), scrub_json(v, secrets));
            }
            Value::Object(out)
        }
        other => other,
    }
}

fn is_loopback_host(url: &Url) -> bool {
    matches!(url.host_str(), Some("127.0.0.1" | "::1" | "[::1]"))
}

/// Matches a URL against an `allowed_hosts` list for custom JS `ctx.fetch()`.
/// Production NEVER allows HTTP or private/IP hosts (`allow_test_loopback` is strictly limited
/// to `APP_ENV=testing` + `ALLOW_PRIVATE_UPSTREAM_URLS=true` and ONLY relaxes loopback `http://127.0.0.1`).
fn url_matches_js_allowed_hosts(url: &Url, allowed_hosts: &[String], allow_test_loopback: bool) -> bool {
    if allowed_hosts.is_empty() {
        return false;
    }

    if allow_test_loopback && url.scheme() == "http" && is_loopback_host(url) {
        let host_str = url.host_str().unwrap_or("").to_ascii_lowercase();
        let port = url.port();
        return allowed_hosts.iter().any(|entry| {
            let entry = entry.trim().to_ascii_lowercase();
            if entry == host_str {
                true
            } else if let Some(p) = port {
                entry == format!("{host_str}:{p}")
            } else {
                false
            }
        });
    }

    url_matches_allowed_hosts(url, allowed_hosts)
}

fn truncate_utf8_bytes(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

/// Executes a `CustomTool` in an isolated `rquickjs` 0.15 VM with strict SSRF & host allowlist enforcement.
pub async fn execute_custom_tool(
    tool: &CustomTool,
    args: Map<String, Value>,
) -> Result<JsToolExecutionResult, JsToolError> {
    let cfg = laravel::config();
    // SPEC §10.4: `ALLOW_PRIVATE_UPSTREAM_URLS` is NEVER enabled for custom JS `ctx.fetch` in production.
    // Only in `APP_ENV=testing` does it permit loopback HTTP mocks while preserving every allowlist rule.
    let allow_test_loopback =
        cfg.app.env.as_str() == "testing" && cfg.section::<PlatformConfig>().allow_private_upstream_urls;
    execute_custom_tool_inner(tool, args, allow_test_loopback).await
}

async fn execute_custom_tool_inner(
    tool: &CustomTool,
    args: Map<String, Value>,
    allow_test_loopback: bool,
) -> Result<JsToolExecutionResult, JsToolError> {
    let started = Instant::now();

    if let Err(msg) = reject_external_schema_refs(&tool.input_schema) {
        return Err(JsToolError::ConfigError(msg));
    }

    if let Err(err) = validate_arguments_against_schema(&tool.input_schema, &args) {
        return Err(JsToolError::InvalidArguments(err.to_string()));
    }

    // Resolve bound credentials BEFORE starting QuickJS (inside request task with Laravel context).
    let bindings = CustomToolCredential::query()
        .filter(CustomToolCredential::custom_tool_id.eq(tool.id) & CustomToolCredential::user_id.eq(tool.user_id))
        .get()
        .await
        .map_err(|e| JsToolError::Internal(e.to_string()))?;

    if !bindings.is_empty() && tool.allowed_hosts.is_empty() {
        return Err(JsToolError::ConfigError(
            "Custom tools with bound credentials must declare at least one allowed host.".to_owned(),
        ));
    }

    let mut alias_to_handle: HashMap<String, String> = HashMap::new();
    let mut handle_to_secret: HashMap<String, ResolvedSecret> = HashMap::new();
    let mut scrub_patterns: Vec<String> = Vec::new();

    for (idx, binding) in bindings.iter().enumerate() {
        let Some(cred) =
            Credential::first_where(Credential::id.eq(binding.credential_id) & Credential::user_id.eq(tool.user_id))
                .await
                .map_err(|e| JsToolError::Internal(e.to_string()))?
        else {
            return Err(JsToolError::ConfigError(format!(
                "Bound credential for alias `{}` no longer exists.",
                binding.alias
            )));
        };

        if cred.kind != CREDENTIAL_KIND_STATIC_SECRET {
            return Err(JsToolError::ConfigError(format!(
                "Credential `{}` is not a static secret; only static credentials can be bound to custom tools.",
                cred.name
            )));
        }

        if cred.allowed_hosts.is_empty() {
            return Err(JsToolError::ConfigError(format!(
                "Bound credential `{}` must define non-empty allowed_hosts before use in custom JS tools.",
                cred.name
            )));
        }

        let plaintext = cred
            .secret_payload
            .static_secret_value()
            .ok_or_else(|| JsToolError::ConfigError(format!("Credential `{}` has no secret value.", cred.name)))?
            .to_owned();

        for pat in derive_secret_variants(&plaintext) {
            if !scrub_patterns.contains(&pat) {
                scrub_patterns.push(pat);
            }
        }

        let sentinel = generate_sentinel("SECRET", idx);
        alias_to_handle.insert(binding.alias.clone(), sentinel.clone());
        handle_to_secret.insert(
            sentinel,
            ResolvedSecret {
                plaintext,
                allowed_hosts: cred.allowed_hosts.0,
            },
        );
    }

    // Resolve & validate staged upload IDs scoped to `user_id` BEFORE starting QuickJS!
    let candidate_upload_ids = collect_upload_ids_from_args(tool, &args);
    let resolved_uploads = staged_uploads::resolve_uploads_for_user(tool.user_id, &candidate_upload_ids)
        .await
        .map_err(|e| JsToolError::Internal(e.to_string()))?;

    // Acquire BOTH global (16) and per-user (4) permits and move them into the blocking worker!
    let global_permit = concurrency()
        .global
        .clone()
        .try_acquire_owned()
        .map_err(|_| JsToolError::ConcurrencyLimit)?;
    let user_permit = concurrency()
        .user_semaphore(tool.user_id)
        .try_acquire_owned()
        .map_err(|_| JsToolError::ConcurrencyLimit)?;

    let timeout_ms = tool.timeout_ms.clamp(1_000, 30_000);
    let memory_limit_mb = tool.memory_limit_mb.clamp(4, 64) as usize;
    let deadline = Instant::now() + Duration::from_millis(timeout_ms as u64);
    let code = tool.code.clone();
    let args_json_str =
        serde_json::to_string(&Value::Object(args)).map_err(|e| JsToolError::InvalidArguments(e.to_string()))?;
    let tool_allowed_hosts = tool.allowed_hosts.0.clone();
    let tokio_handle = tokio::runtime::Handle::current();
    let user_id = tool.user_id;

    let worker_output = laravel::task::spawn_blocking(move || {
        // Hold permits until this blocking thread exits cleanly.
        let _global_guard = global_permit;
        let _user_guard = user_permit;

        let state = Arc::new(Mutex::new(HostState {
            deadline,
            timed_out: false,
            allow_test_loopback,
            tool_allowed_hosts,
            alias_to_handle,
            handle_to_secret,
            basic_auth_cache: HashMap::new(),
            scrub_patterns,
            resolved_uploads,
            consumed_uploads: HashSet::new(),
            fetch_count: 0,
            console_buf: String::new(),
        }));

        let run_result = run_quickjs_sandbox(
            &code,
            &args_json_str,
            memory_limit_mb,
            deadline,
            timeout_ms,
            state.clone(),
            tokio_handle,
        );

        let guard = state.lock().unwrap_or_else(|e| e.into_inner());
        let secrets = guard.scrub_patterns.clone();
        let consumed: Vec<String> = guard.consumed_uploads.iter().cloned().collect();
        let timed_out = guard.timed_out;
        let console_out = if guard.console_buf.is_empty() {
            None
        } else {
            Some(scrub_string(&guard.console_buf, &secrets))
        };

        let scrubbed_result = if timed_out {
            Err(JsToolError::Timeout(timeout_ms))
        } else {
            match run_result {
                Ok(val) => Ok(scrub_json(val, &secrets)),
                Err(JsToolError::Runtime(msg)) => Err(JsToolError::Runtime(scrub_string(&msg, &secrets))),
                Err(other) => Err(other),
            }
        };

        (scrubbed_result, console_out, consumed)
    })
    .await
    .map_err(|e| JsToolError::Runtime(format!("Worker join error: {e}")))?;

    let (result, console_output, consumed_uploads) = worker_output;

    // Delete & mark staged uploads consumed ONLY for uploads sent in 2xx upstream responses.
    if !consumed_uploads.is_empty() {
        staged_uploads::mark_uploads_consumed(user_id, &consumed_uploads).await;
    }

    let duration_ms = started.elapsed().as_millis() as u64;
    match result {
        Ok(value) => Ok(JsToolExecutionResult {
            value,
            console_output,
            duration_ms,
        }),
        Err(err) => Err(err),
    }
}

fn run_quickjs_sandbox(
    code: &str,
    args_json_str: &str,
    memory_limit_mb: usize,
    deadline: Instant,
    timeout_ms: i32,
    state: Arc<Mutex<HostState>>,
    tokio_handle: tokio::runtime::Handle,
) -> Result<Value, JsToolError> {
    let runtime = Runtime::new().map_err(|e| JsToolError::Runtime(e.to_string()))?;
    runtime.set_memory_limit(memory_limit_mb * 1024 * 1024);
    runtime.set_max_stack_size(512 * 1024);
    runtime.set_interrupt_handler(Some(Box::new(move || Instant::now() >= deadline)));

    let context = Context::full(&runtime).map_err(|e| JsToolError::Runtime(e.to_string()))?;

    let raw_outcome: Result<String, JsToolError> = context.with(|ctx| {
        let globals = ctx.globals();

        // Host function: __mcpm_log(level, msg) — scrubs BEFORE byte-capped append so secrets cannot split at 16 KB.
        let log_state = state.clone();
        let log_fn = Function::new(ctx.clone(), move |level: String, msg: String| {
            let mut guard = log_state.lock().unwrap_or_else(|e| e.into_inner());
            if guard.console_buf.len() < MAX_CONSOLE_RAW_BYTES {
                let raw_line = format!("[{level}] {msg}\n");
                let scrubbed_line = scrub_string(&raw_line, &guard.scrub_patterns);
                let remaining = MAX_CONSOLE_RAW_BYTES - guard.console_buf.len();
                guard
                    .console_buf
                    .push_str(truncate_utf8_bytes(&scrubbed_line, remaining));
            }
        })
        .map_err(|e| JsToolError::Runtime(e.to_string()))?;
        globals
            .set("__mcpm_log", log_fn)
            .map_err(|e| JsToolError::Runtime(e.to_string()))?;

        // Host function: __mcpm_secret(alias) -> opaque sentinel string
        let secret_state = state.clone();
        let secret_fn = Function::new(ctx.clone(), move |alias: String| -> rquickjs::Result<String> {
            let guard = secret_state.lock().unwrap_or_else(|e| e.into_inner());
            match guard.alias_to_handle.get(&alias) {
                Some(handle) => Ok(handle.clone()),
                None => Ok(format!("__MCPM_ERR__:Unknown credential alias `{alias}`")),
            }
        })
        .map_err(|e| JsToolError::Runtime(e.to_string()))?;
        globals
            .set("__mcpm_secret", secret_fn)
            .map_err(|e| JsToolError::Runtime(e.to_string()))?;

        // Host function: __mcpm_basic_auth(username, handle) -> opaque Basic sentinel
        let basic_state = state.clone();
        let basic_fn = Function::new(
            ctx.clone(),
            move |username: String, handle: String| -> rquickjs::Result<String> {
                let mut guard = basic_state.lock().unwrap_or_else(|e| e.into_inner());
                match guard.register_basic_auth(&username, &handle) {
                    Ok(basic_handle) => Ok(basic_handle),
                    Err(err) => Ok(format!("__MCPM_ERR__:{err}")),
                }
            },
        )
        .map_err(|e| JsToolError::Runtime(e.to_string()))?;
        globals
            .set("__mcpm_basic_auth", basic_fn)
            .map_err(|e| JsToolError::Runtime(e.to_string()))?;

        // Host function: __mcpm_get_upload(id) -> json string or ""
        let upload_state = state.clone();
        let upload_fn = Function::new(ctx.clone(), move |upload_id: String| -> rquickjs::Result<String> {
            let guard = upload_state.lock().unwrap_or_else(|e| e.into_inner());
            match guard.resolved_uploads.get(&upload_id) {
                Some(info) => Ok(serde_json::to_string(&json!({
                    "uploadId": info.public_id,
                    "filename": info.filename,
                    "mimeType": info.mime_type,
                    "sizeBytes": info.actual_size_bytes,
                }))
                .unwrap_or_default()),
                None => Ok(String::new()),
            }
        })
        .map_err(|e| JsToolError::Runtime(e.to_string()))?;
        globals
            .set("__mcpm_get_upload", upload_fn)
            .map_err(|e| JsToolError::Runtime(e.to_string()))?;

        // Host function: __mcpm_fetch_sync(req_json) -> json string { ok, status, headers, body } or { __error }
        let fetch_state = state.clone();
        let handle_clone = tokio_handle.clone();
        let fetch_fn = Function::new(ctx.clone(), move |req_json: String| -> rquickjs::Result<String> {
            let outcome = perform_host_fetch(&req_json, &fetch_state, &handle_clone);
            let serialized = match outcome {
                Ok(val) => serde_json::to_string(&val).unwrap_or_else(|_| "{}".to_owned()),
                Err(err_msg) => serde_json::to_string(&json!({ "__error": err_msg }))
                    .unwrap_or_else(|_| r#"{"__error":"fetch failed"}"#.to_owned()),
            };
            Ok(serialized)
        })
        .map_err(|e| JsToolError::Runtime(e.to_string()))?;
        globals
            .set("__mcpm_fetch_sync", fetch_fn)
            .map_err(|e| JsToolError::Runtime(e.to_string()))?;

        // Install console + ctx helper builder in JS.
        let prelude = r#"
            globalThis.console = {
                log: (...a) => __mcpm_log("log", a.map(x => typeof x === "string" ? x : JSON.stringify(x)).join(" ")),
                info: (...a) => __mcpm_log("info", a.map(x => typeof x === "string" ? x : JSON.stringify(x)).join(" ")),
                warn: (...a) => __mcpm_log("warn", a.map(x => typeof x === "string" ? x : JSON.stringify(x)).join(" ")),
                error: (...a) => __mcpm_log("error", a.map(x => typeof x === "string" ? x : JSON.stringify(x)).join(" ")),
            };
            globalThis.__mcpm_build_ctx = function() {
                return Object.freeze({
                    secret(alias) {
                        const res = __mcpm_secret(String(alias));
                        if (res.startsWith("__MCPM_ERR__:")) throw new Error(res.slice(13));
                        return res;
                    },
                    basicAuth(username, handle) {
                        const res = __mcpm_basic_auth(String(username), String(handle));
                        if (res.startsWith("__MCPM_ERR__:")) throw new Error(res.slice(13));
                        return res;
                    },
                    uploads: Object.freeze({
                        get(uploadId) {
                            const raw = __mcpm_get_upload(String(uploadId));
                            return raw ? JSON.parse(raw) : null;
                        },
                    }),
                    async fetch(url, init) {
                        const opts = init || {};
                        const payload = {
                            url: String(url),
                            method: opts.method ? String(opts.method) : "GET",
                            headers: opts.headers || {},
                            body: opts.body !== undefined && opts.body !== null
                                ? (typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body))
                                : null,
                            multipart: Array.isArray(opts.multipart) ? opts.multipart : null,
                        };
                        const raw = __mcpm_fetch_sync(JSON.stringify(payload));
                        const parsed = JSON.parse(raw);
                        if (parsed.__error) throw new Error(parsed.__error);
                        return {
                            ok: parsed.ok,
                            status: parsed.status,
                            headers: parsed.headers || {},
                            body: parsed.body || "",
                            async text() { return parsed.body || ""; },
                            async json() { return JSON.parse(parsed.body || "null"); },
                        };
                    },
                });
            };
        "#;
        ctx.eval::<(), _>(prelude)
            .catch(&ctx)
            .map_err(|e| JsToolError::Runtime(format_caught_error(e)))?;

        // Declare and evaluate user's ES module (`export default async function (args, ctx) { ... }`).
        let map_eval_err = |e: rquickjs::CaughtError<'_>| {
            if Instant::now() >= deadline {
                JsToolError::Timeout(timeout_ms)
            } else {
                JsToolError::Runtime(format_caught_error(e))
            }
        };

        let (module, mod_promise) = Module::declare(ctx.clone(), "tool.mjs", code)
            .catch(&ctx)
            .map_err(map_eval_err)?
            .eval()
            .catch(&ctx)
            .map_err(map_eval_err)?;

        pump_jobs(&ctx, deadline, timeout_ms)?;
        mod_promise.finish::<()>().catch(&ctx).map_err(map_eval_err)?;

        let default_fn: Function = module
            .get("default")
            .catch(&ctx)
            .map_err(|_| JsToolError::Runtime("Custom tool must export a default function (`export default async function (args, ctx) { ... }`).".to_owned()))?;

        let args_val: JsValue = ctx
            .json_parse(args_json_str)
            .catch(&ctx)
            .map_err(map_eval_err)?;
        let build_ctx: Function = globals
            .get("__mcpm_build_ctx")
            .map_err(|e| JsToolError::Runtime(e.to_string()))?;
        let ctx_obj: Object = build_ctx.call(()).catch(&ctx).map_err(map_eval_err)?;

        let call_ret: JsValue = default_fn
            .call((args_val, ctx_obj))
            .catch(&ctx)
            .map_err(map_eval_err)?;

        let final_val: JsValue = if call_ret.is_promise() {
            let promise = Promise::from_value(call_ret).map_err(|e| JsToolError::Runtime(e.to_string()))?;
            pump_jobs(&ctx, deadline, timeout_ms)?;
            promise.finish::<JsValue>().catch(&ctx).map_err(map_eval_err)?
        } else {
            call_ret
        };

        let json_out = match ctx.json_stringify(final_val).catch(&ctx) {
            Ok(Some(s)) => s.to_string().unwrap_or_else(|_| "null".to_owned()),
            Ok(None) => "null".to_owned(),
            Err(e) => return Err(map_eval_err(e)),
        };
        Ok(json_out)
    });

    let json_str = raw_outcome?;
    serde_json::from_str::<Value>(&json_str).map_err(|e| JsToolError::Runtime(e.to_string()))
}

fn pump_jobs(ctx: &rquickjs::Ctx<'_>, deadline: Instant, timeout_ms: i32) -> Result<(), JsToolError> {
    if Instant::now() >= deadline {
        return Err(JsToolError::Timeout(timeout_ms));
    }
    match ctx.drain_jobs() {
        Ok(()) => Ok(()),
        Err(_) if Instant::now() >= deadline => Err(JsToolError::Timeout(timeout_ms)),
        Err(err) => Err(JsToolError::Runtime(format!("{err:?}"))),
    }
}

fn format_caught_error(err: rquickjs::CaughtError<'_>) -> String {
    match err {
        rquickjs::CaughtError::Exception(ex) => {
            let msg = ex.message().unwrap_or_else(|| "JavaScript exception".to_owned());
            if let Some(stack) = ex.stack() {
                format!("{msg}\n{stack}")
            } else {
                msg
            }
        }
        rquickjs::CaughtError::Value(val) => format!("Thrown value: {val:?}"),
        rquickjs::CaughtError::Error(e) => e.to_string(),
    }
}

fn perform_host_fetch(
    req_json: &str,
    state: &Arc<Mutex<HostState>>,
    tokio_handle: &tokio::runtime::Handle,
) -> Result<Value, String> {
    let payload: FetchRequestPayload =
        serde_json::from_str(req_json).map_err(|e| format!("Invalid ctx.fetch options: {e}"))?;

    let (deadline, allow_loopback_client, resolved_url, built_headers, resolved_parts, used_upload_ids) = {
        let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());

        if Instant::now() >= guard.deadline {
            guard.timed_out = true;
            return Err("Custom tool execution deadline exceeded".to_owned());
        }
        if guard.fetch_count >= MAX_FETCH_CALLS_PER_INVOCATION {
            return Err(format!(
                "Maximum of {MAX_FETCH_CALLS_PER_INVOCATION} ctx.fetch() calls per invocation exceeded"
            ));
        }
        guard.fetch_count += 1;

        // Reject any secret sentinel OR reflected plaintext secret placed in URL, request body, or multipart text values!
        if guard.contains_any_sentinel(&payload.url) || guard.contains_any_secret_value(&payload.url) {
            return Err("Secrets may only be placed in HTTP request headers, never in URLs".to_owned());
        }
        if let Some(ref body) = payload.body
            && (guard.contains_any_sentinel(body) || guard.contains_any_secret_value(body))
        {
            return Err("Secrets may only be placed in HTTP request headers, never in request bodies".to_owned());
        }
        if let Some(ref parts) = payload.multipart {
            for part in parts {
                if let Some(ref v) = part.value
                    && (guard.contains_any_sentinel(v) || guard.contains_any_secret_value(v))
                {
                    return Err(
                        "Secrets may only be placed in HTTP request headers, never in multipart fields".to_owned(),
                    );
                }
            }
        }

        let raw_parsed = Url::parse(&payload.url).map_err(|e| format!("Blocked fetch URL: {e}"))?;
        let allow_loopback_this_url =
            guard.allow_test_loopback && raw_parsed.scheme() == "http" && is_loopback_host(&raw_parsed);

        let parsed_url = ssrf::validate_outbound_url(&payload.url, allow_loopback_this_url)
            .map_err(|e| format!("Blocked fetch URL: {e}"))?;

        if guard.tool_allowed_hosts.is_empty() {
            return Err("This custom tool has no allowed_hosts configured for ctx.fetch()".to_owned());
        }
        if !url_matches_js_allowed_hosts(&parsed_url, &guard.tool_allowed_hosts, guard.allow_test_loopback) {
            return Err(format!(
                "Destination host `{}` is not in this tool's allowed_hosts",
                parsed_url.host_str().unwrap_or("")
            ));
        }

        // Validate headers, guard against reflected secrets, and substitute opaque handles ONLY for matching credential hosts!
        let mut out_headers: Vec<(HeaderName, HeaderValue)> = Vec::new();
        for (raw_name, raw_val) in &payload.headers {
            let lower = raw_name.trim().to_ascii_lowercase();
            if FORBIDDEN_JS_HEADERS.contains(&lower.as_str()) {
                return Err(format!("Header `{raw_name}` is forbidden in ctx.fetch()"));
            }
            let name =
                HeaderName::from_bytes(lower.as_bytes()).map_err(|_| format!("Invalid header name `{raw_name}`"))?;

            // M2: Reject any reflected plaintext/base64 secret sent to a host outside its credential's allowed_hosts.
            for secret in guard.handle_to_secret.values() {
                if secret.plaintext.len() >= MIN_SCRUB_SECRET_LEN {
                    let variants = derive_secret_variants(&secret.plaintext);
                    if variants.iter().any(|v| raw_val.contains(v))
                        && !url_matches_js_allowed_hosts(&parsed_url, &secret.allowed_hosts, guard.allow_test_loopback)
                    {
                        return Err(format!(
                            "Credential value cannot be sent to host `{}` (not in credential's allowed_hosts)",
                            parsed_url.host_str().unwrap_or("")
                        ));
                    }
                }
            }

            let mut substituted = raw_val.clone();
            for (handle, secret) in &guard.handle_to_secret {
                if substituted.contains(handle) {
                    let host_ok =
                        url_matches_js_allowed_hosts(&parsed_url, &secret.allowed_hosts, guard.allow_test_loopback);
                    if !host_ok {
                        return Err(format!(
                            "Credential cannot be sent to host `{}` (not in credential's allowed_hosts)",
                            parsed_url.host_str().unwrap_or("")
                        ));
                    }
                    substituted = substituted.replace(handle, &secret.plaintext);
                }
            }

            let val =
                HeaderValue::from_str(&substituted).map_err(|_| format!("Invalid header value for `{raw_name}`"))?;
            out_headers.push((name, val));
        }

        // Resolve multipart upload references from pre-validated staged_uploads.
        let mut prepared_parts: Vec<PreparedPart> = Vec::new();
        let mut used_ids: Vec<String> = Vec::new();
        if let Some(parts) = payload.multipart {
            for part in parts {
                if let Some(uid) = part.upload_id {
                    let Some(file_info) = guard.resolved_uploads.get(&uid).cloned() else {
                        return Err(format!(
                            "Staged upload `{uid}` was not found, has expired, or has not finished uploading"
                        ));
                    };
                    used_ids.push(uid);
                    prepared_parts.push(PreparedPart::File {
                        field_name: part.name,
                        filename: part.filename.unwrap_or(file_info.filename),
                        mime_type: part.mime_type.unwrap_or(file_info.mime_type),
                        size: file_info.actual_size_bytes,
                        disk_path: file_info.disk_path,
                    });
                } else {
                    prepared_parts.push(PreparedPart::Text {
                        field_name: part.name,
                        value: part.value.unwrap_or_default(),
                    });
                }
            }
        }

        (
            guard.deadline,
            allow_loopback_this_url,
            parsed_url,
            out_headers,
            prepared_parts,
            used_ids,
        )
    };

    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        state.lock().unwrap_or_else(|e| e.into_inner()).timed_out = true;
        return Err("Custom tool execution deadline exceeded".to_owned());
    }

    let method_str = payload.method.unwrap_or_else(|| "GET".to_owned()).to_ascii_uppercase();
    let method = reqwest::Method::from_bytes(method_str.as_bytes())
        .map_err(|_| format!("Invalid HTTP method `{method_str}`"))?;

    let fetch_result = tokio_handle.block_on(tokio::time::timeout(remaining, async move {
        let client = ssrf::build_safe_http_client(remaining, allow_loopback_client)
            .map_err(|e| format!("Failed to build HTTP client: {e}"))?;

        let mut req = client.request(method, resolved_url);
        for (name, val) in built_headers {
            req = req.header(name, val);
        }

        if !resolved_parts.is_empty() {
            let mut form = Form::new();
            for part in resolved_parts {
                match part {
                    PreparedPart::Text { field_name, value } => {
                        form = form.text(field_name, value);
                    }
                    PreparedPart::File {
                        field_name,
                        filename,
                        mime_type,
                        size,
                        disk_path,
                    } => {
                        let file = tokio::fs::File::open(&disk_path)
                            .await
                            .map_err(|e| format!("Failed to open staged upload file: {e}"))?;
                        let stream = ReaderStream::new(file);
                        let body = reqwest::Body::wrap_stream(stream);
                        let mp = Part::stream_with_length(body, size)
                            .file_name(filename)
                            .mime_str(&mime_type)
                            .map_err(|e| format!("Invalid upload MIME type `{mime_type}`: {e}"))?;
                        form = form.part(field_name, mp);
                    }
                }
            }
            req = req.multipart(form);
        } else if let Some(body) = payload.body {
            req = req.body(body);
        }

        let response = req
            .send()
            .await
            .map_err(|e| format!("HTTP request failed: {}", e.without_url()))?;

        let status = response.status();
        let mut resp_headers = Map::new();
        for (k, v) in response.headers() {
            if let Ok(vs) = v.to_str() {
                resp_headers.insert(k.as_str().to_owned(), Value::String(vs.to_owned()));
            }
        }

        // Stream response body with a strict 4 MB cap!
        let mut body_bytes = Vec::new();
        let mut stream = response.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|e| format!("Error reading HTTP response: {}", e.without_url()))?;
            if body_bytes.len().saturating_add(chunk.len()) > MAX_FETCH_RESPONSE_BYTES {
                return Err("HTTP response exceeded the 4 MB maximum body size".to_owned());
            }
            body_bytes.extend_from_slice(&chunk);
        }

        let body_text = String::from_utf8_lossy(&body_bytes).into_owned();
        Ok::<(u16, bool, Map<String, Value>, String), String>((
            status.as_u16(),
            status.is_success(),
            resp_headers,
            body_text,
        ))
    }));

    match fetch_result {
        Ok(Ok((status_code, is_ok, resp_headers, body_text))) => {
            if is_ok && !used_upload_ids.is_empty() {
                let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
                for uid in used_upload_ids {
                    guard.consumed_uploads.insert(uid);
                }
            }
            Ok(json!({
                "ok": is_ok,
                "status": status_code,
                "headers": resp_headers,
                "body": body_text,
            }))
        }
        Ok(Err(err)) => Err(err),
        Err(_) => {
            state.lock().unwrap_or_else(|e| e.into_inner()).timed_out = true;
            Err("ctx.fetch() timed out against tool deadline".to_owned())
        }
    }
}

enum PreparedPart {
    Text {
        field_name: String,
        value: String,
    },
    File {
        field_name: String,
        filename: String,
        mime_type: String,
        size: u64,
        disk_path: std::path::PathBuf,
    },
}
