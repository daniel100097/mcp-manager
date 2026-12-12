use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

use axum::body::Body as AxumBody;
use futures::StreamExt;
use laravel::db;
use laravel::model::{create, update};
use laravel::time::Timestamp;
use rand::RngExt;
use serde::Serialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use thiserror::Error;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::models::{
    ACTIVITY_SOURCE_STAGED_UPLOAD, ACTIVITY_STATUS_DENIED, ACTIVITY_STATUS_ERROR, ACTIVITY_STATUS_OK,
    MAX_GLOBAL_ACTIVE_UPLOAD_BYTES, MAX_MACHINE_PENDING_UPLOADS, MAX_SINGLE_UPLOAD_BYTES, MAX_USER_ACTIVE_UPLOAD_BYTES,
    Machine, StagedUpload, TARGET_KIND_GATEWAY, UPLOAD_STATUS_CONSUMED, UPLOAD_STATUS_PENDING, UPLOAD_STATUS_UPLOADED,
    User, generate_upload_public_id, generate_upload_ticket, hash_token, sanitize_mime_type, sanitize_upload_filename,
};
use crate::services::audit::{self, NewActivityLog};

const UPLOAD_PUT_WINDOW_SECS: u64 = 5 * 60;
const UPLOAD_RETENTION_SECS: u64 = 15 * 60;
const ORPHAN_FILE_MAX_AGE_SECS: u64 = 20 * 60;

#[derive(Debug, Error)]
pub enum StagedUploadError {
    #[error("File size exceeds the 50 MB upload limit")]
    FileTooLarge,
    #[error("Upload quota exceeded: {0}")]
    QuotaExceeded(String),
    #[error("Invalid or expired upload ticket")]
    Unauthorized,
    #[error("Upload rejected: {0}")]
    Denied(String),
    #[error("Upload is already in progress or completed")]
    Conflict,
    #[error("Upload stream failed: {0}")]
    StreamFailed(String),
    #[error("Database error: {0}")]
    Database(String),
}

#[derive(Debug, Serialize)]
pub struct CreatedStagedUpload {
    pub upload_id: String,
    pub upload_url: String,
    pub upload_ticket: String,
    pub curl_command: String,
    pub expires_in_seconds: u64,
    pub note: String,
}

#[derive(Debug, Clone)]
pub struct ResolvedUploadFile {
    pub public_id: String,
    pub filename: String,
    pub mime_type: String,
    pub actual_size_bytes: u64,
    pub disk_path: PathBuf,
}

pub fn uploads_root_dir() -> PathBuf {
    PathBuf::from("storage/app/uploads")
}

async fn ensure_uploads_dir() -> Result<PathBuf, StagedUploadError> {
    let dir = uploads_root_dir();
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|e| StagedUploadError::StreamFailed(e.to_string()))?;
    Ok(dir)
}

async fn active_reserved_bytes(user_id: Option<u64>, now: Timestamp) -> laravel::Result<i64> {
    let row = if let Some(uid) = user_id {
        let uid_i64 = uid as i64;
        db::query!(
            "SELECT COALESCE(SUM(reserved_size_bytes), 0) AS total
             FROM staged_uploads
             WHERE user_id = {uid_i64}
               AND status IN ('pending', 'uploading', 'uploaded')
               AND expires_at > {now}"
        )
        .select_one()
        .await?
    } else {
        db::query!(
            "SELECT COALESCE(SUM(reserved_size_bytes), 0) AS total
             FROM staged_uploads
             WHERE status IN ('pending', 'uploading', 'uploaded')
               AND expires_at > {now}"
        )
        .select_one()
        .await?
    };

    Ok(row.and_then(|r| r.try_get::<i64>("total").ok()).unwrap_or(0))
}

