use laravel::http::middleware::Timeout;
use laravel::prelude::*;

use crate::http::handlers::{mcp_gateway, mcp_server_oauth};

pub fn routes(route: &mut Router) {
    route
        .post("/mcp", mcp_gateway::handle)
        .middleware(Timeout::after(90.seconds()));
    route.get("/mcp", mcp_gateway::method_not_allowed);

    route.get(
        "/.well-known/mcp-client-metadata.json",
        mcp_server_oauth::client_metadata,
    );
}
