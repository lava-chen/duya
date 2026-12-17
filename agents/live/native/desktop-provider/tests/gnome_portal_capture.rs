//! Explicit, manual GNOME Window-only lane. No keyboard/remote desktop or model
//! permissions. No per-frame contents leave the local process or reach disk.
#![cfg(all(target_os = "linux", feature = "native-pipewire"))]

use std::{env, time::Duration};

use anyhow::{Context, Result, ensure};
use ashpd::desktop::{
    PersistMode,
    screencast::{CursorMode, Screencast, SourceType},
};
use duya_desktop_provider::{
    backend::RawFrame,
    backends::linux::pipewire_capture::{CaptureBackend, PipeWireCapture},
};
use tokio::time::{Instant, sleep, timeout};

const COLORS: [[u8; 3]; 4] = [[230, 35, 60], [20, 200, 50], [35, 65, 240], [235, 185, 25]];

fn synthetic_phase(frame: &RawFrame) -> Option<usize> {
    if frame.width < 64 || frame.height < 64 {
        return None;
    }
    let w = frame.width as usize;
    let h = frame.height as usize;
    if frame.rgba.len() != w.checked_mul(h)?.checked_mul(4)? {
        return None;
    }
    let samples = [
        (w / 4, h / 4),
        (w * 3 / 4, h / 4),
        (w / 4, h * 3 / 4),
        (w * 3 / 4, h * 3 / 4),
    ];
    (0..4).find(|&phase| {
        samples.iter().enumerate().all(|(i, (x, y))| {
            let start = (y * w + x) * 4;
            frame.rgba[start..start + 3]
                .iter()
                .zip(COLORS[(i + phase) % 4])
                .all(|(&a, b)| a.abs_diff(b) <= 32)
        })
    })
}

#[tokio::test]
#[ignore = "requires explicit user selection in the actual GNOME System Portal"]
async fn fresh_authorized_window_and_revocation_clear_cached_frames() -> Result<()> {
    let tag = env::var("DUYA_GNOME_FIXTURE_TAG").context("run the fixture wrapper")?;
    ensure!(
        tag.len() == 12 && tag.bytes().all(|b| b.is_ascii_hexdigit()),
        "fixture tag invalid"
    );
    ensure!(
        env::var("DUYA_GNOME_WINDOW_CONSENT").as_deref() == Ok("synthetic-window-only"),
        "test needs explicit authorization to show a Window-only chooser"
    );
    ensure!(
        env::var_os("WAYLAND_DISPLAY").is_some(),
        "Wayland session is required"
    );
    let portal = Screencast::new().await?;
    ensure!(
        portal
            .available_source_types()
            .await?
            .contains(SourceType::Window),
        "Portal cannot select windows"
    );
    let session = portal.create_session().await?;
    let result: Result<()> = async {
        let modes = portal.available_cursor_modes().await?;
        let cursor = if modes.contains(CursorMode::Metadata) {
            CursorMode::Metadata
        } else {
            CursorMode::Hidden
        };
        portal
            .select_sources(
                &session,
                cursor,
                SourceType::Window.into(),
                false,
                None,
                PersistMode::DoNot,
            )
            .await?;
        eprintln!("Select only the synthetic window: Duya GNOME Test {tag}. Otherwise cancel.");
        let result = timeout(Duration::from_secs(90), portal.start(&session, None))
            .await
            .context("project-only Portal selection timed out")??
            .response()?;
        ensure!(
            result.streams().len() == 1,
            "Portal did not return exactly one stream"
        );
        let stream = &result.streams()[0];
        ensure!(
            stream.source_type() == Some(SourceType::Window),
            "Portal did not authenticate a Window source"
        );
        let (logical_w, logical_h) = stream
            .size()
            .filter(|(w, h)| *w > 0 && *h > 0)
            .context("Portal did not report Window stream geometry; cannot attest geometry")?;
        let id = "gnome-portal-test-window";
        let fd = portal.open_pipe_wire_remote(&session).await?;
        let capture = PipeWireCapture::start(
            CaptureBackend::Native,
            fd,
            stream.pipe_wire_node_id(),
            logical_w as u32,
            logical_h as u32,
            id.into(),
        )?;
        let first = capture.next_or_latest_frame(3000).await?;
        ensure!(
            first.display_id == id,
            "frame was not bound to the selected stream"
        );
        let first_phase =
            synthetic_phase(&first).context("frame is not the synthetic fixture; stopped")?;
        let deadline = Instant::now() + Duration::from_secs(4);
        loop {
            ensure!(
                Instant::now() < deadline,
                "fixture did not change pixels within the test window"
            );
            let candidate = capture.next_or_latest_frame(150).await?;
            let phase = synthetic_phase(&candidate)
                .context("unexpected frame: stopped without exporting any pixels")?;
            ensure!(
                [candidate.width, candidate.height] == [first.width, first.height]
                    && candidate.display_id == id,
                "negotiated stream geometry changed unexpectedly"
            );
            if phase != first_phase && candidate.captured_at_us > first.captured_at_us {
                break;
            }
            sleep(Duration::from_millis(40)).await;
        }
        let sx = f64::from(first.width) / f64::from(logical_w);
        let sy = f64::from(first.height) / f64::from(logical_h);
        ensure!(
            sx > 0.0 && sy > 0.0 && (sx - sy).abs() <= 0.05,
            "pixel/logical geometry differs between axes"
        );
        eprintln!(
            "Verified synthetic changing frames; logical {logical_w}x{logical_h}, pixels {}x{}",
            first.width, first.height
        );

        // Keep the worker alive while closing the *portal*; dropping only our worker
        // could mask cached frames surviving revocation.
        session.close().await?;
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            if capture.next_or_latest_frame(30).await.is_err() {
                break;
            }
            ensure!(
                Instant::now() < deadline,
                "Portal revoked capture but the worker still returns cached frames"
            );
            sleep(Duration::from_millis(25)).await;
        }
        ensure!(
            capture.frame_size().is_none(),
            "revocation left frame geometry cached"
        );
        ensure!(
            capture.cursor_for(&first).is_none(),
            "revocation left cursor metadata cached"
        );
        eprintln!(
            "Verified Portal Close revoked the stream and cleared pixels / geometry / cursor cache."
        );
        Ok(())
    }
    .await;
    // A timeout, picker denial, missing geometry, missing markers, or any other
    // failure also closes the Portal session. No automatic reselection.
    if result.is_err() {
        let _ = timeout(Duration::from_secs(2), session.close()).await;
    }
    result
}

#[test]
fn fingerprint_refuses_blank_and_wrong_geometry() {
    let mut frame = RawFrame {
        width: 64,
        height: 64,
        rgba: vec![0; 64 * 64 * 4],
        captured_at_us: 1,
        display_id: "fixture".into(),
    };
    assert_eq!(synthetic_phase(&frame), None);
    for (i, (x, y)) in [(16, 16), (48, 16), (16, 48), (48, 48)]
        .into_iter()
        .enumerate()
    {
        frame.rgba[(y * 64 + x) * 4..(y * 64 + x) * 4 + 3].copy_from_slice(&COLORS[i]);
    }
    assert_eq!(synthetic_phase(&frame), Some(0));
    frame.width = 4;
    assert_eq!(synthetic_phase(&frame), None);
}
