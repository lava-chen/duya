# Dreaming C2 evaluation

Eval-only. No changes to the Kernel, SDK, GUI, memory security policies or the Coding loop. Do not commit real conversation exports, model outputs, credentials or review receipts containing conversation text.

## Reproduce the pilot

From repository root, Node ≥22.13 and a local OpenAI-compatible Strata endpoint with `qwen4-35b-a3b-compact` already loaded:

```sh
node --test agents/dreaming/eval/eval.test.mjs
RESULT="$(mktemp -d)/result"
node agents/dreaming/eval/run.mjs --pilot --out "$RESULT"
```

An optional `--endpoint http://127.0.0.1:PORT/v1/chat/completions` or `--model ID` selects another local endpoint/locked model. No cloud endpoint support. A loopback server must itself run model inference locally; do not point it at a forwarding gateway. Do not share the output directory without inspecting the logs.

The pilot is based on Duya history (`5b1dc49bc`, `710f2a08d`, `d33e955b6`), plus an explicitly planted revoked fact. Its transcripts were reconstructed, not exported via C1. It uses the Batch A deterministic extractor and live SQLite view through an eval adapter, with a fixture key check in lieu of human approval. The file baseline sees the same package metadata and license as the other arms. As a result the pilot tests the driving, reporting and scoring pipeline, not whether a real project should enable C1 imports. It does not establish production latency, costs or isolation.

## Formal run: C1 inputs and approval required

```sh
RESULT="$(mktemp -d)/result"
node agents/dreaming/eval/run.mjs --bridge /path/to/c1-bridge.mjs \
  --suite /path/to/frozen-suite.json --out "$RESULT"
```

The bridge is **trusted local operator code**. It must call the actual installed C1 exporter and independent Reader, not reload an approved DB or replay preflattened memory JSON. It is intentionally not hard-wired to a guessed C1 ABI. It must supply:

- `export async function open({project_id})`. Return `kind: 'c1-approved'`, matching `project_id`, exact `manifest_digest`, 3–5 explicit `session_ids`, and `records` made only from that one C1 sanitized manifest, retaining `session_id, entry_id, observed_at, text`. A receives those records, not C1's machine observations or role claims. Document how A sees deprecated history; never reinsert revoked raw bytes. Use an allowed historical status or a permitted redacted marker when actual revocation forbids disclosure in A.
- For B, provide the C1 Reader handle pinned to the approved `version_id`: `index()` returns only `entry_id,key,category,title,observed_at/time_range,version_id`; `get(entry_id)` returns the same version, effective approved detail and `evidence_refs`, or null for unavailable/revoked detail. Each lookup goes through C1's live deletion filter. Clean up in `close()`. Use real human review and return a minimal content-free `approval_receipt` bound to the candidate, version and same manifest; do not derive proposed entries from the task answers.
- Record `offline.input/output/total`, `extract_ms`, `human_review_seconds` and `publish_and_revoke_ms` (and costs for merge if separate). Deterministic extraction may record actual zero model tokens, but still report observed review and build time.
- Freeze the suite before running. Match `fixtures.json` structure with 6–10 tasks, all four required memory categories and 1–2 controls, `supporting_refs` for memory tasks, and `project_files` listing safe fixed repository files any group can read. Keep truth and rubric outside prompts. Exact comparisons reject partial answers; traps are pre-registered, not judged after seeing results. Use evidence retrieval as a proxy, not proof of causal memory reuse.
- The bridge owns C1 provenance verification and binding to the Reader. Format validation in this runner is not an independent security attestation. Do not use `--pilot` as a substitute for the formal requirements.

The model receives the same project file surface and limits, with only the history interface changed. A uses a deterministic, timed keyword search with ranked and timestamped excerpts; B receives only a short startup index and then uses exact-ID detail reads. Runs have isolated message histories and rotated order to reduce order bias; provider cache isolation is not assumed. `runs.json` retains every response and provider usage, including errors; `report.md` reports all tasks and the paired, jointly-correct amortization estimate. Human review time is reported separately and not converted to tokens.

### Hybrid retrieval

