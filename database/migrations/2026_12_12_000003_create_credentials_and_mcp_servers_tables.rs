use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("credentials", |table| {
            table.id();
            table.foreign_id("user_id").constrained().cascade_on_delete();
            table.string("name").length(120);
            table.string("slug").length(120);
            table.string("kind").length(32);
            table.json("allowed_hosts");
            table.text("secret_payload");
            table.string("oauth_status").length(32).nullable();
            table.timestamp("oauth_expires_at").nullable();
            table.timestamp("last_refreshed_at").nullable();
            table.timestamps();

            table.unique(["id", "user_id"]);
            table.unique(["user_id", "slug"]);
        })
        .await?;

    tx.schema()
        .create("mcp_servers", |table| {
            table.id();
            table.foreign_id("user_id").constrained().cascade_on_delete();
            table.string("name").length(120);
            table.string("slug").length(24);
            table.string("endpoint_url").length(1024);
            table.string("transport_mode").length(32).default("streamable_http");
            table.string("detected_protocol_version").length(32).nullable();
            table.string("auth_mode").length(32).default("none");
            table.foreign_id("credential_id").nullable();
            table.json("auth_injection_config");
            table.json("oauth_config").nullable();
            table.text("oauth_client_secret").nullable();
            table.boolean("is_enabled").default(true);
            table.string("default_new_tools_mode").length(24).default("enable_all");
            table.string("sync_status").length(32).default("pending");
            table.timestamp("last_synced_at").nullable();
            table.text("last_sync_error").nullable();
            table.integer("timeout_ms").default(30000);
            table.timestamps();

            table.unique(["id", "user_id"]);
            table.unique(["user_id", "slug"]);
            table
                .foreign(["credential_id", "user_id"])
                .references("credentials", ["id", "user_id"]);
        })
        .await?;

    tx.schema()
        .create("mcp_tools", |table| {
            table.id();
            table.foreign_id("user_id").constrained().cascade_on_delete();
            table.foreign_id("mcp_server_id");
            table.string("upstream_name").length(255);
            table.string("exposed_name").length(40);
            table.json("raw_definition");
            table.boolean("is_enabled").default(true);
            table.boolean("is_removed_upstream").default(false);
            table.timestamp("last_seen_at");
            table.timestamps();

            table.unique(["id", "user_id"]);
            table.unique(["mcp_server_id", "upstream_name"]);
            table.unique(["user_id", "exposed_name"]);
            table
                .foreign(["mcp_server_id", "user_id"])
                .references("mcp_servers", ["id", "user_id"])
                .cascade_on_delete();
            table.index(["mcp_server_id"]);
        })
        .await
}
