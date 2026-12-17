//! GNOME portal authorization and session lifecycle for keyboard, pointer and capture.

use std::os::fd::OwnedFd;

use ashpd::desktop::PersistMode;
use ashpd::desktop::remote_desktop::{DeviceType, RemoteDesktop};
use ashpd::desktop::screencast::{CursorMode, Screencast, SourceType};

fn require_keyboard_and_pointer(keyboard: bool, pointer: bool) -> anyhow::Result<()> {
    anyhow::ensure!(
        keyboard && pointer,
        "GNOME did not grant both keyboard and pointer control"
    );
    Ok(())
}

/// Ask the actual compositor for a one-shot keyboard/pointer grant. No screen
/// capture is requested and no events are posted, even with a successful grant.
pub async fn probe_input_permission() -> anyhow::Result<()> {
    let rd = RemoteDesktop::new().await?;
    let session = rd.create_session().await?;
    let requested = DeviceType::Keyboard | DeviceType::Pointer;
    let result = tokio::time::timeout(std::time::Duration::from_secs(90), async {
        rd.select_devices(&session, requested, None, PersistMode::DoNot)
            .await?
            .response()?;
        let selected = rd.start(&session, None).await?.response()?;
        let devices = selected.devices();
        require_keyboard_and_pointer(
            devices.contains(DeviceType::Keyboard),
            devices.contains(DeviceType::Pointer),
        )?;
        let _eis = rd.connect_to_eis(&session).await?;
        Ok::<(), anyhow::Error>(())
    })
    .await;
    let closed = tokio::time::timeout(std::time::Duration::from_secs(3), session.close()).await;
    result??;
    closed??;
    Ok(())
}

/// Keeps the `ashpd::desktop::Session` alive on its own task until the returned handle drops.
pub struct PortalSessionGuard {
    pub pipewire_fd: std::sync::Mutex<Option<OwnedFd>>,
    pub pipewire_node_id: u32,
    pub eis_fd: std::sync::Mutex<Option<OwnedFd>>,
    pub stream_origin: [i32; 2],
    pub stream_size: [u32; 2],
    _shutdown_tx: tokio::sync::oneshot::Sender<()>,
}

pub async fn open_portal_session_guarded(
    native_cursor_metadata: bool,
) -> anyhow::Result<PortalSessionGuard> {
    let (init_tx, init_rx) = tokio::sync::oneshot::channel::<
        anyhow::Result<(OwnedFd, u32, OwnedFd, [i32; 2], [u32; 2])>,
    >();
    let (shutdown_tx, mut shutdown_rx) = tokio::sync::oneshot::channel::<()>();

    tokio::spawn(async move {
        let portals = async {
            Ok::<_, anyhow::Error>((RemoteDesktop::new().await?, Screencast::new().await?))
        };
        let (remote_desktop, screencast) = match portals.await {
            Ok(portals) => portals,
            Err(error) => {
                let _ = init_tx.send(Err(error));
                return;
            }
        };
        let session = match remote_desktop.create_session().await {
            Ok(session) => session,
            Err(error) => {
                let _ = init_tx.send(Err(error.into()));
                return;
            }
        };
        let init = async {
            remote_desktop
                .select_devices(
                    &session,
                    DeviceType::Keyboard | DeviceType::Pointer,
                    None,
                    PersistMode::DoNot,
                )
                .await?
                .response()?;

            let cursor_mode = if native_cursor_metadata {
                let available = screencast.available_cursor_modes().await?;
                if available.contains(CursorMode::Metadata) {
                    CursorMode::Metadata
                } else {
                    CursorMode::Hidden
                }
            } else {
                CursorMode::Embedded
            };
            screencast
                .select_sources(
                    &session,
                    cursor_mode,
                    SourceType::Monitor.into(),
                    false,
                    None,
                    PersistMode::DoNot,
                )
                .await?
                .response()?;

            let selected = remote_desktop.start(&session, None).await?.response()?;
            let devices = selected.devices();
            require_keyboard_and_pointer(
                devices.contains(DeviceType::Keyboard),
                devices.contains(DeviceType::Pointer),
            )?;

            let stream = selected
                .streams()
                .and_then(|s| s.first())
                .ok_or_else(|| anyhow::anyhow!("portal returned zero ScreenCast streams"))?;

            let node_id = stream.pipe_wire_node_id();
            let (w, h) = stream
                .size()
                .filter(|(w, h)| *w > 0 && *h > 0)
                .ok_or_else(|| {
                    anyhow::anyhow!("selected Portal monitor has no usable logical extent")
                })?;
            let (ox, oy) = stream.position().ok_or_else(|| {
                anyhow::anyhow!("selected Portal monitor has no known logical origin")
            })?;

            let pipewire_fd = screencast.open_pipe_wire_remote(&session).await?;
            let eis_fd = remote_desktop.connect_to_eis(&session).await?;

            Ok::<_, anyhow::Error>((pipewire_fd, node_id, eis_fd, [ox, oy], [w as u32, h as u32]))
        };
        tokio::select! {
            biased;
            _ = &mut shutdown_rx => {},
            result = tokio::time::timeout(std::time::Duration::from_secs(90), init) => {
                match result {
                    Ok(Ok(values)) => {
                        if init_tx.send(Ok(values)).is_ok() {
                            let _ = shutdown_rx.await;
                        }
                    }
                    Ok(Err(error)) => { let _ = init_tx.send(Err(error)); }
                    Err(_) => { let _ = init_tx.send(Err(anyhow::anyhow!("GNOME permission prompt timed out"))); }
                }
            }
        }
        let _ = tokio::time::timeout(std::time::Duration::from_secs(3), session.close()).await;
    });

    let (pipewire_fd, pipewire_node_id, eis_fd, stream_origin, stream_size) = init_rx
        .await
        .map_err(|_| anyhow::anyhow!("portal session task exited prematurely"))??;

    Ok(PortalSessionGuard {
        pipewire_fd: std::sync::Mutex::new(Some(pipewire_fd)),
        pipewire_node_id,
        eis_fd: std::sync::Mutex::new(Some(eis_fd)),
        stream_origin,
        stream_size,
        _shutdown_tx: shutdown_tx,
    })
}

#[cfg(test)]
mod tests {
    use super::require_keyboard_and_pointer;

    #[test]
    fn requires_both_devices_and_rejects_partial_grants() {
        for (keyboard, pointer) in [(false, false), (true, false), (false, true), (true, true)] {
            assert_eq!(
                require_keyboard_and_pointer(keyboard, pointer).is_ok(),
                keyboard && pointer
            );
        }
    }
}
