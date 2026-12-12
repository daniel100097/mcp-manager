//! `mcp-manager bridge`: a stdio MCP server for agents on a developer machine. It proxies the
//! remote gateway and runs the machine's local-only MCP servers under the remote's policy and audit log.

mod local;
mod options;
mod project;
mod remote;
mod server;

use std::process::ExitCode;
use std::sync::Arc;

use rmcp::ServiceExt;

pub use local::{LocalServerLaunch, LocalServers};
pub use options::Options;
pub use project::{DetectedProject, detect_project};
pub use remote::{Authorization, Outcome, Remote, RemoteError};
pub use server::Bridge;

pub fn run(args: Vec<String>) -> ExitCode {
    if args.iter().any(|arg| arg == "-h" || arg == "--help") {
        println!("{}", options::USAGE);
        return ExitCode::SUCCESS;
    }

    let options = match Options::parse(args, |name| std::env::var(name).ok()) {
        Ok(options) => options,
        Err(message) => {
            eprintln!("{message}");
            return ExitCode::from(2);
        }
    };

    // Reqwest is built without a TLS provider and panics on its first client unless one is installed.
    // rustls deprecates ring for lacking post-quantum suites, but it is the provider the web app runs on too...
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();

    let runtime = match tokio::runtime::Builder::new_multi_thread().enable_all().build() {
        Ok(runtime) => runtime,
        Err(err) => {
            eprintln!("mcp-manager bridge: failed to start the async runtime: {err}");
            return ExitCode::FAILURE;
        }
    };

    match runtime.block_on(serve(options)) {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("mcp-manager bridge: {message}");
            ExitCode::FAILURE
        }
    }
}

async fn serve(options: Options) -> Result<(), String> {
    let options = match std::env::current_dir() {
        Ok(directory) => options.in_directory(&directory),
        Err(_) => options,
    };
    if let Some(project) = &options.project {
        eprintln!("mcp-manager bridge: project `{project}`");
    }

    let remote = Remote::connect(&options).await.map_err(|err| err.to_string())?;
    let bridge = Bridge::new(Arc::new(remote));

    // Start local servers right away so the agent's first `tools/list` finds them running...
    tokio::spawn({
        let bridge = bridge.clone();
        async move { bridge.sync_local_servers().await }
    });

    let service = bridge
        .serve(rmcp::transport::stdio())
        .await
        .map_err(|err| format!("could not start the stdio MCP server: {err}"))?;

    service
        .waiting()
        .await
        .map_err(|err| format!("stdio MCP server stopped unexpectedly: {err}"))?;

    Ok(())
}
