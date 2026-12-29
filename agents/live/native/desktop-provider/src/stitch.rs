//! Multi-monitor frame stitching and coordinate hit resolution.

use std::collections::HashSet;

use anyhow::{Context, Result, bail};

use crate::backend::RawFrame;
use crate::protocol::{DisplayInfo, StitchLayout, StitchedDisplayRegion, StitchedDisplayRole};

const PRIMARY_BORDER_PX: u32 = 3;
const THUMB_BORDER_PX: u32 = 2;
const CANVAS_PAD_PX: u32 = 8;
const MAX_THUMB_WIDTH_PX: u32 = 320;

const PRIMARY_BORDER_RGBA: [u8; 4] = [255, 59, 48, 255]; // #ff3b30
const THUMB_BORDER_RGBA: [u8; 4] = [120, 128, 138, 255];
const CANVAS_BG_RGBA: [u8; 4] = [18, 20, 24, 255];

/// Result of resolving a canvas pixel coordinate against a [`StitchLayout`].
#[derive(Debug, Clone, PartialEq)]
pub enum StitchedHit {
    /// Coordinate landed inside the primary display's content rect, mapped to global logical space.
    ActiveDisplayLogical {
        display_id: String,
        logical_xy: [f32; 2],
    },
    /// Coordinate landed inside a secondary display's thumbnail rect.
    SwitchToDisplay { display_id: String },
}

