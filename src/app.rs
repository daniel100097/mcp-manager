use laravel::foundation::ApplicationBuilder;
use laravel::{Application, inertia, model};

use crate::config::services::{OidcConfig, PlatformConfig};
use crate::http::middleware::HandleInertiaRequests;
use crate::models::User;
use crate::routes;
use crate::social::OidcSso;

laravel::db::migrations!(fn migrations = "database/migrations");

pub fn configure() -> ApplicationBuilder {
    Application::configure()
        .with_migrations(migrations())
        .with_schema(laravel::db::schema!("database/schema"))
        .with_services(|app| {
            let oidc = app.config().section::<OidcConfig>().clone();
            if oidc.is_configured() {
                app.social().extend("oidc", move |_| OidcSso {
                    authorize_url: oidc.authorize_url.clone(),
                    token_url: oidc.token_url.clone(),
                    userinfo_url: oidc.userinfo_url.clone(),
                });
            }
        })
        .with_auth(|auth, _| {
            auth.session::<model::Users<User>>();
        })
        .with_routing(|routing, _| {
            routing
                .web(routes::web::routes)
                .api(routes::api::routes)
                .routes(routes::mcp::routes)
                .channels(routes::channels::routes)
                .health("/up");
        })
        .with_middleware(|middleware, config| {
            let proxies = config.section::<PlatformConfig>().trusted_proxy_list();
            if !proxies.is_empty() {
                middleware.trust_proxies(proxies);
            }

            middleware.web(|web| {
                web.append(inertia::middleware(HandleInertiaRequests));
            });
        })
}

pub fn create() -> Application {
    configure().create()
}
