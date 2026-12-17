# Isolated Duya Live control demo
Run `./node_modules/.bin/electron scripts/live-control-demo/main.cjs` on Fedora
with Xvfb, xauth, xdotool and ImageMagick installed, and one ready Duya OpenAI
Codex account. Type `在搜索框输入 hello` and authorize once. Luna receives the
user's submitted text and the synthetic fixture's snapshot. A fixed, allowed
operation moves the real X11 pointer and types using XTest, after visual model
confirmation and live focus validation. Trusted browser events and the exact
field values are checked before reporting success.

The spawn verifies the private Xvfb process, display identity and authority
file before taking any snapshot or sending any input. There is no fallback to
the host display. Esc in the demo, Stop or window close cancel/close this
one-shot session; input already posted is not undone. No desktop audio,
host screenshots, host input, tool inventory, or Live Harness/Kernel route
is exposed by this specific standalone demo. This is not GNOME/Wayland input
or physical-input takeover acceptance.