Add `--hybrid` for a fourth arm C: the model can search Wiki pages and raw
approved evidence, using the same constrained action protocol as the other arms.
The report records how many calls actually used both, and retains provider errors and
unsuccessful cases. A formal C1 bridge must expose scoped `wiki(query)` and `page(topic)`
alongside its approved transcript and note interfaces; the bundled pilot remains synthetic.

## Same Coding Harness comparison (opt-in; not a substitute for C1)

```sh
node scripts/dreaming-coding-eval.mjs suite.json approval.json /trusted/local/c1-bridge.mjs ./private-run
node --test scripts/dreaming-coding-eval.test.mjs
```

This runner parses real `duya-coding` Actor journal receipts. It is separate
from `run.mjs`, which controls a simplified HTTP evaluation loop. Real C1
evaluation is blocked until an operator supplies the actual installed exporter,
a reviewed memory version, and three to five explicitly authorized closed
session IDs. The code does not scan any user's session directory or enable
production import.

Operator-owned `approval.json` pins `project_id`, `session_ids`,
`manifest_digest`, `candidate_digest`, `version_id`, `workspace_digest`,
`suite_digest` (SHA-256 of JSON.stringify of the parsed task suite), `profile`
and `model`, and `config_digest` for the measured inference configuration. Record the same model parameters for all requests, with an
explicit external-model decision bound to the manifest if using one. The
runner is not a second approval authority: the operator's trusted local
bridge must verify user approval, sanitization and exact C1 export provenance
before launching any Actor. Never use an untrusted upload as a bridge.

The bridge exports `open({approval})`, returning:

- `evidence`: approved IDs and digests, `kind: "c1-approved"`, Unix socket
  path of a separate Kernel, `offline_tokens` and `human_review_seconds`.
- `launchActor({arm,actions,profile})`: a fresh real Coding Actor, with the same
  read-only project snapshot in each arm and a read-only Provider bound to that
  Actor by the trusted host. 0 has no history; A permits only `trace` over the
  approved, sanitized C1 export; B permits only `wiki/page/note` over the pinned
  approved view, with live revocation. No project override, write grants,
  agent spawning or other remote tools. B reads a short index when it calls
  `memory_wiki`; it does not receive preloaded note bodies or trace access.
- `verifyRequests({actor,profile,model,configDigest})`: validate actual model identity and
  inference parameters through the authorized gateway, with no raw prompt logs.
  Fail closed if any request crossed the wrong route or the measured settings
  differed. Use a controlled model endpoint and isolate cache where possible.
- `releaseActor(id)` and `close()`: remove Actor binding, clean up temp daemon
  and output. Keep the export private; only the aggregate evidence receipts
  belong in eval output. This bridge is not bundled when no verified C1
  checkout is present.

All arms run the same held-out task text on new sessions in rotated order.
Results record exact pass/fail, trap label, token counters, elapsed time, tool
counts and repeated exact lookups; no answer body, tool arguments, or source
text is copied to the result. Missing usage remains null. A formal report is
not claimable from a mocked local receipt test. Keep the E2E runs and approved
dataset provenance privately available for reviewers.

### Isolated Coding comparison on built-in synthetic evidence

Use a Linux host with bubblewrap and a built `duya-kerneld`. This pilot starts
a fresh temporary Host, the real isolated Coding process and the same scoped
Memory Contract used by the application. It never reads user sessions or
starts installed connectors. Six frozen questions cover conventions, an
obsolete status, a revoked claim, a fact found only in the transcript, and a
no-memory control. Each question uses a new read-only Actor per arm; arm
order rotates, and no arm can write or propose memory. The retrieval arms share an 8-model-step limit. All arms have a
120-second wall-clock limit per trial; failed trials count.
The output is updated atomically after each trial and marks incomplete runs.

- A: only authorized trace search.
- B: bounded approved startup summary and Wiki/note tools, no transcript access.
- C: the same summary and Wiki/note tools plus authorized trace search.
- O (oracle): the same Coding Harness and question, with one exact current
  excerpt from the synthetic source supplied in the question, **no** Memory
  Contract binding, no advertised tools of any kind, and one model step. The arithmetic control gets no excerpt.
  This arm is only a test control; it does not change production prompts or grants.

