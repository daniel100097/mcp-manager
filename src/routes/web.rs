use laravel::auth::{Authenticate, RedirectIfAuthenticated, RequireVerifiedEmail};
use laravel::http::middleware::Throttle;
use laravel::prelude::*;

use crate::http::handlers::{
    auth, dashboard, gateway_pauses, machine_connections, machine_tokens, machines, projects, settings,
};

pub fn routes(route: &mut Router) {
    // Public OAuth callback handles both guest login/registration and signed-in SSO linking.
    route.get("/auth/{provider}/callback", auth::social::callback);

    route.middleware(RedirectIfAuthenticated).group(|route| {
        route.get("/login", auth::login::show);
        route.post("/login", auth::login::store);

        route.get("/register", auth::register::show);
        route
            .post("/register", auth::register::store)
            .middleware(Throttle::per_minute(10).bucket("register"));

        route.get("/forgot-password", auth::passwords::show_forgot_password);
        route
            .post("/forgot-password", auth::passwords::send_reset_link)
            .middleware(Throttle::per_minute(5).bucket("password-reset"));
        route.get("/reset-password/{token}", auth::passwords::show_reset_password);
        route
            .post("/reset-password", auth::passwords::reset_password)
            .middleware(Throttle::per_minute(5).bucket("password-reset-submit"));

        route.get("/auth/{provider}/redirect", auth::social::redirect);
    });

    route.middleware(Authenticate).group(|route| {
        route.post("/logout", auth::login::destroy);

        route.get("/verify-email", auth::verification::notice);
        route
            .post("/verify-email", auth::verification::resend)
            .middleware(Throttle::per_minute(6).bucket("verification-resend"));
        route
            .get("/verify-email/{id}/{hash}", auth::verification::verify)
            .middleware(Throttle::per_minute(6).bucket("verification-verify"));

        route.middleware(RequireVerifiedEmail).group(|route| {
            route.get("/", dashboard::show);

            route.post("/gateway/pause", gateway_pauses::store);
            route.delete("/gateway/pause", gateway_pauses::destroy);

            route.get("/machines", machines::index);
            route.post("/machines", machines::store);
            route.get("/machines/{machine}", machines::show);
            route.patch("/machines/{machine}", machines::update);
            route.delete("/machines/{machine}", machines::destroy);
            route.get("/machines/{machine}/connect", machine_connections::show);

            route.get("/tokens", machine_tokens::index);
            route.post("/machines/{machine}/tokens", machine_tokens::store);
            route.delete("/machine-tokens/{machine_token}", machine_tokens::destroy);

            route.get("/projects", projects::index);
            route.post("/projects", projects::store);
            route.get("/projects/{project}", projects::show);
            route.patch("/projects/{project}", projects::update);
            route.delete("/projects/{project}", projects::destroy);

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
    });

    route.fallback(async || laravel::abort(404));
}