/// Allocates a single-use staged upload ticket for an agent calling `mcp_manager__create_upload`.
pub async fn create_staged_upload_for_gateway(
    user_id: u64,
    machine_id: u64,
    filename: &str,
    mime_type: Option<&str>,
    size_bytes: Option<i64>,
) -> Result<CreatedStagedUpload, StagedUploadError> {
    if let Some(size) = size_bytes
        && (!(0..=MAX_SINGLE_UPLOAD_BYTES).contains(&size))
    {
        return Err(StagedUploadError::FileTooLarge);
    }

    let reserved = size_bytes.unwrap_or(MAX_SINGLE_UPLOAD_BYTES);
    let now_zdt = laravel::now();
    let now: Timestamp = now_zdt.clone().into();
    let upload_expires_at: Timestamp = (now_zdt.clone() + Duration::from_secs(UPLOAD_PUT_WINDOW_SECS)).into();
    let expires_at: Timestamp = (now_zdt + Duration::from_secs(UPLOAD_RETENTION_SECS)).into();

    let machine_pending = StagedUpload::query()
        .filter(
            StagedUpload::user_id.eq(user_id)
                & StagedUpload::machine_id.eq(machine_id)
                & StagedUpload::status.eq(UPLOAD_STATUS_PENDING)
                & StagedUpload::upload_expires_at.gt(now),
        )
        .count()
        .await
        .map_err(|e| StagedUploadError::Database(e.to_string()))?;

    if machine_pending >= MAX_MACHINE_PENDING_UPLOADS {
        return Err(StagedUploadError::QuotaExceeded(
            "Too many pending uploads for this machine (max 10).".to_owned(),
        ));
    }

    let user_active = active_reserved_bytes(Some(user_id), now)
        .await
        .map_err(|e| StagedUploadError::Database(e.to_string()))?;
    if user_active.saturating_add(reserved) > MAX_USER_ACTIVE_UPLOAD_BYTES {
        return Err(StagedUploadError::QuotaExceeded(
            "Per-user active staged upload quota (200 MB) exceeded.".to_owned(),
        ));
    }

    let global_active = active_reserved_bytes(None, now)
        .await
        .map_err(|e| StagedUploadError::Database(e.to_string()))?;
    if global_active.saturating_add(reserved) > MAX_GLOBAL_ACTIVE_UPLOAD_BYTES {
        return Err(StagedUploadError::QuotaExceeded(
            "Server staged upload storage quota (2 GB) reached. Try again shortly.".to_owned(),
        ));
    }

    let public_id = generate_upload_public_id();
    let ticket = generate_upload_ticket();
    let safe_filename = sanitize_upload_filename(filename);
    let safe_mime = sanitize_mime_type(mime_type);

    create!(StagedUpload {
        public_id: &public_id,
        ticket_hash: Some(&ticket.hash),
        user_id: user_id,
        machine_id: Some(machine_id),
        filename: &safe_filename,
        mime_type: &safe_mime,
        reserved_size_bytes: reserved,
        actual_size_bytes: None::<i64>,
        storage_path: None::<String>,
        sha256: None::<String>,
        status: UPLOAD_STATUS_PENDING,
        upload_expires_at: upload_expires_at,
        expires_at: expires_at,
    })
    .await
    .map_err(|e| StagedUploadError::Database(e.to_string()))?;

    let app_url = laravel::config().app.url.trim_end_matches('/').to_owned();
    let upload_url = format!("{app_url}/uploads/{public_id}");
    let curl_command = format!(
        "curl -sfS -H \"Authorization: Bearer {}\" -T <LOCAL_FILE> \"{upload_url}\"",
        ticket.plaintext
    );

    Ok(CreatedStagedUpload {
        upload_id: public_id,
        upload_url,
        upload_ticket: ticket.plaintext,
        curl_command,
        expires_in_seconds: UPLOAD_PUT_WINDOW_SECS,
        note: "Upload the local file using the curl command above (if your sandbox blocks outbound network, ask the user to approve the curl command), then pass upload_id to the target tool.".to_owned(),
    })
}

