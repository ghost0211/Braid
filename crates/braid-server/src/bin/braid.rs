//! Braid CLI and stdio MCP server. Reserve stdout for command results.
#[tokio::main(worker_threads = 2)]
async fn main() -> anyhow::Result<()> {
    braid_server::mcp::run().await
}
