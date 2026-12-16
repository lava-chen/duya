# Continuous compaction benchmark protocol

No benchmark flag is a production default. Keep changes in this evaluation
directory. A synthetic probe is not an Agent success-rate estimate.

## P0: real checkpoint and cache controls

Capture a reproducible point from an actual Coding run before the next user
message: repository commit, sanitized dirty diff and tool artifacts, journal
boundary, user constraints and corrections, remaining task, and hidden tests.
Keep private inputs out of Git; version the manifest, fixture hashes and grader
version. Rebuild a separate sandbox for each run from the same fixture. Record
model, runtime revision, seed if supported, tools, grants, execution limits, and
continuation prompt. Never replay external side effects to reconstruct state.
Use actual Agent continuation rather than read-only question answering.

Run paired Full, Sliding, L1-only and default L1+L2. Full is ineligible when the
measured history + tools + output reserve cannot fit; do not silently truncate.
Keep production artifact references accessible for L1 and count authorized
re-reads. Randomize arm order across checkpoints and pair repetitions. Report
the task as the statistical unit. Score hidden tests, exact constraints/decision
reversals, invented facts, format, and redundant calls separately. Do not force
the next checkpoint's expected answer into the trajectory.

For each arm, run cold and warm independently and record how warming was done.
The cold state must not share a retained prefix, but the model weights should
already be resident. A warm state must share the exact rendered prefix (including
tools and system instructions), with a known priming request and usage evidence.
A second request is not evidence of a cache hit. Store invalid pairs as failures
of the experimental setup, not zero cache effect. Keep quality trials distinct
from short exact-output cache probes. Vary cache lifetime separately from cache
temperature.

## P1: context size and summary budget

8K, 32K, 128K mean measured input sizes, not the configured maximum window.
For the causal scale sweep, insert older representative observations while
holding the underlying task and key facts fixed, and verify sizes from provider
usage. Use a separate natural-size cohort of real long sessions to check whether
the synthetic scaling generalizes. Use the same model/runtime where possible;
if a 128K run requires another backend, report it as a separate cohort, not as
the next point on the same curve. Record actual size, output reserve, and prompt
components. Compare quality and cumulative cost at turns 1/3/5/10; report first
and sustained crossover, and no-crossover runs. Change summary budgets from
512 through 4096 one factor at a time. Report truncations and invalid summaries
instead of scoring them as successful compaction.

## P2/P3: dispatch, model, repeated epochs

Use monotonic request and task timestamps. Per call save prompt/output/cached
tokens, provider-prefill and decode durations when exposed, API total, and TTFT.
For real Agent runs, separately record foreground waiting for a usable compacted
view and end-to-end task completion. Count cancelled and stale speculation in
resource cost; don't sum overlapping calls to estimate wall time. Report
provider-billed cost only when actual rates or receipts are known; otherwise
report units and an explicitly labeled sensitivity calculation. Quantify whether
precompute is ready, joins, falls back, or is discarded.

Hold the continuation model (Qwen4 initially) fixed for the summary-model
comparison; vary Qwen4 vs Luna with identical input, output ceiling and grader.
Keep Luna continuation trials separate as a distinct factor. A native Luna
subagent can verify the facts qualitatively; quantitative model comparisons
need an authorized endpoint with matched requests, usage and timings. A
single handoff probe without usage cannot estimate dollar cost or latency.

Evaluate factual and task-state loss after 1/3/5 genuine compaction epochs.
A dynamic strategy should first be replayed offline against held-out task
traces. Separate "must compact to fit" from "optional compaction could pay
back," and don't optimize the former away.
