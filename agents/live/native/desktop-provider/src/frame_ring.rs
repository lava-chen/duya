//! 16-slot in-memory RGBA frame ring, JPEG downscaling, cursor crop, and cursor history.

use std::collections::VecDeque;

use base64::Engine as _;
use image::ImageEncoder;
use image::codecs::jpeg::JpegEncoder;

use crate::backend::RawFrame;
use crate::protocol::CursorTick;

pub const FRAME_RING_CAPACITY: usize = 16;
pub const THUMB_WIDTH: usize = 64;
pub const THUMB_HEIGHT: usize = 36;
pub const THUMB_LEN: usize = THUMB_WIDTH * THUMB_HEIGHT;
pub const CURSOR_HISTORY_CAPACITY: usize = 60;

#[derive(Debug, Clone)]
pub struct RingSlot {
    pub frame_seq: u64,
    pub frame: RawFrame,
    pub thumb_luma: [u8; THUMB_LEN],
    pub frame_hash: u64,
}

#[derive(Debug)]
pub struct FrameRing {
    slots: [Option<RingSlot>; FRAME_RING_CAPACITY],
    next_seq: u64,
}

impl Default for FrameRing {
    fn default() -> Self {
        Self::new()
    }
}

impl FrameRing {
    pub fn new() -> Self {
        Self {
            slots: std::array::from_fn(|_| None),
            next_seq: 1,
        }
    }

    pub fn push(&mut self, frame: RawFrame) -> &RingSlot {
        let seq = self.next_seq;
        self.next_seq += 1;
        let thumb_luma = downsample_luma_64x36(&frame.rgba, frame.width, frame.height);
        let frame_hash = fnv1a_64(&thumb_luma);
        let idx = ((seq - 1) as usize) % FRAME_RING_CAPACITY;
        self.slots[idx] = Some(RingSlot {
            frame_seq: seq,
            frame,
            thumb_luma,
            frame_hash,
        });
        self.slots[idx].as_ref().expect("just inserted")
    }

    pub fn latest(&self) -> Option<&RingSlot> {
        if self.next_seq <= 1 {
            return None;
        }
        let idx = ((self.next_seq - 2) as usize) % FRAME_RING_CAPACITY;
        self.slots[idx].as_ref()
    }

    pub fn get_by_seq(&self, seq: u64) -> Option<&RingSlot> {
        if seq == 0 {
            return None;
        }
        let idx = ((seq - 1) as usize) % FRAME_RING_CAPACITY;
        self.slots[idx].as_ref().filter(|slot| slot.frame_seq == seq)
    }

    /// Finds the buffered slot closest to `latest.captured_at_us - offset_ms * 1000`.
    pub fn get_by_history_offset_ms(&self, offset_ms: u32) -> Option<&RingSlot> {
        let latest = self.latest()?;
        let target_ts = latest
            .frame
            .captured_at_us
            .saturating_sub((offset_ms as u64) * 1000);
        let mut best: Option<(&RingSlot, u64)> = None;
        for slot in self.slots.iter().flatten() {
            if slot.frame_seq == latest.frame_seq || slot.frame.display_id != latest.frame.display_id
                || slot.frame.width != latest.frame.width || slot.frame.height != latest.frame.height {
                continue;
            }
            let dist = slot.frame.captured_at_us.abs_diff(target_ts);
            if best.is_none_or(|(_, best_dist)| dist < best_dist) {
                best = Some((slot, dist));
            }
        }
        best.map(|(s, _)| s)
    }

    pub fn current_seq(&self) -> u64 {
        self.next_seq.saturating_sub(1)
    }
}

#[derive(Debug, Default)]
pub struct CursorHistoryRing {
    ticks: VecDeque<(String, CursorTick)>,
}

impl CursorHistoryRing {
    pub fn new() -> Self {
        Self {
            ticks: VecDeque::with_capacity(CURSOR_HISTORY_CAPACITY),
        }
    }

    pub fn push(&mut self, tick: CursorTick) { self.push_for("", tick); }

    pub fn push_for(&mut self, display_id: &str, tick: CursorTick) {
        if self.ticks.len() == CURSOR_HISTORY_CAPACITY {
            self.ticks.pop_front();
        }
        self.ticks.push_back((display_id.to_owned(), tick));
    }

    pub fn snapshot(&self) -> Vec<CursorTick> {
        self.snapshot_for("")
    }
    pub fn snapshot_for(&self, display_id: &str) -> Vec<CursorTick> {
        self.ticks.iter().filter(|(id, _)| id == display_id).map(|(_, tick)| tick.clone()).collect()
    }

}

/// Downsamples an RGBA8 buffer to a 64x36 BT.601 luma thumbnail.
pub fn downsample_luma_64x36(rgba: &[u8], width: u32, height: u32) -> [u8; THUMB_LEN] {
    let mut out = [0u8; THUMB_LEN];
    if width == 0 || height == 0 || rgba.len() < (width as usize) * (height as usize) * 4 {
        return out;
    }

    for ty in 0..THUMB_HEIGHT {
        let sy = ((ty as u64 * height as u64) / THUMB_HEIGHT as u64) as usize;
        for tx in 0..THUMB_WIDTH {
            let sx = ((tx as u64 * width as u64) / THUMB_WIDTH as u64) as usize;
            let offset = (sy * width as usize + sx) * 4;
            let r = rgba[offset] as u32;
            let g = rgba[offset + 1] as u32;
            let b = rgba[offset + 2] as u32;
            let y = (77 * r + 150 * g + 29 * b) >> 8;
            out[ty * THUMB_WIDTH + tx] = y as u8;
        }
    }
    out
}

