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
