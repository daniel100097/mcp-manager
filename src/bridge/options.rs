use std::path::Path;

use url::Url;

use super::project::detect_project;

pub const USAGE: &str = "\
Usage: mcp-manager bridge [OPTIONS]

Runs a stdio MCP server that proxies your mcp-manager gateway and runs the
local MCP servers assigned to this machine.

Options:
  --url <URL>        mcp-manager base URL             [env: MCP_MANAGER_URL]
  --token <TOKEN>    Machine token                    [env: MCP_MANAGER_TOKEN]
  --agent <NAME>     Name of the agent, e.g. codex    [env: MCP_MANAGER_AGENT]
  --project <KEY>    Project key; by default the git repository's name, the
                     same for all of its worktrees   [env: MCP_MANAGER_PROJECT]
  -h, --help         Print this help";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Options {
    /// Base URL of the mcp-manager instance, without a trailing slash or `/mcp`.
    pub url: String,
    pub token: String,
    /// Who the remote attributes this bridge's calls to. It refuses clients it cannot name.
    pub agent: String,
    pub project: Option<String>,
    /// Where the project lives on this machine, shown next to the project on the remote.
    pub project_path: Option<String>,
}

impl Options {
    /// Reads flags first and falls back to `MCP_MANAGER_*` environment variables.
    pub fn parse(args: impl IntoIterator<Item = String>, env: impl Fn(&str) -> Option<String>) -> Result<Self, String> {
        let mut url = None;
        let mut token = None;
        let mut agent = None;
        let mut project = None;

        let mut args = args.into_iter();
        while let Some(arg) = args.next() {
            let (flag, inline_value) = match arg.split_once('=') {
                Some((flag, value)) => (flag.to_owned(), Some(value.to_owned())),
                None => (arg, None),
            };
            let target = match flag.as_str() {
                "--url" => &mut url,
                "--token" => &mut token,
                "--agent" => &mut agent,
                "--project" => &mut project,
                other => return Err(format!("Unknown option `{other}`.\n\n{USAGE}")),
            };
            let Some(value) = inline_value.or_else(|| args.next()) else {
                return Err(format!("Option `{flag}` needs a value.\n\n{USAGE}"));
            };
            *target = Some(value);
        }

        let setting = |flag: Option<String>, name: &str| {
            flag.or_else(|| env(name))
                .map(|value| value.trim().to_owned())
                .filter(|value| !value.is_empty())
        };

        let Some(url) = setting(url, "MCP_MANAGER_URL") else {
            return Err(format!(
                "Set --url or MCP_MANAGER_URL to your mcp-manager URL.\n\n{USAGE}"
            ));
        };
        let Some(token) = setting(token, "MCP_MANAGER_TOKEN") else {
            return Err(format!(
                "Set --token or MCP_MANAGER_TOKEN to a machine token.\n\n{USAGE}"
            ));
        };

        let Some(agent) = setting(agent, "MCP_MANAGER_AGENT") else {
            return Err(format!(
                "Set --agent or MCP_MANAGER_AGENT to the name of the connecting agent, e.g. claude-code.\n\n{USAGE}"
            ));
        };

        Ok(Self {
            url: normalize_base_url(&url)?,
            token,
            agent,
            project: setting(project, "MCP_MANAGER_PROJECT"),
            project_path: None,
        })
    }

    /// Fills in the project from the repository containing `directory` unless one was given. Linked
    /// worktrees count as their repository, so they do not show up as projects of their own.
    pub fn in_directory(mut self, directory: &Path) -> Self {
        let repository = detect_project(directory);

        self.project_path = repository
            .as_ref()
            .map(|repository| repository.path.display().to_string())
            .or_else(|| self.project.as_ref().map(|_| directory.display().to_string()));
        self.project = self.project.or(repository.map(|repository| repository.key));
        self
    }
}

/// Accepts the base URL or the `/mcp` endpoint copied from a connect snippet.
fn normalize_base_url(raw: &str) -> Result<String, String> {
    let parsed = Url::parse(raw).map_err(|err| format!("`{raw}` is not a valid URL: {err}"))?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err(format!("`{raw}` must be an http(s) URL."));
    }

    let origin = parsed.origin().ascii_serialization();
    let path = parsed.path().trim_end_matches('/');
    let path = path.strip_suffix("/mcp").unwrap_or(path);

    Ok(format!("{origin}{path}"))
}
