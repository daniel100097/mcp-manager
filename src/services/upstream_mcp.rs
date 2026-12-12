use std::collections::HashMap;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use futures::StreamExt;
use http::{HeaderName, HeaderValue};
use laravel::cache;
use laravel::context::Context as LaravelContext;
use laravel::model::update;
use laravel::prelude::*;
use oauth2::TokenResponse;
use rmcp::model::{CallToolRequestParams, CallToolResult, ClientJsonRpcMessage, JsonObject, Tool};
use rmcp::service::{RoleClient, RunningService, ServiceExt};
use rmcp::transport::StreamableHttpClientTransport;
use rmcp::transport::auth::{
    AuthError, AuthorizationManager, AuthorizationMetadata, CredentialRefreshGuard, CredentialStore, OAuthClientConfig,
    OAuthHttpClient, OAuthHttpClientError, OAuthHttpClientFuture, OAuthHttpRedirectPolicy, OAuthHttpRequest,
    StateStore, StoredAuthorizationState, StoredCredentials,
};
use rmcp::transport::streamable_http_client::{
    SseError, StreamableHttpClient, StreamableHttpClientTransportConfig, StreamableHttpError,
    StreamableHttpPostResponse, StreamableHttpResponseLimits,
};
use sha2::{Digest, Sha256};
use thiserror::Error;
use tokio::sync::{Mutex, RwLock};
use url::Url;

use crate::config::services::PlatformConfig;
use crate::models::{
    AUTH_MODE_BEARER_TOKEN, AUTH_MODE_CUSTOM_HEADER, AUTH_MODE_NONE, AUTH_MODE_OAUTH2, AUTH_MODE_QUERY_PARAM,
    CREDENTIAL_KIND_OAUTH2, CREDENTIAL_KIND_STATIC_SECRET, Credential, CredentialPayload, McpServer,
    OAUTH_STATUS_CONNECTED, OAUTH_STATUS_DISCONNECTED, OAUTH_STATUS_EXPIRED, OAuthServerConfig,
    url_matches_allowed_hosts,
};
use crate::services::ssrf::{self, SsrfError};

const IDLE_EVICTION_TTL: Duration = Duration::from_secs(600);
const MAX_OAUTH_HTTP_RESPONSE_BYTES: usize = 1024 * 1024;
const MAX_OAUTH_REDIRECT_HOPS: usize = 5;

pub const FORBIDDEN_CUSTOM_HEADERS: &[&str] = &[
    "host",
    "content-length",
    "transfer-encoding",
    "connection",
    "accept",
    "mcp-session-id",
    "mcp-protocol-version",
];

#[derive(Debug, Error)]
pub enum UpstreamMcpError {
    #[error("SSRF policy violation: {0}")]
    Ssrf(#[from] SsrfError),
    #[error("Authentication required: {0}")]
    AuthRequired(String),
    #[error("Invalid auth configuration: {0}")]
    InvalidConfig(String),
    #[error("Upstream MCP request timed out after {0} ms")]
    Timeout(i32),
    #[error("Upstream MCP error: {0}")]
    Transport(String),
    #[error("Database error: {0}")]
    Internal(String),
}

impl UpstreamMcpError {
    pub fn is_auth_required(&self) -> bool {
        matches!(self, Self::AuthRequired(_))
    }
}

pub struct ListedUpstreamTools {
    pub tools: Vec<Tool>,
    pub protocol_version: Option<String>,
}

/// Wraps `reqwest::Client` so every `StreamableHttpClient` error strips its URL via
/// `without_url()` before `rmcp` can log or propagate it (preventing `query_param` leaks).
#[derive(Debug, Clone)]
struct SanitizedStreamableClient(reqwest::Client);

#[derive(Debug, Error)]
#[error("{0}")]
struct SanitizedHttpError(String);

fn map_streamable_err(err: StreamableHttpError<reqwest::Error>) -> StreamableHttpError<SanitizedHttpError> {
    match err {
        StreamableHttpError::Sse(e) => StreamableHttpError::Sse(e),
        StreamableHttpError::Io(e) => StreamableHttpError::Io(e),
        StreamableHttpError::Client(e) => StreamableHttpError::Client(SanitizedHttpError(e.without_url().to_string())),
        StreamableHttpError::HttpStatus(e) => StreamableHttpError::HttpStatus(e),
        StreamableHttpError::UnexpectedEndOfStream => StreamableHttpError::UnexpectedEndOfStream,
        StreamableHttpError::UnexpectedServerResponse(s) => {
            StreamableHttpError::UnexpectedServerResponse(strip_url_query_params(&s).into())
        }
        StreamableHttpError::ResponseBodyTooLarge { max_size } => {
            StreamableHttpError::ResponseBodyTooLarge { max_size }
        }
        StreamableHttpError::UnexpectedContentType(ct) => StreamableHttpError::UnexpectedContentType(ct),
        StreamableHttpError::ServerDoesNotSupportSse => StreamableHttpError::ServerDoesNotSupportSse,
        StreamableHttpError::ServerDoesNotSupportDeleteSession => {
            StreamableHttpError::ServerDoesNotSupportDeleteSession
        }
        StreamableHttpError::TokioJoinError(e) => StreamableHttpError::TokioJoinError(e),
        StreamableHttpError::Deserialize(e) => StreamableHttpError::Deserialize(e),
        StreamableHttpError::TransportChannelClosed => StreamableHttpError::TransportChannelClosed,
        StreamableHttpError::MissingSessionIdInResponse => StreamableHttpError::MissingSessionIdInResponse,
        StreamableHttpError::Auth(e) => StreamableHttpError::Auth(e),
        StreamableHttpError::AuthRequired(e) => StreamableHttpError::AuthRequired(e),
        StreamableHttpError::InsufficientScope(e) => StreamableHttpError::InsufficientScope(e),
        other => StreamableHttpError::Client(SanitizedHttpError(strip_url_query_params(&other.to_string()))),
    }
}

impl StreamableHttpClient for SanitizedStreamableClient {
    type Error = SanitizedHttpError;

