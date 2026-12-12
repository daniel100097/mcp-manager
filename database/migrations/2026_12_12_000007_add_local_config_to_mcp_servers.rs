use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .alter("mcp_servers", |table| {
            table.json("local_config").nullable();
        })
        .await
}