/// Validates frames and display metadata, then stitches them into a single RGBA8 canvas.
///
/// When only one frame is provided, it is returned scaled to fit `max_primary_edge` (or unchanged
/// when already within that bound) with zero border or strip overhead. When two or more frames are
/// provided, the active display is rendered on the left with a 3px red focus border and all
/// secondary displays are stacked on the right with 2px gray borders over dark neutral padding.
/// Recorded `canvas_rect` entries always denote the inner content pixels so hit-testing stays
/// exact to the pixel.
pub fn stitch_displays(
    frames: &[RawFrame],
    displays: &[DisplayInfo],
    active_display_id: &str,
    display_gen: u64,
    max_primary_edge: u32,
) -> Result<(RawFrame, StitchLayout)> {
    if frames.is_empty() {
        bail!("cannot stitch zero frames");
    }
    if displays.is_empty() {
        bail!("cannot stitch with empty display metadata");
    }
    if max_primary_edge == 0 {
        bail!("max_primary_edge must be greater than zero");
    }

    let mut seen_ids = HashSet::with_capacity(frames.len());
    let mut pairs: Vec<(&RawFrame, &DisplayInfo)> = Vec::with_capacity(frames.len());
    for frame in frames {
        validate_frame(frame)?;
        if !seen_ids.insert(frame.display_id.as_str()) {
            bail!("duplicate frame for display_id '{}'", frame.display_id);
        }
        let display = displays
            .iter()
            .find(|d| d.display_id == frame.display_id)
            .with_context(|| format!("missing display metadata for '{}'", frame.display_id))?;
        if display.logical_size[0] == 0 || display.logical_size[1] == 0 {
            bail!(
                "display '{}' has zero logical size {:?}",
                display.display_id,
                display.logical_size
            );
        }
        pairs.push((frame, display));
    }

    let active_idx = pairs
        .iter()
        .position(|(_, d)| d.display_id == active_display_id)
        .or_else(|| pairs.iter().position(|(_, d)| d.primary))
        .unwrap_or(0);

    let (active_frame, active_display) = pairs[active_idx];
    let (primary_w, primary_h) = fit_within(
        active_frame.width,
        active_frame.height,
        max_primary_edge,
        max_primary_edge,
    );

    if pairs.len() == 1 {
        let rgba = if primary_w == active_frame.width && primary_h == active_frame.height {
            active_frame.rgba.clone()
        } else {
            resize_rgba_bilinear(active_frame, primary_w, primary_h)?
        };
        let canvas_size = [primary_w, primary_h];
        let region = StitchedDisplayRegion {
            display_id: active_display.display_id.clone(),
            role: StitchedDisplayRole::Primary,
            canvas_rect: [0, 0, primary_w, primary_h],
            origin_logical_xy: active_display.origin_logical_xy,
            logical_size: active_display.logical_size,
        };
        let out_frame = RawFrame {
            width: primary_w,
            height: primary_h,
            rgba,
            captured_at_us: active_frame.captured_at_us,
            display_id: active_display.display_id.clone(),
        };
        let layout = StitchLayout {
            display_gen,
            active_display_id: active_display.display_id.clone(),
            canvas_size,
            regions: vec![region],
        };
        return Ok((out_frame, layout));
    }

    let secondaries: Vec<(&RawFrame, &DisplayInfo)> = pairs
        .iter()
        .enumerate()
        .filter_map(|(idx, pair)| (idx != active_idx).then_some(*pair))
        .collect();

    let primary_outer_w = checked_add_border(primary_w, PRIMARY_BORDER_PX, "primary outer width")?;
    let primary_outer_h = checked_add_border(primary_h, PRIMARY_BORDER_PX, "primary outer height")?;

    let thumb_sizes = compute_thumbnail_sizes(&secondaries, primary_w, primary_outer_h)?;
    let max_thumb_content_w = thumb_sizes.iter().map(|s| s[0]).max().unwrap_or(1);
    let strip_outer_w =
        checked_add_border(max_thumb_content_w, THUMB_BORDER_PX, "strip outer width")?;
    let strip_outer_h = compute_strip_height(&thumb_sizes)?;

    let inner_h = primary_outer_h.max(strip_outer_h);
    let canvas_w = CANVAS_PAD_PX
        .checked_add(primary_outer_w)
        .and_then(|v| v.checked_add(CANVAS_PAD_PX))
        .and_then(|v| v.checked_add(strip_outer_w))
        .and_then(|v| v.checked_add(CANVAS_PAD_PX))
        .context("stitched canvas width overflow")?;
    let canvas_h = CANVAS_PAD_PX
        .checked_add(inner_h)
        .and_then(|v| v.checked_add(CANVAS_PAD_PX))
        .context("stitched canvas height overflow")?;

    let buf_len = rgba_buffer_len(canvas_w, canvas_h)?;
    let mut canvas = CANVAS_BG_RGBA.repeat(buf_len / 4);

    let mut regions = Vec::with_capacity(pairs.len());

    // Place primary display on the left with a 3px focus border.
    let primary_x = CANVAS_PAD_PX
        .checked_add(PRIMARY_BORDER_PX)
        .context("primary x overflow")?;
    let primary_y = CANVAS_PAD_PX
        .checked_add(PRIMARY_BORDER_PX)
        .context("primary y overflow")?;
    draw_border(
        &mut canvas,
        canvas_w,
        canvas_h,
        [primary_x, primary_y, primary_w, primary_h],
        PRIMARY_BORDER_PX,
        PRIMARY_BORDER_RGBA,
    )?;
    let primary_rgba = if primary_w == active_frame.width && primary_h == active_frame.height {
        None
    } else {
        Some(resize_rgba_bilinear(active_frame, primary_w, primary_h)?)
    };
    let primary_src = primary_rgba.as_deref().unwrap_or(&active_frame.rgba);
    blit_rgba(
        &mut canvas,
        canvas_w,
        canvas_h,
        primary_src,
        primary_w,
        primary_h,
        primary_x,
        primary_y,
    )?;
    regions.push(StitchedDisplayRegion {
        display_id: active_display.display_id.clone(),
        role: StitchedDisplayRole::Primary,
        canvas_rect: [primary_x, primary_y, primary_w, primary_h],
        origin_logical_xy: active_display.origin_logical_xy,
        logical_size: active_display.logical_size,
    });

    // Stack secondary thumbnails inside the right-side vertical strip.
    let strip_x = CANVAS_PAD_PX
        .checked_add(primary_outer_w)
        .and_then(|v| v.checked_add(CANVAS_PAD_PX))
        .context("strip x overflow")?;
    let mut cursor_y = CANVAS_PAD_PX;
    for ((sec_frame, sec_display), [tw, th]) in secondaries.iter().zip(thumb_sizes.iter().copied())
    {
        let outer_w = checked_add_border(tw, THUMB_BORDER_PX, "thumbnail outer width")?;
        let outer_h = checked_add_border(th, THUMB_BORDER_PX, "thumbnail outer height")?;
        let offset_x = strip_outer_w.saturating_sub(outer_w) / 2;
        let tx = strip_x
            .checked_add(offset_x)
            .and_then(|v| v.checked_add(THUMB_BORDER_PX))
            .context("thumbnail x overflow")?;
        let ty = cursor_y
            .checked_add(THUMB_BORDER_PX)
            .context("thumbnail y overflow")?;

        draw_border(
            &mut canvas,
            canvas_w,
            canvas_h,
            [tx, ty, tw, th],
            THUMB_BORDER_PX,
            THUMB_BORDER_RGBA,
        )?;
        let resized = if tw == sec_frame.width && th == sec_frame.height {
            None
        } else {
            Some(resize_rgba_bilinear(sec_frame, tw, th)?)
        };
        let src = resized.as_deref().unwrap_or(&sec_frame.rgba);
        blit_rgba(&mut canvas, canvas_w, canvas_h, src, tw, th, tx, ty)?;
        regions.push(StitchedDisplayRegion {
            display_id: sec_display.display_id.clone(),
            role: StitchedDisplayRole::Thumbnail,
            canvas_rect: [tx, ty, tw, th],
            origin_logical_xy: sec_display.origin_logical_xy,
            logical_size: sec_display.logical_size,
        });

        cursor_y = cursor_y
            .checked_add(outer_h)
            .and_then(|v| v.checked_add(CANVAS_PAD_PX))
            .context("thumbnail stack y overflow")?;
    }

    let out_frame = RawFrame {
        width: canvas_w,
        height: canvas_h,
        rgba: canvas,
        captured_at_us: active_frame.captured_at_us,
        display_id: active_display.display_id.clone(),
    };
    let layout = StitchLayout {
        display_gen,
        active_display_id: active_display.display_id.clone(),
        canvas_size: [canvas_w, canvas_h],
        regions,
    };
    Ok((out_frame, layout))
}