    async fn post_message(
        &self,
        uri: Arc<str>,
        message: ClientJsonRpcMessage,
        session_id: Option<Arc<str>>,
        auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
    ) -> Result<StreamableHttpPostResponse, StreamableHttpError<Self::Error>> {
        self.0
            .post_message(uri, message, session_id, auth_header, custom_headers)
            .await
            .map_err(map_streamable_err)
    }

    async fn post_message_with_max_sse_event_size(
        &self,
        uri: Arc<str>,
        message: ClientJsonRpcMessage,
        session_id: Option<Arc<str>>,
        auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
        max_sse_event_size: usize,
    ) -> Result<StreamableHttpPostResponse, StreamableHttpError<Self::Error>> {
        self.0
            .post_message_with_max_sse_event_size(
                uri,
                message,
                session_id,
                auth_header,
                custom_headers,
                max_sse_event_size,
            )
            .await
            .map_err(map_streamable_err)
    }

    async fn post_message_with_response_limits(
        &self,
        uri: Arc<str>,
        message: ClientJsonRpcMessage,
        session_id: Option<Arc<str>>,
        auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
        limits: StreamableHttpResponseLimits,
    ) -> Result<StreamableHttpPostResponse, StreamableHttpError<Self::Error>> {
        self.0
            .post_message_with_response_limits(uri, message, session_id, auth_header, custom_headers, limits)
            .await
            .map_err(map_streamable_err)
    }

    async fn delete_session(
        &self,
        uri: Arc<str>,
        session_id: Arc<str>,
        auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
    ) -> Result<(), StreamableHttpError<Self::Error>> {
        self.0
            .delete_session(uri, session_id, auth_header, custom_headers)
            .await
            .map_err(map_streamable_err)
    }

    async fn get_stream(
        &self,
        uri: Arc<str>,
        session_id: Option<Arc<str>>,
        last_event_id: Option<String>,
        auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
    ) -> Result<futures::stream::BoxStream<'static, Result<sse_stream::Sse, SseError>>, StreamableHttpError<Self::Error>>
    {
        self.0
            .get_stream(uri, session_id, last_event_id, auth_header, custom_headers)
            .await
            .map_err(map_streamable_err)
    }

