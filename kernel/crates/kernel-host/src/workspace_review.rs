//! Read-only local Git review on the authenticated workspace WebSocket.
//! libgit2 operates in-process: no shell, Git hooks, external diff drivers, or network.
use std::path::{Path, PathBuf};

use duya_protocol::{JsonValue, KernelError, KernelErrorCode};
use git2::{BranchType, Delta, Diff, DiffOptions, ErrorCode, FileMode, Patch, Repository};
use kernel_environment::{compile_effective_policy, is_path_denied};
use serde::Deserialize;
use serde_json::json;

use crate::KernelHost;

const MAX_FILES: usize = 250;
const MAX_BLOB_BYTES: i64 = 512 * 1024;
const MAX_PATCH_BYTES: usize = 256 * 1024;

#[derive(Deserialize)]
struct Request {
    actor_id: String,
    base: Option<String>,
    path: Option<String>,
    #[serde(default)]
    ignore_whitespace: bool,
}

fn invalid(message: &'static str) -> KernelError {
    KernelError::new(KernelErrorCode::InvalidArgument, message)
}

fn git_error(_: git2::Error) -> KernelError {
    invalid("Could not read Git review for this workspace")
}

pub(crate) async fn review(
    host: &KernelHost,
    single: bool,
    payload: JsonValue,
) -> Result<JsonValue, KernelError> {
    let req: Request =
        serde_json::from_value(payload).map_err(|_| invalid("Invalid review request"))?;
    if req
        .base
        .as_ref()
        .is_some_and(|base| base.len() > 512 || base.contains('\0'))
        || (single && !req.path.as_deref().is_some_and(relative))
    {
        return Err(invalid("Expected a literal branch or workspace path"));
    }
    let actor = host.storage.get_actor(&req.actor_id)?.ok_or_else(|| {
        KernelError::new(
            KernelErrorCode::ActorNotFound,
            "Workspace actor does not exist",
        )
    })?;
    let binding = actor
        .environment
        .as_ref()
        .ok_or_else(|| invalid("Session has no reviewable local workspace"))?;
    if binding.environment.kind() != "local" {
        return Err(invalid("Git review is only available for local workspaces"));
    }
    let policy = compile_effective_policy(binding, None, &host.compile_opts)?;
    let root = policy
        .workspace_roots
        .first()
        .ok_or_else(|| invalid("Session has no workspace root"))?;
    let root = PathBuf::from(&root.path);
    let denied = policy.policy.read.deny().to_vec();
    tokio::task::spawn_blocking(move || read_review(&root, &denied, req, single))
        .await
        .map_err(|_| invalid("Git review could not finish"))?
}

fn relative(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 4096
        && !path.contains(['\\', '\0'])
        && !path
            .split('/')
            .any(|part| matches!(part, "" | "." | "..") || part.eq_ignore_ascii_case(".git"))
        && !matches!(path.as_bytes().get(1), Some(b':'))
}

fn visible(root: &Path, relative_path: &str, denied: &[String]) -> bool {
    if !relative(relative_path) {
        return false;
    }
    let mut candidate = root.to_path_buf();
    for component in relative_path.split('/') {
        candidate.push(component);
        if is_path_denied(&candidate.to_string_lossy(), denied) {
            return false;
        }
        if std::fs::symlink_metadata(&candidate).is_ok_and(|meta| meta.is_symlink()) {
            return false;
        }
    }
    true
}

fn plain_modes(delta: &git2::DiffDelta<'_>) -> bool {
    let supported = |mode| {
        matches!(
            mode,
            FileMode::Unreadable | FileMode::Blob | FileMode::BlobExecutable
        )
    };
    supported(delta.old_file().mode()) && supported(delta.new_file().mode())
}

fn options(ignore_whitespace: bool) -> DiffOptions {
    let mut options = DiffOptions::new();
    options
        .include_untracked(true)
        .recurse_untracked_dirs(true)
        .show_untracked_content(true)
        .ignore_submodules(true)
        .update_index(false)
        .max_size(MAX_BLOB_BYTES)
        .ignore_whitespace(ignore_whitespace)
        .context_lines(3);
    options
}