/// Encodes an RGBA8 frame as a compact RGB JPEG base64 string bounded by `max_edge_px <= 1024`.
pub fn encode_jpeg_base64(
    frame: &RawFrame,
    max_edge_px: u32,
    quality: u8,
) -> anyhow::Result<String> {
    if frame.width == 0
        || frame.height == 0
        || frame.rgba.len() < (frame.width as usize) * (frame.height as usize) * 4
    {
        anyhow::bail!("invalid RGBA frame dimensions {}x{}", frame.width, frame.height);
    }

    let capped_edge = max_edge_px.clamp(64, 1024);
    let max_dim = frame.width.max(frame.height);
    let (out_w, out_h) = if max_dim > capped_edge {
        let scale = capped_edge as f32 / max_dim as f32;
        (
            ((frame.width as f32 * scale).round() as u32).max(1),
            ((frame.height as f32 * scale).round() as u32).max(1),
        )
    } else {
        (frame.width, frame.height)
    };

    let mut rgb = Vec::with_capacity((out_w * out_h * 3) as usize);
    for dy in 0..out_h {
        let sy = ((dy as u64 * frame.height as u64) / out_h as u64) as usize;
        for dx in 0..out_w {
            let sx = ((dx as u64 * frame.width as u64) / out_w as u64) as usize;
            let off = (sy * frame.width as usize + sx) * 4;
            rgb.push(frame.rgba[off]);
            rgb.push(frame.rgba[off + 1]);
            rgb.push(frame.rgba[off + 2]);
        }
    }

    let mut jpeg_bytes = Vec::new();
    let encoder = JpegEncoder::new_with_quality(&mut jpeg_bytes, quality.clamp(30, 95));
    encoder.write_image(&rgb, out_w, out_h, image::ExtendedColorType::Rgb8)?;
    Ok(base64::engine::general_purpose::STANDARD.encode(jpeg_bytes))
}

/// Crops a 224x224 RGB JPEG patch centered around `cursor_xy` (Phase 3 Dexter hook).
pub fn crop_cursor_224_jpeg_base64(
    frame: &RawFrame,
    cursor_xy: [f32; 2],
    logical_size: [u32; 2],
) -> anyhow::Result<String> {
    if frame.width == 0
        || frame.height == 0
        || frame.rgba.len() < (frame.width as usize) * (frame.height as usize) * 4
    {
        anyhow::bail!("invalid RGBA frame dimensions");
    }

    let lw = logical_size[0].max(1) as f32;
    let lh = logical_size[1].max(1) as f32;
    let cx = ((cursor_xy[0] / lw) * frame.width as f32).round() as i32;
    let cy = ((cursor_xy[1] / lh) * frame.height as f32).round() as i32;

    const CROP: i32 = 224;
    let x0 = cx - CROP / 2;
    let y0 = cy - CROP / 2;
    let mut rgb = vec![0u8; (CROP * CROP * 3) as usize];

    for py in 0..CROP {
        let sy = y0 + py;
        if sy < 0 || sy >= frame.height as i32 {
            continue;
        }
        for px in 0..CROP {
            let sx = x0 + px;
            if sx < 0 || sx >= frame.width as i32 {
                continue;
            }
            let src_off = ((sy as usize) * (frame.width as usize) + (sx as usize)) * 4;
            let dst_off = ((py as usize) * (CROP as usize) + (px as usize)) * 3;
            rgb[dst_off] = frame.rgba[src_off];
            rgb[dst_off + 1] = frame.rgba[src_off + 1];
            rgb[dst_off + 2] = frame.rgba[src_off + 2];
        }
    }

    let mut jpeg_bytes = Vec::new();
    let encoder = JpegEncoder::new_with_quality(&mut jpeg_bytes, 80);
    encoder.write_image(&rgb, CROP as u32, CROP as u32, image::ExtendedColorType::Rgb8)?;
    Ok(base64::engine::general_purpose::STANDARD.encode(jpeg_bytes))
}

/// Fraction of thumbnail pixels whose absolute luma delta exceeds `pixel_threshold`.
pub fn diff_ratio(a: &[u8; THUMB_LEN], b: &[u8; THUMB_LEN], pixel_threshold: u8) -> f32 {
    let changed = a
        .iter()
        .zip(b.iter())
        .filter(|(pa, pb)| pa.abs_diff(**pb) > pixel_threshold)
        .count();
    changed as f32 / THUMB_LEN as f32
}

