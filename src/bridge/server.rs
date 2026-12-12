use std::collections::{HashMap, HashSet};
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

// How long a local-only call may rely on the last look at which servers the remote assigns to this machine...
const PRIVATE_ASSIGNMENT_MAX_AGE: Duration = Duration::from_secs(30);

/// How the bridge runs a tool that lives on this machine.
#[derive(Clone)]
enum LocalRoute {
    /// The remote knows the tool: it authorizes every call and records the outcome.
    Supervised,
    /// The tool belongs to a local-only server: nothing about the call leaves this machine.
    Private {
        server_id: u64,
        upstream_name: String,
        timeout: Duration,
    },
}

/// The MCP server an agent talks to over stdio: remote tools are proxied, local tools run here.
#[derive(Clone)]
pub struct Bridge {
    remote: Arc<Remote>,
    local: Arc<LocalServers>,
    /// The tools the last `tools/list` found running on this machine, by name; `None` until then.
    local_routes: Arc<RwLock<Option<HashMap<String, LocalRoute>>>>,
}

impl Bridge {
    pub fn new(remote: Arc<Remote>) -> Self {
        Self {
            remote,
            local: Arc::new(LocalServers::default()),
            local_routes: Arc::new(RwLock::new(None)),
        }
    }

    pub async fn sync_local_servers(&self) {
        self.local.sync(&self.remote).await;
    }

    /// The remote's policy-filtered tool list without local tools whose server is not running here,
    /// followed by the tools of local-only servers, which the remote never hears about.
    pub async fn tools(&self) -> Result<Vec<Tool>, McpError> {
        self.sync_local_servers().await;

        let listed = self
            .remote
            .list_tools()
            .await
            .map_err(|err| McpError::internal_error(err.to_string(), None))?;

        let mut routes = HashMap::new();
        let mut tools = Vec::with_capacity(listed.len());
        for tool in listed {
            match self.without_local_marker(tool) {
                Listed::Remote(tool) => tools.push(tool),
                Listed::Local(tool) => {
                    routes.insert(tool.name.to_string(), LocalRoute::Supervised);
                    tools.push(tool);
                }
                Listed::LocalButNotRunning => {}
            }
        }

        let mut taken_names: HashSet<String> = tools.iter().map(|tool| tool.name.to_string()).collect();
        for private in self.local.private_tools(&mut taken_names) {
            routes.insert(
                private.tool.name.to_string(),
                LocalRoute::Private {
                    server_id: private.server_id,
                    upstream_name: private.upstream_name,
                    timeout: private.timeout,
                },
            );
            tools.push(private.tool);
        }

        *self
            .local_routes
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(routes);
        Ok(tools)
    }

    pub async fn call(&self, request: CallToolRequestParams) -> Result<CallToolResult, McpError> {
        match self.local_route(&request.name).await? {
            Some(LocalRoute::Supervised) => Ok(self.call_supervised(request).await),
            Some(LocalRoute::Private {
                server_id,
                upstream_name,
                timeout,
            }) => Ok(self.call_private(server_id, &upstream_name, request, timeout).await),
            None => self
                .remote
                .call_tool(request)
                .await
                .map_err(|err| McpError::internal_error(err.to_string(), None)),
        }
    }

    async fn local_route(&self, name: &str) -> Result<Option<LocalRoute>, McpError> {
        // An agent may call a tool it remembers from an earlier session before listing tools in this one...
        if self.known_local_routes().is_none() {
            self.tools().await?;
        }

        Ok(self.known_local_routes().and_then(|routes| routes.get(name).cloned()))
    }

    fn known_local_routes(&self) -> Option<HashMap<String, LocalRoute>> {
        self.local_routes
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    /// Runs a tool of a local-only server without telling the remote anything about the call.
    async fn call_private(
        &self,
        server_id: u64,
        upstream_name: &str,
        request: CallToolRequestParams,
        timeout: Duration,
    ) -> CallToolResult {
        self.local
            .sync_if_older_than(PRIVATE_ASSIGNMENT_MAX_AGE, &self.remote)
            .await;

        match self
            .local
            .call(server_id, upstream_name, request.arguments, timeout)
            .await
        {
            Ok(result) => result,
            Err(err) => tool_error(err.to_string()),
        }
    }

    /// Asks the remote for permission, runs the tool on this machine, and reports how it went.
    async fn call_supervised(&self, request: CallToolRequestParams) -> CallToolResult {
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
