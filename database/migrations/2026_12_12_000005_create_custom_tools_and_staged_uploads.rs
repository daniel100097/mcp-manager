use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("custom_tools", |table| {
            table.id();
            table.foreign_id("user_id").constrained().cascade_on_delete();
            table.string("name").length(120);
            table.string("slug").length(32);
            table.string("exposed_name").length(40);
            table.text("description");
            table.json("input_schema");
            table.text("code");
            table.json("allowed_hosts");
            table.integer("timeout_ms").default(15000);
            table.integer("memory_limit_mb").default(16);
            table.boolean("is_enabled").default(true);
            table.timestamps();

            table.unique(["id", "user_id"]);
            table.unique(["user_id", "slug"]);
            table.unique(["user_id", "exposed_name"]);
        })
        .await?;

    tx.schema()
        .create("custom_tool_credentials", |table| {
            table.id();
            table.foreign_id("user_id").constrained().cascade_on_delete();
            table.foreign_id("custom_tool_id");
            table.foreign_id("credential_id");
            table.string("alias").length(64);
            table.timestamps();

            table.unique(["custom_tool_id", "alias"]);
            table
                .foreign(["custom_tool_id", "user_id"])
                .references("custom_tools", ["id", "user_id"])
                .cascade_on_delete();
            table
                .foreign(["credential_id", "user_id"])
                .references("credentials", ["id", "user_id"])
                .cascade_on_delete();
            table.index(["user_id"]);
        })
        .await?;

    tx.schema()
        .create("staged_uploads", |table| {
            table.id();
            table.string("public_id").length(40).unique();
            table.string("ticket_hash").length(64).nullable().unique();
            table.foreign_id("user_id").constrained().cascade_on_delete();
            table.foreign_id("machine_id").nullable();
            table.string("filename").length(255);
            table.string("mime_type").length(120);
            table.big_integer("reserved_size_bytes");
            table.big_integer("actual_size_bytes").nullable();
            table.string("storage_path").length(512).nullable();
            table.string("sha256").length(64).nullable();
            table.string("status").length(24);
            table.timestamp("upload_expires_at");
            table.timestamp("expires_at");
            table.timestamps();

            table
                .foreign(["machine_id", "user_id"])
                .references("machines", ["id", "user_id"])
                .cascade_on_delete();
            table.index(["user_id", "status"]);
            table.index(["expires_at"]);
        })
        .await
}