    async fn get_stream_with_max_sse_event_size(
        &self,
        uri: Arc<str>,
        session_id: Option<Arc<str>>,
        last_event_id: Option<String>,
        auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
        max_sse_event_size: usize,
    ) -> Result<futures::stream::BoxStream<'static, Result<sse_stream::Sse, SseError>>, StreamableHttpError<Self::Error>>
    {
        self.0
            .get_stream_with_max_sse_event_size(
                uri,
                session_id,
                last_event_id,
                auth_header,
                custom_headers,
                max_sse_event_size,
            )
            .await
            .map_err(map_streamable_err)
    }
}

/// SSRF-hardened `OAuthHttpClient` for `rmcp::transport::auth::AuthorizationManager`:
/// enforces `no_proxy()`, `SafeDnsResolver`, IP-literal pre-checks, bounded response bodies,
/// zero redirects on `Stop` (token requests), and per-hop SSRF revalidation on `Follow`.
struct SafeOAuthHttpClient {
    client: reqwest::Client,
    allow_private: bool,
}

impl SafeOAuthHttpClient {
    fn new(allow_private: bool) -> Result<Self, SsrfError> {
        let client = ssrf::build_safe_http_client(Duration::from_secs(30), allow_private)?;
        Ok(Self { client, allow_private })
    }
}

impl OAuthHttpClient for SafeOAuthHttpClient {
    fn execute(&self, request: OAuthHttpRequest) -> OAuthHttpClientFuture<'_> {
        Box::pin(async move {
            let OAuthHttpRequest {
                request: initial_req,
                redirect_policy,
                timeout,
                ..
            } = request;

            let method = initial_req.method().clone();
            let headers = initial_req.headers().clone();
            let body_bytes = initial_req.body().clone();
            let mut current_url = ssrf::validate_outbound_url(&initial_req.uri().to_string(), self.allow_private)
                .map_err(|e| Box::new(e) as OAuthHttpClientError)?;

            let mut hops = 0usize;
            loop {
                let mut builder = self.client.request(method.clone(), current_url.clone());
                if let Some(t) = timeout {
                    builder = builder.timeout(t);
                }
                for (name, val) in &headers {
                    if hops > 0
                        && matches!(
                            name.as_str().to_ascii_lowercase().as_str(),
                            "authorization" | "cookie" | "x-api-key"
                        )
                    {
                        continue;
                    }
                    builder = builder.header(name, val);
                }
                if !body_bytes.is_empty() && (hops == 0 || matches!(method.as_str(), "POST" | "PUT" | "PATCH")) {
                    builder = builder.body(body_bytes.clone());
                }

                let response = builder
                    .send()
                    .await
                    .map_err(|e| Box::new(SanitizedHttpError(e.without_url().to_string())) as OAuthHttpClientError)?;

                if response.status().is_redirection() && redirect_policy == OAuthHttpRedirectPolicy::Follow {
                    if hops >= MAX_OAUTH_REDIRECT_HOPS {
                        return Err(
                            Box::new(SanitizedHttpError("Too many OAuth redirects".to_owned())) as OAuthHttpClientError
                        );
                    }
                    let Some(location) = response.headers().get(http::header::LOCATION) else {
                        return Err(
                            Box::new(SanitizedHttpError("OAuth redirect missing Location header".to_owned()))
                                as OAuthHttpClientError,
                        );
                    };
                    let location_str = location.to_str().map_err(|e| Box::new(e) as OAuthHttpClientError)?;
                    let next = current_url
                        .join(location_str)
                        .map_err(|e| Box::new(e) as OAuthHttpClientError)?;
                    current_url = ssrf::validate_outbound_url(next.as_str(), self.allow_private)
                        .map_err(|e| Box::new(e) as OAuthHttpClientError)?;
                    hops += 1;
                    continue;
                }

                let mut resp_builder = oauth2::http::Response::builder()
                    .status(response.status())
                    .version(response.version());
                for (name, value) in response.headers() {
                    resp_builder = resp_builder.header(name, value);
                }

                let mut body = Vec::new();
                let mut stream = response.bytes_stream();
                while let Some(chunk) = stream.next().await {
                    let chunk = chunk.map_err(|e| {
                        Box::new(SanitizedHttpError(e.without_url().to_string())) as OAuthHttpClientError
                    })?;
                    if chunk.len() > MAX_OAUTH_HTTP_RESPONSE_BYTES.saturating_sub(body.len()) {
                        return Err(
                            Box::new(SanitizedHttpError("OAuth HTTP response body too large".to_owned()))
                                as OAuthHttpClientError,
                        );
                    }
                    body.extend_from_slice(&chunk);
                }

                return resp_builder.body(body).map_err(|e| Box::new(e) as OAuthHttpClientError);
            }
        })
    }
}

struct PooledSession {
    config_hash: String,
    service: Arc<RunningService<RoleClient, ()>>,
    protocol_version: Option<String>,
    secrets_to_scrub: Vec<String>,
    last_used: Instant,
}

#[derive(Default)]
pub struct UpstreamSessionPool {
    sessions: RwLock<HashMap<u64, PooledSession>>,
    connect_locks: Mutex<HashMap<u64, Arc<Mutex<()>>>>,
}

static POOL: OnceLock<UpstreamSessionPool> = OnceLock::new();

pub fn session_pool() -> &'static UpstreamSessionPool {
    POOL.get_or_init(UpstreamSessionPool::default)
}

impl UpstreamSessionPool {
    pub async fn evict_server(&self, mcp_server_id: u64) {
        let removed = self.sessions.write().await.remove(&mcp_server_id);
        self.connect_locks.lock().await.remove(&mcp_server_id);
        drop(removed);
    }

    pub async fn evict_servers_using_credential(&self, credential_id: u64) -> laravel::Result<()> {
        let servers = McpServer::query()
            .filter(McpServer::credential_id.eq(credential_id))
            .get()
            .await?;

        let mut sessions = self.sessions.write().await;
        let mut locks = self.connect_locks.lock().await;
        for server in servers {
            sessions.remove(&server.id);
            locks.remove(&server.id);
        }
        Ok(())
    }

