#[cfg(windows)]
#[tokio::main]
async fn main() -> std::io::Result<()> {
    use std::{io, path::PathBuf};
    let mut args = std::env::args_os().skip(1).map(PathBuf::from);
    let usage = || {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "expected trusted Node binary and model worker file",
        )
    };
    let node = args.next().ok_or_else(usage)?;
    let worker = args.next().ok_or_else(usage)?;
    if args.next().is_some() {
        return Err(usage());
    }
    kernel_windows_provider_bridge::windows_model_provider_bridge::run(&node, &worker).await
}

#[cfg(not(windows))]
fn main() -> std::process::ExitCode {
    eprintln!("The native Duya model provider bridge is only available on Windows.");
    std::process::ExitCode::FAILURE
}
