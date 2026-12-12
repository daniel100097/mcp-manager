use std::time::Duration;

use app::models::{
    ACTIVITY_STATUS_DENIED, AGENT_FILTER_ALL, ActivityLog, AgentSlugList, CustomTool, HostAllowlist, Machine,
    MachineToken, McpAssignment, StagedUpload, UPLOAD_STATUS_UPLOADED, User, generate_machine_token,
};
use app::services::gateway::CREATE_UPLOAD_TOOL_NAME;
use app::services::staged_uploads::uploads_root_dir;
use laravel::http::client::Attachment;
use laravel::model::{create, update};
use laravel::testing::prelude::*;
use serde_json::{Value, json};

fn app_for_uploads() -> Application {
    app::testing::configure().create()
}

async fn setup_gateway_user_and_token() -> (User, Machine, String) {
    let user = create!(User {
        name: "Alice",
        email: "alice-uploads@example.com",
    })
    .await
    .unwrap();
    let machine = create!(Machine {
        user_id: user.id,
        name: "MacBook",
        slug: "macbook",
    })
    .await
    .unwrap();
    let generated = generate_machine_token();
    create!(MachineToken {
        user_id: user.id,
        machine_id: machine.id,
        name: "Primary",
        token_prefix: &generated.prefix,
        token_hash: &generated.hash,
    })
    .await
    .unwrap();
    (user, machine, generated.plaintext)
}