/// Resolves a stitched canvas pixel coordinate into either a global logical coordinate on the
/// primary display or a display-switch directive for a secondary thumbnail.
///
/// Uses half-open `[x, x + w)` × `[y, y + h)` bounds on each region's inner `canvas_rect`.
/// Returns `None` for non-finite, negative, out-of-bounds, border, or padding coordinates.
pub fn resolve_stitched_point(layout: &StitchLayout, canvas_xy: [f64; 2]) -> Option<StitchedHit> {
    let [px, py] = canvas_xy;
    if !px.is_finite() || !py.is_finite() || px < 0.0 || py < 0.0 {
        return None;
    }
    let canvas_w = f64::from(layout.canvas_size[0]);
    let canvas_h = f64::from(layout.canvas_size[1]);
    if px >= canvas_w || py >= canvas_h {
        return None;
    }

    for region in &layout.regions {
        let [rx, ry, rw, rh] = region.canvas_rect;
        if rw == 0 || rh == 0 {
            continue;
        }
        let x0 = f64::from(rx);
        let y0 = f64::from(ry);
        let x1 = x0 + f64::from(rw);
        let y1 = y0 + f64::from(rh);
        if px >= x0 && px < x1 && py >= y0 && py < y1 {
            return match region.role {
                StitchedDisplayRole::Primary => {
                    if region.logical_size[0] == 0 || region.logical_size[1] == 0 {
                        return None;
                    }
                    let rel_x = px - x0;
                    let rel_y = py - y0;
                    let logical_x = f64::from(region.origin_logical_xy[0])
                        + rel_x * (f64::from(region.logical_size[0]) / f64::from(rw));
                    let logical_y = f64::from(region.origin_logical_xy[1])
                        + rel_y * (f64::from(region.logical_size[1]) / f64::from(rh));
                    Some(StitchedHit::ActiveDisplayLogical {
                        display_id: region.display_id.clone(),
                        logical_xy: [logical_x as f32, logical_y as f32],
                    })
                }
                StitchedDisplayRole::Thumbnail => Some(StitchedHit::SwitchToDisplay {
                    display_id: region.display_id.clone(),
                }),
            };
        }
    }

    None
}

/// Returns the primary display region recorded in `layout`, if present.
pub fn find_primary_region(layout: &StitchLayout) -> Option<&StitchedDisplayRegion> {
    layout
        .regions
        .iter()
        .find(|region| region.role == StitchedDisplayRole::Primary)
}

fn validate_frame(frame: &RawFrame) -> Result<()> {
    if frame.width == 0 || frame.height == 0 {
        bail!(
            "frame for display '{}' has zero dimensions {}x{}",
            frame.display_id,
            frame.width,
            frame.height
        );
    }
    let expected = rgba_buffer_len(frame.width, frame.height)?;
    if frame.rgba.len() != expected {
        bail!(
            "frame for display '{}' has invalid RGBA length {} (expected {})",
            frame.display_id,
            frame.rgba.len(),
            expected
        );
    }
    Ok(())
}

