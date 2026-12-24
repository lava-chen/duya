# Phase 2.5: separate an actual Fedora run from fixtures

The parser in this directory is offline and does not start an Actor, model,
portal, screen capture, microphone, or input injector. Its tests are fixtures,
not proof of platform support.

## Preflight on the target machine

- Record OS/session/GNOME version, commit, real backend identity, monitor scale,
  PipeWire and portal status, and which preemption route is actually available.
  Provider readiness cannot be inferred from a socket existing.
- Start in a separate non-sensitive GNOME Wayland test login/VM and use a clean
  browser profile with only local B5 and B1 benchmark pages. Share only the
  disposable test window/display after an explicit user gesture. Do not arrange
  webcam/mic/network access unless validating those separately, with consent.
- Confirm the provider mounts into the isolated Kernel and the scoped Live
  Actor binds to it, and prove observations came from PipeWire rather than a
  fallback mock. The dev script presently preflights and starts daemons; it
  does not itself mount the provider or launch benchmark jobs.
- Require a working, explicitly tested stop route before any real input action.
  Fallback overlay signal is distinct from physical evdev; never change group
  membership or install/enable an extension during preflight. On this checked
  machine GNOME 51.2 / Wayland, PipeWire, portal, and GStreamer are present, but
  the GNOME overlay is absent and no input event device is readable to the
  current user. No real mutation test was run.
- Record platform and launch configuration once per run, and label mock,
  direct cursor driver, and live actor runs separately. A no-op/timeout/unknown
  must stay in the denominator, not be omitted from latency samples silently.

## Defect regression (independent of hardware)

```sh
npm run kernel:build
node kernel/scripts/run-provider-receipt-e2e.mjs
npm run typecheck --prefix agents/live
npm exec -- vitest run agents/live/src/engine
cargo test --manifest-path agents/live/native/desktop-provider/Cargo.toml
```

The UDS test uses a disposable provider and verifies the real Kernel journal:
a completed side effect whose receipt is lost or malformed stays `UNKNOWN`;
retrying its key does not dispatch again. A read failure, a pre-connect
failure, a correctly framed provider rejection, and a confirmed receipt
remain distinct. Existing historical `FAILED` entries are not retroactively
reclassified because the original transport phase may no longer be known.

After an ambiguous outcome or preemption, the Live coordinator stops the
control generation, invalidates stale pending responses and does not acquire
a new lease automatically. Observation cannot prove the absence of a prior
effect. The native input routes reject mutations if no physical monitor is
available; readiness never grants access by changing OS permissions.

## Real acceptance after the stop control is verified

1. Validate read-only screenshots on non-sensitive synthetic pixels. Keep
   dimensions/timestamps and an on-device assertion, not images or audio.
2. Validate scoped behavior on a disposable synthetic UI and validate denial
   outside that scope. Use local synthetic stimuli only. Compare provider
   outcome with an independently observed state change in the benchmark page.
3. On the test desktop, trigger the agreed physical stop control while input
   is in flight. Record trigger observed by the hardware listener, release of
   emulated inputs acknowledged, no later input from that generation, and the
   Kernel effect outcome separately. Verify stale-fence denial after stop
   and that any possibly applied mutation stays unknown pending evidence.
4. Run B5 and B1 at fixed seeds/size/refresh rate, with several fresh sessions;
   save per-trial/attempt counts, failed/missing receipts, and p50/p95, not just
   a selected successful run. Keep fixture and real runs separate, include
   enough samples for a useful p95, and label the number of measured events.

Use a common monotonic timing source for the hardware-stop measurement or
measure both endpoints from a single test observer. Do not subtract the
wall-clock capture timestamp, browser performance clock, and Actor log clock
from one another. For visual trigger timing, the browser callback used by B5
is a rendering proxy, not a photodiode measurement. B1 measures benchmark
spawn-to-hit and misses, not provider input latency.

## Report existing telemetry and benchmark outputs

```sh
node --test agents/live/benchmarks/phase25-report.test.mjs
node agents/live/benchmarks/phase25-report.mjs browser /path/B5.json /path/B1.json
node agents/live/benchmarks/phase25-report.mjs telemetry /path/telemetry.jsonl SESSION_ID
node agents/live/benchmarks/phase25-report.mjs receipts /path/receipts.jsonl
```

Receipt JSONL is an evaluator-owned export, one unique probe per line:
`{"probe_id":"probe-1","receipt":{"code":"EFFECT_UNKNOWN","details":{"committed_input_count":1}}}`.
For a successful RPC use the native action result as the `receipt` object.
Neither an RPC result nor an emitted input proves a UI change happened.

Old `preempt_stop` is Actor handler duration; new `preempt_abort_signaled`
measures Actor handler entry to abort signal. Neither is
hardware-trigger-to-input-release.
`frame_delta.t_capture_us` is a timestamp, not capture duration. The reporter
leaves physical latency null and does not certify a backend. A real signed or
independently observed run record is separate from these summaries.
