use std::collections::HashMap;
use std::time::Duration;

use laravel::inertia::{self, Page, props};
use laravel::prelude::*;
use serde_json::json;

use crate::models::{ActivityLog, Machine, McpServer, Project, User};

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

    let cutoff = if window == "7d" {
        laravel::now() - Duration::from_secs(7 * 86_400)
    } else {
        laravel::now() - Duration::from_secs(86_400)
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

    let recent_activity = ActivityLog::query()
        .filter(ActivityLog::user_id.eq(user.id as i64) & ActivityLog::mcp_method.eq("tools/call"))
        .order_by(ActivityLog::created_at.desc())
        .order_by(ActivityLog::id.desc())
        .limit(40)
        .get()
        .await?;

    let window_logs = ActivityLog::query()
        .filter(
            ActivityLog::user_id.eq(user.id as i64)
                & ActivityLog::mcp_method.eq("tools/call")
                & ActivityLog::created_at.ge(cutoff),
        )
        .get()
        .await?;

    let flow = build_activity_flow(&window_logs, pivot);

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

fn build_activity_flow(logs: &[ActivityLog], pivot: &str) -> serde_json::Value {
    let total_actions = logs.len();

    // Group: middle_key -> (display_label, filter_value, target_map: target_key -> (label, server_slug, count))
    type TargetCounts = HashMap<String, (String, Option<String>, usize)>;
    let mut branches: HashMap<String, (String, Option<String>, usize, TargetCounts)> = HashMap::new();

    for log in logs {
        let (mid_key, mid_label, mid_filter) = match pivot {
            "machine" => {
                let label = log.machine_name.clone().unwrap_or_else(|| "Web Playground".to_owned());
                let key = log
                    .machine_id
                    .map(|id| format!("m:{id}"))
                    .unwrap_or_else(|| "web".to_owned());
                let filter = log.machine_id.map(|id| id.to_string());
                (key, label, filter)
            }
            "project" => {
                let label = log.project_key.clone().unwrap_or_else(|| "Machine-wide".to_owned());
                let key = log
                    .project_id
                    .map(|id| format!("p:{id}"))
                    .unwrap_or_else(|| "none".to_owned());
                let filter = log.project_id.map(|id| id.to_string());
                (key, label, filter)
            }
            _ => {
                let slug = log.agent_slug.clone().unwrap_or_else(|| "unknown".to_owned());
                let label = format_agent_label(&slug);
                (slug.clone(), label, Some(slug))
            }
        };

        let (target_key, target_label, target_server_slug) = if let Some(ref s) = log.server_slug {
            (format!("srv:{s}"), s.clone(), Some(s.clone()))
        } else if log.target_kind.as_deref() == Some("custom_tool") {
            let label = log.tool_name.clone().unwrap_or_else(|| "Custom Tools".to_owned());
            (format!("custom:{label}"), label, None)
        } else {
            let label = log.tool_name.clone().unwrap_or_else(|| "Gateway".to_owned());
            (format!("gw:{label}"), label, None)
        };

        let entry = branches
            .entry(mid_key)
            .or_insert_with(|| (mid_label, mid_filter, 0, HashMap::new()));
        entry.2 += 1;

        let target_entry = entry
            .3
            .entry(target_key)
            .or_insert_with(|| (target_label, target_server_slug, 0));
        target_entry.2 += 1;
    }

    let mut branch_list: Vec<_> = branches.into_iter().collect();
    branch_list.sort_by(|a, b| b.1.2.cmp(&a.1.2).then_with(|| a.1.0.cmp(&b.1.0)));

    let formatted_branches: Vec<serde_json::Value> = branch_list
        .into_iter()
        .take(6)
        .map(|(key, (label, filter_value, count, target_map))| {
            let mut targets: Vec<_> = target_map.into_iter().collect();
            targets.sort_by(|a, b| b.1.2.cmp(&a.1.2).then_with(|| a.1.0.cmp(&b.1.0)));

            let target_json: Vec<serde_json::Value> = targets
                .into_iter()
                .map(|(tkey, (tlabel, server_slug, tcount))| {
                    json!({
                        "key": tkey,
                        "label": tlabel,
                        "server_slug": server_slug,
                        "count": tcount,
                    })
                })
                .collect();

            json!({
                "key": key,
                "label": label,
                "filter_value": filter_value,
                "count": count,
                "targets": target_json,
            })
        })
        .collect();

    json!({
        "total_actions": total_actions,
        "pivot": pivot,
        "branches": formatted_branches,
    })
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
