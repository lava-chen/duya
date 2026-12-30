//! Exact installed-layout package bytes read from retained filesystem handles.
//! This is a diagnostic, not Authenticode or product activation.

use std::{io, path::Path};
use kernel_environment::trusted_config::{WindowsInstallFile, WindowsInstallRoot};
use kernel_local_ipc::windows_provider_package::{self, PackageLayout};

fn install_root(executable: &Path) -> io::Result<&Path> {
    let runtime = executable.parent().ok_or_else(|| io::Error::other("missing installed runtime"))?;
    let named = |path: &Path, name: &str| path.file_name().is_some_and(|n| n.eq_ignore_ascii_case(name));
    if named(runtime, "bin") && runtime.parent().is_some_and(|p| named(p, "resources")) {
        runtime.parent().and_then(Path::parent).ok_or_else(|| io::Error::other("missing Desktop installation root"))
    } else if named(runtime, "runtime") {
        runtime.parent().ok_or_else(|| io::Error::other("missing CLI installation root"))
    } else {
        Err(io::Error::other("unsupported installed runtime layout"))
    }
}

/// Open and retain the actual installation hierarchy, manifest and every
/// fixed payload file; hash those exact handles, not a second path open.
/// A future trusted launch must keep this guard through authenticated startup;
/// this diagnostic does not launch anything and makes no publisher claim.
pub fn verify_retained(build_commit: Option<&str>) -> io::Result<PackageLayout> {
    let executable = std::env::current_exe()?;
    let root_path = install_root(&executable)?;
    let root = WindowsInstallRoot::acquire(root_path)?;
    let mut held: Vec<WindowsInstallFile<'_>> = Vec::new();

    let layout = windows_provider_package::verify_current_executable_from_handles(build_commit, |path| {
        let relative = path.strip_prefix(root_path).map_err(|_| io::Error::other("package file escaped retained root"))?;
        let proof = root.acquire_file(relative)?;
        let handle = proof.file().try_clone()?;
        held.push(proof);
        Ok(handle)
    })?;
    if held.len() != 6 {
        return Err(io::Error::other("incomplete retained package proof"));
    }
    // Ensure every proof was retained until after all hashes were checked.
    drop(held);
    drop(root);
    Ok(layout)
}
