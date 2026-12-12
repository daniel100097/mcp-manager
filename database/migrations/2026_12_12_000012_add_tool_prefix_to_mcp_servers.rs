use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .alter("mcp_servers", |table| {
            table.string("tool_prefix").length(24).default("");
        })
        .await
}
