use std::collections::HashMap;
use std::time::Duration;

use laravel::db;
use laravel::inertia::{self, Page, props};
use laravel::prelude::*;
use serde_json::json;

use crate::models::{ActivityLog, Machine, McpServer, Project, User};

const MAX_TARGETS_PER_BRANCH: usize = 10;

#[laravel::query]
pub struct DashboardQuery {
    pub window: Option<String>,
    pub pivot: Option<String>,
}

#[laravel::auth::page(home)]
pub async fn show(
    Authenticated(user): Authenticated<User>,
    Query(query): Query<DashboardQuery>,
) -> laravel::Result<Page> {
    let window = match query.window.as_deref() {
        Some("7d") => "7d",
        _ => "24h",
    };
    let pivot = match query.pivot.as_deref() {
        Some("machine") => "machine",
        Some("project") => "project",
        _ => "agent",
    };

    let cutoff: laravel::time::Timestamp = if window == "7d" {
        (laravel::now() - Duration::from_secs(7 * 86_400)).into()
    } else {
        (laravel::now() - Duration::from_secs(86_400)).into()
    };

    let machines = Machine::query()
        .filter(Machine::user_id.eq(user.id))
        .with_count(Machine::tokens)
        .order_by(Machine::created_at.desc())
        .order_by(Machine::id.desc())
        .limit(8)
        .get()
        .await?;

    let projects = Project::query()
        .filter(Project::user_id.eq(user.id))
        .order_by(Project::created_at.desc())
        .order_by(Project::id.desc())
        .limit(6)
        .get()
        .await?;

    let mcp_servers = McpServer::query()
        .filter(McpServer::user_id.eq(user.id))
        .order_by(McpServer::created_at.desc())
        .order_by(McpServer::id.desc())
        .limit(8)
        .get()
        .await?;

    let recent_rows = ActivityLog::query()
        .filter(ActivityLog::user_id.eq(user.id as i64) & ActivityLog::mcp_method.eq("tools/call"))
        .order_by(ActivityLog::created_at.desc())
        .order_by(ActivityLog::id.desc())
        .limit(40)
        .get()
        .await?;

    // Project lightweight summaries for the dashboard feed (avoid shipping 16 KB request payloads).
    let recent_activity: Vec<serde_json::Value> = recent_rows
        .into_iter()
        .map(|row| {
            let error_summary = row
                .response_summary
                .as_ref()
                .and_then(|v| v.get("error"))
                .and_then(|v| v.as_str())
                .map(|s| json!({ "error": s.chars().take(240).collect::<String>() }));
            json!({
                "id": row.id,
                "user_id": row.user_id,
                "source": row.source,
                "machine_id": row.machine_id,
                "machine_name": row.machine_name,
                "project_id": row.project_id,
                "project_key": row.project_key,
                "agent_slug": row.agent_slug,
                "mcp_method": row.mcp_method,
                "target_kind": row.target_kind,
                "server_slug": row.server_slug,
                "tool_name": row.tool_name,
                "status": row.status,
                "response_summary": error_summary,
                "duration_ms": row.duration_ms,
                "created_at": row.created_at,
            })
        })
        .collect();

    let flow = query_activity_flow(user.id as i64, cutoff, pivot).await?;

    Ok(inertia::render(
        "Dashboard",
        props! {
            "first_name" => user.first_name(),
            "gateway_paused" => user.gateway_paused,
            window,
            pivot,
            flow,
            recent_activity,
            machines,
            projects,
            mcp_servers,
        },
    ))
}

