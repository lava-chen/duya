# Coding Agent reliability

## Model context and turn budgets

The Host resolves model limits using the AI catalog, including profile and account overrides, and advertises public limits on the granted model completion descriptor. The Coding Agent reads the current profile through Harness resource discovery; it does not access accounts or provider credentials. Unknown metadata uses a 128k planning fallback, not a hard request cutoff.

The working input budget reserves output and estimation headroom before applying any explicit Agent cap. A 1M-token model with at least 32,768 output tokens defaults to an estimated 950,848-token input budget and a hard compaction watermark at 90% of that budget. Context planning counts the projected conversation, instructions, dynamic notices, attachments as model content blocks, and tool schemas. Cached input reported by the provider counts toward the usage baseline. Offline token estimates are not equivalent to an upstream tokenizer, particularly for media and provider-specific serialization.

`config.maxSteps` is a per-turn model-step budget (default 24). Explicit `createCodingAgentDefinition(..., { maxSteps })` options take precedence. A completed response and its step count are committed together. An approval or process restart does not reset it. The last admitted tool batch can finish; if an additional model call would exceed the budget, the agent records `STEP_BUDGET_EXHAUSTED` and waits for the next user message. The new turn uses the persisted conversation rather than rerunning the prior tool batch.

## Background processes and delegated results

The Kernel owns bounded Bash jobs and records their terminal outcome. If a
daemon restarts without a confirmed outcome, the job becomes `unknown`, not
eligible for automatic replay. Coding records the job's state for client
display without treating completion as a new user message or model turn.

For a child task, Coding tracks the child Actor ID and current task ID and
uses the Kernel's atomic wait. An explicit matching receipt or a terminal
child can resolve a wait; an idle reusable child is not itself a completion.
The Kernel prevents stale leases from committing, but it cannot guarantee
that an upstream model request executes exactly once across a crash.

The [joint regression](coding-tasks.md#verify-from-source) covers same-ID
detach, log recovery after client reconnect, a single child receipt, and
parent cancellation without an automatic model turn. It uses a real Kernel
and local scripted model responses.

## Limits and further work

- Prefer provider-specific token counting when available. Context estimates are not upstream tokenizer results.
- Confirm effects before rerunning an unknown command. A durable outcome notice is not a rollback mechanism.
- Managed Bash has bounded logs but no PTY, stdin, or process reattachment after Kernel restart.
- Worktrees are an explicit workspace operation. Delegating to multiple Workers does not isolate their writes into separate worktrees.
- Initial rule discovery uses workspace ancestry; deeper rule discovery as a task enters additional directories is a separate capability.

### Staged context compaction

Coding can precompute a candidate summary when a safe cut exists and the
estimated input after an L1 masking preview reaches 80% of the hard watermark.
It starts while idle after a response, during a foreground Bash call, or ahead
of a file-read batch likely to cross that watermark. A discarded attempt can
be retried once per epoch and profile, only after material net growth. It is skipped without a known model
window or an unambiguous model grant. The candidate reads the unmasked durable
history and leaves both the conversation head and the official context epoch
unchanged. A candidate body is written as a detached entry at a safe checkpoint;
only its metadata lives in the control state.

At the hard watermark, Coding validates the source range against the active
branch and forecasts the remaining input with the full current tail. It installs
a fitting candidate in one checkpoint, joins a fitting in-flight request, or
falls back to synchronous compaction. Both paths check the reconstructed request
against the post-compaction target (80% of input budget by default), with
recent provider usage correcting tokenizer underestimation. Coding prefers
a verbatim recent tail, then safely folds additional complete steps or
masks oversized observations while preserving tool-call/result pairing and
access to non-rerunnable output. A snapshot that would still violate the
target is not installed. The summarizer uses a separate bounded, tool-free
request to the current profile; the retained tail is not sent for summarization.
Unsupported absolute workspace-path claims are qualified before reuse; folded
user instructions are retained separately from the model summary.
Ordinary model requests preempt unresolved
speculation. Manual compaction remains synchronous; a new actor lease discards an
old candidate instead of trusting it. Speculative calls have an 18-second deadline
and no retries; model quota is still shared even though the call does not consume
a foreground step. Set `precompute: false` in the Coding compaction policy to
disable staging without disabling regular compaction.

`coding.compaction_installed` records ready/join/synchronous delivery and
foreground blocking milliseconds and the validated projected size when available;
`coding.compaction_stage_discarded` records
provider-reported tokens from completed unused chunks. Cancelled calls that do
not report usage are not estimated in the discard metric.

### Prompt-cache boundaries

Runtime notice changes are admitted into history only at a settled tool
boundary, not reconstructed as a transient message on each request. Unchanged
facts do not create duplicates. A new compaction epoch refreshes the current
notice if its last copy was folded. Anthropic caps the final request at four
cache controls, preserving the most useful static and conversational boundaries.
