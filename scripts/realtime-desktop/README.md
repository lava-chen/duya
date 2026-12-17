# Duya Live

The Desktop app menu now opens **Duya Live**. The isolated launcher uses the same
workbench and supports a local clock, text, window questions, Gemini Live and
Hybrid. See [the implementation and validation guide](../../docs/live-workbench.md).

Build the workspaces before starting. The clock needs no account. Only the
sample clock can receive local pause and resume commands. No OS control
is requested. Real model routes require explicit selection and may incur charges.

```sh
npm run electron:build
./node_modules/.bin/electron scripts/realtime-desktop/main.cjs --workbench
```

Without a flag the launcher opens the text fixture. Use `--gemini` to
preselect Gemini Live. Enable microphone input separately before sharing.
The network routes require a new grant per window session.

## Observe a single synthetic window offline

From the repository root:

```sh
./node_modules/.bin/electron scripts/realtime-desktop/observe.cjs
env -u WAYLAND_DISPLAY xvfb-run -a node scripts/realtime-desktop/observe-smoke.cjs
```

Select **允许本次共享「Duya · 测试时钟」** and click **开始观察**. The preview
shows a running clock. Stop clears the stream and resets consent; closing the
clock ends the video stream. Restart the demo to recreate a closed clock.
This separate entry uses Electron display media pinned to the sample's
WebFrameMain, not a desktop source list. It has no microphone, model IPC,
network route or desktop input. It tests the local observation UX only, not
the Wayland portal, PipeWire, a third-party application or Live Harness.

## Real text conversation using the existing Duya account

```sh
./node_modules/.bin/electron scripts/realtime-desktop/main.cjs --luna-text
```

After clicking **开始文字对话**, only explicitly submitted text is sent to
GPT-6 Luna over the existing OpenAI Codex account route. This mode never
opens screen, microphone or keyboard/mouse access, and is not a Realtime
or Live Harness session. It fails instead of falling back to fixture mode
if the local account is unavailable. Conversations are held in memory.
