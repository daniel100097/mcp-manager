use laravel::http::{StatusCode, UploadedFile};
use laravel::prelude::*;
use serde_json::json;

use crate::models::User;
use crate::services::staged_uploads::{self, StagedUploadError};

#[laravel::input]
#[validate(authenticated)]
pub struct StoreToolExecutionUploadInput {
    #[validate(required, max_kilobytes(51200))]
    pub file: UploadedFile,
}

/// `POST /tool-executions/uploads` — receives a multipart file from the Web UI Tool Tester.
pub async fn store(
    Authenticated(user): Authenticated<User>,
    Valid(input): Valid<StoreToolExecutionUploadInput>,
) -> laravel::Result<Response> {
    let filename = input.file.client_name().to_owned();
    let mime_type = input
        .file
        .content_type()
        .or_else(|| input.file.client_content_type())
        .map(ToOwned::to_owned);

    match staged_uploads::create_web_staged_upload_from_path(
        user.id,
        &filename,
        mime_type.as_deref(),
        input.file.path(),
    )
    .await
    {
        Ok(upload) => Ok(Response::new((
            StatusCode::CREATED,
            Json(json!({
                "upload_id": upload.public_id,
                "filename": upload.filename,
                "mime_type": upload.mime_type,
                "size_bytes": upload.actual_size_bytes.unwrap_or(0),
            })),
        ))),
        Err(StagedUploadError::FileTooLarge) => Ok(Response::new((
            StatusCode::PAYLOAD_TOO_LARGE,
            Json(json!({ "error": "File exceeds the 50 MB upload limit." })),
        ))),
        Err(StagedUploadError::QuotaExceeded(msg)) => Ok(Response::new((
            StatusCode::TOO_MANY_REQUESTS,
            Json(json!({ "error": msg })),
        ))),
        Err(err) => {
            tracing::error!(error = %err, "web staged upload failed");
            Ok(Response::new((
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": "Failed to stage uploaded file." })),
            )))
        }
    }
}