fn rgba_buffer_len(width: u32, height: u32) -> Result<usize> {
    let pixels = (width as usize)
        .checked_mul(height as usize)
        .context("frame pixel count overflow")?;
    pixels
        .checked_mul(4)
        .context("frame RGBA byte length overflow")
}

fn checked_add_border(inner: u32, border: u32, label: &str) -> Result<u32> {
    let both = border
        .checked_mul(2)
        .with_context(|| format!("{label} border overflow"))?;
    inner
        .checked_add(both)
        .with_context(|| format!("{label} overflow"))
}

fn fit_within(src_w: u32, src_h: u32, max_w: u32, max_h: u32) -> (u32, u32) {
    let max_w = max_w.max(1);
    let max_h = max_h.max(1);
    if src_w <= max_w && src_h <= max_h {
        return (src_w.max(1), src_h.max(1));
    }
    let scale_w = f64::from(max_w) / f64::from(src_w);
    let scale_h = f64::from(max_h) / f64::from(src_h);
    let scale = scale_w.min(scale_h);
    let out_w = (f64::from(src_w) * scale).round().clamp(1.0, f64::from(max_w)) as u32;
    let out_h = (f64::from(src_h) * scale).round().clamp(1.0, f64::from(max_h)) as u32;
    (out_w, out_h)
}

fn compute_thumbnail_sizes(
    secondaries: &[(&RawFrame, &DisplayInfo)],
    primary_w: u32,
    primary_outer_h: u32,
) -> Result<Vec<[u32; 2]>> {
    let thumb_max_w = (primary_w / 4).clamp(1, MAX_THUMB_WIDTH_PX);
    let thumb_max_h = thumb_max_w;

    let mut sizes: Vec<[u32; 2]> = secondaries
        .iter()
        .map(|(frame, _)| {
            let (tw, th) = fit_within(frame.width, frame.height, thumb_max_w, thumb_max_h);
            [tw, th]
        })
        .collect();

    let count = u32::try_from(secondaries.len()).context("too many secondary displays")?;
    let borders_total = count
        .checked_mul(THUMB_BORDER_PX * 2)
        .context("thumbnail border sum overflow")?;
    let gaps_total = count
        .saturating_sub(1)
        .checked_mul(CANVAS_PAD_PX)
        .context("thumbnail gap sum overflow")?;
    let overhead = borders_total
        .checked_add(gaps_total)
        .context("thumbnail overhead overflow")?;

    let content_h_sum: u32 = sizes
        .iter()
        .try_fold(0u32, |acc, s| acc.checked_add(s[1]))
        .context("thumbnail height sum overflow")?;

    // Shrink thumbnails proportionally so the strip stays compact beside the primary frame.
    if primary_outer_h > overhead && content_h_sum > primary_outer_h - overhead {
        let avail_h = primary_outer_h - overhead;
        let scale = f64::from(avail_h) / f64::from(content_h_sum);
        for (size, (frame, _)) in sizes.iter_mut().zip(secondaries.iter()) {
            let target_h = (f64::from(size[1]) * scale).floor().max(1.0) as u32;
            let (tw, th) = fit_within(frame.width, frame.height, thumb_max_w, target_h);
            *size = [tw, th];
        }
    }

    Ok(sizes)
}

fn compute_strip_height(thumb_sizes: &[[u32; 2]]) -> Result<u32> {
    let mut total = 0u32;
    for (idx, [_, th]) in thumb_sizes.iter().copied().enumerate() {
        if idx > 0 {
            total = total
                .checked_add(CANVAS_PAD_PX)
                .context("strip gap height overflow")?;
        }
        let outer_h = checked_add_border(th, THUMB_BORDER_PX, "thumbnail outer height")?;
        total = total
            .checked_add(outer_h)
            .context("strip total height overflow")?;
    }
    Ok(total)
}

