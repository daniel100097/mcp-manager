use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use laravel::db;
use laravel::model::{create, update};
use laravel::time::Timestamp;
use serde_json::Value;

use crate::config::services::PlatformConfig;
use crate::models::{ActivityLog, Machine, MachineToken, Project, redact_and_summarize_json, truncate_console_output};

pub struct NewActivityLog {
    pub user_id: u64,
    pub source: &'static str,
    pub machine_id: Option<u64>,
    pub machine_name: Option<String>,
    pub machine_token_id: Option<u64>,
    pub project_id: Option<u64>,
    pub project_key: Option<String>,
    pub agent_slug: Option<String>,
    pub agent_raw: Option<String>,
    pub mcp_method: &'static str,
    pub target_kind: Option<&'static str>,
    pub mcp_server_id: Option<u64>,
    pub server_slug: Option<String>,
    pub custom_tool_id: Option<u64>,
    pub tool_name: Option<String>,
    pub status: &'static str,
    pub request_summary: Option<Value>,
    pub response_summary: Option<Value>,
    pub console_output: Option<String>,
    pub duration_ms: u64,
    pub client_ip: Option<String>,
}

/// Durable single-statement INSERT into `activity_logs` with SQLite busy retries.
pub async fn record_activity(entry: NewActivityLog) -> laravel::Result<()> {
    let request_summary = entry.request_summary.as_ref().map(redact_and_summarize_json);
    let response_summary = entry.response_summary.as_ref().map(redact_and_summarize_json);
    let console_output = entry.console_output.as_deref().map(truncate_console_output);
    let duration_ms = entry.duration_ms.min(i32::MAX as u64) as i32;
    let agent_raw = entry.agent_raw.map(|s| s.chars().take(255).collect::<String>());
    let tool_name = entry.tool_name.map(|s| s.chars().take(255).collect::<String>());
    let client_ip = entry.client_ip.map(|s| s.chars().take(64).collect::<String>());

    create!(ActivityLog {
        user_id: entry.user_id as i64,
        source: entry.source,
        machine_id: entry.machine_id.map(|v| v as i64),
        machine_name: entry.machine_name,
        machine_token_id: entry.machine_token_id.map(|v| v as i64),
        project_id: entry.project_id.map(|v| v as i64),
        project_key: entry.project_key,
        agent_slug: entry.agent_slug,
        agent_raw: agent_raw,
        mcp_method: entry.mcp_method,
        target_kind: entry.target_kind,
        mcp_server_id: entry.mcp_server_id.map(|v| v as i64),
        server_slug: entry.server_slug,
        custom_tool_id: entry.custom_tool_id.map(|v| v as i64),
        tool_name: tool_name,
        status: entry.status,
        request_summary: request_summary,
        response_summary: response_summary,
        console_output: console_output,
        duration_ms: duration_ms,
        client_ip: client_ip,
        created_at: laravel::now(),
    })
    .await?;

    Ok(())
}

/// Records an activity log entry and reports any unexpected DB write failure via tracing.
pub async fn record_activity_logged(entry: NewActivityLog) {
    if let Err(err) = record_activity(entry).await {
        tracing::error!(error = %err, "failed to persist activity_log entry");
    }
}

#[derive(Default)]
struct BufferedTouches {
    tokens: HashMap<u64, (Timestamp, Option<String>)>,
    machines: HashMap<u64, Timestamp>,
    projects: HashMap<u64, Timestamp>,
}

#[derive(Default)]
pub struct LastSeenBuffer {
    inner: Mutex<BufferedTouches>,
}

static LAST_SEEN_BUFFER: OnceLock<LastSeenBuffer> = OnceLock::new();

pub fn last_seen_buffer() -> &'static LastSeenBuffer {
    LAST_SEEN_BUFFER.get_or_init(LastSeenBuffer::default)
}

impl LastSeenBuffer {
    pub fn record(&self, token_id: u64, machine_id: u64, project_id: Option<u64>, client_ip: Option<String>) {
        let now: Timestamp = laravel::now().into();
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.tokens.insert(token_id, (now, client_ip));
        guard.machines.insert(machine_id, now);
        if let Some(pid) = project_id {
            guard.projects.insert(pid, now);
        }
    }

    pub async fn flush(&self) -> laravel::Result<()> {
        let drained = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            std::mem::take(&mut *guard)
        };

        if drained.tokens.is_empty() && drained.machines.is_empty() && drained.projects.is_empty() {
            return Ok(());
        }

        let result = db::transaction(async |_tx| {
            for (token_id, (ts, ip)) in drained.tokens {
                update!(
                    MachineToken::query().filter(MachineToken::id.eq(token_id)) {
                        last_used_at: Some(ts),
                        last_used_ip: ip,
                    }
                )
                .await?;
            }

            for (machine_id, ts) in drained.machines {
                update!(
                    Machine::query().filter(Machine::id.eq(machine_id)) {
                        last_seen_at: Some(ts),
                    }
                )
                .await?;
            }

            for (project_id, ts) in drained.projects {
                update!(
                    Project::query().filter(Project::id.eq(project_id)) {
                        last_seen_at: Some(ts),
                    }
                )
                .await?;
            }

            Ok(())
        })
        .await;

        if let Err(ref err) = result {
            tracing::error!(error = %err, "failed to flush last_seen timestamps");
        }
        result
    }
}

pub async fn flush_last_seen_tick() -> laravel::Result<()> {
    last_seen_buffer().flush().await
}

/// Prunes `activity_logs` older than `AUDIT_LOG_RETENTION_DAYS` in 1,000-row chunks.
pub async fn prune_activity_logs_tick() -> laravel::Result<()> {
    let retention_days = laravel::config()
        .section::<PlatformConfig>()
        .audit_log_retention_days
        .max(1);
    let cutoff = laravel::now() - Duration::from_secs(u64::from(retention_days) * 86_400);

    loop {
        let deleted = db::query!(
            "DELETE FROM activity_logs WHERE id IN (SELECT id FROM activity_logs WHERE created_at < {cutoff} LIMIT 1000)"
        )
        .delete()
        .await?;

        if deleted < 1000 {
            break;
        }
    }

    Ok(())
}
