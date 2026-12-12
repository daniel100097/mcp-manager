use std::time::Duration;

use reqwest::header::{AUTHORIZATION, HeaderMap, HeaderName, HeaderValue};
use rmcp::ServiceExt;
use rmcp::model::{CallToolRequestParams, CallToolResult, JsonObject, Tool};
use rmcp::service::{RoleClient, RunningService};
use rmcp::transport::StreamableHttpClientTransport;
use rmcp::transport::streamable_http_client::StreamableHttpClientTransportConfig;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use thiserror::Error;

use super::{LocalServerLaunch, Options};
use crate::services::gateway::BRIDGE_HEADER;

// Above the gateway's own 90 second limit, so its timeout error reaches the agent instead of ours...
const REQUEST_TIMEOUT: Duration = Duration::from_secs(100);

#[derive(Debug, Error)]
#[error("{0}")]
pub struct RemoteError(String);

/// The remote's verdict on one call to a local tool.
#[derive(Debug)]
pub enum Authorization {
    Allowed {
        call_id: u64,
        server_id: u64,
        upstream_name: String,
        timeout_ms: u64,
    },
    Denied(String),
}

/// What happened when the bridge ran an authorized call, for the remote's activity log.
#[derive(Debug, Serialize)]
pub struct Outcome {
    pub status: &'static str,
    pub duration_ms: u64,
    pub response_bytes: usize,
    pub is_error: bool,
    pub error: Option<String>,
}

/// The mcp-manager instance this bridge belongs to, reached with the machine's token.
pub struct Remote {
    http: reqwest::Client,
    base_url: String,
    gateway: RunningService<RoleClient, ()>,
}

impl Remote {
    pub async fn connect(options: &Options) -> Result<Self, RemoteError> {
        let http = reqwest::Client::builder()
            .default_headers(identity_headers(options)?)
            .user_agent(concat!("mcp-manager-bridge/", env!("CARGO_PKG_VERSION")))
            .timeout(REQUEST_TIMEOUT)
            .build()
            .map_err(|err| RemoteError(format!("could not build the HTTP client: {err}")))?;

        let mut config = StreamableHttpClientTransportConfig::with_uri(format!("{}/mcp", options.url));
        config.allow_stateless = true;
        let transport = StreamableHttpClientTransport::with_client(http.clone(), config);

        let gateway = ()
            .serve(transport)
            .await
            .map_err(|err| RemoteError(format!("could not connect to the gateway at {}: {err}", options.url)))?;

        Ok(Self {
            http,
            base_url: options.url.clone(),
            gateway,
        })
    }

    pub async fn list_tools(&self) -> Result<Vec<Tool>, RemoteError> {
        self.gateway
            .list_all_tools()
            .await
            .map_err(|err| RemoteError(format!("the gateway could not list tools: {err}")))
    }

    pub async fn call_tool(&self, request: CallToolRequestParams) -> Result<CallToolResult, RemoteError> {
        self.gateway
            .call_tool(request)
            .await
            .map_err(|err| RemoteError(format!("the gateway could not run the tool: {err}")))
    }

    pub async fn local_servers(&self) -> Result<Vec<LocalServerLaunch>, RemoteError> {
        #[derive(Deserialize)]
        struct Assigned {
            servers: Vec<LocalServerLaunch>,
        }

        let assigned: Assigned = self.send(self.http.get(self.url("/bridge/servers"))).await?;
        Ok(assigned.servers)
    }

    pub async fn report_tools(
        &self,
        server_id: u64,
        tools: &[Tool],
        protocol_version: Option<&str>,
    ) -> Result<(), RemoteError> {
        let report = json!({ "tools": tools, "protocol_version": protocol_version });
        self.put_tool_report(server_id, &report).await
    }

    pub async fn report_start_failure(&self, server_id: u64, error: &str) -> Result<(), RemoteError> {
        self.put_tool_report(server_id, &json!({ "error": error })).await
    }

