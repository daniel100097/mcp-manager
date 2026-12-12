use laravel::http::{StatusCode, header};
use laravel::prelude::*;
use serde_json::json;

use crate::services::staged_uploads::{self, StagedUploadError};

/// `PUT /uploads/{public_id}` — streams an agent's staged file upload directly to disk without buffering in RAM.
pub async fn update(
    Params(public_id): Params<String>,
    raw_request: axum::extract::Request,
) -> laravel::Result<Response> {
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
            Json(json!({ "error": "File exceeds the allowed upload size limit." })),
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

fn unauthorized_upload_response(message: &str) -> Response {
    (
        StatusCode::UNAUTHORIZED,
        [(header::WWW_AUTHENTICATE, "Bearer")],
        Json(json!({ "error": message })),
    )
        .into_response()
}
