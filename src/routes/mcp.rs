use laravel::http::middleware::{LimitBody, Throttle, Timeout};
use laravel::prelude::*;

use crate::http::handlers::{bridge, mcp_gateway, mcp_server_oauth, staged_uploads};

pub fn routes(route: &mut Router) {
    route
        .post("/mcp", mcp_gateway::handle)
        .middleware(Timeout::after(90.seconds()));
    route.get("/mcp", mcp_gateway::method_not_allowed);

    route.get("/bridge/servers", bridge::servers::index);
    route.put("/bridge/servers/{mcp_server}/tools", bridge::server_tools::update);
    route.post("/bridge/tool-calls", bridge::tool_calls::store);
    route.patch("/bridge/tool-calls/{activity_log}", bridge::tool_calls::update);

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
