use laravel::queue::{Queueable, job};

use crate::actions::mcp_servers::sync_tools;

#[derive(Queueable)]
pub struct SyncMcpToolsJob {
    pub mcp_server_id: u64,
}

#[job]
impl SyncMcpToolsJob {
    pub async fn handle(self) -> laravel::Result<()> {
        let _ = sync_tools(self.mcp_server_id).await?;
        Ok(())
    }
}
