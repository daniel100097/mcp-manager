use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("machines", |table| {
            table.id();
            table.foreign_id("user_id").constrained().cascade_on_delete();
            table.string("name").length(120);
            table.string("slug").length(120);
            table.text("description").nullable();
            table.boolean("allow_project_auto_discovery").default(true);
            table.boolean("is_enabled").default(true);
            table.timestamp("last_seen_at").nullable();
            table.timestamps();

            table.unique(["id", "user_id"]);
            table.unique(["user_id", "slug"]);
            table.index(["user_id"]);
        })
        .await?;

    tx.schema()
        .create("projects", |table| {
            table.id();
            table.foreign_id("user_id").constrained().cascade_on_delete();
            table.string("project_key").length(128);
            table.string("name").length(160);
            table.string("path_hint").length(512).nullable();
            table.boolean("auto_discovered").default(false);
            table.timestamp("first_seen_at").nullable();
            table.timestamp("last_seen_at").nullable();
            table.timestamps();

            table.unique(["id", "user_id"]);
            table.unique(["user_id", "project_key"]);
            table.index(["user_id"]);
        })
        .await?;

    tx.schema()
        .create("machine_tokens", |table| {
            table.id();
            table.foreign_id("user_id").constrained().cascade_on_delete();
            table.foreign_id("machine_id");
            table.string("name").length(120);
            table.string("token_prefix").length(20);
            table.string("token_hash").length(64).unique();
            table.string("bound_agent_slug").length(64).nullable();
            table.foreign_id("bound_project_id").nullable();
            table.timestamp("last_used_at").nullable();
            table.string("last_used_ip").length(64).nullable();
            table.timestamp("expires_at").nullable();
            table.timestamp("revoked_at").nullable();
            table.timestamps();

            table
                .foreign(["machine_id", "user_id"])
                .references("machines", ["id", "user_id"])
                .cascade_on_delete();
            table
                .foreign(["bound_project_id", "user_id"])
                .references("projects", ["id", "user_id"]);
            table.index(["user_id"]);
            table.index(["machine_id"]);
        })
        .await
}
