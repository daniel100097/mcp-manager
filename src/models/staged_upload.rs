use laravel::model::{BelongsTo, model};
use laravel::time::Timestamp;
use rand::RngExt;

use crate::models::{Machine, User, hash_token};

pub const UPLOAD_STATUS_PENDING: &str = "pending";
pub const UPLOAD_STATUS_UPLOADING: &str = "uploading";
pub const UPLOAD_STATUS_UPLOADED: &str = "uploaded";
pub const UPLOAD_STATUS_CONSUMED: &str = "consumed";
pub const UPLOAD_STATUS_EXPIRED: &str = "expired";

pub const MAX_SINGLE_UPLOAD_BYTES: i64 = 50 * 1024 * 1024;
pub const MAX_USER_ACTIVE_UPLOAD_BYTES: i64 = 200 * 1024 * 1024;
pub const MAX_GLOBAL_ACTIVE_UPLOAD_BYTES: i64 = 2 * 1024 * 1024 * 1024;
pub const MAX_MACHINE_PENDING_UPLOADS: u64 = 10;

#[model]
pub struct StagedUpload {
    pub id: u64,
    pub public_id: String,
    #[serde(skip)]
    pub ticket_hash: Option<String>,
    pub user_id: u64,
    pub machine_id: Option<u64>,
    pub filename: String,
    pub mime_type: String,
    pub reserved_size_bytes: i64,
    pub actual_size_bytes: Option<i64>,
    pub storage_path: Option<String>,
    pub sha256: Option<String>,
    pub status: String,
    pub upload_expires_at: Timestamp,
    pub expires_at: Timestamp,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,

    #[belongs_to]
    pub user: BelongsTo<User>,
    #[belongs_to]
    pub machine: BelongsTo<Option<Machine>>,
}

pub fn generate_upload_public_id() -> String {
    let mut bytes = [0u8; 16];
    let mut rng = rand::rng();
    for b in &mut bytes {
        *b = rng.random_range(0..=255);
    }
    format!("upl_{}", hex::encode(bytes))
}

pub struct GeneratedUploadTicket {
    pub plaintext: String,
    pub hash: String,
}

pub fn generate_upload_ticket() -> GeneratedUploadTicket {
    let mut bytes = [0u8; 24];
    let mut rng = rand::rng();
    for b in &mut bytes {
        *b = rng.random_range(0..=255);
    }
    let plaintext = format!("mcpm_ut_{}", hex::encode(bytes));
    let hash = hash_token(&plaintext);
    GeneratedUploadTicket { plaintext, hash }
}

pub fn sanitize_upload_filename(raw: &str) -> String {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or("upload.bin").trim();

    let cleaned: String = base
        .chars()
        .filter(|c| !c.is_control() && *c != '/' && *c != '\\' && *c != '"')
        .take(200)
        .collect();

    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        "upload.bin".to_owned()
    } else {
        cleaned
    }
}

pub fn sanitize_mime_type(raw: Option<&str>) -> String {
    let candidate = raw.unwrap_or("application/octet-stream").trim();
    if candidate.is_empty() || candidate.len() > 120 || candidate.chars().any(|c| c.is_control() || c == ';') {
        "application/octet-stream".to_owned()
    } else {
        candidate.to_owned()
    }
}