    pub async fn authorize(&self, tool: &str, arguments: Option<&JsonObject>) -> Result<Authorization, RemoteError> {
        #[derive(Deserialize)]
        struct Verdict {
            allowed: bool,
            reason: Option<String>,
            call_id: Option<u64>,
            server_id: Option<u64>,
            upstream_name: Option<String>,
            timeout_ms: Option<u64>,
        }

        let request = self
            .http
            .post(self.url("/bridge/tool-calls"))
            .json(&json!({ "tool": tool, "arguments": arguments }));
        let verdict: Verdict = self.send(request).await?;

        if !verdict.allowed {
            let reason = verdict.reason.unwrap_or_else(|| "Denied by policy.".to_owned());
            return Ok(Authorization::Denied(reason));
        }

        match (verdict.call_id, verdict.server_id, verdict.upstream_name) {
            (Some(call_id), Some(server_id), Some(upstream_name)) => Ok(Authorization::Allowed {
                call_id,
                server_id,
                upstream_name,
                timeout_ms: verdict.timeout_ms.unwrap_or(30_000),
            }),
            _ => Err(RemoteError(
                "the gateway returned an incomplete authorization".to_owned(),
            )),
        }
    }

    pub async fn complete(&self, call_id: u64, outcome: &Outcome) -> Result<(), RemoteError> {
        let request = self
            .http
            .patch(self.url(&format!("/bridge/tool-calls/{call_id}")))
            .json(outcome);
        self.send_expecting_success(request).await.map(|_| ())
    }

    async fn put_tool_report(&self, server_id: u64, report: &Value) -> Result<(), RemoteError> {
        let request = self
            .http
            .put(self.url(&format!("/bridge/servers/{server_id}/tools")))
            .json(report);
        self.send_expecting_success(request).await.map(|_| ())
    }

    async fn send<T: DeserializeOwned>(&self, request: reqwest::RequestBuilder) -> Result<T, RemoteError> {
        self.send_expecting_success(request)
            .await?
            .json()
            .await
            .map_err(|err| RemoteError(format!("unexpected response from {}: {err}", self.base_url)))
    }

    async fn send_expecting_success(&self, request: reqwest::RequestBuilder) -> Result<reqwest::Response, RemoteError> {
        let response = request
            .send()
            .await
            .map_err(|err| RemoteError(format!("could not reach {}: {err}", self.base_url)))?;

        let status = response.status();
        if status.is_success() {
            return Ok(response);
        }

        let body: Value = response.json().await.unwrap_or_default();
        let detail = body
            .get("error")
            .or_else(|| body.get("message"))
            .and_then(Value::as_str)
            .unwrap_or("request rejected");
        Err(RemoteError(format!("{} answered {status}: {detail}", self.base_url)))
    }

    fn url(&self, path: &str) -> String {
        format!("{}{path}", self.base_url)
    }
}

/// Headers the remote uses to resolve this bridge's machine, agent and project on every request.
fn identity_headers(options: &Options) -> Result<HeaderMap, RemoteError> {
    let mut headers = HeaderMap::new();

    let mut authorization = HeaderValue::from_str(&format!("Bearer {}", options.token))
        .map_err(|_| RemoteError("the machine token contains invalid characters".to_owned()))?;
    authorization.set_sensitive(true);
    headers.insert(AUTHORIZATION, authorization);
    headers.insert(
        HeaderName::from_static(BRIDGE_HEADER),
        HeaderValue::from_static(env!("CARGO_PKG_VERSION")),
    );

    let optional = [
        ("x-mcp-agent", Some(options.agent.clone())),
        ("x-mcp-project", options.project.clone()),
        (
            "x-mcp-project-path",
            options
                .project
                .as_ref()
                .and_then(|_| std::env::current_dir().ok())
                .map(|dir| dir.display().to_string()),
        ),
    ];
    for (name, value) in optional {
        // A workspace path with non-ASCII characters is only a display hint, so it is skipped rather than fatal...
        if let Some(value) = value.and_then(|value| HeaderValue::from_str(&value).ok()) {
            headers.insert(HeaderName::from_static(name), value);
        }
    }

    Ok(headers)
}