fn resize_rgba_bilinear(src: &RawFrame, dst_w: u32, dst_h: u32) -> Result<Vec<u8>> {
    let out_len = rgba_buffer_len(dst_w, dst_h)?;
    let mut out = vec![0u8; out_len];

    let src_w = src.width as usize;
    let src_h = src.height as usize;
    let src_max_x = (src.width - 1) as f64;
    let src_max_y = (src.height - 1) as f64;
    let scale_x = f64::from(src.width) / f64::from(dst_w);
    let scale_y = f64::from(src.height) / f64::from(dst_h);

    for dy in 0..dst_h {
        let sy = ((f64::from(dy) + 0.5) * scale_y - 0.5).clamp(0.0, src_max_y);
        let y0 = sy.floor() as usize;
        let y1 = (y0 + 1).min(src_h - 1);
        let wy = sy - y0 as f64;
        let wy0 = 1.0 - wy;

        for dx in 0..dst_w {
            let sx = ((f64::from(dx) + 0.5) * scale_x - 0.5).clamp(0.0, src_max_x);
            let x0 = sx.floor() as usize;
            let x1 = (x0 + 1).min(src_w - 1);
            let wx = sx - x0 as f64;
            let wx0 = 1.0 - wx;

            let i00 = (y0 * src_w + x0) * 4;
            let i10 = (y0 * src_w + x1) * 4;
            let i01 = (y1 * src_w + x0) * 4;
            let i11 = (y1 * src_w + x1) * 4;

            let w00 = wx0 * wy0;
            let w10 = wx * wy0;
            let w01 = wx0 * wy;
            let w11 = wx * wy;

            let di = (dy as usize * dst_w as usize + dx as usize) * 4;
            for c in 0..4 {
                let value = f64::from(src.rgba[i00 + c]) * w00
                    + f64::from(src.rgba[i10 + c]) * w10
                    + f64::from(src.rgba[i01 + c]) * w01
                    + f64::from(src.rgba[i11 + c]) * w11;
                out[di + c] = value.round().clamp(0.0, 255.0) as u8;
            }
        }
    }

    Ok(out)
}

