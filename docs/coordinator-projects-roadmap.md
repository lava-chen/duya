# Duya Coordinator: Projects roadmap

References: [Anthropic launch article](https://claude.com/resources/articles/projects-redesigned),
[Projects usage guide](https://code.claude.com/docs/en/claude-projects), and
[example of a custom tracker tab](https://www.commswith.ai/applied/claude-projects-coordinator-first-look/).
The tracker is an example of a user-built view, not a default Project feature.
Use the December guide rather than the launch article for current availability and local-thread behavior.
This is a product/behavior comparison, not a claim about how Anthropic implements its backend.

## Target workflow

Create a local project and name its goal. Set rules once. Ask ordinary questions in
the main chat, or delegate work in parallel. Each dispatched job appears beneath
its source message; open it beside the main chat, steer it, stop it, or resolve a
permission request. Return to see only what needs attention and what was verified.
Open documents and deliverables without leaving the project. Close the window,
return later, and see the real state rather than a reconstruction from prose.

## Capability map

| Claude Projects capability | Duya implementation / gap | Next acceptance test |
| --- | --- | --- |
| New project, goal, instructions | Desktop local project creation and folder selection already exist. Project settings add a persistent brief; the Coordinator and newly launched Workers consume it, not every existing Worker retroactively. | Reload, confirm stored revision, start a fresh Worker and check both receive the intended brief; no implicit file or connector grant. |
| Continue from an existing session; add several repositories, files and folders | Backlog. Reuse work by explicit reference or approved evidence import first; do not silently move an Actor or copy a transcript. Additional repos need explicitly bound roots and Worker's per-repo worktree selection. | Existing chat remains intact. User can select which context to bring; no source outside the grant is loaded. |
| Direct answers, automatic routing to new/reusable thread, suggested threads | Native planning, create/send/steer, and persistent message-to-job provenance exist. A project stores up to four suggestions; Start admits one read-only Worker and Dismiss runs nothing. Suggestions are not jobs or synthetic chat messages. | A simple question makes no child; acknowledged suggestion dispatches once after retry; an existing thread gets the right follow-up. |
| Side-by-side thread control | Present: separate composer, thread-specific approval/stop, return to the overview. Coordinator keeps transcript projection independent of Coding's private UI. The mirrored branch, four-dot working indicator, narrow responsive headers and shared line icons are scoped to this app; all surfaces use the original Duya theme. Summaries may link to exact existing actor/job pairs. | Compare light/dark and narrow layouts; four dots only while a validated job is running; reduced-motion disables movement; waiting approvals still actionable with search active. |
| Overview, review/attention/working/landing/idle/resolved | Present: new projects open Overview immediately, per-project pane visibility is remembered, and a closed pane has an attention dot only for active questions/approvals/failures. Threads are grouped by current state and searchable. Desktop and model-driven acceptance reuse the exact-job guard. PR-specific Ready/Landing use freshly queried GitHub review and merge-queue information after a user links a PR; unavailable or expired status does not classify. | Rejected or missing evidence never becomes accepted. A terminated but unreviewed job is not called delivered; unknown PR status never reads as merged. |
| Context: shared documents, inputs, deliverables | Present: project Markdown documents, user-added Markdown/text, document shortcuts, pin-to-tab, and regular files found when a specific Worker receipt was checked. Preview rechecks parent workspace read permission; it shows current UTF-8 content, not a verified snapshot. Pins are per-device display preferences, not grants. Next: folder and multi-repository sources, stable attachment lifecycle and file history. | Remove authorization, switch projects, or invalidate a receipt and ensure old access doesn't reopen. Preview approved input and verified output; label unverified reports as such. |
| Shared project memory and continuity | Project-scoped virtual memory directory with generated MEMORY.md, human add/edit/forget, and reviewed proposals. The Coordinator sees the index, not note bodies unless it reads them. Worker memory sharing is not yet enabled: use explicit per-note consent and revalidate versioned references before a new dispatch; reconcile uncertain dispatches rather than replaying stale bodies. No dependency on Dreaming or repo writes. | Both Workers use the same approved revision. Negative case: revoked project input is not included in a new invocation. No personal memory crosses the project boundary. |
| Code delivery and PRs, review/follow-through | Worker worktree/diff and verification use existing controls. Desktop Git detail checks the actual linked worktree and accepts an explicit PR from the project’s configured GitHub remotes. A saved association is not live status: refresh is user-initiated. Next: richer tracking across cleaned worktrees, automatic discovery with unambiguous branch evidence, and separately authorized PR creation/watch. No automatic merges or remote writes. | Correct repo/branch/PR mapping, CI changes refresh a known PR; auto workflow cannot act outside its consent. |
| Coordinator/Worker models, effort, usage | Existing profile allowlists and Coordinator picker; usage kept in a collapsed detail. Next: complete project-level defaults and thread-level supported controls, without changing grants or unsafely hot-swapping an active turn. | Distinct requested profiles/efforts show in provider requests; disconnected model is explicit; manual selection wins. |
| Scheduled work, notifications, pause/archive/resume | Backlog. Reuse the platform's durable scheduling and user-authorized notifications. Separate read-only actions from side effects; expose next run, run history, pause, deduplication, and revocation. Archive before destructive delete; do not imply closed-window works when no Host is running. | Restart during a due event, execute at most one admitted job, pause prevents new work, revoked triggers cannot wake workers outside scope. |
| User-built tracker / custom view | Pinning a real Markdown project document is implemented. Next: a typed project checklist/view with stored fields, explicit editing permissions and provenance. Never run model-generated HTML with Desktop or host privileges. | Mark one verified item done and restart; verify other projects cannot see or modify it. |
| Local/cloud execution, org administration, connectors and plugins | Same-environment Actors and project-bound optional contracts first. See [cross-environment boundary](coordinator-cross-environment.md). Do not imitate SaaS rollout/organization controls in local mode; add remote and teams only through explicit identity/delegation and shared project access contracts. | Real remote fixture demonstrates lineage, authorization, revocation and replay; a local Worker never silently switches targets or gets broader connector scope. |

## Order of delivery

1. Prove everyday Desktop workflow first: compact chat/sidebar, reliable branch
   navigation, search, goal/instructions, Context and pins.
2. Expand the handoff path: suggestions, receipt verification, user acceptance and
   text material are implemented first. Next: explicit input manifests across Workers,
   retention controls and multi-format deliverables. Keep stable job/file IDs and
   Actor authority; never derive identity from titles or timestamps.
3. Finish project operation: Git/PR status and human gates, notifications, then
   durable schedules and lifecycle controls. Add the structured tracker on top
   of this verified state rather than as a disconnected second task database.
4. Import/multi-repo and cross-environment execution follow once access and
   recovery tests cover the expanded execution boundary.

## Try it in Desktop dev

1. Open Coordinator and create or pick a project. Use the gear beside the project
   title to save the goal and standing instructions. Saving is not a model run.
2. Use **Add context → Add project material**, or **+** in Context. Paste text or
   choose a Markdown/text file. The project stores a copy; it does not gain
   access to the original directory.
3. Ask for a read-only thread suggestion without running it. Click **Start** or
   **Dismiss** in the Threads overview. A normal dispatch instead appears below
   the message that caused it. Open it to steer the Worker without leaving chat.
4. To accept an outcome, have the Coordinator verify the exact worker receipt.
   Then open that job and select **Accept this result**. This does not apply a
   worktree, open a PR, or merge code.
5. In Context, pin a project document to keep it beside Threads. Files found at
   receipt verification appear separately. Opening checks current permissions
   and cannot reuse a removed worktree. In **资料 → 项目记忆**, add decisions, requirements, or pitfalls. A Coordinator proposal needs approval before entering the index. Forget removes the active entry, not old journal messages.
6. If an old project has terminated, open it in read-only mode and use **Start again in this folder**. The new Actor uses current default grants; no old jobs or permissions are replayed.

## Ownership

The Desktop shell owns navigation and existing modal/toolbar primitives. `@duya/ui`
owns reusable Markdown, tabs, icons, and split panes; it must not know about Worker
jobs or project state. Coordinator owns its message, review, project state,
and routing. Coding remains a Worker selected through the existing Harness
contract, not the owner of the Coordinator screen. Kernel mechanisms remain
generic. Test with the actual local dev renderer and Kernel, not a separate mock UI.
