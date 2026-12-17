# Coding responsiveness and Kernel/Host benchmarks

## First visible work

In a new Coding chat, submit starts the existing working animation while the draft remains available. Trusted workspace tools can warm up during composition. Submission rechecks workspace trust, model availability, permissions and attachment readiness. The session must subscribe before sending so early events can arrive.

Record a Performance trace in the renderer. The User Timing measure `duya.coding.submit-to-first-output-dom` starts at submit, before model activation, and ends at the first nonempty model, tool group or assistant node committed to the active timeline. Only the latest measurement is retained. Check for a new entry on each run. The indicator and user echo do not count. A provider may produce text directly or provide no streamed reasoning. The measure includes any interactive delay during launch. It does not measure physical display time, model prefill or decode separately.

For responsiveness tests, use a preselected workspace and fixed model, effort, permissions, prompt, budget and repository revision. Separate cold and warm runs. Report missing first outputs and failed tasks alongside median and P95 latency. Inspect frame gaps during sustained output, scrolling and cancellation at the same display refresh rate. The Coding shell forwards the start of a stream, first thinking/text, new tool and durable changes immediately. It batches notifications for continued deltas by animation frame. The underlying store receives every delta.

## Repeatable local baseline

Run from the repository root with Rust and npm dependencies installed. Use fresh file names.

```sh
npm run perf:kernel-host -- 50 /tmp/duya-before.json
# Repeat after changing the implementation on the same machine
npm run perf:kernel-host -- 50 /tmp/duya-after.json /tmp/duya-before.json
node --test scripts/performance/score.test.mjs sdk/typescript/packages/client-sdk/test/*.test.mjs
```

Use the workspace debug binary with DUYA_KERNELD_BIN unset. Keep the same machine, power mode and load. Each trial uses a new temporary data directory, full durability and a Unix socket. It starts the daemon via the Host, registers and spawns a deterministic Node harness, subscribes, sends one message and waits for terminal commit. It then reconnects the client, verifies the latest entry and checks all 64 Unicode payloads in the snapshot. Reconnection leaves the daemon running. Build, directory creation and cleanup are outside timed work.

Score = 100 × candidate successes per minute / baseline successes per minute. Time includes failed attempts. Any failed fixture invalidates the score and returns a failing exit status. Comparisons require the same configuration and sample count. P50 and P95 use nearest ranks of passing trials. P95 increases are flagged even if small. Repeat runs before interpreting noise. Stage durations include IPC and serialization.

The reusable `taskEfficiency(samples)` function in [score.mjs](../scripts/performance/score.mjs) expects one record per serial task with boolean `ok` from an acceptance test and elapsed `total` in milliseconds. Optional `costMicrosUsd`, `inputTokens` (including cached input), `cachedInputTokens` and `outputTokens` must include retries and delegated work exactly once. Missing data yields null for the affected metric. For concurrent tasks use batch wall time instead of summing overlapping durations. Keep cost and throughput separate and require equivalent quality before accepting a speedup.

## Local observation on 2026-12-16

Linux x64, i5-14600KF, Node 26.13.0, debug Kernel, working tree based on ee238028f. Two sequential sets of 50 trials each passed 50/50.

| Metric | Before | After |
| --- | ---: | ---: |
| Host ready P50 ms | 41.95 | 29.73 |
| Latest entry P50 ms | 4.66 | 0.91 |
| Full snapshot P50 ms | 18.49 | 18.43 |
| End-to-end P50 ms | 121.16 | 96.08 |
| End-to-end P95 ms | 143.15 | 115.98 |
| Successful trials/min | 480.97 | 618.85 |
| Relative score | 100 | 128.67 |

These are combined changes in a synthetic cold-start scenario. The measurements do not isolate individual effects or establish changes to model quality, interactive frame rate, real Coding latency, token use or cost.
