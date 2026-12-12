use laravel::auth::{Authenticate, RedirectIfAuthenticated};
use laravel::http::middleware::{LimitUploads, Throttle, Timeout};
use laravel::prelude::*;

use crate::http::handlers::{
    activity_logs, agent_management, auth, credentials, custom_tools, dashboard, gateway_pauses, local_mcp_servers,
    machine_connections, machine_token_secrets, machine_tokens, machines, mcp_assignments, mcp_server_links,
    mcp_server_oauth, mcp_server_shares, mcp_server_syncs, mcp_server_tool_prefixes, mcp_servers, mcp_tools, projects,
    settings, tool_execution_uploads, tool_executions,
};

pub fn routes(route: &mut Router) {
    // Public OAuth callback handles both guest SSO sign-in and signed-in SSO linking.
    route.get("/auth/{provider}/callback", auth::social::callback);

    route.middleware(RedirectIfAuthenticated).group(|route| {
        route.get("/login", auth::login::show);
        route.post("/login", auth::login::store);

        route.get("/auth/{provider}/redirect", auth::social::redirect);
    });

    route.middleware(Authenticate).group(|route| {
        route.post("/logout", auth::login::destroy);

        route.get("/", dashboard::show);

        route.post("/gateway/pause", gateway_pauses::store);
        route.delete("/gateway/pause", gateway_pauses::destroy);

        route.post("/settings/agent-management", agent_management::store);
        route.delete("/settings/agent-management", agent_management::destroy);

        route.get("/machines", machines::index);
        route.post("/machines", machines::store);
        route.get("/machines/{machine}", machines::show);
        route.patch("/machines/{machine}", machines::update);
        route.delete("/machines/{machine}", machines::destroy);
        route.get("/machines/{machine}/connect", machine_connections::show);

        route.get("/tokens", machine_tokens::index);
        route.post("/machines/{machine}/tokens", machine_tokens::store);
        route.delete("/machine-tokens/{machine_token}", machine_tokens::destroy);
        route
            .get("/machine-token-secrets", machine_token_secrets::index)
            .middleware(Throttle::per_minute(60).bucket("machine-token-secrets"));

        route.get("/projects", projects::index);
        route.post("/projects", projects::store);
        route.get("/projects/{project}", projects::show);
        route.patch("/projects/{project}", projects::update);
        route.delete("/projects/{project}", projects::destroy);

        route.get("/credentials", credentials::index);
        route.post("/credentials", credentials::store);
        route.patch("/credentials/{credential}", credentials::update);
        route.delete("/credentials/{credential}", credentials::destroy);

        route.get("/mcp-servers", mcp_servers::index);
        route.get("/mcp-servers/create", mcp_servers::create);
        route.post("/mcp-servers", mcp_servers::store);
        route.get("/mcp-servers/oauth/callback", mcp_server_oauth::callback);
        route.get("/mcp-servers/{mcp_server}", mcp_servers::show);
        route.patch("/mcp-servers/{mcp_server}", mcp_servers::update);
        route.delete("/mcp-servers/{mcp_server}", mcp_servers::destroy);
        route
            .post("/mcp-servers/{mcp_server}/sync", mcp_server_syncs::store)
            .middleware(Timeout::after(90.seconds()));
        route.post("/mcp-servers/{mcp_server}/oauth/redirect", mcp_server_oauth::redirect);

        route.put(
            "/mcp-servers/{mcp_server}/tool-prefix",
            mcp_server_tool_prefixes::update,
        );
        route.post("/mcp-servers/{mcp_server}/share", mcp_server_shares::store);
        route.delete("/mcp-servers/{mcp_server}/share", mcp_server_shares::destroy);
        route.post("/mcp-servers/{mcp_server}/links", mcp_server_links::store);

        route.post("/local-mcp-servers", local_mcp_servers::store);
        route.patch("/local-mcp-servers/{mcp_server}", local_mcp_servers::update);

        route.patch("/mcp-tools/{mcp_tool}", mcp_tools::update);

        route.post("/assignments", mcp_assignments::store);
        route.patch("/assignments/{mcp_assignment}", mcp_assignments::update);
        route.delete("/assignments/{mcp_assignment}", mcp_assignments::destroy);

        route.get("/custom-tools", custom_tools::index);
        route.get("/custom-tools/create", custom_tools::create);
        route.post("/custom-tools", custom_tools::store);
        route.get("/custom-tools/{custom_tool}", custom_tools::edit);
        route.patch("/custom-tools/{custom_tool}", custom_tools::update);
        route.delete("/custom-tools/{custom_tool}", custom_tools::destroy);

        route.get("/activity", activity_logs::index);
        route.get("/activity/{activity_log}", activity_logs::show);

        route
            .post("/tool-executions", tool_executions::store)
            .middleware(Throttle::per_minute(60).bucket("tool-executions"))
            .middleware(Timeout::after(90.seconds()));
        route
            .post("/tool-executions/uploads", tool_execution_uploads::store)
            .middleware(Throttle::per_minute(30).bucket("staged-uploads"))
            .middleware(LimitUploads::megabytes(51))
            .middleware(Timeout::after(5.minutes()));

        route.get("/settings/profile", settings::profile::show);
        route.patch("/settings/profile", settings::profile::update);
        route
            .put("/settings/password", settings::profile::update_password)
            .middleware(Throttle::per_minute(5).bucket("password-update"));
        route.get(
            "/settings/identities/{provider}/redirect",
            settings::identities::redirect,
        );
        route.delete("/settings/identities/{user_identity}", settings::identities::destroy);
    });

    route.fallback(async || laravel::abort(404));
}
