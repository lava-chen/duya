# Duya Live Runtime Integration

## What is wired

The new Live paths use an explicitly mounted, local Kernel inference resource. Harness requests do not contain an actor ID, provider API key, account, or model endpoint. The Kernel authenticates the Harness connection and forwards its actor/epoch through a dedicated local Host owner connection. Mounting does not grant access. Each reviewed route needs a separate exact grant.

| Mode | Model lane | What the current real-Kernel fixture proves |
| --- | --- | --- |
| Standard | Typed Generation, text-only at this ingress | A real Live Harness invokes the selected Generation provider and receives text with no desktop lease. |
| Realtime | Persistent typed Realtime | A real Live Harness opens, sends synthetic audio, image and text, reads and closes through the same coordinator; no desktop lease in observe mode. |
| Hybrid | Both explicit routes with independent grants | A real Live Harness sends synthetic audio, image and text, receives Realtime text and requests a Generation plan under two disjoint grants. Generation output cannot dispatch input and is ignored if the goal version changes. |

The transport has bounded frame limits, one pending read, lease cleanup on idle, revocation or owner loss, and no replays of stale turns. Persistent means a logical session across calls, not automatic restoration of a vendor socket after a process crash or replay of media. An explicitly opted-in Harness launcher can set `DUYA_LIVE_MODEL_MODE=standard|realtime|hybrid` plus `DUYA_LIVE_GENERATION_RESOURCE` and/or `DUYA_LIVE_REALTIME_RESOURCE`. The launcher still must mount the Host with reviewed routes and give this actor exact grants. The CLI opt-in runs observation-only and accepts `live.text` / `live.stop`; it does not register providers or open consent dialogs itself. The [Desktop workbench](live-workbench.md) is an independent, opt-in, read-only Host surface. It does not mount these Kernel routes.

This local owner route assumes same-UID administrators and the Kernel control socket are trusted. It is not exposed as a browser WebSocket/renderer operation. The driver does not automatically replay interrupted data sessions.

## Evidence

```sh
cargo build -j1 --manifest-path kernel/Cargo.toml -p kerneld --bin duya-kerneld
npm run -w @duya/client build
npm run -w @duya/agent-live build
node kernel/scripts/run-model-inference-ingress-e2e.mjs
node kernel/scripts/run-live-runtime-e2e.mjs
npm run check
```

The Kernel and spawned Harness processes are real. The provider functions in the integration tests are deterministic fixtures, not cloud or local model calls. The local Dexter probe uses the official pinned checkpoint and only synthetic images; its result is reported independently. Screen capture, actual OS input, and human preemption on the GNOME desktop remain separate acceptance gates. The Fedora preflight found no readable physical input devices, and therefore does not permit native control. No credentials or unrelated desktop contents are copied as evidence.

## Reference, not implementation

[Skydive](https://openai.com/index/meet-skydive/) documents prioritizing user input and handling screen/audio privately. [Freefall](https://github.com/walidboulanouar/freefall) separates its planner, realtime, decisions and optional pointer lanes. Duya borrows the separation and fast preemption requirement, not the vendors, native bindings or transport. A prediction is never a keyboard/mouse permission or proof that an action succeeded.