fn read_review(
    root: &Path,
    denied: &[String],
    req: Request,
    single: bool,
) -> Result<JsonValue, KernelError> {
    let root =
        std::fs::canonicalize(root).map_err(|_| invalid("Workspace directory is unavailable"))?;
    let metadata = root.join(".git");
    match std::fs::symlink_metadata(&metadata) {
        Ok(info) if info.is_dir() => {}
        Ok(_) => return Err(invalid("Linked Git worktrees are not yet supported")),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            if single {
                return Err(invalid("Workspace root is not a Git repository"));
            }
            return Ok(json!({ "isGitRepo": false, "files": [], "branches": [] }));
        }
        Err(_) => return Err(invalid("Could not read workspace Git metadata")),
    }
    // Do not follow externally linked object databases.
    if [
        metadata.join("commondir"),
        metadata.join("objects/info/alternates"),
    ]
    .iter()
    .any(|path| std::fs::symlink_metadata(path).is_ok())
        || !std::fs::symlink_metadata(metadata.join("objects")).is_ok_and(|info| info.is_dir())
    {
        return Err(invalid("Linked Git object stores are not yet supported"));
    }
    let repo = Repository::open_ext(
        &root,
        git2::RepositoryOpenFlags::NO_SEARCH,
        std::iter::empty::<&Path>(),
    )
    .map_err(git_error)?;
    if repo
        .workdir()
        .and_then(|path| std::fs::canonicalize(path).ok())
        .as_deref()
        != Some(root.as_path())
    {
        return Err(invalid("Git repository is outside the workspace root"));
    }
    let head = match repo.head() {
        Ok(head) => Some(head),
        Err(error)
            if error.code() == ErrorCode::UnbornBranch || error.code() == ErrorCode::NotFound =>
        {
            None
        }
        Err(error) => return Err(git_error(error)),
    };
    let branch = head
        .as_ref()
        .and_then(|reference| reference.shorthand())
        .map(str::to_owned);
    let head_commit = head
        .as_ref()
        .map(|head| head.peel_to_commit())
        .transpose()
        .map_err(git_error)?;
    let baseline = if let Some(base) = req.base.as_deref() {
        let Some(head) = head_commit.as_ref() else {
            return Err(invalid("No current commit to compare"));
        };
        let branch = repo
            .find_branch(base, BranchType::Local)
            .map_err(|_| invalid("Comparison branch not found"))?;
        let commit = branch.get().peel_to_commit().map_err(git_error)?;
        let merge_base = repo
            .merge_base(commit.id(), head.id())
            .map_err(|_| invalid("No common commit with the comparison branch"))?;
        Some(repo.find_commit(merge_base).map_err(git_error)?)
    } else {
        head_commit
    };
    let tree = baseline
        .as_ref()
        .map(|commit| commit.tree())
        .transpose()
        .map_err(git_error)?;

    let mut opts = options(req.ignore_whitespace);
    if single {
        let path = req.path.as_deref().expect("validated");
        if !visible(&root, path, denied) {
            return Err(invalid("File is outside the review scope"));
        }
        opts.disable_pathspec_match(true).pathspec(path);
    }
    let diff = repo
        .diff_tree_to_workdir_with_index(tree.as_ref(), Some(&mut opts))
        .map_err(git_error)?;
    if single {
        let target = req.path.as_deref().expect("validated");
        let Some((idx, delta)) = diff
            .deltas()
            .enumerate()
            .find(|(_, delta)| path_of(delta) == Some(target))
        else {
            return Ok(json!({ "patch": "" }));
        };
        if !plain_modes(&delta) || !files_visible(&root, &denied, &diff, idx) {
            return Err(invalid("File is outside the review scope"));
        }
        return render_patch(&diff, idx);
    }

    let mut branches: Vec<String> = repo
        .branches(Some(BranchType::Local))
        .map_err(git_error)?
        .filter_map(Result::ok)
        .filter_map(|(branch, _)| branch.name().ok().flatten().map(str::to_owned))
        .take(1024)
        .collect();
    branches.sort();
    let mut files = Vec::new();
    let mut truncated = false;
    for (idx, delta) in diff.deltas().enumerate() {
        if !plain_modes(&delta) || !files_visible(&root, &denied, &diff, idx) {
            continue;
        }
        let Some(path) = path_of(&delta) else {
            continue;
        };
        let status = match delta.status() {
            Delta::Added | Delta::Untracked => "added",
            Delta::Deleted => "deleted",
            Delta::Conflicted => "conflicted",
            Delta::Typechange => "typechange",
            _ => "modified",
        };
        let stats = Patch::from_diff(&diff, idx)
            .ok()
            .flatten()
            .and_then(|patch| patch.line_stats().ok());
        if req.ignore_whitespace
            && delta.status() == Delta::Modified
            && delta.old_file().mode() == delta.new_file().mode()
            && stats.is_some_and(|(_, added, removed)| added == 0 && removed == 0)
        {
            continue;
        }
        if files.len() >= MAX_FILES {
            truncated = true;
            break;
        }
        files.push(json!({ "path": path, "status": status,
            "additions": stats.map(|(_, added, _)| added),
            "removals": stats.map(|(_, _, deleted)| deleted),
        }));
    }
    Ok(
        json!({ "isGitRepo": true, "branch": branch, "branches": branches, "files": files, "truncated": truncated }),
    )
}

