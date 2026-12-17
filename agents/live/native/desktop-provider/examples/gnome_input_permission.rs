#[cfg(target_os = "linux")]
#[tokio::main]
async fn main() -> anyhow::Result<()> {
    anyhow::ensure!(
        std::env::args().skip(1).eq(["--request-once"]),
        "Pass --request-once to open the GNOME permission dialog. No capture or input is performed."
    );
    duya_desktop_provider::backends::linux::portal::probe_input_permission().await?;
    println!(
        "GNOME granted both keyboard and pointer; EIS opened and the session was closed. No input sent."
    );
    Ok(())
}

#[cfg(not(target_os = "linux"))]
fn main() {
    eprintln!("This permission check is only for GNOME Wayland on Linux.");
    std::process::exit(1);
}
