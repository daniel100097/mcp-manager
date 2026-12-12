use laravel::db::{self, Transaction};

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("mcp_assignments", |table| {
            table.id();
            table.foreign_id("user_id").constrained().cascade_on_delete();
            table.foreign_id("mcp_server_id").nullable();
            table.foreign_id("custom_tool_id").nullable();
            table.foreign_id("machine_id").nullable();
            table.foreign_id("project_id").nullable();
            table.boolean("is_enabled").default(true);
            table.string("agent_filter_mode").length(16).default("all");
            table.json("agent_filter_list");
            table.timestamps();

            table.check(
                "mcp_assignments_target_xor",
                db::raw!("(mcp_server_id IS NULL) != (custom_tool_id IS NULL)"),
            );
            table.check(
                "mcp_assignments_scope_xor",
                db::raw!("(machine_id IS NULL) != (project_id IS NULL)"),
            );

            table
                .foreign(["mcp_server_id", "user_id"])
                .references("mcp_servers", ["id", "user_id"])
                .cascade_on_delete();
            table
                .foreign(["custom_tool_id", "user_id"])
                .references("custom_tools", ["id", "user_id"])
                .cascade_on_delete();
            table
                .foreign(["machine_id", "user_id"])
                .references("machines", ["id", "user_id"])
                .cascade_on_delete();
            table
                .foreign(["project_id", "user_id"])
                .references("projects", ["id", "user_id"])
                .cascade_on_delete();

            table.unique(["machine_id", "mcp_server_id"]);
            table.unique(["machine_id", "custom_tool_id"]);
            table.unique(["project_id", "mcp_server_id"]);
            table.unique(["project_id", "custom_tool_id"]);
            table.index(["user_id"]);
        })
        .await?;

    tx.schema()
        .create("tool_overrides", |table| {
            table.id();
            table.foreign_id("user_id").constrained().cascade_on_delete();
            table.foreign_id("machine_id").nullable();
            table.foreign_id("project_id").nullable();
            table.foreign_id("mcp_tool_id");
            table.boolean("is_enabled");
            table.timestamps();

            table.check(
                "tool_overrides_scope_xor",
                db::raw!("(machine_id IS NULL) != (project_id IS NULL)"),
            );

            table
                .foreign(["machine_id", "user_id"])
                .references("machines", ["id", "user_id"])
                .cascade_on_delete();
            table
                .foreign(["project_id", "user_id"])
                .references("projects", ["id", "user_id"])
                .cascade_on_delete();
            table
                .foreign(["mcp_tool_id", "user_id"])
                .references("mcp_tools", ["id", "user_id"])
                .cascade_on_delete();

            table.unique(["machine_id", "mcp_tool_id"]);
            table.unique(["project_id", "mcp_tool_id"]);
            table.index(["user_id"]);
        })
        .await?;

    // Intentionally has NO foreign key constraints so deleting machines/projects/servers
    // never locks or erases historical audit records.
    tx.schema()
        .create("activity_logs", |table| {
            table.id();
            table.big_integer("user_id");
            table.string("source").length(24);
            table.big_integer("machine_id").nullable();
            table.string("machine_name").length(120).nullable();
            table.big_integer("machine_token_id").nullable();
            table.big_integer("project_id").nullable();
            table.string("project_key").length(128).nullable();
            table.string("agent_slug").length(64).nullable();
            table.string("agent_raw").length(255).nullable();
            table.string("mcp_method").length(64);
            table.string("target_kind").length(16).nullable();
            table.big_integer("mcp_server_id").nullable();
            table.string("server_slug").length(32).nullable();
            table.big_integer("custom_tool_id").nullable();
            table.string("tool_name").length(255).nullable();
            table.string("status").length(24);
            table.json("request_summary").nullable();
            table.json("response_summary").nullable();
            table.text("console_output").nullable();
            table.integer("duration_ms").default(0);
            table.string("client_ip").length(64).nullable();
            table.timestamp("created_at");

            table.index(["user_id", "created_at", "id"]);
            table.index(["user_id", "status"]);
        })
        .await
}
