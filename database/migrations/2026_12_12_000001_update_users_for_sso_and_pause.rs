use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .alter("users", |table| {
            table.string("password").nullable().change();
            table.boolean("gateway_paused").default(false);
        })
        .await?;

    tx.schema()
        .create("user_identities", |table| {
            table.id();
            table.foreign_id("user_id").constrained().cascade_on_delete();
            table.string("provider");
            table.string("provider_subject");
            table.string("provider_email").nullable();
            table.timestamps();

            table.unique(["provider", "provider_subject"]);
            table.index(["user_id"]);
        })
        .await
}
