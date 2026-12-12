use laravel::prelude::*;

use crate::http::handlers::mcp_server_oauth;

pub fn routes(route: &mut Router) {
    route.get(
        "/.well-known/mcp-client-metadata.json",
        mcp_server_oauth::client_metadata,
    );
}