fn draw_border(
    canvas: &mut [u8],
    canvas_w: u32,
    canvas_h: u32,
    inner_rect: [u32; 4],
    border: u32,
    color: [u8; 4],
) -> Result<()> {
    let [ix, iy, iw, ih] = inner_rect;
    let ox0 = ix.checked_sub(border).context("border left underflow")?;
    let oy0 = iy.checked_sub(border).context("border top underflow")?;
    let ix1 = ix.checked_add(iw).context("border inner right overflow")?;
    let iy1 = iy.checked_add(ih).context("border inner bottom overflow")?;
    let ox1 = ix1.checked_add(border).context("border right overflow")?;
    let oy1 = iy1.checked_add(border).context("border bottom overflow")?;
    if ox1 > canvas_w || oy1 > canvas_h {
        bail!("border rect exceeds canvas bounds");
    }

    for y in oy0..oy1 {
        let row_offset = (y as usize) * (canvas_w as usize);
        let in_vertical_inner = y >= iy && y < iy1;
        if in_vertical_inner {
            for x in ox0..ix {
                let idx = (row_offset + x as usize) * 4;
                canvas[idx..idx + 4].copy_from_slice(&color);
            }
            for x in ix1..ox1 {
                let idx = (row_offset + x as usize) * 4;
                canvas[idx..idx + 4].copy_from_slice(&color);
            }
        } else {
            for x in ox0..ox1 {
                let idx = (row_offset + x as usize) * 4;
                canvas[idx..idx + 4].copy_from_slice(&color);
            }
        }
    }

    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn blit_rgba(
    dst: &mut [u8],
    dst_w: u32,
    dst_h: u32,
    src: &[u8],
    src_w: u32,
    src_h: u32,
    dst_x: u32,
    dst_y: u32,
) -> Result<()> {
    let end_x = dst_x.checked_add(src_w).context("blit right overflow")?;
    let end_y = dst_y.checked_add(src_h).context("blit bottom overflow")?;
    if end_x > dst_w || end_y > dst_h {
        bail!("blit rect exceeds destination canvas bounds");
    }
    let row_bytes = (src_w as usize)
        .checked_mul(4)
        .context("blit row byte count overflow")?;
    for row in 0..src_h as usize {
        let src_start = row * row_bytes;
        let dst_start = ((dst_y as usize + row) * dst_w as usize + dst_x as usize) * 4;
        dst[dst_start..dst_start + row_bytes].copy_from_slice(&src[src_start..src_start + row_bytes]);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn solid_frame(id: &str, w: u32, h: u32, rgba: [u8; 4], captured_at_us: u64) -> RawFrame {
        let buf = rgba.repeat((w as usize) * (h as usize));
        RawFrame {
            width: w,
            height: h,
            rgba: buf,
            captured_at_us,
            display_id: id.to_string(),
        }
    }

    fn pixel_at(frame: &RawFrame, x: u32, y: u32) -> [u8; 4] {
        let idx = (y as usize * frame.width as usize + x as usize) * 4;
        [
            frame.rgba[idx],
            frame.rgba[idx + 1],
            frame.rgba[idx + 2],
            frame.rgba[idx + 3],
        ]
    }

    #[test]
    fn single_monitor_passthrough_and_resize() {
        let disp = DisplayInfo {
            display_id: "eDP-1".into(),
            origin_logical_xy: [0, 0],
            logical_size: [1280, 720],
            physical_size: [1280, 720],
            scale_factor: 1.0,
            primary: true,
        };
        let frame = solid_frame("eDP-1", 320, 180, [10, 20, 30, 255], 42);

        // Pass-through when within max_primary_edge: zero border or strip overhead.
        let (out, layout) = stitch_displays(
            std::slice::from_ref(&frame),
            std::slice::from_ref(&disp),
            "eDP-1",
            7,
            640,
        )
        .expect("single monitor passthrough should succeed");
        assert_eq!((out.width, out.height), (320, 180));
        assert_eq!(out.rgba, frame.rgba);
        assert_eq!(out.captured_at_us, 42);
        assert_eq!(layout.display_gen, 7);
        assert_eq!(layout.active_display_id, "eDP-1");
        assert_eq!(layout.canvas_size, [320, 180]);
        assert_eq!(layout.regions.len(), 1);
        assert_eq!(layout.regions[0].role, StitchedDisplayRole::Primary);
        assert_eq!(layout.regions[0].canvas_rect, [0, 0, 320, 180]);

        // Downscale preserving aspect ratio when exceeding max_primary_edge.
        let (scaled, scaled_layout) = stitch_displays(&[frame], &[disp], "eDP-1", 8, 160)
            .expect("single monitor resize should succeed");
        assert_eq!((scaled.width, scaled.height), (160, 90));
        assert_eq!(scaled_layout.canvas_size, [160, 90]);
        assert_eq!(scaled_layout.regions[0].canvas_rect, [0, 0, 160, 90]);
        assert_eq!(pixel_at(&scaled, 80, 45), [10, 20, 30, 255]);
    }

    #[test]
    fn two_and_three_monitor_layout_and_focus_border() {
        let displays = vec![
            DisplayInfo {
                display_id: "DP-1".into(),
                origin_logical_xy: [0, 0],
                logical_size: [1920, 1080],
                physical_size: [1920, 1080],
                scale_factor: 1.0,
                primary: true,
            },
            DisplayInfo {
                display_id: "HDMI-1".into(),
                origin_logical_xy: [1920, 0],
                logical_size: [1280, 720],
                physical_size: [1280, 720],
                scale_factor: 1.0,
                primary: false,
            },
            DisplayInfo {
                display_id: "DP-2".into(),
                origin_logical_xy: [0, 1080],
                logical_size: [800, 600],
                physical_size: [800, 600],
                scale_factor: 1.0,
                primary: false,
            },
        ];
        let frames = vec![
            solid_frame("DP-1", 640, 360, [20, 120, 220, 255], 100),
            solid_frame("HDMI-1", 320, 180, [40, 200, 80, 255], 101),
            solid_frame("DP-2", 400, 300, [220, 180, 40, 255], 102),
        ];

        // Two-monitor layout.
        let (out2, layout2) =
            stitch_displays(&frames[..2], &displays[..2], "DP-1", 3, 640).expect("2-monitor stitch");
        assert_eq!(layout2.regions.len(), 2);
        let primary = find_primary_region(&layout2).expect("primary region exists");
        let [px, py, pw, ph] = primary.canvas_rect;
        assert_eq!([pw, ph], [640, 360]);

        // Verify 3px red focus border surrounds inner rect, while outer margin is dark padding.
        assert_eq!(pixel_at(&out2, px - 1, py + 10), PRIMARY_BORDER_RGBA);
        assert_eq!(pixel_at(&out2, px - 3, py + 10), PRIMARY_BORDER_RGBA);
        assert_eq!(pixel_at(&out2, px - 4, py + 10), CANVAS_BG_RGBA);
        assert_eq!(pixel_at(&out2, px + pw, py + 10), PRIMARY_BORDER_RGBA);
        assert_eq!(pixel_at(&out2, px + pw + 2, py + 10), PRIMARY_BORDER_RGBA);
        assert_eq!(pixel_at(&out2, px + 10, py - 1), PRIMARY_BORDER_RGBA);
        assert_eq!(pixel_at(&out2, px + 10, py + ph + 2), PRIMARY_BORDER_RGBA);
        assert_eq!(pixel_at(&out2, px, py), [20, 120, 220, 255]);

        // Verify thumbnail has 2px subtle gray border.
        let thumb = &layout2.regions[1];
        assert_eq!(thumb.role, StitchedDisplayRole::Thumbnail);
        let [tx, ty, tw, th] = thumb.canvas_rect;
        assert_eq!(pixel_at(&out2, tx - 1, ty + 1), THUMB_BORDER_RGBA);
        assert_eq!(pixel_at(&out2, tx - 2, ty + 1), THUMB_BORDER_RGBA);
        assert_eq!(pixel_at(&out2, tx - 3, ty + 1), CANVAS_BG_RGBA);
        assert_eq!(pixel_at(&out2, tx + tw + 1, ty + th - 1), THUMB_BORDER_RGBA);
        assert_eq!(pixel_at(&out2, tx + 2, ty + 2), [40, 200, 80, 255]);

        // Three-monitor layout with explicit non-primary active display.
        let (out3, layout3) =
            stitch_displays(&frames, &displays, "HDMI-1", 4, 640).expect("3-monitor stitch");
        assert_eq!(layout3.active_display_id, "HDMI-1");
        assert_eq!(out3.display_id, "HDMI-1");
        assert_eq!(layout3.regions.len(), 3);
        let p3 = find_primary_region(&layout3).expect("primary region");
        assert_eq!(p3.display_id, "HDMI-1");
        assert!(
            layout3.regions[1].canvas_rect[1] < layout3.regions[2].canvas_rect[1]
        );
        // Active display falls back to primary when requested id is absent.
        let (_, fallback_layout) =
            stitch_displays(&frames, &displays, "UNKNOWN", 5, 640).expect("fallback stitch");
        assert_eq!(fallback_layout.active_display_id, "DP-1");
    }

    #[test]
    fn negative_origin_and_fractional_hidpi_round_trip() {
        let displays = vec![
            DisplayInfo {
                display_id: "LEFT-HIDPI".into(),
                origin_logical_xy: [-1920, -120],
                logical_size: [1280, 720],
                physical_size: [1920, 1080],
                scale_factor: 1.5,
                primary: false,
            },
            DisplayInfo {
                display_id: "MAIN".into(),
                origin_logical_xy: [0, 0],
                logical_size: [1920, 1080],
                physical_size: [1920, 1080],
                scale_factor: 1.0,
                primary: true,
            },
        ];
        let frames = vec![
            solid_frame("LEFT-HIDPI", 1920, 1080, [100, 100, 200, 255], 1),
            solid_frame("MAIN", 960, 540, [50, 50, 50, 255], 2),
        ];

        let (_, layout) =
            stitch_displays(&frames, &displays, "LEFT-HIDPI", 11, 960).expect("hidpi stitch");
        let primary = find_primary_region(&layout).expect("primary exists");
        let [rx, ry, rw, rh] = primary.canvas_rect;
        assert_eq!([rw, rh], [960, 540]);

        // Top-left inner pixel maps strictly to negative monitor origin.
        let hit_tl = resolve_stitched_point(&layout, [f64::from(rx), f64::from(ry)]);
        assert_eq!(
            hit_tl,
            Some(StitchedHit::ActiveDisplayLogical {
                display_id: "LEFT-HIDPI".into(),
                logical_xy: [-1920.0, -120.0],
            })
        );

        // Center pixel maps accurately across 1.5x fractional HiDPI scale.
        let hit_mid = resolve_stitched_point(
            &layout,
            [f64::from(rx) + f64::from(rw) / 2.0, f64::from(ry) + f64::from(rh) / 2.0],
        );
        match hit_mid {
            Some(StitchedHit::ActiveDisplayLogical {
                display_id,
                logical_xy,
            }) => {
                assert_eq!(display_id, "LEFT-HIDPI");
                assert!((logical_xy[0] - (-1280.0)).abs() < 1e-3);
                assert!((logical_xy[1] - 240.0).abs() < 1e-3);
                let phys = displays[0].logical_to_physical(logical_xy);
                assert!((phys[0] - 960.0).abs() < 1e-2);
                assert!((phys[1] - 540.0).abs() < 1e-2);
                let back = displays[0].physical_to_logical(phys);
                assert!((back[0] - logical_xy[0]).abs() < 1e-3);
                assert!((back[1] - logical_xy[1]).abs() < 1e-3);
            }
            other => panic!("expected ActiveDisplayLogical, got {other:?}"),
        }
    }

    #[test]
    fn thumbnail_hit_and_invalid_point_rejection() {
        let displays = vec![
            DisplayInfo {
                display_id: "A".into(),
                origin_logical_xy: [0, 0],
                logical_size: [640, 480],
                physical_size: [640, 480],
                scale_factor: 1.0,
                primary: true,
            },
            DisplayInfo {
                display_id: "B".into(),
                origin_logical_xy: [640, 0],
                logical_size: [640, 480],
                physical_size: [640, 480],
                scale_factor: 1.0,
                primary: false,
            },
        ];
        let frames = vec![
            solid_frame("A", 320, 240, [10, 10, 10, 255], 1),
            solid_frame("B", 320, 240, [20, 20, 20, 255], 2),
        ];
        let (_, layout) = stitch_displays(&frames, &displays, "A", 1, 320).expect("stitch");
        let primary = &layout.regions[0];
        let thumb = &layout.regions[1];

        // Thumbnail interior returns SwitchToDisplay.
        assert_eq!(
            resolve_stitched_point(
                &layout,
                [f64::from(thumb.canvas_rect[0]), f64::from(thumb.canvas_rect[1])]
            ),
            Some(StitchedHit::SwitchToDisplay {
                display_id: "B".into(),
            })
        );

        // Half-open exclusive right/bottom edges are rejected.
        let px_end = f64::from(primary.canvas_rect[0] + primary.canvas_rect[2]);
        let py_end = f64::from(primary.canvas_rect[1] + primary.canvas_rect[3]);
        assert_eq!(
            resolve_stitched_point(&layout, [px_end, f64::from(primary.canvas_rect[1])]),
            None
        );
        assert_eq!(
            resolve_stitched_point(&layout, [f64::from(primary.canvas_rect[0]), py_end]),
            None
        );

        // Padding, negative, out-of-bounds, NaN, and Inf are rejected.
        assert_eq!(resolve_stitched_point(&layout, [0.0, 0.0]), None);
        assert_eq!(resolve_stitched_point(&layout, [-1.0, 10.0]), None);
        assert_eq!(
            resolve_stitched_point(&layout, [f64::from(layout.canvas_size[0]), 10.0]),
            None
        );
        assert_eq!(resolve_stitched_point(&layout, [f64::NAN, 10.0]), None);
        assert_eq!(resolve_stitched_point(&layout, [10.0, f64::INFINITY]), None);
        assert_eq!(
            resolve_stitched_point(&layout, [f64::NEG_INFINITY, 10.0]),
            None
        );
    }

    #[test]
    fn rejects_invalid_inputs() {
        let disp = DisplayInfo {
            display_id: "A".into(),
            origin_logical_xy: [0, 0],
            logical_size: [100, 100],
            physical_size: [100, 100],
            scale_factor: 1.0,
            primary: true,
        };
        let valid = solid_frame("A", 10, 10, [0, 0, 0, 255], 0);
        assert!(stitch_displays(&[], std::slice::from_ref(&disp), "A", 1, 100).is_err());
        assert!(stitch_displays(std::slice::from_ref(&valid), &[], "A", 1, 100).is_err());
        assert!(stitch_displays(std::slice::from_ref(&valid), std::slice::from_ref(&disp), "A", 1, 0).is_err());

        let mut bad_len = valid.clone();
        bad_len.rgba.pop();
        assert!(stitch_displays(&[bad_len], std::slice::from_ref(&disp), "A", 1, 100).is_err());

        let zero_dim = RawFrame {
            width: 0,
            height: 10,
            rgba: Vec::new(),
            captured_at_us: 0,
            display_id: "A".into(),
        };
        assert!(stitch_displays(&[zero_dim], std::slice::from_ref(&disp), "A", 1, 100).is_err());

        let missing_meta = solid_frame("B", 10, 10, [0, 0, 0, 255], 0);
        assert!(stitch_displays(&[missing_meta], std::slice::from_ref(&disp), "B", 1, 100).is_err());

        assert!(stitch_displays(&[valid.clone(), valid], &[disp], "A", 1, 100).is_err());
    }
}