/// Fraction of pixels changed inside a logical screen region mapped onto thumbnail coordinates.
pub fn region_diff_ratio(
    a: &[u8; THUMB_LEN],
    b: &[u8; THUMB_LEN],
    frame_width: u32,
    frame_height: u32,
    region: [i32; 4],
    pixel_threshold: u8,
) -> f32 {
    if frame_width == 0 || frame_height == 0 || region[2] <= 0 || region[3] <= 0 {
        return 0.0;
    }
    let x0 = ((region[0].max(0) as f32 / frame_width as f32) * THUMB_WIDTH as f32).floor() as usize;
    let y0 = ((region[1].max(0) as f32 / frame_height as f32) * THUMB_HEIGHT as f32).floor() as usize;
    let x1 = (((region[0] + region[2]).max(0) as f32 / frame_width as f32) * THUMB_WIDTH as f32).ceil() as usize;
    let y1 = (((region[1] + region[3]).max(0) as f32 / frame_height as f32) * THUMB_HEIGHT as f32).ceil() as usize;

    let x0 = x0.min(THUMB_WIDTH);
    let x1 = x1.min(THUMB_WIDTH);
    let y0 = y0.min(THUMB_HEIGHT);
    let y1 = y1.min(THUMB_HEIGHT);
    if x1 <= x0 || y1 <= y0 {
        return 0.0;
    }

    let mut total = 0usize;
    let mut changed = 0usize;
    for y in y0..y1 {
        for x in x0..x1 {
            let idx = y * THUMB_WIDTH + x;
            total += 1;
            if a[idx].abs_diff(b[idx]) > pixel_threshold {
                changed += 1;
            }
        }
    }
    if total == 0 {
        0.0
    } else {
        changed as f32 / total as f32
    }
}

/// Deterministic 64-bit FNV-1a hash.
pub fn fnv1a_64(bytes: &[u8]) -> u64 {
    const OFFSET_BASIS: u64 = 0xcbf29ce484222325;
    const PRIME: u64 = 0x100000001b3;
    let mut hash = OFFSET_BASIS;
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(PRIME);
    }
    hash
}

#[cfg(test)]
mod tests {
    use super::*;

    fn solid_frame(width: u32, height: u32, rgba_pixel: [u8; 4], ts_us: u64) -> RawFrame {
        let mut rgba = Vec::with_capacity((width * height * 4) as usize);
        for _ in 0..(width * height) {
            rgba.extend_from_slice(&rgba_pixel);
        }
        RawFrame {
            width,
            height,
            rgba,
            captured_at_us: ts_us,
            display_id: "primary".into(),
        }
    }

    #[test]
    fn ring_evicts_after_capacity_and_finds_history_offset() {
        let mut ring = FrameRing::new();
        assert!(ring.latest().is_none());

        for i in 1..=20u64 {
            let slot = ring.push(solid_frame(128, 72, [(i as u8) * 10, 20, 30, 255], i * 50_000));
            assert_eq!(slot.frame_seq, i);
        }
        assert_eq!(ring.current_seq(), 20);
        assert_eq!(ring.latest().unwrap().frame_seq, 20);
        assert!(ring.get_by_seq(1).is_none());
        assert_eq!(ring.get_by_seq(5).unwrap().frame_seq, 5);

        let hist = ring.get_by_history_offset_ms(200).unwrap();
        assert_eq!(hist.frame_seq, 16);
    }

    #[test]
    fn identical_frames_have_zero_diff_and_stable_hash() {
        let f1 = solid_frame(128, 72, [40, 120, 200, 255], 1);
        let f2 = solid_frame(128, 72, [40, 120, 200, 255], 2);
        let t1 = downsample_luma_64x36(&f1.rgba, f1.width, f1.height);
        let t2 = downsample_luma_64x36(&f2.rgba, f2.width, f2.height);
        assert_eq!(diff_ratio(&t1, &t2, 2), 0.0);
        assert_eq!(fnv1a_64(&t1), fnv1a_64(&t2));
    }

    #[test]
    fn mutated_region_changes_diff_ratio_and_jpeg_encodes_cleanly() {
        let f1 = solid_frame(128, 72, [20, 20, 20, 255], 1);
        let mut f2 = solid_frame(128, 72, [20, 20, 20, 255], 2);
        for y in 0..36 {
            for x in 0..64 {
                let off = ((y * 128 + x) * 4) as usize;
                f2.rgba[off] = 240;
                f2.rgba[off + 1] = 240;
                f2.rgba[off + 2] = 240;
            }
        }
        let t1 = downsample_luma_64x36(&f1.rgba, f1.width, f1.height);
        let t2 = downsample_luma_64x36(&f2.rgba, f2.width, f2.height);
        let overall = diff_ratio(&t1, &t2, 10);
        let quadrant = region_diff_ratio(&t1, &t2, 128, 72, [0, 0, 64, 36], 10);
        assert!(overall > 0.2 && overall < 0.35, "overall={overall}");
        assert!(quadrant > 0.9, "quadrant={quadrant}");

        let jpeg = encode_jpeg_base64(&f2, 1024, 75).unwrap();
        assert!(!jpeg.is_empty());
        let crop = crop_cursor_224_jpeg_base64(&f2, [64.0, 36.0], [128, 72]).unwrap();
        assert!(!crop.is_empty());
    }
}
