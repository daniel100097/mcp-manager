use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .alter("machine_tokens", |table| {
            table.text("secret").nullable();
        })
        .await
}