/// Handles `PUT /uploads/{public_id}` streaming directly to disk with 50 MB cap and atomic claim.
pub async fn receive_staged_upload_put(
    public_id: &str,
    bearer_ticket: &str,
    body: AxumBody,
    client_ip: Option<String>,
) -> Result<StagedUpload, StagedUploadError> {
    let started = Instant::now();
    if !bearer_ticket.starts_with("mcpm_ut_") {
        return Err(StagedUploadError::Unauthorized);
    }

    let ticket_hash = hash_token(bearer_ticket);
    let upload =
        StagedUpload::first_where(StagedUpload::public_id.eq(public_id) & StagedUpload::ticket_hash.eq(&ticket_hash))
            .await
            .map_err(|e| StagedUploadError::Database(e.to_string()))?
            .ok_or(StagedUploadError::Unauthorized)?;

    // SPEC §7.1: Check uncached kill switches on PUT /uploads/{public_id}!
    let user = User::find(upload.user_id)
        .await
        .map_err(|e| StagedUploadError::Database(e.to_string()))?
        .ok_or(StagedUploadError::Unauthorized)?;

    let mut machine_name: Option<String> = None;
    let mut denied_reason: Option<&'static str> = None;
    if user.gateway_paused {
        denied_reason = Some("Gateway is currently paused by the account owner.");
    } else if let Some(mid) = upload.machine_id {
        match Machine::first_where(Machine::id.eq(mid) & Machine::user_id.eq(user.id))
            .await
            .map_err(|e| StagedUploadError::Database(e.to_string()))?
        {
            Some(m) => {
                machine_name = Some(m.name);
                if !m.is_enabled {
                    denied_reason = Some("This machine is currently disabled in mcp-manager.");
                }
            }
            None => {
                denied_reason = Some("Machine no longer exists.");
            }
        }
    }

    if let Some(reason) = denied_reason {
        audit::record_activity_logged(NewActivityLog {
            user_id: upload.user_id,
            source: ACTIVITY_SOURCE_STAGED_UPLOAD,
            machine_id: upload.machine_id,
            machine_name,
            machine_token_id: None,
            project_id: None,
            project_key: None,
            agent_slug: None,
            agent_raw: None,
            mcp_method: "upload_put",
            target_kind: Some(TARGET_KIND_GATEWAY),
            mcp_server_id: None,
            server_slug: None,
            custom_tool_id: None,
            tool_name: Some(upload.public_id.clone()),
            status: ACTIVITY_STATUS_DENIED,
            request_summary: Some(json!({ "filename": upload.filename })),
            response_summary: Some(json!({ "error": reason })),
            console_output: None,
            duration_ms: started.elapsed().as_millis() as u64,
            client_ip,
        })
        .await;
        return Err(StagedUploadError::Denied(reason.to_owned()));
    }

    let now: Timestamp = laravel::now().into();
    if upload.upload_expires_at <= now {
        return Err(StagedUploadError::Unauthorized);
    }

    // Atomically claim the single-use ticket.
    let upload_id_i64 = upload.id as i64;
    let claimed = db::query!(
        "UPDATE staged_uploads
         SET status = 'uploading', updated_at = {now}
         WHERE id = {upload_id_i64} AND status = 'pending' AND upload_expires_at > {now}"
    )
    .update()
    .await
    .map_err(|e| StagedUploadError::Database(e.to_string()))?;

    if claimed != 1 {
        return Err(StagedUploadError::Conflict);
    }

    let dir = ensure_uploads_dir().await?;
    let rand_suffix: u32 = rand::rng().random_range(100_000..999_999);
    let tmp_path = dir.join(format!(".tmp_{}_{}", upload.public_id, rand_suffix));
    let final_path = dir.join(&upload.public_id);

    let max_bytes = upload.reserved_size_bytes.clamp(0, MAX_SINGLE_UPLOAD_BYTES);
    let stream_outcome = write_stream_to_temp(&tmp_path, body, max_bytes).await;
    match stream_outcome {
        Ok((written_bytes, sha256_hex)) => {
            if let Err(err) = tokio::fs::rename(&tmp_path, &final_path).await {
                let _ = tokio::fs::remove_file(&tmp_path).await;
                reset_upload_to_pending(upload.id).await;
                return Err(StagedUploadError::StreamFailed(err.to_string()));
            }

            let storage_rel = format!("storage/app/uploads/{}", upload.public_id);
            let mut upload = upload;
            update!(upload {
                actual_size_bytes: Some(written_bytes),
                reserved_size_bytes: written_bytes,
                storage_path: Some(&storage_rel),
                sha256: Some(&sha256_hex),
                status: UPLOAD_STATUS_UPLOADED,
            })
            .await
            .map_err(|e| StagedUploadError::Database(e.to_string()))?;

            audit::record_activity_logged(NewActivityLog {
                user_id: upload.user_id,
                source: ACTIVITY_SOURCE_STAGED_UPLOAD,
                machine_id: upload.machine_id,
                machine_name,
                machine_token_id: None,
                project_id: None,
                project_key: None,
                agent_slug: None,
                agent_raw: None,
                mcp_method: "upload_put",
                target_kind: Some(TARGET_KIND_GATEWAY),
                mcp_server_id: None,
                server_slug: None,
                custom_tool_id: None,
                tool_name: Some(upload.public_id.clone()),
                status: ACTIVITY_STATUS_OK,
                request_summary: Some(json!({
                    "filename": upload.filename,
                    "mime_type": upload.mime_type,
                    "bytes": written_bytes,
                    "sha256": sha256_hex,
                })),
                response_summary: Some(json!({ "status": "uploaded" })),
                console_output: None,
                duration_ms: started.elapsed().as_millis() as u64,
                client_ip,
            })
            .await;

            Ok(upload)
        }
        Err(err) => {
            let _ = tokio::fs::remove_file(&tmp_path).await;
            // Reset to `pending` on failed/oversized PUT so agent can retry before `upload_expires_at`!
            reset_upload_to_pending(upload.id).await;

            audit::record_activity_logged(NewActivityLog {
                user_id: upload.user_id,
                source: ACTIVITY_SOURCE_STAGED_UPLOAD,
                machine_id: upload.machine_id,
                machine_name,
                machine_token_id: None,
                project_id: None,
                project_key: None,
                agent_slug: None,
                agent_raw: None,
                mcp_method: "upload_put",
                target_kind: Some(TARGET_KIND_GATEWAY),
                mcp_server_id: None,
                server_slug: None,
                custom_tool_id: None,
                tool_name: Some(upload.public_id.clone()),
                status: ACTIVITY_STATUS_ERROR,
                request_summary: Some(json!({ "filename": upload.filename })),
                response_summary: Some(json!({ "error": err.to_string() })),
                console_output: None,
                duration_ms: started.elapsed().as_millis() as u64,
                client_ip,
            })
            .await;

            Err(err)
        }
    }
}