#[laravel::test(app = app_for_uploads)]
async fn staged_upload_lifecycle_enforces_exposure_kill_switches_single_use_and_cleanup(
    app: Application,
) -> laravel::Result<()> {
    let (mut user, machine, token) = setup_gateway_user_and_token().await;

    // 1. Before any upload-capable tool is assigned, `mcp_manager__create_upload` is NOT exposed and calling it is denied.
    let list_before = app
        .post("/mcp")
        .header("authorization", format!("Bearer {token}"))
        .header("mcp-protocol-version", "2025-11-25")
        .json(json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/list"
        }))
        .header("accept", "application/json, text/event-stream")
        .await;
    list_before.assert_ok();
    let body_before: Value = list_before.json();
    assert!(body_before["result"]["tools"].as_array().unwrap().is_empty());

    let denied_call = app
        .post("/mcp")
        .header("authorization", format!("Bearer {token}"))
        .header("mcp-protocol-version", "2025-11-25")
        .json(json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": CREATE_UPLOAD_TOOL_NAME,
                "arguments": { "filename": "a.txt" }
            }
        }))
        .header("accept", "application/json, text/event-stream")
        .await;
    denied_call.assert_ok();
    let denied_body: Value = denied_call.json();
    assert_eq!(denied_body["result"]["isError"], true);

    // 2. Create and assign an upload-capable custom tool (`x-mcp-upload: true`).
    let custom_tool = create!(CustomTool {
        user_id: user.id,
        name: "Upload Helper",
        slug: "upload_helper",
        exposed_name: "custom__upload_helper",
        description: "Uploads a file",
        input_schema: json!({
            "type": "object",
            "properties": {
                "upload_id": {
                    "type": "string",
                    "description": "Staged upload ID",
                    "x-mcp-upload": true
                }
            },
            "required": ["upload_id"]
        }),
        code: "export default async function(args) { return args; }",
        allowed_hosts: HostAllowlist(vec![]),
        timeout_ms: 5000,
        memory_limit_mb: 16,
        is_enabled: true,
    })
    .await?;

    create!(McpAssignment {
        user_id: user.id,
        mcp_server_id: None::<u64>,
        custom_tool_id: Some(custom_tool.id),
        machine_id: Some(machine.id),
        project_id: None::<u64>,
        is_enabled: true,
        agent_filter_mode: AGENT_FILTER_ALL,
        agent_filter_list: AgentSlugList::default(),
    })
    .await?;

    // 3. `tools/list` strips `x-mcp-upload` from inputSchema, carries it in `_meta`, and exposes `mcp_manager__create_upload`.
    let list_after = app
        .post("/mcp")
        .header("authorization", format!("Bearer {token}"))
        .header("mcp-protocol-version", "2025-11-25")
        .json(json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/list"
        }))
        .header("accept", "application/json, text/event-stream")
        .await;
    list_after.assert_ok();
    let body_after: Value = list_after.json();
    let tools = body_after["result"]["tools"].as_array().unwrap();
    let custom_wire = tools
        .iter()
        .find(|t| t["name"] == "custom__upload_helper")
        .expect("custom tool present");
    assert!(
        custom_wire["inputSchema"]["properties"]["upload_id"]
            .get("x-mcp-upload")
            .is_none(),
        "x-mcp-upload must be stripped from wire inputSchema"
    );
    assert_eq!(
        custom_wire["_meta"]["io.mcp-manager/uploadFields"],
        json!(["upload_id"])
    );
    assert!(
        tools.iter().any(|t| t["name"] == CREATE_UPLOAD_TOOL_NAME),
        "mcp_manager__create_upload must be exposed"
    );

    // 4. Call `mcp_manager__create_upload`.
    let create_resp = app
        .post("/mcp")
        .header("authorization", format!("Bearer {token}"))
        .header("mcp-protocol-version", "2025-11-25")
        .json(json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": CREATE_UPLOAD_TOOL_NAME,
                "arguments": {
                    "filename": "../evil/report.txt",
                    "mime_type": "text/plain",
                    "size_bytes": 11
                }
            }
        }))
        .header("accept", "application/json, text/event-stream")
        .await;
    create_resp.assert_ok();
    let create_body: Value = create_resp.json();
    assert_ne!(create_body["result"]["isError"], true);
    let created_json: Value =
        serde_json::from_str(create_body["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    let upload_id = created_json["upload_id"].as_str().unwrap().to_owned();
    let upload_ticket = created_json["upload_ticket"].as_str().unwrap().to_owned();
    assert!(upload_id.starts_with("upl_"));
    assert!(upload_ticket.starts_with("mcpm_ut_"));
    assert!(created_json["curl_command"].as_str().unwrap().contains("curl -sfS"));

    // Verify activity log does NOT contain the plaintext upload ticket!
    let logs = ActivityLog::query()
        .filter(ActivityLog::tool_name.eq(CREATE_UPLOAD_TOOL_NAME))
        .get()
        .await?;
    for log in &logs {
        let serialized = serde_json::to_string(log).unwrap();
        assert!(
            !serialized.contains(&upload_ticket),
            "activity log must never contain plaintext upload_ticket"
        );
    }

    // 5. Wrong ticket -> 401 with WWW-Authenticate: Bearer
    let bad_put = app
        .put(format!("/uploads/{upload_id}"))
        .header("authorization", "Bearer mcpm_ut_wrong_ticket")
        .body("hello world")
        .await;
    bad_put.assert_status(401);
    assert_eq!(bad_put.header("www-authenticate"), Some("Bearer"));

    // 6. Gateway paused -> 403 and logged as `denied`!
    update!(user { gateway_paused: true }).await?;
    let paused_put = app
        .put(format!("/uploads/{upload_id}"))
        .header("authorization", format!("Bearer {upload_ticket}"))
        .body("hello world")
        .await;
    paused_put.assert_status(403);
    let denied_put_log = ActivityLog::first_where(
        ActivityLog::mcp_method.eq("upload_put") & ActivityLog::status.eq(ACTIVITY_STATUS_DENIED),
    )
    .await?;
    assert!(denied_put_log.is_some());

    // Unpause and perform valid PUT.
    update!(user { gateway_paused: false }).await?;
    let ok_put = app
        .put(format!("/uploads/{upload_id}"))
        .header("authorization", format!("Bearer {upload_ticket}"))
        .body("hello world")
        .await;
    ok_put.assert_ok();
    let put_body: Value = ok_put.json();
    assert_eq!(put_body["status"], UPLOAD_STATUS_UPLOADED);
    assert_eq!(put_body["actual_size_bytes"], 11);
    assert_eq!(
        put_body["sha256"],
        "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9"
    );

    let disk_path = uploads_root_dir().join(&upload_id);
    assert!(tokio::fs::try_exists(&disk_path).await.unwrap());

    // 7. Replaying same ticket returns 409 Conflict.
    let replay_put = app
        .put(format!("/uploads/{upload_id}"))
        .header("authorization", format!("Bearer {upload_ticket}"))
        .body("again")
        .await;
    replay_put.assert_status(409);

    // 8. Web UI multipart upload via `POST /tool-executions/uploads`.
    let web_upload = app
        .post("/tool-executions/uploads")
        .acting_as(&user)
        .attach("file", Attachment::from_data(b"web-upload-bytes".to_vec(), "note.txt"))
        .await;
    web_upload.assert_status(201);
    let web_json: Value = web_upload.json();
    let web_upload_id = web_json["upload_id"].as_str().unwrap().to_owned();
    assert_eq!(web_json["size_bytes"], 16);
    let mut web_row = StagedUpload::first_where(StagedUpload::public_id.eq(&web_upload_id))
        .await?
        .unwrap();
    assert!(web_row.ticket_hash.is_none());
    assert_eq!(web_row.status, UPLOAD_STATUS_UPLOADED);
    let web_disk_path = uploads_root_dir().join(&web_upload_id);
    assert!(tokio::fs::try_exists(&web_disk_path).await.unwrap());

    // 9. Expire both rows and verify cleanup tick deletes rows AND files from disk.
    let past: laravel::time::Timestamp = (laravel::now() - Duration::from_secs(20 * 60)).into();
    let mut put_row = StagedUpload::first_where(StagedUpload::public_id.eq(&upload_id))
        .await?
        .unwrap();
    update!(put_row { expires_at: past }).await?;
    update!(web_row { expires_at: past }).await?;

    app.tick("cleanup-staged-uploads").await?;

    assert!(
        StagedUpload::first_where(StagedUpload::public_id.eq(&upload_id))
            .await?
            .is_none()
    );
    assert!(
        StagedUpload::first_where(StagedUpload::public_id.eq(&web_upload_id))
            .await?
            .is_none()
    );
    assert!(!tokio::fs::try_exists(&disk_path).await.unwrap());
    assert!(!tokio::fs::try_exists(&web_disk_path).await.unwrap());

    Ok(())
}

#[laravel::test(app = app_for_uploads)]
async fn staged_upload_enforces_declared_size_cap_retry_large_body_disabled_machine_and_tenant_isolation(
    app: Application,
) -> laravel::Result<()> {
    let (user, mut machine, _token) = setup_gateway_user_and_token().await;
    let bob = create!(User {
        name: "Bob",
        email: "bob-uploads@example.com",
    })
    .await?;

    // 1. Declaring small size_bytes (5) rejects a larger PUT (20 bytes) with 413 and resets to `pending` for retry!
    let small = app::services::staged_uploads::create_staged_upload_for_gateway(
        user.id,
        machine.id,
        "small.txt",
        Some("text/plain"),
        Some(5),
    )
    .await
    .unwrap();

    let oversized = app
        .put(format!("/uploads/{}", small.upload_id))
        .header("authorization", format!("Bearer {}", small.upload_ticket))
        .body("01234567890123456789")
        .await;
    oversized.assert_status(413);

    // Retry with valid 5-byte payload succeeds because failed PUT reset status to `pending`!
    let retry_ok = app
        .put(format!("/uploads/{}", small.upload_id))
        .header("authorization", format!("Bearer {}", small.upload_ticket))
        .body("12345")
        .await;
    retry_ok.assert_ok();

    // Cross-tenant isolation: Bob cannot resolve Alice's upload_id!
    let bob_resolved =
        app::services::staged_uploads::resolve_uploads_for_user(bob.id, std::slice::from_ref(&small.upload_id)).await?;
    assert!(bob_resolved.is_empty());

    // 2. PUT > 2 MB passes `LimitBody::none()` cleanly!
    let large = app::services::staged_uploads::create_staged_upload_for_gateway(
        user.id,
        machine.id,
        "large.bin",
        Some("application/octet-stream"),
        None,
    )
    .await
    .unwrap();
    let payload_2_5mb = vec![b'A'; 2_500_000];
    let large_resp = app
        .put(format!("/uploads/{}", large.upload_id))
        .header("authorization", format!("Bearer {}", large.upload_ticket))
        .body(payload_2_5mb)
        .await;
    large_resp.assert_ok();
    let large_json: Value = large_resp.json();
    assert_eq!(large_json["actual_size_bytes"], 2_500_000);

    // 3. Disabled machine blocks PUT with 403 and logs `denied`.
    let blocked = app::services::staged_uploads::create_staged_upload_for_gateway(
        user.id,
        machine.id,
        "blocked.txt",
        Some("text/plain"),
        Some(10),
    )
    .await
    .unwrap();
    update!(machine { is_enabled: false }).await?;
    let disabled_resp = app
        .put(format!("/uploads/{}", blocked.upload_id))
        .header("authorization", format!("Bearer {}", blocked.upload_ticket))
        .body("hello")
        .await;
    disabled_resp.assert_status(403);

    // Cleanup files created in this test.
    for id in [&small.upload_id, &large.upload_id] {
        let _ = tokio::fs::remove_file(uploads_root_dir().join(id)).await;
    }

    Ok(())
}