fn path_of<'a>(delta: &git2::DiffDelta<'a>) -> Option<&'a str> {
    if delta.status() == Delta::Deleted {
        delta.old_file().path()?.to_str()
    } else {
        delta.new_file().path()?.to_str()
    }
}

fn files_visible(root: &Path, denied: &[String], diff: &Diff<'_>, idx: usize) -> bool {
    diff.get_delta(idx).is_some_and(|delta| {
        [delta.old_file(), delta.new_file()].iter().all(|file| {
            file.path().is_some_and(|path| {
                path.to_str()
                    .is_some_and(|path| visible(root, path, denied))
            })
        })
    })
}

fn render_patch(diff: &Diff<'_>, idx: usize) -> Result<JsonValue, KernelError> {
    let Some(mut patch) = Patch::from_diff(diff, idx).map_err(git_error)? else {
        return Ok(json!({ "patch": "", "binary": true }));
    };
    let bytes = patch.to_buf().map_err(git_error)?;
    if bytes.len() > MAX_PATCH_BYTES {
        let head = &bytes[..MAX_PATCH_BYTES];
        let end = head.iter().rposition(|&b| b == b'\n').unwrap_or(0);
        return Ok(json!({ "patch": String::from_utf8_lossy(&head[..end]), "truncated": true }));
    }
    Ok(json!({ "patch": String::from_utf8_lossy(&bytes) }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_and_diffs_scope_without_mutating_git() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let repo = Repository::init(root).unwrap();
        std::fs::write(root.join("code.txt"), "before\n").unwrap();
        std::fs::write(root.join(".env"), "private fixture\n").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("code.txt")).unwrap();
        index.add_path(Path::new(".env")).unwrap();
        index.write().unwrap();
        let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
        let signature = git2::Signature::now("fixture", "fixture@example.test").unwrap();
        let base_id = repo
            .commit(Some("HEAD"), &signature, &signature, "base", &tree, &[])
            .unwrap();
        repo.branch("review-base", &repo.find_commit(base_id).unwrap(), false)
            .unwrap();
        std::fs::write(root.join("code.txt"), "after\n").unwrap();
        std::fs::write(root.join(".env"), "changed private fixture\n").unwrap();
        std::fs::write(root.join("new.txt"), "untracked\n").unwrap();
        let index_before = std::fs::read(root.join(".git/index")).unwrap();
        let denied = vec!["**/.env".to_owned()];
        let request = |path: Option<&str>| Request {
            actor_id: "fixture".into(),
            base: Some("review-base".into()),
            path: path.map(str::to_owned),
            ignore_whitespace: false,
        };
        let list = read_review(root, &denied, request(None), false).unwrap();
        let files = list["files"].as_array().unwrap();
        assert_eq!(files.len(), 2, "{list}");
        assert_eq!(files[0]["additions"], 1);
        assert_eq!(files[0]["removals"], 1);
        assert_eq!(files[1]["path"], "new.txt");
        assert_eq!(files[1]["additions"], 1);
        let diff = read_review(root, &denied, request(Some("code.txt")), true).unwrap();
        assert!(diff["patch"].as_str().unwrap().contains("-before\n+after"));
        assert!(read_review(root, &denied, request(Some(".env")), true).is_err());
        assert!(read_review(root, &denied, request(Some("../outside")), true).is_err());
        assert_eq!(
            std::fs::read(root.join(".git/index")).unwrap(),
            index_before
        );
    }
}