/// Single aggregated GROUP BY query over `activity_logs` so the dashboard stays O(distinct buckets)
/// even with millions of historical tool calls (H1 / SPEC §9.1).
async fn query_activity_flow(
    uid: i64,
    cutoff: laravel::time::Timestamp,
    pivot: &str,
) -> laravel::Result<serde_json::Value> {
    let rows = match pivot {
        "machine" => {
            db::query!(
                "SELECT machine_id AS pivot_id,
                        COALESCE(machine_name, 'Web Playground') AS pivot_label,
                        server_slug, target_kind, tool_name, COUNT(*) AS cnt
                 FROM activity_logs
                 WHERE user_id = {uid} AND mcp_method = 'tools/call' AND created_at >= {cutoff}
                 GROUP BY machine_id, COALESCE(machine_name, 'Web Playground'), server_slug, target_kind, tool_name"
            )
            .select()
            .await?
        }
        "project" => {
            db::query!(
                "SELECT project_id AS pivot_id,
                        COALESCE(project_key, 'Machine-wide') AS pivot_label,
                        server_slug, target_kind, tool_name, COUNT(*) AS cnt
                 FROM activity_logs
                 WHERE user_id = {uid} AND mcp_method = 'tools/call' AND created_at >= {cutoff}
                 GROUP BY project_id, COALESCE(project_key, 'Machine-wide'), server_slug, target_kind, tool_name"
            )
            .select()
            .await?
        }
        _ => {
            db::query!(
                "SELECT NULL AS pivot_id,
                        COALESCE(agent_slug, 'unknown') AS pivot_label,
                        server_slug, target_kind, tool_name, COUNT(*) AS cnt
                 FROM activity_logs
                 WHERE user_id = {uid} AND mcp_method = 'tools/call' AND created_at >= {cutoff}
                 GROUP BY COALESCE(agent_slug, 'unknown'), server_slug, target_kind, tool_name"
            )
            .select()
            .await?
        }
    };

    type TargetCounts = HashMap<String, (String, Option<String>, usize)>;
    let mut branches: HashMap<String, (String, Option<String>, usize, TargetCounts)> = HashMap::new();
    let mut total_actions: usize = 0;

    for row in rows {
        let count = row.try_get::<i64>("cnt").unwrap_or(0).max(0) as usize;
        if count == 0 {
            continue;
        }
        total_actions += count;

        let pivot_id: Option<i64> = row.try_get("pivot_id").ok().flatten();
        let pivot_label_raw: String = row.try_get("pivot_label").unwrap_or_else(|_| "unknown".to_owned());
        let server_slug: Option<String> = row.try_get("server_slug").ok().flatten();
        let target_kind: Option<String> = row.try_get("target_kind").ok().flatten();
        let tool_name: Option<String> = row.try_get("tool_name").ok().flatten();

        let (mid_key, mid_label, mid_filter) = match pivot {
            "machine" => {
                let key = pivot_id.map(|id| format!("m:{id}")).unwrap_or_else(|| "web".to_owned());
                (key, pivot_label_raw, pivot_id.map(|id| id.to_string()))
            }
            "project" => {
                let key = pivot_id
                    .map(|id| format!("p:{id}"))
                    .unwrap_or_else(|| "none".to_owned());
                (key, pivot_label_raw, pivot_id.map(|id| id.to_string()))
            }
            _ => {
                let label = format_agent_label(&pivot_label_raw);
                (pivot_label_raw.clone(), label, Some(pivot_label_raw))
            }
        };

        let (target_key, target_label, target_server_slug) = if let Some(ref s) = server_slug {
            (format!("srv:{s}"), s.clone(), Some(s.clone()))
        } else if target_kind.as_deref() == Some("custom_tool") {
            let label = tool_name.unwrap_or_else(|| "Custom Tools".to_owned());
            (format!("custom:{label}"), label, None)
        } else {
            let label = tool_name
                .map(|n| n.chars().take(40).collect())
                .unwrap_or_else(|| "Gateway".to_owned());
            (format!("gw:{label}"), label, None)
        };

        let entry = branches
            .entry(mid_key)
            .or_insert_with(|| (mid_label, mid_filter, 0, HashMap::new()));
        entry.2 += count;

        let target_entry = entry
            .3
            .entry(target_key)
            .or_insert_with(|| (target_label, target_server_slug, 0));
        target_entry.2 += count;
    }

    let mut branch_list: Vec<_> = branches.into_iter().collect();
    branch_list.sort_by(|a, b| b.1.2.cmp(&a.1.2).then_with(|| a.1.0.cmp(&b.1.0)));

    let formatted_branches: Vec<serde_json::Value> = branch_list
        .into_iter()
        .take(6)
        .map(|(key, (label, filter_value, count, target_map))| {
            let mut targets: Vec<_> = target_map.into_iter().collect();
            targets.sort_by(|a, b| b.1.2.cmp(&a.1.2).then_with(|| a.1.0.cmp(&b.1.0)));

            let overflow_count: usize = targets.iter().skip(MAX_TARGETS_PER_BRANCH).map(|t| t.1.2).sum();
            let mut target_json: Vec<serde_json::Value> = targets
                .into_iter()
                .take(MAX_TARGETS_PER_BRANCH)
                .map(|(tkey, (tlabel, srv_slug, tcount))| {
                    json!({
                        "key": tkey,
                        "label": tlabel,
                        "server_slug": srv_slug,
                        "count": tcount,
                    })
                })
                .collect();

            if overflow_count > 0 {
                target_json.push(json!({
                    "key": format!("{key}:other"),
                    "label": "Other",
                    "server_slug": null,
                    "count": overflow_count,
                }));
            }

            json!({
                "key": key,
                "label": label,
                "filter_value": filter_value,
                "count": count,
                "targets": target_json,
            })
        })
        .collect();

    Ok(json!({
        "total_actions": total_actions,
        "pivot": pivot,
        "branches": formatted_branches,
    }))
}

fn format_agent_label(slug: &str) -> String {
    match slug {
        "claude-code" => "Claude Code".to_owned(),
        "codex" => "Codex".to_owned(),
        "cursor" => "Cursor".to_owned(),
        "opencode" => "OpenCode".to_owned(),
        "antigravity" => "Antigravity".to_owned(),
        "t3-code" => "T3 Code".to_owned(),
        "web-playground" => "Web Tester".to_owned(),
        "unknown" => "Unknown".to_owned(),
        other => other.to_owned(),
    }
}
