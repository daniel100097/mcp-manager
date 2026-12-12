use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use rmcp::ServiceExt;
use rmcp::model::{CallToolRequestParams, CallToolResult, JsonObject, Tool};
use rmcp::service::{RoleClient, RunningService};
use rmcp::transport::TokioChildProcess;
use serde::Deserialize;
use thiserror::Error;
use tokio::process::Command;

use super::Remote;
use crate::models::{NamedTool, exposed_tool_names};

// First launches through `npx` or `uvx` download the package before the server can answer...
const STARTUP_TIMEOUT: Duration = Duration::from_secs(90);

/// How to launch one local MCP server, as defined in the web UI for this machine.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct LocalServerLaunch {
    pub id: u64,
    pub slug: String,
    #[serde(default)]
    pub tool_prefix: String,
    pub name: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    pub cwd: Option<String>,
    pub timeout_ms: u64,
    /// The remote must learn neither this server's tools nor its calls.
    #[serde(default)]
    pub local_only: bool,
}

/// A tool of a local-only server, under the name the agent calls it by.
pub struct PrivateTool {
    pub server_id: u64,
    pub upstream_name: String,
    pub timeout: Duration,
    pub tool: Tool,
}

#[derive(Debug, Error)]
pub enum LocalCallError {
    #[error("The local MCP server for this tool is not running on this machine.")]
    NotRunning,
    #[error("The local tool did not answer within {0} ms.")]
    TimedOut(u64),
    #[error("The local MCP server failed: {0}")]
    Failed(String),
}

struct RunningServer {
    launch: LocalServerLaunch,
    service: RunningService<RoleClient, ()>,
    tools: Vec<Tool>,
}

/// The child MCP servers this bridge runs, keyed by their remote server id.
#[derive(Default)]
pub struct LocalServers {
    running: Mutex<HashMap<u64, Arc<RunningServer>>>,
    syncing: tokio::sync::Mutex<()>,
    last_synced: Mutex<Option<Instant>>,
}

impl LocalServers {
    /// Starts, restarts and stops child servers until they match what the remote assigns to this machine.
    pub async fn sync(&self, remote: &Remote) {
        let _one_sync_at_a_time = self.syncing.lock().await;
        self.reconcile(remote).await;
    }

    /// Syncs unless that happened within `max_age`. Calls to local-only tools use this instead of asking
    /// the remote about each call, so pausing or unassigning a server still stops them shortly after.
    pub async fn sync_if_older_than(&self, max_age: Duration, remote: &Remote) {
        let _one_sync_at_a_time = self.syncing.lock().await;

        let last_synced = *self.last_synced.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if last_synced.is_none_or(|at| at.elapsed() > max_age) {
            self.reconcile(remote).await;
        }
    }

    async fn reconcile(&self, remote: &Remote) {
        let launches = match remote.local_servers().await {
            Ok(launches) => launches,
            Err(err) => {
                eprintln!("mcp-manager bridge: could not load local servers: {err}");
                return;
            }
        };
        *self.last_synced.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(Instant::now());

        // Dropping a running server cancels its session, which closes the pipes and kills the child...
        self.running().retain(|id, server| {
            !server.service.is_closed()
                && launches
                    .iter()
                    .any(|launch| launch.id == *id && *launch == server.launch)
        });

        for launch in launches {
            if self.running().contains_key(&launch.id) {
                continue;
            }

            match start(&launch).await {
                Ok((service, tools)) => {
                    if !launch.local_only {
                        let protocol_version = service
                            .peer_info()
                            .map(|info| info.protocol_version.as_str().to_owned());
                        if let Err(err) = remote
                            .report_tools(launch.id, &tools, protocol_version.as_deref())
                            .await
                        {
                            eprintln!("mcp-manager bridge: could not report tools of `{}`: {err}", launch.slug);
                        }
                    }
                    eprintln!(
                        "mcp-manager bridge: started `{}` with {} tool(s){}",
                        launch.slug,
                        tools.len(),
                        if launch.local_only { ", kept local" } else { "" }
                    );
                    self.running()
                        .insert(launch.id, Arc::new(RunningServer { launch, service, tools }));
                }
                Err(error) => {
                    eprintln!("mcp-manager bridge: `{}` did not start: {error}", launch.slug);
                    // A local-only server reports nothing, not even why it failed to start...
                    if !launch.local_only
                        && let Err(err) = remote.report_start_failure(launch.id, &error).await
                    {
                        eprintln!(
                            "mcp-manager bridge: could not report the failure of `{}`: {err}",
                            launch.slug
                        );
                    }
                }
            }
        }
    }

