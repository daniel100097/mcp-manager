use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .alter("mcp_servers", |table| {
            table.boolean("is_shared").default(false);
            table
                .foreign_id("linked_server_id")
                .nullable()
                .references("mcp_servers")
                .cascade_on_delete();

            table.unique(["user_id", "linked_server_id"]);
        })
        .await
}
