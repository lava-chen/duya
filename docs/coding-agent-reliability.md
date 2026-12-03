# Coding Agent reliability

## Model context and turn budgets

The Host resolves model limits using the AI catalog, including profile and account overrides, and advertises public limits on the granted model completion descriptor. The Coding Agent reads the current profile through Harness resource discovery; it does not access accounts or provider credentials. Unknown metadata uses a 128k planning fallback, not a hard request cutoff.

The working input budget reserves output and estimation headroom before applying any explicit Agent cap. A 1M-token model with at least 32,768 output tokens defaults to an estimated 950,848-token input budget and a hard compaction watermark at 90% of that budget. Context planning counts the projected conversation, instructions, dynamic notices, attachments as model content blocks, and tool schemas. Cached input reported by the provider counts toward the usage baseline. Offline token estimates are not equivalent to an upstream tokenizer, particularly for media and provider-specific serialization.

`config.maxSteps` is a per-turn model-step budget (default 24). Explicit `createCodingAgentDefinition(..., { maxSteps })` options take precedence. A completed response and its step count are committed together. An approval or process restart does not reset it. The last admitted tool batch can finish; if an additional model call would exceed the budget, the agent records `STEP_BUDGET_EXHAUSTED` and waits for the next user message. The new turn uses the persisted conversation rather than rerunning the prior tool batch.

## Boundaries still to verify or build

- Add provider-specific token counting where supported, broader attachment ingestion and replay, and real benchmark fixtures for long conversations and model switching. Keep provider metering in AI and compaction strategy in Coding.
- Confirm real-daemon recovery for unknown side effects before enabling unattended retries. An unknown effect is not proof that the command never ran. Use an end-to-end replay fixture covering interruption before execution, after side effect but before settlement, and after settlement.
- Keep the PTY/job handle, stdin, attach, cancel, and isolation in Kernel. The current `/process.run` interface does not supply a reconnectable job. Coding should expose model tools over that kernel contract, not manage host processes directly.
- Initial rule discovery uses the working directory's workspace ancestry. Discovering deeper rules as the agent starts working in additional directories remains a separate task.
- Build Explorer and Worker from explicit permissions and result delivery first. Add waiting, stopping, and worktree handoff before parallel writes; a general swarm is not required.
