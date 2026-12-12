//! Works out which project a bridge serves from the git repository it was started in, so that a
//! repository is one project no matter which of its worktrees an agent works in.

use std::path::{Path, PathBuf};

use crate::models::normalize_project_key;

/// The project a directory belongs to: its repository's name and main working tree.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DetectedProject {
    pub key: String,
    pub path: PathBuf,
}

/// Finds the repository containing `directory`. A linked worktree resolves to the repository it was
/// added from, not to its own directory.
pub fn detect_project(directory: &Path) -> Option<DetectedProject> {
    let path = repository_root(directory)?;
    let key = project_key(path.file_name()?.to_str()?)?;

    Some(DetectedProject { key, path })
}

fn repository_root(directory: &Path) -> Option<PathBuf> {
    for candidate in directory.ancestors() {
        let dot_git = candidate.join(".git");
        if dot_git.is_dir() {
            return Some(candidate.to_path_buf());
        }
        if dot_git.is_file() {
            return Some(main_working_tree(candidate, &dot_git).unwrap_or_else(|| candidate.to_path_buf()));
        }
    }

    None
}

/// Follows a linked worktree's `.git` file back to the repository that owns it.
fn main_working_tree(worktree: &Path, dot_git_file: &Path) -> Option<PathBuf> {
    let contents = std::fs::read_to_string(dot_git_file).ok()?;
    let git_dir = contents.lines().find_map(|line| line.strip_prefix("gitdir:"))?.trim();
    let git_dir = worktree.join(git_dir);

    // Only a linked worktree has a `commondir`. A submodule's `.git` file has none, and a submodule is
    // a repository of its own...
    let common_dir = std::fs::read_to_string(git_dir.join("commondir")).ok()?;
    let common_dir = git_dir.join(common_dir.trim());
    let common_dir = common_dir.canonicalize().unwrap_or(common_dir);

    if common_dir.file_name()? == ".git" {
        common_dir.parent().map(Path::to_path_buf)
    } else {
        // A bare repository is its own root, such as `/srv/git/app.git`.
        Some(common_dir)
    }
}

/// Turns a directory name into a project key the gateway accepts (`^[a-z0-9._-]{1,128}$`).
fn project_key(directory_name: &str) -> Option<String> {
    let name = directory_name.strip_suffix(".git").unwrap_or(directory_name);
    let key: String = name
        .to_ascii_lowercase()
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
                ch
            } else {
                '-'
            }
        })
        .take(128)
        .collect();

    normalize_project_key(key.trim_matches('-'))
}
