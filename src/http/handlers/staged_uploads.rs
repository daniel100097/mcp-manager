use laravel::http::{StatusCode, UploadedFile, header};
use laravel::prelude::*;
use serde_json::json;

use crate::models::User;
use crate::services::staged_uploads::{self, StagedUploadError};

#[laravel::input]
#[validate(authenticated)]
pub struct StoreWebStagedUploadInput {
    #[validate(required, max_kilobytes(51200))]
    pub file: UploadedFile,
}

/// `PUT /uploads/{public_id}` — streams an agent's staged file upload directly to disk without buffering in RAM.
pub async fn put(Params(public_id): Params<String>, raw_request: axum::extract::Request) -> laravel::Result<Response> {
    let request = Request::from_http(raw_request);
    let client_ip = Some(request.ip().to_string());
    let Some(ticket) = request.bearer_token().map(ToOwned::to_owned) else {
        return Ok(unauthorized_upload_response("Missing Bearer upload ticket"));
    };

    let body = request.into_http().into_body();
    match staged_uploads::receive_staged_upload_put(&public_id, &ticket, body, client_ip).await {
        Ok(upload) => Ok(Response::new(Json(json!({
            "upload_id": upload.public_id,
            "status": upload.status,
            "filename": upload.filename,
            "mime_type": upload.mime_type,
            "actual_size_bytes": upload.actual_size_bytes,
            "sha256": upload.sha256,
        })))),
        Err(StagedUploadError::Unauthorized) => Ok(unauthorized_upload_response("Invalid or expired upload ticket")),
        Err(StagedUploadError::Denied(msg)) => {
            Ok(Response::new((StatusCode::FORBIDDEN, Json(json!({ "error": msg })))))
        }
        Err(StagedUploadError::Conflict) => Ok(Response::new((
            StatusCode::CONFLICT,
            Json(json!({ "error": "Upload ticket has already been used or is currently in progress." })),
        ))),
        Err(StagedUploadError::FileTooLarge) => Ok(Response::new((
            StatusCode::PAYLOAD_TOO_LARGE,
            Json(json!({ "error": "File exceeds the 50 MB upload limit." })),
        ))),
        Err(StagedUploadError::QuotaExceeded(msg)) => Ok(Response::new((
            StatusCode::TOO_MANY_REQUESTS,
            Json(json!({ "error": msg })),
        ))),
        Err(StagedUploadError::StreamFailed(msg)) => Ok(Response::new((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": format!("Upload stream failed: {msg}") })),
        ))),
        Err(StagedUploadError::Database(msg)) => {
            tracing::error!(error = %msg, "database error during staged upload PUT");
            Ok(Response::new((
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": "Internal server error" })),
            )))
        }
    }
}

/// `POST /tool-executions/uploads` — receives a multipart file from the Web UI Tool Tester.
pub async fn store_web(
    Authenticated(user): Authenticated<User>,
    Valid(input): Valid<StoreWebStagedUploadInput>,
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

fn unauthorized_upload_response(message: &str) -> Response {
    (
        StatusCode::UNAUTHORIZED,
        [(header::WWW_AUTHENTICATE, "Bearer")],
        Json(json!({ "error": message })),
    )
        .into_response()
}