async fn write_stream_to_temp(path: &Path, body: AxumBody, max_bytes: i64) -> Result<(i64, String), StagedUploadError> {
    let mut file = tokio::fs::File::create(path)
        .await
        .map_err(|e| StagedUploadError::StreamFailed(e.to_string()))?;

    let mut hasher = Sha256::new();
    let mut total: i64 = 0;
    let mut stream = body.into_data_stream();

    while let Some(chunk) = stream.next().await {
        let bytes = chunk.map_err(|e| StagedUploadError::StreamFailed(e.to_string()))?;
        total = total.saturating_add(bytes.len() as i64);
        if total > max_bytes || total > MAX_SINGLE_UPLOAD_BYTES {
            return Err(StagedUploadError::FileTooLarge);
        }
        hasher.update(&bytes);
        file.write_all(&bytes)
            .await
            .map_err(|e| StagedUploadError::StreamFailed(e.to_string()))?;
    }

    file.flush()
        .await
        .map_err(|e| StagedUploadError::StreamFailed(e.to_string()))?;

    let digest_hex = hex::encode(hasher.finalize());
    Ok((total, digest_hex))
}

async fn reset_upload_to_pending(upload_id: u64) {
    let id = upload_id as i64;
    let now: Timestamp = laravel::now().into();
    let _ = db::query!(
        "UPDATE staged_uploads SET status = 'pending', updated_at = {now} WHERE id = {id} AND status = 'uploading'"
    )
    .update()
    .await;
}

