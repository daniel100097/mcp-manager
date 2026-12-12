use std::collections::HashSet;
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

use rmcp::ErrorData as McpError;
use rmcp::handler::server::ServerHandler;
use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock, Implementation, ListToolsResult,
    PaginatedRequestParams, ServerCapabilities, ServerConfig, Tool,
};
use rmcp::service::{RequestContext, RoleServer};
use serde_json::Value;

use super::local::LocalCallError;
use super::{Authorization, LocalServers, Outcome, Remote};
use crate::services::gateway::LOCAL_TOOL_META_KEY;

/// The MCP server an agent talks to over stdio: remote tools are proxied, local tools run here.
#[derive(Clone)]
pub struct Bridge {
    remote: Arc<Remote>,
    local: Arc<LocalServers>,
    /// Names of the tools the last `tools/list` marked as running on this machine; `None` until then.
    local_tools: Arc<RwLock<Option<HashSet<String>>>>,
}

impl Bridge {
    pub fn new(remote: Arc<Remote>) -> Self {
        Self {
            remote,
            local: Arc::new(LocalServers::default()),
            local_tools: Arc::new(RwLock::new(None)),
        }
    }

    pub async fn sync_local_servers(&self) {
        self.local.sync(&self.remote).await;
    }

    /// The remote's policy-filtered tool list, without local tools whose server is not running here.
    pub async fn tools(&self) -> Result<Vec<Tool>, McpError> {
        self.sync_local_servers().await;

        let listed = self
            .remote
            .list_tools()
            .await
            .map_err(|err| McpError::internal_error(err.to_string(), None))?;

        let mut local_tools = HashSet::new();
        let mut tools = Vec::with_capacity(listed.len());
        for tool in listed {
            match self.without_local_marker(tool) {
                Listed::Remote(tool) => tools.push(tool),
                Listed::Local(tool) => {
                    local_tools.insert(tool.name.to_string());
                    tools.push(tool);
                }
                Listed::LocalButNotRunning => {}
            }
        }

        *self
            .local_tools
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(local_tools);
        Ok(tools)
    }

    pub async fn call(&self, request: CallToolRequestParams) -> Result<CallToolResult, McpError> {
        if self.is_local_tool(&request.name).await? {
            return Ok(self.call_local(request).await);
        }

        self.remote
            .call_tool(request)
            .await
            .map_err(|err| McpError::internal_error(err.to_string(), None))
    }

    async fn is_local_tool(&self, name: &str) -> Result<bool, McpError> {
        // An agent may call a tool it remembers from an earlier session before listing tools in this one...
        if self.known_local_tools().is_none() {
            self.tools().await?;
        }

        Ok(self.known_local_tools().is_some_and(|tools| tools.contains(name)))
    }

    fn known_local_tools(&self) -> Option<HashSet<String>> {
        self.local_tools
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    /// Asks the remote for permission, runs the tool on this machine, and reports how it went.
    async fn call_local(&self, request: CallToolRequestParams) -> CallToolResult {
        let authorization = match self.remote.authorize(&request.name, request.arguments.as_ref()).await {
            Ok(authorization) => authorization,
            Err(err) => return tool_error(format!("Could not authorize this call: {err}")),
        };

        let (call_id, server_id, upstream_name, timeout_ms) = match authorization {
            Authorization::Allowed {
                call_id,
                server_id,
                upstream_name,
                timeout_ms,
            } => (call_id, server_id, upstream_name, timeout_ms),
            Authorization::Denied(reason) => return tool_error(reason),
        };

        let started = Instant::now();
        let called = self
            .local
            .call(
                server_id,
                &upstream_name,
                request.arguments,
                Duration::from_millis(timeout_ms),
            )
            .await;
        let duration_ms = started.elapsed().as_millis() as u64;

        let (result, outcome) = match called {
            Ok(result) => {
                let is_error = result.is_error.unwrap_or(false);
                let outcome = Outcome {
                    status: if is_error { "error" } else { "ok" },
                    duration_ms,
                    response_bytes: serde_json::to_vec(&result.content)
                        .map(|bytes| bytes.len())
                        .unwrap_or(0),
                    is_error,
                    error: None,
                };
                (result, outcome)
            }
            Err(err) => {
                let outcome = Outcome {
                    status: if matches!(err, LocalCallError::TimedOut(_)) {
                        "timeout"
                    } else {
                        "error"
                    },
                    duration_ms,
                    response_bytes: 0,
                    is_error: true,
                    error: Some(err.to_string()),
                };
                (tool_error(err.to_string()), outcome)
            }
        };

        // The agent should not wait on bookkeeping, so the outcome is reported after the result is on its way...
        let remote = Arc::clone(&self.remote);
        tokio::spawn(async move {
            if let Err(err) = remote.complete(call_id, &outcome).await {
                eprintln!("mcp-manager bridge: could not report the outcome of a tool call: {err}");
            }
        });

        result
    }

    fn without_local_marker(&self, tool: Tool) -> Listed {
        let Ok(mut definition) = serde_json::to_value(&tool) else {
            return Listed::Remote(tool);
        };

        let marker = definition
            .get_mut("_meta")
            .and_then(Value::as_object_mut)
            .and_then(|meta| meta.remove(LOCAL_TOOL_META_KEY));
        let Some(marker) = marker else {
            return Listed::Remote(tool);
        };

        let runs_here = marker
            .get("server_id")
            .and_then(Value::as_u64)
            .is_some_and(|server_id| self.local.is_running(server_id));
        if !runs_here {
            return Listed::LocalButNotRunning;
        }

        if definition
            .get("_meta")
            .and_then(Value::as_object)
            .is_some_and(|meta| meta.is_empty())
            && let Some(definition) = definition.as_object_mut()
        {
            definition.remove("_meta");
        }

        match serde_json::from_value(definition) {
            Ok(tool) => Listed::Local(tool),
            Err(_) => Listed::Local(tool),
        }
    }
}

enum Listed {
    Remote(Tool),
    Local(Tool),
    LocalButNotRunning,
}

fn tool_error(message: String) -> CallToolResult {
    CallToolResult::error(vec![ContentBlock::text(message)])
}

impl ServerHandler for Bridge {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(Implementation::new("mcp-manager-bridge", env!("CARGO_PKG_VERSION")))
            .with_instructions(
                "Local bridge to an mcp-manager gateway. Tools are scoped by machine, project, and agent; some run on this machine.",
            )
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, McpError> {
        Ok(ListToolsResult::with_all_items(self.tools().await?))
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, McpError> {
        Ok(self.call(request).await?.into())
    }
}
