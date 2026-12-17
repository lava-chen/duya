# Duya Live: offline H.264 feasibility probe

Run on Fedora with system PyGObject, GStreamer (1.20+), app, videoconvert,
h264parse and the OpenH264 encoder and decoder already installed:

```sh
cd scripts/live-visual
timeout 12s /usr/bin/python3 -B h264_probe.py
timeout 12s /usr/bin/python3 -B test_h264_probe.py -v
```

No capture, files containing frames, microphone, input injection, GPU codec,
model or network. The source is 12 synthetic 160×96 RGBA frames with a moving
stripe at 10 fps **media time**, not real-time wall-clock pacing. Codec absence
is an error, not a fallback. The CPU pipeline is RGBA → I420 → openh264enc
(1 thread) → Annex B access units → h264parse → openh264dec → RGBA.
The probe checks every timestamp and duration, SPS/PPS on IDRs, maximum
four-frame GOP, delta flags, frame count and per-frame mean absolute RGBA
error ≤ 5/255. The local elapsed time includes pipeline setup and teardown;
it is not a desktop latency or throughput benchmark.

The pressure check withholds raw reads until EOS and requires only the newest
raw frame to survive a one-buffer sink. The codec path instead feeds one
frame per output, with bounded waits and no encoded drops. A production sender
must handle discontinuities by restarting at a decodable IDR with parameter
sets rather than silently losing reference frames. This does **not** demonstrate
network backpressure, provider compatibility, permission handling or live
desktop performance. It registers no new capability.