    async fn server_connect_lock(&self, mcp_server_id: u64) -> Arc<Mutex<()>> {
        let mut locks = self.connect_locks.lock().await;
        locks
            .entry(mcp_server_id)
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    async fn evict_idle(&self) {
        let now = Instant::now();
        let mut sessions = self.sessions.write().await;
        sessions.retain(|_, entry| now.duration_since(entry.last_used) < IDLE_EVICTION_TTL);
    }

    async fn get_or_connect(
        &self,
        server: &McpServer,
    ) -> Result<(Arc<RunningService<RoleClient, ()>>, Option<String>, Vec<String>), UpstreamMcpError> {
        self.evict_idle().await;

        let resolved = resolve_connection(server).await?;

        {
            let mut sessions = self.sessions.write().await;
            if let Some(entry) = sessions.get_mut(&server.id)
                && entry.config_hash == resolved.config_hash
                && !entry.service.is_closed()
            {
                entry.last_used = Instant::now();
                return Ok((
                    entry.service.clone(),
                    entry.protocol_version.clone(),
                    entry.secrets_to_scrub.clone(),
                ));
            }
        }

        let lock = self.server_connect_lock(server.id).await;
        let _guard = lock.lock().await;

        {
            let mut sessions = self.sessions.write().await;
            if let Some(entry) = sessions.get_mut(&server.id)
                && entry.config_hash == resolved.config_hash
                && !entry.service.is_closed()
            {
                entry.last_used = Instant::now();
                return Ok((
                    entry.service.clone(),
                    entry.protocol_version.clone(),
                    entry.secrets_to_scrub.clone(),
                ));
            }
        }

        let timeout = Duration::from_millis(server.timeout_ms.clamp(1_000, 60_000) as u64);
        let http_client = SanitizedStreamableClient(ssrf::build_safe_http_client(timeout, resolved.allow_private)?);

        let mut transport_config = StreamableHttpClientTransportConfig::with_uri(resolved.effective_uri.clone());
        transport_config.allow_stateless = true;
        transport_config.reinit_on_expired_session = true;
        transport_config.custom_headers = resolved.custom_headers;
        if let Some(bearer) = resolved.auth_header {
            transport_config.auth_header = Some(bearer);
        }

        let transport = StreamableHttpClientTransport::with_client(http_client, transport_config);

        let service = tokio::time::timeout(timeout, ().serve(transport))
            .await
            .map_err(|_| UpstreamMcpError::Timeout(server.timeout_ms))?
            .map_err(|err| classify_transport_error(err.to_string(), &resolved.secrets_to_scrub))?;

        let protocol_version = service
            .peer_info()
            .map(|info| info.protocol_version.as_str().to_owned());

        let service = Arc::new(service);
        self.sessions.write().await.insert(
            server.id,
            PooledSession {
                config_hash: resolved.config_hash,
                service: service.clone(),
                protocol_version: protocol_version.clone(),
                secrets_to_scrub: resolved.secrets_to_scrub.clone(),
                last_used: Instant::now(),
            },
        );

        Ok((service, protocol_version, resolved.secrets_to_scrub))
    }

    pub async fn list_tools(&self, server: &McpServer) -> Result<ListedUpstreamTools, UpstreamMcpError> {
        let timeout = Duration::from_millis(server.timeout_ms.clamp(1_000, 60_000) as u64);
        let (service, protocol_version, secrets) = self.get_or_connect(server).await?;

        let result = tokio::time::timeout(timeout, service.list_all_tools()).await;
        match result {
            Ok(Ok(tools)) => Ok(ListedUpstreamTools {
                tools,
                protocol_version,
            }),
            Ok(Err(err)) => {
                self.evict_server(server.id).await;
                Err(classify_transport_error(err.to_string(), &secrets))
            }
            Err(_) => {
                self.evict_server(server.id).await;
                Err(UpstreamMcpError::Timeout(server.timeout_ms))
            }
        }
    }

    pub async fn call_tool(
        &self,
        server: &McpServer,
        upstream_name: &str,
        arguments: Option<JsonObject>,
    ) -> Result<CallToolResult, UpstreamMcpError> {
        let timeout = Duration::from_millis(server.timeout_ms.clamp(1_000, 60_000) as u64);
        let (service, _, secrets) = self.get_or_connect(server).await?;

        let mut params = CallToolRequestParams::new(upstream_name.to_owned());
        params.arguments = arguments;

        let result = tokio::time::timeout(timeout, service.call_tool(params)).await;
        match result {
            Ok(Ok(res)) => Ok(res),
            Ok(Err(err)) => {
                let classified = classify_transport_error(err.to_string(), &secrets);
                if classified.is_auth_required()
                    || err.to_string().contains("Transport")
                    || err.to_string().contains("closed")
                {
                    self.evict_server(server.id).await;
                }
                Err(classified)
            }
            Err(_) => {
                self.evict_server(server.id).await;
                Err(UpstreamMcpError::Timeout(server.timeout_ms))
            }
        }
    }
}

struct ResolvedConnection {
    effective_uri: String,
    auth_header: Option<String>,
    custom_headers: HashMap<HeaderName, HeaderValue>,
    config_hash: String,
    allow_private: bool,
    secrets_to_scrub: Vec<String>,
}

async fn resolve_connection(server: &McpServer) -> Result<ResolvedConnection, UpstreamMcpError> {
    let allow_private = laravel::config()
        .section::<PlatformConfig>()
        .allow_private_upstream_urls;

    let mut url = ssrf::validate_outbound_url(&server.endpoint_url, allow_private)?;
    let mut auth_header: Option<String> = None;
    let mut custom_headers: HashMap<HeaderName, HeaderValue> = HashMap::new();
    let mut secrets_to_scrub: Vec<String> = Vec::new();
    let mut token_fingerprint = String::new();

    for (raw_name, raw_val) in &server.auth_injection_config.extra_headers {
        let lower = raw_name.trim().to_ascii_lowercase();
        if FORBIDDEN_CUSTOM_HEADERS.contains(&lower.as_str())
            || (lower == "authorization"
                && matches!(server.auth_mode.as_str(), AUTH_MODE_BEARER_TOKEN | AUTH_MODE_OAUTH2))
        {
            return Err(UpstreamMcpError::InvalidConfig(format!(
                "Header `{raw_name}` is not allowed in extra_headers"
            )));
        }
        let name = HeaderName::from_bytes(lower.as_bytes())
            .map_err(|_| UpstreamMcpError::InvalidConfig(format!("Invalid header name `{raw_name}`")))?;
        let value = HeaderValue::from_str(raw_val)
            .map_err(|_| UpstreamMcpError::InvalidConfig(format!("Invalid header value for `{raw_name}`")))?;
        custom_headers.insert(name, value);
    }

    let credential = match server.credential_id {
        Some(cred_id) => Credential::first_where(Credential::id.eq(cred_id) & Credential::user_id.eq(server.user_id))
            .await
            .map_err(|err| UpstreamMcpError::Internal(err.to_string()))?,
        None => None,
    };

    match server.auth_mode.as_str() {
        AUTH_MODE_NONE => {}
        AUTH_MODE_BEARER_TOKEN => {
            let secret = extract_static_secret(credential.as_ref(), &url)?;
            secrets_to_scrub.push(secret.clone());
            token_fingerprint = sha256_hex(secret.as_bytes());
            auth_header = Some(secret);
        }
        AUTH_MODE_CUSTOM_HEADER => {
            let secret = extract_static_secret(credential.as_ref(), &url)?;
            let header_raw = server
                .auth_injection_config
                .header_name
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .ok_or_else(|| UpstreamMcpError::InvalidConfig("Custom header name is required.".to_owned()))?;

            let lower = header_raw.to_ascii_lowercase();
            if FORBIDDEN_CUSTOM_HEADERS.contains(&lower.as_str()) {
                return Err(UpstreamMcpError::InvalidConfig(format!(
                    "Header `{header_raw}` cannot be used for auth injection."
                )));
            }

            let name = HeaderName::from_bytes(lower.as_bytes())
                .map_err(|_| UpstreamMcpError::InvalidConfig(format!("Invalid header name `{header_raw}`")))?;

            let rendered = match server
                .auth_injection_config
                .scheme
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                Some(scheme) => format!("{scheme} {secret}"),
                None => secret.clone(),
            };

            let value = HeaderValue::from_str(&rendered).map_err(|_| {
                UpstreamMcpError::InvalidConfig("Credential contains invalid header characters.".to_owned())
            })?;
            secrets_to_scrub.push(secret);
            token_fingerprint = sha256_hex(rendered.as_bytes());
            custom_headers.insert(name, value);
        }
        AUTH_MODE_QUERY_PARAM => {
            let secret = extract_static_secret(credential.as_ref(), &url)?;
            let param_name = server
                .auth_injection_config
                .query_param
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .ok_or_else(|| UpstreamMcpError::InvalidConfig("Query parameter name is required.".to_owned()))?;

            url.query_pairs_mut().append_pair(param_name, &secret);
            secrets_to_scrub.push(secret.clone());
            token_fingerprint = sha256_hex(secret.as_bytes());
        }
        AUTH_MODE_OAUTH2 => {
            let cred = credential
                .ok_or_else(|| UpstreamMcpError::AuthRequired("OAuth 2.1 account is not connected yet.".to_owned()))?;
            if cred.kind != CREDENTIAL_KIND_OAUTH2 {
                return Err(UpstreamMcpError::InvalidConfig(
                    "OAuth 2.1 server requires an oauth2 credential.".to_owned(),
                ));
            }
            let access_token = resolve_oauth_access_token(server, &cred, allow_private).await?;
            secrets_to_scrub.push(access_token.clone());
            token_fingerprint = sha256_hex(access_token.as_bytes());
            auth_header = Some(access_token);
        }
        other => {
            return Err(UpstreamMcpError::InvalidConfig(format!(
                "Unsupported auth_mode `{other}`"
            )));
        }
    }

