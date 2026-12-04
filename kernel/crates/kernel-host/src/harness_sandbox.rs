use std::path::{Path, PathBuf};

use tokio::process::Command;

pub(crate) fn socket_path(control_socket: &Path) -> PathBuf {
    let mut path = control_socket.as_os_str().to_os_string();
    path.push(".h");
    PathBuf::from(path)
}

/// The payload receives a fresh root, a single executable and the harness-only
/// socket. Keep its mounts independent of the actor's execution policy.
pub(crate) fn command(
    control_socket: &Path,
    program: &str,
    args: &[String],
) -> std::io::Result<Command> {
    let program = Path::new(program);
    if !program.is_absolute() || !program.is_file() {
        return Err(std::io::Error::other(
            "isolated harness requires an absolute executable file",
        ));
    }
    let binary = ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"]
        .into_iter()
        .find(|path| Path::new(path).is_file())
        .ok_or_else(|| std::io::Error::other("isolated harness requires bubblewrap"))?;

    let mut cmd = Command::new(binary);
    cmd.env_clear().args([
        "--die-with-parent",
        "--new-session",
        "--unshare-pid",
        "--unshare-ipc",
        "--unshare-uts",
        "--unshare-net",
        "--dev",
        "/dev",
        "--proc",
        "/proc",
        "--tmpfs",
        "/tmp",
    ]);

    for directory in ["/usr/lib", "/usr/lib64", "/lib", "/lib64"] {
        if Path::new(directory).is_dir() {
            cmd.args(["--ro-bind", directory, directory]);
        }
    }
    cmd.arg("--ro-bind")
        .arg(program)
        .arg("/harness")
        .arg("--ro-bind")
        .arg(socket_path(control_socket))
        .arg("/kernel.sock")
        .args(["--chdir", "/tmp", "--setenv", "HOME", "/tmp"])
        .env("DUYA_KERNEL_SOCKET", "/kernel.sock")
        .args(["--", "/harness"])
        .args(args);
    Ok(cmd)
}