/// Creates a directly-uploaded `staged_uploads` row from a temporary file path on disk
/// (streaming chunk-by-chunk without loading 50 MB into RAM).
pub async fn create_web_staged_upload_from_path(
    user_id: u64,
    filename: &str,
    mime_type: Option<&str>,
    source_path: &Path,
) -> Result<StagedUpload, StagedUploadError> {
    let meta = tokio::fs::metadata(source_path)
        .await
        .map_err(|e| StagedUploadError::StreamFailed(e.to_string()))?;
    let size = i64::try_from(meta.len()).unwrap_or(i64::MAX);
    if size > MAX_SINGLE_UPLOAD_BYTES {
        return Err(StagedUploadError::FileTooLarge);
    }

    let now_zdt = laravel::now();
    let now: Timestamp = now_zdt.clone().into();
    let expires_at: Timestamp = (now_zdt + Duration::from_secs(UPLOAD_RETENTION_SECS)).into();

    let user_active = active_reserved_bytes(Some(user_id), now)
        .await
        .map_err(|e| StagedUploadError::Database(e.to_string()))?;
    if user_active.saturating_add(size) > MAX_USER_ACTIVE_UPLOAD_BYTES {
        return Err(StagedUploadError::QuotaExceeded(
            "Per-user active staged upload quota (200 MB) exceeded.".to_owned(),
        ));
    }

    let global_active = active_reserved_bytes(None, now)
        .await
        .map_err(|e| StagedUploadError::Database(e.to_string()))?;
    if global_active.saturating_add(size) > MAX_GLOBAL_ACTIVE_UPLOAD_BYTES {
        return Err(StagedUploadError::QuotaExceeded(
            "Server staged upload storage quota (2 GB) reached.".to_owned(),
        ));
    }

    let public_id = generate_upload_public_id();
    let safe_filename = sanitize_upload_filename(filename);
    let safe_mime = sanitize_mime_type(mime_type);
    let dir = ensure_uploads_dir().await?;
    let rand_suffix: u32 = rand::rng().random_range(100_000..999_999);
    let tmp_path = dir.join(format!(".tmp_{public_id}_{rand_suffix}"));
    let final_path = dir.join(&public_id);

    let copy_result: Result<(i64, String), StagedUploadError> = async {
        let mut src = tokio::fs::File::open(source_path)
            .await
            .map_err(|e| StagedUploadError::StreamFailed(e.to_string()))?;
        let mut dst = tokio::fs::File::create(&tmp_path)
            .await
            .map_err(|e| StagedUploadError::StreamFailed(e.to_string()))?;
        let mut hasher = Sha256::new();
        let mut buf = vec![0u8; 64 * 1024];
        let mut total: i64 = 0;

        loop {
            let n = src
                .read(&mut buf)
                .await
                .map_err(|e| StagedUploadError::StreamFailed(e.to_string()))?;
            if n == 0 {
                break;
            }
            total = total.saturating_add(n as i64);
            if total > MAX_SINGLE_UPLOAD_BYTES {
                return Err(StagedUploadError::FileTooLarge);
            }
            hasher.update(&buf[..n]);
            dst.write_all(&buf[..n])
                .await
                .map_err(|e| StagedUploadError::StreamFailed(e.to_string()))?;
        }
        dst.flush()
            .await
            .map_err(|e| StagedUploadError::StreamFailed(e.to_string()))?;
        Ok((total, hex::encode(hasher.finalize())))
    }
    .await;

    let (actual_size, sha256_hex) = match copy_result {
        Ok(res) => res,
        Err(err) => {
            let _ = tokio::fs::remove_file(&tmp_path).await;
            return Err(err);
        }
    };

    if let Err(err) = tokio::fs::rename(&tmp_path, &final_path).await {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        return Err(StagedUploadError::StreamFailed(err.to_string()));
    }

    let storage_rel = format!("storage/app/uploads/{public_id}");

    create!(StagedUpload {
        public_id: &public_id,
        ticket_hash: None::<String>,
        user_id: user_id,
        machine_id: None::<u64>,
        filename: &safe_filename,
        mime_type: &safe_mime,
        reserved_size_bytes: actual_size,
        actual_size_bytes: Some(actual_size),
        storage_path: Some(&storage_rel),
        sha256: Some(&sha256_hex),
        status: UPLOAD_STATUS_UPLOADED,
        upload_expires_at: expires_at,
        expires_at: expires_at,
    })
    .await
    .map_err(|e| StagedUploadError::Database(e.to_string()))
}

/// Creates a directly-uploaded `staged_uploads` row from the Web UI Tool Tester (`ticket_hash = NULL`).
pub async fn create_web_staged_upload(
    user_id: u64,
    filename: &str,
    mime_type: Option<&str>,
    bytes: &[u8],
) -> Result<StagedUpload, StagedUploadError> {
    let size = bytes.len() as i64;
    if size > MAX_SINGLE_UPLOAD_BYTES {
        return Err(StagedUploadError::FileTooLarge);
    }

    let now_zdt = laravel::now();
    let now: Timestamp = now_zdt.clone().into();
    let expires_at: Timestamp = (now_zdt + Duration::from_secs(UPLOAD_RETENTION_SECS)).into();

    let user_active = active_reserved_bytes(Some(user_id), now)
        .await
        .map_err(|e| StagedUploadError::Database(e.to_string()))?;
    if user_active.saturating_add(size) > MAX_USER_ACTIVE_UPLOAD_BYTES {
        return Err(StagedUploadError::QuotaExceeded(
            "Per-user active staged upload quota (200 MB) exceeded.".to_owned(),
        ));
    }

    let global_active = active_reserved_bytes(None, now)
        .await
        .map_err(|e| StagedUploadError::Database(e.to_string()))?;
    if global_active.saturating_add(size) > MAX_GLOBAL_ACTIVE_UPLOAD_BYTES {
        return Err(StagedUploadError::QuotaExceeded(
            "Server staged upload storage quota (2 GB) reached.".to_owned(),
        ));
    }

    let public_id = generate_upload_public_id();
    let safe_filename = sanitize_upload_filename(filename);
    let safe_mime = sanitize_mime_type(mime_type);
    let dir = ensure_uploads_dir().await?;
    let final_path = dir.join(&public_id);

    tokio::fs::write(&final_path, bytes)
        .await
        .map_err(|e| StagedUploadError::StreamFailed(e.to_string()))?;

    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let sha256_hex = hex::encode(hasher.finalize());
    let storage_rel = format!("storage/app/uploads/{public_id}");

    create!(StagedUpload {
        public_id: &public_id,
        ticket_hash: None::<String>,
        user_id: user_id,
        machine_id: None::<u64>,
        filename: &safe_filename,
        mime_type: &safe_mime,
        reserved_size_bytes: size,
        actual_size_bytes: Some(size),
        storage_path: Some(&storage_rel),
        sha256: Some(&sha256_hex),
        status: UPLOAD_STATUS_UPLOADED,
        upload_expires_at: expires_at,
        expires_at: expires_at,
    })
    .await
    .map_err(|e| StagedUploadError::Database(e.to_string()))
}

