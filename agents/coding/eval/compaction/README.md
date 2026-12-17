# Coding context compaction benchmark

## Local pilot

Build the Coding package first. Run the model endpoint on loopback, then run:

```sh
DUYA_EVAL_ENDPOINT=http://127.0.0.1:18881/v1/chat/completions \
DUYA_EVAL_MODEL=qwen4-35b-a3b-compact \
DUYA_EVAL_OUTPUT=/tmp/duya-compaction-pilot.jsonl \
node agents/coding/eval/compaction/pilot.mjs

node agents/coding/eval/compaction/pilot.mjs --replay \
  agents/coding/eval/compaction/results/qwen4-pilot.jsonl
```

The evaluator requires Linux with bubblewrap. Generated code runs without a user
workspace, credentials or network. The deterministic fixture is a synthetic
rain-alert implementation task with an obsolete threshold and a one-shot
calibration receipt. All four groups share the same continuation model and test
oracle. No real conversation data is used.

| Group | Hidden unit tests | Continuation input tokens | Total input + output tokens |
| --- | ---: | ---: | ---: |
| Full context | 8/8 | 1658 | 1728 |
| Sliding window | 3/8 | 111 | 171 |
| Observation mask proxy | 3/8 | 240 | 352 |
| Snapshot proxy | 8/8 | 636 | 4291 |

The snapshot itself cost 3048 input and 525 output tokens. The local provider
reported zero cached input tokens. These are provider usage counts and raw
unweighted tokens, not a price estimate. One checkpoint, one repeat, eight
assertions of the same task, temperature 0, an 8192-token configured Strata
window, and a local Qwen4-35B-A3B-Compact build. The input token scope for this
pilot is the evaluator prompt, not a production Agent request that also carries
tool schemas. The L1 proxy uses the production mask renderer with no artifact
retrieval; the L2 proxy uses the production snapshot prompt, not the full
automatic policy, tail planner or pinned-message projection.

A separate continuity smoke reused the existing real Kernel + Coding fixture,
replacing its canned snapshot response with actual local-model inference. It
produced a structured v1 snapshot (synchronous; 10.328 s at the compaction
operation) and passed the existing continuation-after-restart assertions.
Other Agent turns stayed scripted. Its raw provider response and the smoke
output are retained separately.

## Next benchmark gate

Use paired, sanitized real Coding checkpoints with the same repository state,
continuation prompt, model/seed, tool grants and turn budget. Replay the full
session runtime under four ablations (full only when it fits, sliding, L1,
default L1+L2). For L1, preserve production artifact references and authorized
re-reads. Protect checkpoint data and strip credentials before saving any real
case. Use hidden tests and state checks, with exact fact/correction/constraint
oracles. Pin the commit, model weights/version, budgets and independent task
IDs in each run. Report task-level pass rate, exact fact retention, wrong or
invented facts, redundant calls, and cumulative input/output usage by request
type. Treat unknown cache metrics as unavailable, not zero.

Start with 20 diverse checkpoints and 3 paired repetitions. Run D with and
without background precomputation separately; record blocking latency,
speculation waste and the reported cache accounting on a backend that exposes
it. Add longitudinal cases at 1/3/5/10 epochs. Plot task success against retained
input at 5/10/20/40% (actual measured ratios as well), and separately against
end-to-end token use, including summarization and abandoned speculation.

## Compaction payback: 10-turn paired pilot

```sh
DUYA_EVAL_OUTPUT=/tmp/duya-horizon-850.jsonl node agents/coding/eval/compaction/horizon.mjs
DUYA_EVAL_SUMMARY_BUDGET=512 DUYA_EVAL_OUTPUT=/tmp/duya-horizon-512.jsonl \
  node agents/coding/eval/compaction/horizon.mjs
```

Same synthetic checkpoint and local Qwen4 as above, same ten continuation
questions, paired execution order alternating per turn. Model replies, not
reference answers, are appended to each trajectory. This tests a prompted
continuation rather than autonomous tool use or a production-policy replay.
Usage below is provider prompt + completion tokens, with snapshot creation
included only in the snapshot trajectory.

| Horizon | Full | Snapshot | Net saved | Full excluding reported cached input | Snapshot excluding reported cached input |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1 | 1714 | 4265 | -2551 | 1714 | 4265 |
| 3 | 5285 | 5792 | -507 | 3530 | 5101 |
| 4 | 7128 | 6613 | 515 | 5373 | 5130 |
| 5 | 9037 | 7500 | 1537 | 5440 | 6017 |
| 10 | 19522 | 12875 | 6647 | 11855 | 8371 |