    let mut hasher = Sha256::new();
    hasher.update(server.endpoint_url.as_bytes());
    hasher.update(b"|");
    hasher.update(server.auth_mode.as_bytes());
    hasher.update(b"|");
    hasher.update(
        serde_json::to_string(&server.auth_injection_config)
            .unwrap_or_default()
            .as_bytes(),
    );
    hasher.update(b"|");
    hasher.update(server.timeout_ms.to_le_bytes());
    hasher.update(b"|");
    hasher.update(server.credential_id.unwrap_or(0).to_le_bytes());
    hasher.update(b"|");
    hasher.update(token_fingerprint.as_bytes());
    let digest = hasher.finalize();
    let config_hash: String = digest.iter().map(|b| format!("{b:02x}")).collect();

    Ok(ResolvedConnection {
        effective_uri: url.to_string(),
        auth_header,
        custom_headers,
        config_hash,
        allow_private,
        secrets_to_scrub,
    })
}

fn extract_static_secret(credential: Option<&Credential>, target_url: &Url) -> Result<String, UpstreamMcpError> {
    let cred = credential
        .ok_or_else(|| UpstreamMcpError::AuthRequired("No credential is attached to this MCP server.".to_owned()))?;
    if cred.kind != CREDENTIAL_KIND_STATIC_SECRET {
        return Err(UpstreamMcpError::InvalidConfig(
            "This auth mode requires a static secret credential.".to_owned(),
        ));
    }
    if !cred.allowed_hosts.is_empty() && !url_matches_allowed_hosts(target_url, &cred.allowed_hosts) {
        return Err(UpstreamMcpError::InvalidConfig(format!(
            "Endpoint host does not match credential `{}` allowed_hosts.",
            cred.name
        )));
    }
    cred.secret_payload
        .static_secret_value()
        .map(ToOwned::to_owned)
        .ok_or_else(|| UpstreamMcpError::InvalidConfig("Credential is missing a static secret value.".to_owned()))
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hasher.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

pub fn classify_transport_error(raw: String, secrets_to_scrub: &[String]) -> UpstreamMcpError {
    let mut sanitized = strip_url_query_params(&raw);
    for secret in secrets_to_scrub {
        if !secret.is_empty() {
            sanitized = sanitized.replace(secret, "[REDACTED]");
        }
    }

    let lower = sanitized.to_ascii_lowercase();
    if lower.contains("auth required")
        || lower.contains("authorization required")
        || lower.contains("insufficient scope")
        || lower.contains("unauthorized")
        || lower.contains("http 401")
        || lower.contains("status: 401")
    {
        UpstreamMcpError::AuthRequired(sanitized)
    } else {
        UpstreamMcpError::Transport(sanitized)
    }
}

/// Removes query strings from any URLs embedded inside error messages so `query_param`
/// credentials can never leak into `last_sync_error`, `activity_logs`, or UI errors.
pub fn strip_url_query_params(message: &str) -> String {
    let mut out = String::with_capacity(message.len());
    let mut rest = message;

    while let Some(pos) = match (rest.find("http://"), rest.find("https://")) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    } {
        out.push_str(&rest[..pos]);
        let url_part = &rest[pos..];
        let end = url_part
            .find(|c: char| c.is_whitespace() || matches!(c, ')' | ']' | '"' | '\'' | ',' | ';'))
            .unwrap_or(url_part.len());
        let candidate = &url_part[..end];
        if let Some(q_pos) = candidate.find('?') {
            out.push_str(&candidate[..q_pos]);
            out.push_str("?<redacted>");
        } else {
            out.push_str(candidate);
        }
        rest = &url_part[end..];
    }

    out.push_str(rest);
    out
}

