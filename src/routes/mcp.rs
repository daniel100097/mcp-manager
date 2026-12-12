use laravel::http::middleware::{LimitBody, Throttle, Timeout};
use laravel::prelude::*;

use crate::http::handlers::{mcp_gateway, mcp_server_oauth, staged_uploads};

pub fn routes(route: &mut Router) {
    route
        .post("/mcp", mcp_gateway::handle)
        .middleware(Timeout::after(90.seconds()));
    route.get("/mcp", mcp_gateway::method_not_allowed);

    route
        .put("/uploads/{public_id}", staged_uploads::update)
        .middleware(Throttle::per_minute(60).bucket("staged-uploads-put"))
        .middleware(LimitBody::none())
        .middleware(Timeout::after(5.minutes()));

    route.get(
        "/.well-known/mcp-client-metadata.json",
        mcp_server_oauth::client_metadata,
    );
}
