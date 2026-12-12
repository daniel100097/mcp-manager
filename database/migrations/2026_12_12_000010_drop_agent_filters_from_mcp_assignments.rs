use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .alter("mcp_assignments", |table| {
            table.drop_column("agent_filter_mode");
            table.drop_column("agent_filter_list");
        })
        .await
}