    /// The tools of running local-only servers under the names the agent calls them by, built from each
    /// server's tool prefix like on the gateway and kept clear of the `taken` names.
    pub fn private_tools(&self, taken: &HashSet<String>) -> Vec<PrivateTool> {
        let mut servers: Vec<Arc<RunningServer>> = self
            .running()
            .values()
            .filter(|server| server.launch.local_only && !server.service.is_closed())
            .cloned()
            .collect();
        servers.sort_by(|a, b| a.launch.slug.cmp(&b.launch.slug));

        let tools: Vec<(&RunningServer, &Tool)> = servers
            .iter()
            .flat_map(|server| server.tools.iter().map(move |tool| (server.as_ref(), tool)))
            .collect();
        let to_name: Vec<NamedTool<'_>> = tools
            .iter()
            .map(|(server, tool)| NamedTool {
                server_slug: &server.launch.slug,
                tool_prefix: &server.launch.tool_prefix,
                upstream_name: &tool.name,
            })
            .collect();

        tools
            .iter()
            .zip(exposed_tool_names(&to_name, taken))
            .map(|((server, tool), name)| {
                let mut named = (*tool).clone();
                named.name = name.into();
                PrivateTool {
                    server_id: server.launch.id,
                    upstream_name: tool.name.to_string(),
                    timeout: Duration::from_millis(server.launch.timeout_ms),
                    tool: named,
                }
            })
            .collect()
    }

    pub fn is_running(&self, server_id: u64) -> bool {
        self.running()
            .get(&server_id)
            .is_some_and(|server| !server.service.is_closed())
    }

    pub async fn call(
        &self,
        server_id: u64,
        tool: &str,
        arguments: Option<JsonObject>,
        timeout: Duration,
    ) -> Result<CallToolResult, LocalCallError> {
        let server = self
            .running()
            .get(&server_id)
            .cloned()
            .ok_or(LocalCallError::NotRunning)?;

        let mut request = CallToolRequestParams::new(tool.to_owned());
        request.arguments = arguments;

        match tokio::time::timeout(timeout, server.service.call_tool(request)).await {
            Ok(Ok(result)) => Ok(result),
            Ok(Err(err)) => Err(LocalCallError::Failed(err.to_string())),
            Err(_) => Err(LocalCallError::TimedOut(timeout.as_millis() as u64)),
        }
    }

    fn running(&self) -> std::sync::MutexGuard<'_, HashMap<u64, Arc<RunningServer>>> {
        self.running.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

async fn start(launch: &LocalServerLaunch) -> Result<(RunningService<RoleClient, ()>, Vec<Tool>), String> {
    let mut command = Command::new(&launch.command);
    command.args(&launch.args).envs(&launch.env);
    if let Some(cwd) = &launch.cwd {
        command.current_dir(cwd);
    }

    let transport =
        TokioChildProcess::new(command).map_err(|err| format!("could not run `{}`: {err}", launch.command))?;

    let handshake = async {
        let service = ().serve(transport).await.map_err(|err| format!("MCP handshake failed: {err}"))?;
        let tools = service
            .list_all_tools()
            .await
            .map_err(|err| format!("could not list tools: {err}"))?;
        Ok((service, tools))
    };

    tokio::time::timeout(STARTUP_TIMEOUT, handshake)
        .await
        .unwrap_or_else(|_| Err(format!("no MCP handshake within {} seconds", STARTUP_TIMEOUT.as_secs())))
}