/// Builds an `rmcp::transport::auth::AuthorizationManager` backed by our SSRF-safe,
/// no-proxy `SafeOAuthHttpClient` (honoring `Stop` redirect policy on token exchanges).
pub async fn build_authorization_manager(
    server: &McpServer,
    credential_id: u64,
    allow_private: bool,
) -> Result<AuthorizationManager, UpstreamMcpError> {
    let oauth_http = Arc::new(SafeOAuthHttpClient::new(allow_private)?);
    let mut manager = AuthorizationManager::new_with_oauth_http_client(&server.endpoint_url, oauth_http)
        .await
        .map_err(|err| UpstreamMcpError::Transport(strip_url_query_params(&err.to_string())))?;

    manager.set_credential_store(DbCredentialStore::new(credential_id, server.user_id));
    manager.set_state_store(CacheStateStore::new());

    Ok(manager)
}

pub fn apply_saved_oauth_config(
    manager: &mut AuthorizationManager,
    oauth_cfg: &OAuthServerConfig,
    server: &McpServer,
) -> Result<(), UpstreamMcpError> {
    if let (Some(auth_ep), Some(token_ep)) = (
        oauth_cfg.authorization_endpoint.clone(),
        oauth_cfg.token_endpoint.clone(),
    ) {
        let mut metadata = AuthorizationMetadata::default();
        metadata.authorization_endpoint = auth_ep;
        metadata.token_endpoint = token_ep;
        metadata.registration_endpoint = oauth_cfg.registration_endpoint.clone();
        metadata.issuer = oauth_cfg.issuer.clone();
        manager.set_metadata(metadata);

        if let Some(client_id) = oauth_cfg.client_id.clone() {
            let redirect_uri = oauth_callback_url();
            let mut client_cfg = OAuthClientConfig::new(client_id, redirect_uri).with_application_type("web");
            client_cfg.scopes = oauth_cfg.scopes.clone();
            if let Some(secret) = &server.oauth_client_secret {
                client_cfg = client_cfg.with_client_secret(secret.as_str().to_owned());
            }
            manager
                .configure_client(client_cfg)
                .map_err(|err| UpstreamMcpError::InvalidConfig(err.to_string()))?;
        }
    }
    Ok(())
}