/// Resolves and validates staged upload IDs scoped to `user_id` BEFORE starting the QuickJS VM.
pub async fn resolve_uploads_for_user(
    user_id: u64,
    public_ids: &[String],
) -> laravel::Result<std::collections::HashMap<String, ResolvedUploadFile>> {
    let mut map = std::collections::HashMap::new();
    if public_ids.is_empty() {
        return Ok(map);
    }

    let now: Timestamp = laravel::now().into();
    let rows = StagedUpload::query()
        .filter(
            StagedUpload::public_id.is_in(public_ids)
                & StagedUpload::user_id.eq(user_id)
                & StagedUpload::status.eq(UPLOAD_STATUS_UPLOADED)
                & StagedUpload::expires_at.gt(now),
        )
        .get()
        .await?;

    for row in rows {
        let Some(storage_path) = row.storage_path else {
            continue;
        };
        let disk_path = PathBuf::from(&storage_path);
        if !tokio::fs::try_exists(&disk_path).await.unwrap_or(false) {
            continue;
        }

        map.insert(
            row.public_id.clone(),
            ResolvedUploadFile {
                public_id: row.public_id,
                filename: row.filename,
                mime_type: row.mime_type,
                actual_size_bytes: row.actual_size_bytes.unwrap_or(0).max(0) as u64,
                disk_path,
            },
        );
    }

    Ok(map)
}

/// Marks consumed staged uploads and deletes their files from disk (called ONLY on upstream 2xx).
pub async fn mark_uploads_consumed(user_id: u64, public_ids: &[String]) {
    for pid in public_ids {
        if let Ok(Some(mut row)) =
            StagedUpload::first_where(StagedUpload::public_id.eq(pid) & StagedUpload::user_id.eq(user_id)).await
        {
            if let Some(ref path) = row.storage_path {
                let _ = tokio::fs::remove_file(path).await;
            }
            let _ = update!(row {
                status: UPLOAD_STATUS_CONSUMED,
                storage_path: None::<String>,
            })
            .await;
        }
    }
}

/// Laravel tick (every 5 minutes): purges expired/consumed DB rows + files AND any orphaned files > 20 min old.
pub async fn cleanup_staged_uploads_tick() -> laravel::Result<()> {
    let now: Timestamp = laravel::now().into();

    let expired_rows = StagedUpload::query()
        .filter(
            StagedUpload::expires_at.le(now)
                | StagedUpload::status.eq(UPLOAD_STATUS_CONSUMED)
                | (StagedUpload::status.eq(UPLOAD_STATUS_PENDING) & StagedUpload::upload_expires_at.le(now)),
        )
        .limit(500)
        .get()
        .await?;

    for row in expired_rows {
        if let Some(ref path) = row.storage_path {
            let _ = tokio::fs::remove_file(path).await;
        }
        let _ = row.delete().await;
    }

    // Purge any orphaned files (e.g. from cascade-deleted machines/users or crashed PUTs) older than 20 min.
    let dir = uploads_root_dir();
    if let Ok(mut entries) = tokio::fs::read_dir(&dir).await {
        let cutoff = SystemTime::now()
            .checked_sub(Duration::from_secs(ORPHAN_FILE_MAX_AGE_SECS))
            .unwrap_or(SystemTime::UNIX_EPOCH);

        while let Ok(Some(entry)) = entries.next_entry().await {
            if let Ok(meta) = entry.metadata().await
                && meta.is_file()
                && let Ok(modified) = meta.modified()
                && modified <= cutoff
            {
                let _ = tokio::fs::remove_file(entry.path()).await;
            }
        }
    }

    Ok(())
}
