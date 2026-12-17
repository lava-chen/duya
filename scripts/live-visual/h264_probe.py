#!/usr/bin/python3
"""Local synthetic media only. No desktop source, vendor transport or input device."""
import json
import re
import time
from dataclasses import dataclass

import gi

gi.require_version("Gst", "1.0")
from gi.repository import Gst

Gst.init(None)
WIDTH, HEIGHT, FPS, GOP, COUNT = 160, 96, 10, 4, 12
STEP = Gst.SECOND // FPS
SIZE = WIDTH * HEIGHT * 4
RAW = f"video/x-raw,format=RGBA,width={WIDTH},height={HEIGHT},framerate={FPS}/1"
AVC = f"video/x-h264,stream-format=byte-stream,alignment=au,framerate={FPS}/1"


@dataclass(frozen=True)
class Frame:
    pts: int
    duration: int
    data: bytes
    delta: bool = False


def pattern(i):
    # Moving white stripe; frame-specific location catches stale decoded content.
    row = b"".join(bytes([235 if 8 + i * 12 <= x < 24 + i * 12 else 16] * 3 + [255])
                   for x in range(WIDTH))
    return Frame(i * STEP, STEP, row * HEIGHT)


def transform(caps, elements, frames, *, latest=False):
    # Nonblocking source with one accepted frame at a time. The pressure test
    # deliberately stalls the raw consumer, never the compressed H.264 stream.
    if latest and (caps != RAW or elements != "identity"):
        raise ValueError("dropping is restricted to raw input")
    pipe = Gst.parse_launch(
        f"appsrc name=src format=time max-buffers=1 block=false caps={caps} ! "
        f"{elements} ! appsink name=sink sync=false max-buffers=1 "
        f"drop={'true' if latest else 'false'} wait-on-eos=false"
    )
    src, sink = pipe.get_by_name("src"), pipe.get_by_name("sink")
    bus = pipe.get_bus()
    deadline = time.monotonic() + 3

    def check():
        error = bus.pop_filtered(Gst.MessageType.ERROR)
        if error:
            raise RuntimeError(error.parse_error())
        if time.monotonic() >= deadline:
            raise TimeoutError("GStreamer stalled")

    def pull():
        while True:
            sample = sink.emit("try-pull-sample", 20 * Gst.MSECOND)
            if sample:
                b = sample.get_buffer()
                if not 0 < b.get_size() <= SIZE * 2:
                    raise ValueError("unexpected sample size")
                return Frame(b.pts, b.duration, b.extract_dup(0, b.get_size()),
                             b.has_flags(Gst.BufferFlags.DELTA_UNIT))
            check()
            if sink.get_property("eos"):
                raise ValueError("early EOS")

    output = []
    try:
        pipe.set_state(Gst.State.PLAYING)
        for frame in frames:
            while src.get_property("current-level-buffers"):
                check()
                time.sleep(0.001)
            b = Gst.Buffer.new_allocate(None, len(frame.data), None)
            b.fill(0, frame.data)
            b.pts, b.duration = frame.pts, frame.duration
            if frame.delta:
                b.set_flags(Gst.BufferFlags.DELTA_UNIT)
            if src.emit("push-buffer", b) != Gst.FlowReturn.OK:
                raise RuntimeError("push failed")
            if not latest:
                output.append(pull())
        if src.emit("end-of-stream") != Gst.FlowReturn.OK:
            raise RuntimeError("EOS failed")
        end = bus.timed_pop_filtered(max(0, int((deadline - time.monotonic()) * Gst.SECOND)),
                                     Gst.MessageType.EOS | Gst.MessageType.ERROR)
        if not end:
            raise TimeoutError("EOS stalled")
        if end.type == Gst.MessageType.ERROR:
            raise RuntimeError(end.parse_error())
        if latest:
            output.append(pull())
        if sink.emit("try-pull-sample", 0) or not sink.get_property("eos"):
            raise ValueError("unexpected extra sample or missing EOS")
        return output
    finally:
        pipe.set_state(Gst.State.NULL)


def validate(frames):
    if len(frames) != COUNT:
        raise ValueError("missing frame")
    keys = []
    for i, f in enumerate(frames):
        if (f.pts, f.duration) != (i * STEP, STEP):
            raise ValueError("timestamp discontinuity")
        types = {nal[0] & 31 for nal in re.split(rb"\x00\x00\x00?\x01", f.data)[1:] if nal}
        if 5 in types:
            if not {7, 8} <= types or f.delta:
                raise ValueError("IDR needs SPS, PPS and keyframe flag")
            keys.append(i)
        elif 1 not in types or not f.delta:
            raise ValueError("unexpected non-IDR")
        if not keys or i - keys[-1] >= GOP:
            raise ValueError("overdue IDR")
    return keys


def run():
    codecs = {}
    for name in ["openh264enc", "openh264dec"]:
        factory = Gst.ElementFactory.find(name)
        if not factory:
            raise RuntimeError(f"{name} unavailable; no implicit fallback")
        plugin = factory.get_plugin()
        codecs[name] = [plugin.get_filename(), plugin.get_version()]
    raw = [pattern(i) for i in range(COUNT)]
    if transform(RAW, "identity", raw, latest=True) != [raw[-1]]:
        raise ValueError("raw backlog not reduced to latest frame")
    start = time.monotonic()
    encoded = transform(RAW, "videoconvert ! video/x-raw,format=I420 ! "
                        f"openh264enc gop-size={GOP} multi-thread=1 "
                        "scene-change-detection=false enable-frame-skip=false", raw)
    keys = validate(encoded)
    decoded = transform(AVC, "h264parse ! openh264dec ! videoconvert ! " + RAW, encoded)
    elapsed = time.monotonic() - start
    errors = []
    for src, out in zip(raw, decoded, strict=True):
        if (out.pts, out.duration, len(out.data)) != (src.pts, src.duration, SIZE):
            raise ValueError("invalid decoded metadata")
        errors.append(sum(abs(a - b) for a, b in zip(src.data, out.data)) / SIZE)
    if max(errors) > 5:
        raise ValueError("decoded pattern mismatch")
    return dict(codecs=codecs, frames=len(decoded), idr_indices=keys, step_ns=STEP,
                max_rgba_mae=max(errors), encoded_bytes=sum(len(f.data) for f in encoded),
                raw_backlog_kept=1, roundtrip_ms=round(elapsed * 1000, 2))


if __name__ == "__main__":
    print(json.dumps(run(), indent=2))