/// Canonical callback URL, normalized identically to the CIMD `redirect_uris` entry when
/// `APP_URL` is public HTTPS.
pub fn oauth_callback_url() -> String {
    let config = laravel::config();
    if let Some(public_base) = ssrf::public_https_base_url(&config.app.url) {
        return format!("{public_base}/mcp-servers/oauth/callback");
    }
    let base = config.app.url.trim_end_matches('/');
    format!("{base}/mcp-servers/oauth/callback")
}

async fn resolve_oauth_access_token(
    server: &McpServer,
    credential: &Credential,
    allow_private: bool,
) -> Result<String, UpstreamMcpError> {
    let mut manager = build_authorization_manager(server, credential.id, allow_private).await?;

    // Run metadata resolution so rmcp's `discovered_resource` matches what was sent on authorize.
    if let Ok(resolution) = manager.resolve_metadata().await {
        manager.set_metadata(resolution.metadata);
    }

    if let Some(oauth_cfg) = &server.oauth_config {
        apply_saved_oauth_config(&mut manager, oauth_cfg, server)?;
    }

    if server
        .oauth_config
        .as_ref()
        .and_then(|c| c.client_id.as_ref())
        .is_none()
    {
        let initialized = manager
            .initialize_from_store()
            .await
            .map_err(|err| UpstreamMcpError::AuthRequired(strip_url_query_params(&err.to_string())))?;
        if !initialized {
            return Err(UpstreamMcpError::AuthRequired(
                "OAuth 2.1 authorization is required. Connect this server in the UI.".to_owned(),
            ));
        }
    }

    manager.get_access_token().await.map_err(|err| match err {
        AuthError::AuthorizationRequired | AuthError::TokenRefreshRejected(_) => {
            UpstreamMcpError::AuthRequired(strip_url_query_params(&err.to_string()))
        }
        other => UpstreamMcpError::Transport(strip_url_query_params(&other.to_string())),
    })
}

struct CacheLockReleaseGuard {
    key: String,
    owner: String,
    ctx: LaravelContext,
}

impl Drop for CacheLockReleaseGuard {
    fn drop(&mut self) {
        let key = self.key.clone();
        let owner = self.owner.clone();
        let ctx = self.ctx.clone();
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(ctx.scope(async move {
                if let Ok(lock) = cache::restore_lock(&key, &owner) {
                    let _ = lock.release().await;
                }
            }));
        }
    }
}

pub struct DbCredentialStore {
    credential_id: u64,
    user_id: u64,
    ctx: LaravelContext,
}

impl DbCredentialStore {
    pub fn new(credential_id: u64, user_id: u64) -> Self {
        Self {
            credential_id,
            user_id,
            ctx: LaravelContext::current().expect("Laravel context must be active"),
        }
    }
}

#[async_trait]
impl CredentialStore for DbCredentialStore {
    async fn load(&self) -> Result<Option<StoredCredentials>, AuthError> {
        let credential_id = self.credential_id;
        let user_id = self.user_id;
        self.ctx
            .clone()
            .scope(async move {
                let cred = Credential::first_where(Credential::id.eq(credential_id) & Credential::user_id.eq(user_id))
                    .await
                    .map_err(|err| AuthError::CredentialStoreError(err.to_string()))?;

                Ok(cred.and_then(|c| c.secret_payload.stored_oauth().cloned()))
            })
            .await
    }

    async fn save(&self, credentials: StoredCredentials) -> Result<(), AuthError> {
        let credential_id = self.credential_id;
        let user_id = self.user_id;
        self.ctx
            .clone()
            .scope(async move {
                let Some(mut cred) =
                    Credential::first_where(Credential::id.eq(credential_id) & Credential::user_id.eq(user_id))
                        .await
                        .map_err(|err| AuthError::CredentialStoreError(err.to_string()))?
                else {
                    return Err(AuthError::CredentialStoreError("Credential not found".to_owned()));
                };

                let now = laravel::now();
                let oauth_expires_at = credentials
                    .token_response
                    .as_ref()
                    .and_then(|resp| resp.expires_in())
                    .map(|dur| now.clone() + dur);

                let status = if credentials.token_response.is_some() {
                    OAUTH_STATUS_CONNECTED
                } else {
                    OAUTH_STATUS_DISCONNECTED
                };

                update!(cred {
                    secret_payload: CredentialPayload::oauth2(credentials),
                    oauth_status: Some(status),
                    oauth_expires_at: oauth_expires_at,
                    last_refreshed_at: Some(now),
                })
                .await
                .map_err(|err| AuthError::CredentialStoreError(err.to_string()))?;

                Ok(())
            })
            .await
    }

