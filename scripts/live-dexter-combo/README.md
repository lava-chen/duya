# Synthetic Generation + Dexter proof

Runs one text-only synthetic fixture through Duya ModelRuntime, checks an exact finite output, and passes its mapped color to the existing guarded local Dexter prediction smoke. No screen, mic, credentials in output, arbitrary user text, or OS input, and no route fallback. The two stages run sequentially; Dexter still checks independent RAM/VRAM headroom. This checks composition, not Skydive latency or steering accuracy.

Build Duya AI and Client packages first. Use an existing ready account for the chosen route; the runner cannot create or refresh credentials. Run ONLY after the model backend is already up and the checkpoint/Python environment are ready. The explicit Codex route sends synthetic text to the connected account; local Qwen must already be serving localhost.

```bash
node scripts/live-dexter-combo/run.mjs local-qwen <account-id> ~/.duya \
  <pinned-dexter-source> <python3.13> <verified-checkpoint>
```

Use `--generation-only` in place of the last three arguments to validate routing separately. A success in this mode does not prove Dexter ran. Model output is accepted only when it is exactly `RED` or `BLUE` after trimming. Only the corresponding locally generated frame and a mapped fixed instruction reach Dexter; a provider's raw model output is not sent to the local motor model.

To avoid a second model call while waiting for CUDA, redirect a successful
`--generation-only` run to a temporary private JSONL file, then replay just
its finite plan:

```bash
node scripts/live-dexter-combo/run.mjs --resume <saved-jsonl> \
  <pinned-dexter-source> <python3.13> <verified-checkpoint>
```

Both legal choices are kept; the fixture expects blue and records that target
separately, so a red answer is not silently rewritten. Replay validates the
local result format. It is not a cryptographic provider receipt or authorization.

## Visual target accuracy (prediction only)

`accuracy.mjs` creates small synthetic UI scenes and scores geometric hits
against annotated controls. Its virtual cursor feeds back the last predicted
position without sending any input to the OS. It does not wait to play each
action at 30 Hz; the timings are **inference request round trips**, not
desktop end-to-end latency. A left-button probability over 0.5 is scored as a
predicted press, consistent with this pinned checkpoint's play setting.
The last two trials remove the requested control entirely to test false
activation. Repeat fixtures change positions, and there are three starting
cursor positions. These are small QA cases, not population accuracy estimates.

```bash
d="$HOME/.cache/duya-live/dexter-d0599e34"
out="$(mktemp -d)"
node scripts/live-dexter-combo/accuracy.mjs "$out" "$d/source" \
  "$d/source/src/server/.venv/bin/python" "$d/model"
# Optional: one genuine Codex Generation call. Sends only the generated QA JPEG.
node scripts/live-dexter-combo/vision-qa.mjs "$out" "$HOME/.duya"
node scripts/live-dexter-combo/accuracy.mjs "$out/composed" "$d/source" \
  "$d/source/src/server/.venv/bin/python" "$d/model" "$out/generation.json"
cmp "$out/scene-5.jpg" "$out/composed/scene-1.jpg"
```

The combined mode uses the finite label and side from the vision result to
form Dexter's instruction; it does not send a click. The `cmp` confirms that
the vision and motor tests used the same image. The visual tests do not use
the real desktop screen, prove production Live integration, or verify typing.

### 2026-12-17 Fedora RTX 5060 Ti run

- 8/8 first predicted presses hit the annotated target; 2/8 trajectories
  intersected the target in the first chunk. All first presses came in 1–3
  chunks. In 2/2 target-absent cases the first predicted press hit the
  *other* text field, not a refusal. These were virtual outcomes.
- 24 action requests: 105.7–113.4 ms round trip, median 107.0 ms.
  CUDA torch peak allocation: 2,263.5 MiB. Duplicates and prior-episode
  chunks were rejected by the adapter; that is not an in-flight GPU
  cancellation test.
- One true Luna Generation call identified `Search projects | RIGHT` in
  the shuffled layout in 2,433 ms. With the same JPEG and its label + side,
  Dexter's first predicted press was (822,506), inside the expected
  rectangle x=[751,896), y=[483,522); request round trip 105.9 ms.
- A separate real-Kernel Xvfb/Electron regression passed: trusted pointer
  and focus events, exact text in the intended input, neighboring input
  unchanged, and revoked grants deny later operations. That test uses
  fixture actions, not Dexter output. GNOME daily-desktop acceptance
  remains open.
