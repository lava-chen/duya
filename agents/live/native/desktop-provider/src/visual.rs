//! The desktop producer selects a frame codec, independently of model selection.
use crate::{
    backend::RawFrame,
    frame_ring::encode_jpeg_base64,
    protocol::{DisplayInfo, VisualEncoding, VisualFrameGeometry},
};
use base64::{Engine, engine::general_purpose::STANDARD};

pub fn select_encoding(offers: Option<&[VisualEncoding]>) -> Option<VisualEncoding> {
    match offers {
        None => Some(VisualEncoding::Jpeg),
        Some(list) if list.len() <= 8 => list
            .iter()
            .copied()
            .find(|codec| matches!(codec, VisualEncoding::Jpeg | VisualEncoding::Rgba8)),
        _ => None,
    }
}

pub fn fit_size([w, h]: [u32; 2], limit: u32) -> Option<[u32; 2]> {
    if w == 0 || h == 0 {
        return None;
    }
    let longest = w.max(h);
    if longest <= limit {
        return Some([w, h]);
    }
    let scale = limit as f32 / longest as f32;
    Some([
        ((w as f32 * scale).round() as u32).max(1),
        ((h as f32 * scale).round() as u32).max(1),
    ])
}

pub fn matching_display<'a>(
    frame: &RawFrame,
    displays: &'a [DisplayInfo],
) -> Option<&'a DisplayInfo> {
    let mut matches = displays
        .iter()
        .filter(|d| d.display_id == frame.display_id && !d.logical_size.contains(&0));
    let display = matches.next()?;
    matches.next().is_none().then_some(display)
}

pub fn geometry(
    frame: &RawFrame,
    display: &DisplayInfo,
    encoded_size: [u32; 2],
) -> VisualFrameGeometry {
    VisualFrameGeometry {
        display_id: frame.display_id.clone(),
        origin_logical_xy: display.origin_logical_xy,
        logical_size: display.logical_size,
        capture_size: [frame.width, frame.height],
        encoded_size,
    }
}

/// Remaps a point in the captured/encoded stream to compositor logical coordinates.
/// Bounds are half-open; unrelated or out-of-bounds coordinates are never clamped.
pub fn map_to_logical(
    geom: &VisualFrameGeometry,
    point: [f64; 2],
    source_size: [u32; 2],
) -> Option<[f32; 2]> {
    if geom.logical_size.contains(&0) {
        return None;
    }
    let mut mapped = [0.0; 2];
    for axis in 0..2 {
        let extent = f64::from(source_size[axis]);
        if !point[axis].is_finite() || point[axis] < 0.0 || point[axis] >= extent {
            return None;
        }
        mapped[axis] = (f64::from(geom.origin_logical_xy[axis])
            + point[axis] * f64::from(geom.logical_size[axis]) / extent)
            as f32;
    }
    Some(mapped)
}

pub fn cursor_local(display: &DisplayInfo, global: [f32; 2]) -> Option<[f32; 2]> {
    let mut local = [0.0; 2];
    for i in 0..2 {
        local[i] = global[i] - display.origin_logical_xy[i] as f32;
        if !local[i].is_finite() || local[i] < 0.0 || local[i] >= display.logical_size[i] as f32 {
            return None;
        }
    }
    Some(local)
}

pub fn encode(
    frame: &RawFrame,
    codec: VisualEncoding,
    max_edge_px: u32,
) -> anyhow::Result<([u32; 2], String)> {
    let expected = (frame.width as usize)
        .checked_mul(frame.height as usize)
        .and_then(|n| n.checked_mul(4))
        .ok_or_else(|| anyhow::anyhow!("invalid frame size"))?;
    anyhow::ensure!(
        expected == frame.rgba.len() && expected > 0 && expected <= 128 * 1024 * 1024,
        "invalid RGBA frame"
    );
    let cap = match codec {
        VisualEncoding::Jpeg => max_edge_px.clamp(64, 1024),
        VisualEncoding::Rgba8 => max_edge_px.clamp(64, 512),
        VisualEncoding::H264 => anyhow::bail!("H.264 encoder unavailable"),
    };
    let size = fit_size([frame.width, frame.height], cap)
        .ok_or_else(|| anyhow::anyhow!("invalid image size"))?;
    if codec == VisualEncoding::Jpeg {
        return Ok((size, encode_jpeg_base64(frame, cap, 75)?));
    }
    if [frame.width, frame.height] == size {
        return Ok((size, STANDARD.encode(&frame.rgba)));
    }
    let mut out = Vec::with_capacity((size[0] * size[1] * 4) as usize);
    for y in 0..size[1] {
        let sy = (u64::from(y) * u64::from(frame.height) / u64::from(size[1])) as usize;
        for x in 0..size[0] {
            let sx = (u64::from(x) * u64::from(frame.width) / u64::from(size[0])) as usize;
            let i = (sy * frame.width as usize + sx) * 4;
            out.extend_from_slice(&frame.rgba[i..i + 4]);
        }
    }
    Ok((size, STANDARD.encode(out)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame() -> RawFrame {
        RawFrame {
            width: 1200,
            height: 800,
            rgba: vec![64; 1200 * 800 * 4],
            captured_at_us: 42,
            display_id: "left".into(),
        }
    }
    fn left() -> DisplayInfo {
        DisplayInfo {
            display_id: "left".into(),
            origin_logical_xy: [-800, -60],
            logical_size: [800, 500],
            physical_size: [1200, 800],
            scale_factor: 1.5,
            primary: false,
        }
    }

    #[test]
    fn frame_identity_wins_over_primary_and_maps_each_axis_without_guessing() {
        let f = frame();
        let l = left();
        let displays = [
            DisplayInfo {
                display_id: "right".into(),
                primary: true,
                ..l.clone()
            },
            l.clone(),
        ];
        let d = matching_display(&f, &displays).unwrap();
        assert_eq!(d, &l);
        let g = geometry(&f, d, [600, 400]);
        assert_eq!(
            map_to_logical(&g, [300., 200.], g.encoded_size),
            Some([-400., 190.])
        );
        assert_eq!(
            map_to_logical(&g, [600., 400.], g.capture_size),
            Some([-400., 190.])
        );
        assert_eq!(cursor_local(&l, [-400., 190.]), Some([400., 250.]));
        assert!(map_to_logical(&g, [600., 200.], g.encoded_size).is_none());
        assert!(cursor_local(&l, [100., 190.]).is_none());
        assert!(map_to_logical(&g, [f64::NAN, 100.], g.capture_size).is_none());
        assert!(matching_display(&f, &[l.clone(), l]).is_none());
    }

    #[test]
    fn legacy_jpeg_and_explicit_rgba_are_bounded_and_h264_is_not_silently_substituted() {
        assert_eq!(select_encoding(None), Some(VisualEncoding::Jpeg));
        assert_eq!(select_encoding(Some(&[VisualEncoding::H264])), None);
        assert_eq!(
            select_encoding(Some(&[VisualEncoding::H264, VisualEncoding::Rgba8])),
            Some(VisualEncoding::Rgba8)
        );
        let f = frame();
        let (size, pixels) = encode(&f, VisualEncoding::Rgba8, 1024).unwrap();
        assert_eq!(size, [512, 341]);
        assert_eq!(
            STANDARD.decode(pixels).unwrap().len(),
            (size[0] * size[1] * 4) as usize
        );
        let (_, jpeg) = encode(&f, VisualEncoding::Jpeg, 1024).unwrap();
        assert!(STANDARD.decode(jpeg).unwrap().starts_with(&[255, 216]));
        assert!(encode(&f, VisualEncoding::H264, 1024).is_err());
    }
}