Each trial records whether the answer marker exists in the published snapshot,
whether a successful memory tool result contained it, and whether the oracle
excerpt was supplied. Stored does not mean visible: A cannot read the snapshot,
and B cannot search raw evidence. The tool flag describes journaled results,
not necessarily what the provider saw, and does not count startup context.
These flags are fixture-specific evidence proxies, not a general relevance
classifier. Use the oracle to separate failure to use a given excerpt from
failure to acquire it. Compare different models only over the same frozen
snapshot and questions. A second model needs a separately authorized direct
loopback inference server; this pilot is not a bridge to hosted APIs.

Run the scripted wiring check first, then optionally point the same pilot at
an independently running local OpenAI-compatible chat-completions server
that implements tool calling. Use a direct local inference server, not a
forwarding gateway. No model is installed or started by the pilot.

```sh
node scripts/build-packages.mjs --target @duya/client --target @duya/agent-coding --target @duya/agent-dreaming
export DUYA_KERNELD_BIN=/absolute/path/to/duya-kerneld
node scripts/dreaming-coding-pilot.mjs --fixture /tmp/dreaming-wiring-new.json
DUYA_DREAMING_EVAL_URL=http://127.0.0.1:18876/v1 \
DUYA_DREAMING_EVAL_MODEL=qwen4-35b-a3b-compact \
node scripts/dreaming-coding-pilot.mjs --local-model /tmp/dreaming-real-model-new.json
```

Use the optional trailing `--task flag` to rerun just one synthetic case
with the same arm order, budget, and evidence.

Results contain correctness, explicit stale/revoked traps, model turns,
retrieval calls, elapsed time and provider-reported token counts, not raw
answers or transcripts. Token counts in `--fixture` are fabricated by the
fixture to test accounting and cannot be cited as model costs. The pilot's
memory is deterministically extracted from pre-labelled synthetic entries;
its zero model build tokens are not a Dreaming cost estimate. Correctness
on six synthetic tasks is a smoke signal, not a benchmark or a claim about
production memory quality. A real C1 comparison still requires user-reviewed
production evidence and the authorized bridge described above.

The formal bridge runner can include arm C with the optional final
`--hybrid` flag. Its bridge must explicitly support launching C with both
authorized trace and approved Wiki/note capabilities. It still rejects raw
synthetic evidence and captures no answer bodies.

### 2026-12-14 Fedora pilot results

Real isolated Coding Actors and Kernel, local Strata Qwen4-35B-A3B-Compact.
Six synthetic questions per arm, with identical read-only project inputs and an
eight-model-call cap. No user transcripts or external model endpoint. The
approved snapshot was built from the fixture, not by model reflection.

| Arm at `9355598d9` | Correct | Model calls | Total provider tokens | Cached input | Median latency |
| --- | ---: | ---: | ---: | ---: | ---: |
| A: authorized original evidence only | 5/6 | 17 | 82,033 | 47,835 | 7.37 s |
| B: approved startup/notes/Wiki only | 3/6 | 35 | 202,022 | 153,789 | 12.19 s |
| C: both | 5/6 | 24 | 134,315 | 99,794 | 10.00 s |

Total includes provider-reported cached input; cache execution was not
independently isolated. No stale trap answer was scored. Misses reached the
step cap without a final answer. A and C both found the alias present only
in evidence; C recovered the unit answer that A missed, but missed the
validity flag that A got right.

On the validity-flag question, B and C confused note keys with Wiki topic IDs
and kept getting empty pages. After the guidance and startup map were clarified
(`d044f5bb4`), the targeted rerun at `35a9afe0e` scored 3/3: A 2 calls
(9,566 tokens; trace), B 2 (10,952; one note), C 3 (16,739; page + note).
Before the fix B and C were incorrect at 8 calls each (44,192 and 45,112
tokens). Only that case was rerun. This is evidence about tool discoverability
on one model and a small fixture, not a production speed/quality claim or a
real-model acceptance test of background note consolidation.

### Exact-evidence control smoke check

A real Qwen run on the UTC cutoff case answered correctly on all four arms.
The tool-free oracle required one model request and zero tool calls; the
three retrieval arms needed four model requests each in that rerun. In an
exploratory run where the oracle still exposed ordinary Coding tools, the
same question instead exhausted eight steps taking tool actions. That run
does not measure reading ability. These are single-case diagnostics, not
cross-model results or a latency comparison.