    async fn clear(&self) -> Result<(), AuthError> {
        let credential_id = self.credential_id;
        let user_id = self.user_id;
        self.ctx
            .clone()
            .scope(async move {
                if let Some(mut cred) =
                    Credential::first_where(Credential::id.eq(credential_id) & Credential::user_id.eq(user_id))
                        .await
                        .map_err(|err| AuthError::CredentialStoreError(err.to_string()))?
                {
                    update!(cred {
                        secret_payload: CredentialPayload::oauth2_empty(),
                        oauth_status: Some(OAUTH_STATUS_DISCONNECTED),
                        oauth_expires_at: None::<laravel::time::Timestamp>,
                    })
                    .await
                    .map_err(|err| AuthError::CredentialStoreError(err.to_string()))?;
                }
                Ok(())
            })
            .await
    }

    async fn on_refresh_token_rejected(&self, rejected: &StoredCredentials) -> Result<(), AuthError> {
        let credential_id = self.credential_id;
        let user_id = self.user_id;
        let rejected_refresh = rejected
            .token_response
            .as_ref()
            .and_then(|r| r.refresh_token())
            .map(|t| t.secret().to_owned());

        self.ctx
            .clone()
            .scope(async move {
                if let Some(mut cred) =
                    Credential::first_where(Credential::id.eq(credential_id) & Credential::user_id.eq(user_id))
                        .await
                        .map_err(|err| AuthError::CredentialStoreError(err.to_string()))?
                {
                    // Do not mark EXPIRED if a fresh callback already replaced the refresh token.
                    let current_refresh = cred
                        .secret_payload
                        .stored_oauth()
                        .and_then(|s| s.token_response.as_ref())
                        .and_then(|r| r.refresh_token())
                        .map(|t| t.secret().to_owned());
                    if current_refresh == rejected_refresh {
                        update!(cred {
                            oauth_status: Some(OAUTH_STATUS_EXPIRED),
                        })
                        .await
                        .map_err(|err| AuthError::CredentialStoreError(err.to_string()))?;
                    }
                }
                Ok(())
            })
            .await
    }

    async fn acquire_refresh_guard(&self) -> Result<Option<CredentialRefreshGuard>, AuthError> {
        let key = format!("oauth_refresh:{}", self.credential_id);
        let ctx = self.ctx.clone();
        self.ctx
            .clone()
            .scope(async move {
                // Hold the lock longer than the 30s OAuth HTTP timeout so slow refreshes never overlap.
                let lock =
                    cache::lock(&key, 90.seconds()).map_err(|err| AuthError::CredentialStoreError(err.to_string()))?;
                lock.block(20.seconds())
                    .await
                    .map_err(|err| AuthError::CredentialStoreError(err.to_string()))?;
                let owner = lock.owner().to_owned();
                Ok(Some(CredentialRefreshGuard::new(CacheLockReleaseGuard {
                    key,
                    owner,
                    ctx,
                })))
            })
            .await
    }
}

pub struct CacheStateStore {
    ctx: LaravelContext,
}

impl CacheStateStore {
    pub fn new() -> Self {
        Self {
            ctx: LaravelContext::current().expect("Laravel context must be active"),
        }
    }

    fn key(csrf_token: &str) -> String {
        format!("mcp_oauth_pkce:{csrf_token}")
    }
}

impl Default for CacheStateStore {
    fn default() -> Self {
        Self::new()
    }
}

#[async_trait]
impl StateStore for CacheStateStore {
    async fn save(&self, csrf_token: &str, state: StoredAuthorizationState) -> Result<(), AuthError> {
        let key = Self::key(csrf_token);
        self.ctx
            .clone()
            .scope(async move {
                cache::put(&key, &state, 10.minutes())
                    .await
                    .map_err(|err| AuthError::InternalError(err.to_string()))
            })
            .await
    }

    async fn load(&self, csrf_token: &str) -> Result<Option<StoredAuthorizationState>, AuthError> {
        let key = Self::key(csrf_token);
        self.ctx
            .clone()
            .scope(async move {
                cache::get(&key)
                    .await
                    .map_err(|err| AuthError::InternalError(err.to_string()))
            })
            .await
    }

    async fn delete(&self, csrf_token: &str) -> Result<(), AuthError> {
        let key = Self::key(csrf_token);
        self.ctx
            .clone()
            .scope(async move {
                let _ = cache::forget(&key).await;
                Ok(())
            })
            .await
    }
}
