use laravel::foundation::ApplicationBuilder;
use laravel::prelude::*;
use laravel::{Application, inertia, model};

use crate::config::services::{OidcConfig, PlatformConfig};
use crate::http::middleware::HandleInertiaRequests;
use crate::models::User;
use crate::routes;
use crate::services::{audit, staged_uploads};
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
        .with_ticks(|ticks, _| {
            ticks
                .every(30.seconds(), audit::flush_last_seen_tick)
                .name("flush-last-seen")
                .when(|host| host.is_server())
                .run_on_shutdown();

            ticks
                .every(1.hours(), audit::prune_activity_logs_tick)
                .name("prune-activity-logs")
                .immediately()
                .when(|host| host.is_server());

            ticks
                .every(5.minutes(), staged_uploads::cleanup_staged_uploads_tick)
                .name("cleanup-staged-uploads")
                .immediately()
                .when(|host| host.is_server());
        })
}

pub fn create() -> Application {
    configure().create()
}