Raw token payback occurs at turn 4 and holds thereafter. When all reported
cached input is given zero weight as a sensitivity bound, the snapshot first
wins at 4, loses at 5, and stays ahead again from turn 6 onward. That is a
counterfactual weighting, not a real bill or a controlled cache experiment.
Ten-turn API latency sums were 16.333 s full vs 19.617 s snapshot. Provider
cache was neither disabled nor explicitly warmed. Both arms strictly matched
5/10 requested JSON shapes; a post-run diagnostic that ignores the sole
unexpected `expected` object wrapper yields 10/10 factual matches in both.
This diagnostic does not replace the strict score.

The successful snapshot call used a budget of 850 and emitted 525 tokens.
At 512 the same snapshot call reached the output limit, so the paired trajectory
was not started. The raw files are in `results/`. They contain only synthetic
data. The next controlled runs should replay paired checkpoints with isolated
cold/warm cache state and a truthful token accounting model, then vary window
size, summary ceiling, and successive compaction count one factor at a time.
Any performance heuristic must stay subordinate to hard context limits; a
truncated summary must not be treated as a successful compression.

## P0/P1 protocol and measurement tools

See [benchmark-protocol.md](benchmark-protocol.md) for the paired real-checkpoint
rules, cold/warm acceptance gates, scale and budget sweeps, and latency scopes.
The first external-model check was a native GPT-6 Luna summary of the synthetic
case. It retained the updated threshold, both receipt codes, the nonfinite
rule and the pending work. It was qualitative; there was no paired Luna API
timing, usage, or price measurement. Use a real endpoint for that comparison.

```sh
# Measure 8K/32K actual prompt sizes against an already loaded local backend.
DUYA_EVAL_OUTPUT=/tmp/duya-cache-pairs.jsonl node agents/coding/eval/compaction/cache-probe.mjs
# Run a shortened-prefix priming variant. The measured request body stays the same.
DUYA_CACHE_PRIME=1 DUYA_CACHE_PROBE_SIZES=8192 \
DUYA_EVAL_OUTPUT=/tmp/duya-prefix-pair.jsonl node agents/coding/eval/compaction/cache-probe.mjs
# First and sustained crossover; weighting cached input at zero is a sensitivity bound.
node agents/coding/eval/compaction/report-horizon.mjs \
  agents/coding/eval/compaction/results/qwen4-horizon-850.jsonl 0 1
```

The streamed probe records API elapsed time, time to first content, and backend
prefill/decode timings independently. It does not measure real Agent foreground
blocking or whole-task completion. On a resident 65,536-token Strata window,
the first measured requests were 8,210 and 32,843 input tokens, with 7,748.5 ms
and 30,771.4 ms reported prefill. Immediate identical replays at both scales
reported zero cached tokens and were rejected as warm observations. That result
is specific to this probe, not proof that this backend never hits cache.

Priming a 96-word-shorter prefix also yielded zero cache hits in the 8K
streamed probe. See the second cache result trace. This is deliberately a
failed warm-treatment validation, not a valid cold/warm effect estimate.

### Paired scale sensitivity on one 65,536-token backend window

```sh
DUYA_EVAL_TURNS=5 DUYA_EVAL_HISTORY_LINES=536 \
DUYA_EVAL_OUTPUT=/tmp/duya-horizon-long.jsonl node agents/coding/eval/compaction/horizon.mjs
# Pair this with DUYA_EVAL_HISTORY_LINES=100 on the same resident backend.
```

The synthetic history scales only the archived debug observations; key facts
are unchanged. The 536-line version measured 8,229 input tokens in the first
uncompressed continuation, and reached positive cumulative raw-token savings
at turn 2. At five turns the full and Snapshot paths used 41,737 and 13,931
tokens. API-duration sums were 24.716 s and 18.929 s; these include snapshot
generation on the Snapshot side, but are not measurements of front-end blocking
or wall-clock completion of a real task. Strict JSON scores were 3/5 vs 5/5;
both had 5/5 correct fact values if the full path's extra wrapper is ignored.
The 32K data above are only single-request prefill observations. 128K has not
been attempted on this backend/host. Neither scale curve can yet support
changes to the production policy.

The same-window 100-line rerun measured 1,689 input tokens in the first
uncompressed request, crossed at turn 4, and used 9,037 vs 7,500 tokens by turn
5. API-duration sums were 6.288 s vs 12.851 s. Raw traces are retained for both
runs. These are single paired trajectories, not confidence intervals.
