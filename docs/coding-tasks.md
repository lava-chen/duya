# Background tasks and sub-agents

Use a **background Bash job** for a long-running command whose full output is not needed in the current turn. Use a **sub-agent** for a separate investigation whose findings the parent can summarize or explicitly wait for.

## Try this in a disposable workspace

1. Open Coding with a working model, a local Linux Kernel, Bubblewrap, and a workspace profile that requires the sandbox. Use matching client and Kernel builds from the current source.
2. Ask: **“Run `sleep 15; printf 'finished\n'` as a foreground Bash tool call. While it's running I will send it to the background. Then delegate a read-only review of the workspace README to an Explorer and wait for its summary.”** Review the shell approval if prompted.
3. While the Bash tool is still running, use **Ctrl+B**. In Desktop/Web you can also open **Background tasks**, expand the Bash row, and use **Send to background**. The original job keeps running; the tool stops waiting and Coding can continue the turn.
4. In Desktop/Web, expand the task to watch stdout/stderr and inspect its final status. **Stop** requests cancellation of that job only. In the TUI, `/jobs` shows recent Bash jobs; use the child Actor ID with `/switch <actor-id>` to inspect a child session.

**Expected result:** one Bash job transitions from running to a terminal status. Its retained logs are available in the task view. If Coding waits for the Explorer, the matching child result returns to that same turn; a Bash completion does not start another model turn. No actual model is needed for the [integration verification](#verify-from-source).

## How the controls differ

| Action | Result |
| --- | --- |
| Ask Coding to start Bash in the background | The Bash tool can pass `background: true`. After normal capability checks and any approval, the tool returns a job ID instead of waiting for output. |
| **Ctrl+B** while Bash is in the foreground | Detaches the same supported job. It does not restart the command, change its permissions, or let you reattach the original tool call. |
| **Stop** in Desktop/Web | Cancels the selected Bash job, not the session or sibling jobs. Wait for the reported terminal status. |
| Cancel the active parent turn | Cancels its managed processes and reclaims supervised children belonging to the turn. A late Bash result can update the task record without resuming the cancelled turn. |

The Background tasks panel is per session. Inspect sub-agent activity in the Coding transcript and its sub-agent cards; it is not a global task manager.

## Delegate a sub-agent

Ask for a bounded task and say whether to wait. Prefer **Explorer** or **Reviewer** for read-only investigation. **Worker** can use file and shell tools within the parent's available grants and workspace; it is not an automatic separate Git worktree.

For developers inspecting a tool trace:

| Tool | Contract |
| --- | --- |
| `spawn_agent` | Starts a child with a prompt, role, and `one_shot` or `reusable` mode; returns a child Actor ID and task ID. |
| `wait_agent` | Waits for `any` or `all` specified child/task pairs. Idle is not a result. An already committed matching result can satisfy the wait. |
| `list_agents` | Lists supervised children and their current task and state. |
| `send_input` | Sends a new task to a known reusable child and returns its new task ID. |
| `cancel_agent` | Requests cooperative cancellation, or forced termination with `force: true`. |

A one-shot child exits after its task. A reusable child can stay idle after publishing a result. Wait on the current task ID, not an earlier result from the same child. Explorer and Reviewer are read-only in Coding; a Worker cannot receive more rights than its parent. Child approvals can still require the user.

For delegation between different agent implementations, see
[Harness contracts](harness-contracts.md). Coordinator can provision a Git
worktree for a task; that is not implied by the ordinary Coding `Worker`
role, and it is separate from the TUI `/new auto` Git-export workflow.

## What survives a disconnect

- **Client disconnect, same live Kernel:** jobs can keep running. Reopen the same session to recover the task state and available logs. Logs are bounded, not a full recording.
- **Kernel restart:** the in-flight Bash process and live output are not reattached. If it did not record a confirmed outcome, its state is `unknown`; the Kernel does not rerun it. Recent completed-job log pages are retained on disk. Inspect the workspace or other side effects before deciding whether to rerun.
- **Child result already committed:** the Kernel can recover and match it to the original wait. This is not a guarantee that every interrupted model API call will run exactly once.

Bash backgrounding requires a working local sandbox. Remote environments and the unsandboxed host profile do not support it. It is not a PTY or interactive terminal: there is no stdin or interactive reattachment.

## Verify from source

On Linux with Bubblewrap, from the repository root:

```sh
npm run kernel:build
npm run build:cli
node agents/coding/scripts/background-subagent-e2e.mjs
```

The test starts a real Kernel with temporary data, runs the Client SDK regression in a real subprocess, and uses local scripted model responses. It checks same-job detach, client reconnect, a single matched child receipt, and cancellation without automatic model resume. It does not use a paid provider.
