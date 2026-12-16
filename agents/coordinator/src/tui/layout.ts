import type { StyledLine, StyledSpan } from "@duya/tui";
import { compactJson, truncateCols, visibleWidth, wrapPlainText } from "@duya/tui";
import type { TuiProtocolRenderLayout } from "@duya/tui";
import type {
  CoordinatorDiffViewerState,
  CoordinatorPendingAction,
  CoordinatorTaskVm,
  CoordinatorTimelineItem,
  CoordinatorViewState,
} from "./view-model.js";

export const COORDINATOR_WIDE_MIN_COLS = 110;

function padRightCols(text: string, width: number): string {
  const truncated = truncateCols(text, width);
  const w = visibleWidth(truncated);
  return w < width ? truncated + " ".repeat(width - w) : truncated;
}

function clampLineToWidth(line: StyledLine, width: number): StyledLine {
  const spans: StyledSpan[] = [];
  let used = 0;
  for (const span of line.spans) {
    if (used >= width) break;
    const remaining = width - used;
    const clipped = truncateCols(span.text, remaining);
    const w = visibleWidth(clipped);
    if (w > 0) {
      spans.push({ ...span, text: clipped });
      used += w;
    }
  }
  if (used < width) {
    spans.push({ text: " ".repeat(width - used) });
  }
  return { ...line, spans };
}

export function joinSideBySide(
  leftLines: readonly StyledLine[],
  rightLines: readonly StyledLine[],
  leftWidth: number,
  rightWidth: number,
  height: number,
): StyledLine[] {
  const out: StyledLine[] = [];
  const blankLeft: StyledLine = { spans: [{ text: " ".repeat(leftWidth) }] };
  const blankRight: StyledLine = { spans: [{ text: " ".repeat(rightWidth) }] };
  for (let row = 0; row < height; row++) {
    const l = clampLineToWidth(leftLines[row] ?? blankLeft, leftWidth);
    const r = clampLineToWidth(rightLines[row] ?? blankRight, rightWidth);
    out.push({
      spans: [
        ...l.spans,
        { text: "│", style: { fg: "muted" } },
        ...r.spans,
      ],
    });
  }
  return out;
}

function formatCompactNumber(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

export function renderCoordinatorHeader(
  state: CoordinatorViewState,
  layout: TuiProtocolRenderLayout,
): StyledLine[] {
  const projLabel = state.projectId ?? state.actorId.slice(0, 12);
  const totalTasks = Object.keys(state.tasks).length;
  const doneTasks = state.taskGroups.done.length + state.taskGroups.readyForReview.length;
  const modeLabel = state.verbose ? "Verbose" : "Simplified";
  const tokens = formatCompactNumber(state.budget.inputTokens + state.budget.outputTokens);
  const costUsd = (state.budget.costMicrosUsd / 1_000_000).toFixed(4);

  const connLabel =
    state.connectionState === "reconnecting"
      ? "Reconnecting..."
      : state.connectionState === "disconnected"
        ? "Disconnected"
        : null;

  const spans: StyledSpan[] = [
    { text: "duya project", style: { fg: "accent", bold: true } },
    { text: ` · ${projLabel}`, style: { bold: true } },
    {
      text: ` · ${state.phase}`,
      style: {
        fg:
          state.phase === "waiting_human"
            ? "warning"
            : state.phase === "active"
              ? "accent"
              : "success",
        bold: state.phase === "waiting_human",
      },
    },
    ...(!state.native ? [{ text: ` · w${state.wave}`, style: { fg: "muted" } }] : []),
    { text: ` · ${doneTasks}/${totalTasks} tasks`, style: { fg: "muted" } },
    { text: ` · ${modeLabel}`, style: { fg: state.verbose ? "accent" : "muted" } },
    { text: ` · ${tokens} tok ($${costUsd})`, style: { fg: "muted" } },
    { text: ` · cp:${state.budget.checkpointSeq}`, style: { fg: "muted" } },
  ];

  if (connLabel) {
    spans.push({
      text: ` · ${connLabel}`,
      style: { fg: state.connectionState === "reconnecting" ? "warning" : "error", bold: true },
    });
  }
  if (state.pendingActions.length > 0) {
    spans.push({
      text: ` · ${state.pendingActions.length} action(s)`,
      style: { fg: "warning", bold: true },
    });
  }

  return [
    clampLineToWidth({ spans }, layout.width),
    { spans: [{ text: "─".repeat(layout.width), style: { fg: "muted" } }] },
  ];
}

export function renderCoordinatorActionPill(
  state: CoordinatorViewState,
  layout: TuiProtocolRenderLayout,
): StyledLine[] {
  const parts: string[] = [];
  if (state.connectionState === "reconnecting") {
    parts.push("Reconnecting to duya-kerneld (draft preserved)...");
  }
  if (state.submittingIds.length > 0) {
    parts.push(`Submitting (${state.submittingIds.length})...`);
  }
  if (state.pendingActions.length > 0) {
    const top = state.pendingActions[0]!;
    parts.push(
      `[!] ${state.pendingActions.length} pending · Top: ${top.title} · Ctrl+G jump`,
    );
  }
  if (parts.length === 0) {
    const hint = state.native
      ? "/tasks · /agents · /documents · /peek <id> · /diff <id> · /apply <id> · /steer <id>"
      : layout.width >= COORDINATOR_WIDE_MIN_COLS
        ? "Tab Focus Tasks · Ctrl+V/v Verbose · Enter Peek · d Diff · /tasks /outputs /memory"
        : "Tab Drawer · /tasks /outputs /memory · /verbose · /peek <id> · /diff <id>";
    return [{ spans: [{ text: truncateCols(hint, layout.width), style: { fg: "muted" } }] }];
  }
  return [
    {
      spans: [
        {
          text: truncateCols(parts.join("  |  "), layout.width),
          style: { fg: state.submittingIds.length > 0 ? "accent" : "warning", bold: true },
        },
      ],
    },
  ];
}

function renderBlockerCard(
  action: CoordinatorPendingAction,
  focused: boolean,
  submitting: boolean,
  width: number,
): StyledLine[] {
  const borderFg = focused ? "warning" : "accent";
  const focusBadge = focused ? "[FOCUSED]" : "[Ctrl+G to jump]";
  const innerWidth = Math.max(16, width - 4);
  const lines: StyledLine[] = [
    {
      spans: [
        {
          text: truncateCols(`┌─ ${action.title} ${focusBadge} `, width),
          style: { fg: borderFg, bold: true },
        },
      ],
    },
  ];
  for (const wrapped of wrapPlainText(action.detail, innerWidth)) {
    lines.push({
      spans: [
        { text: "│ ", style: { fg: borderFg } },
        { text: wrapped, style: { fg: "text", bold: focused } },
      ],
    });
  }
  if (action.payloadHash) {
    lines.push({
      spans: [
        { text: "│ ", style: { fg: borderFg } },
        { text: truncateCols(`hash: ${action.payloadHash}`, innerWidth), style: { fg: "muted" } },
      ],
    });
  }
  if (action.evidence !== undefined) {
    lines.push({
      spans: [
        { text: "│ ", style: { fg: borderFg } },
        {
          text: truncateCols(`evidence: ${compactJson(action.evidence, innerWidth - 10)}`, innerWidth),
          style: { fg: "muted" },
        },
      ],
    });
  }
  if (action.options && action.options.length > 0) {
    const opts = action.options.map((opt, idx) => `${idx + 1}. ${opt}`).join("  ");
    for (const wrapped of wrapPlainText(opts, innerWidth)) {
      lines.push({
        spans: [
          { text: "│ ", style: { fg: borderFg } },
          { text: wrapped, style: { fg: "accent" } },
        ],
      });
    }
  }
  const footerText = submitting ? "Submitting... waiting for Kernel confirmation" : action.hint;
  lines.push({
    spans: [
      { text: "└─ ", style: { fg: borderFg } },
      {
        text: truncateCols(footerText, innerWidth),
        style: { fg: submitting ? "accent" : "warning", bold: true },
      },
    ],
  });
  return lines;
}

function renderTimelineItem(
  item: CoordinatorTimelineItem,
  verbose: boolean,
  width: number,
): StyledLine[] {
  const safeWidth = Math.max(16, width);
  if (item.tier === "background") {
    const durationSuffix =
      verbose && item.durationMs !== undefined ? ` (${item.durationMs}ms)` : "";
    const out: StyledLine[] = [
      {
        spans: [
          {
            text: truncateCols(`${item.title}${durationSuffix}`, safeWidth),
            style: { fg: "muted", dim: !verbose },
          },
        ],
      },
    ];
    if (verbose && item.verboseDetails.length > 0) {
      for (const detail of item.verboseDetails) {
        out.push({
          spans: [
            {
              text: truncateCols(`    · ${detail}`, safeWidth),
              style: { fg: "muted" },
            },
          ],
        });
      }
    }
    return out;
  }

  // Foreground high-contrast item
  const titleColor =
    item.kind === "human_message"
      ? "user"
      : item.kind === "coordinator_reply"
        ? "accent"
        : item.kind === "error"
          ? "error"
          : "warning";
  const out: StyledLine[] = [
    {
      spans: [
        { text: item.title, style: { fg: titleColor, bold: true } },
        ...(item.payloadHash
          ? [{ text: `  #${item.payloadHash}`, style: { fg: "muted" } }]
          : []),
      ],
    },
  ];
  if (item.body) {
    for (const para of item.body.split("\n")) {
      const wrapped = wrapPlainText(para, Math.max(12, safeWidth - 2));
      for (const line of wrapped.length ? wrapped : [""]) {
        out.push({
          spans: [{ text: `  ${line}`, style: { fg: "text" } }],
        });
      }
    }
  }
  if (item.options && item.options.length > 0) {
    const optsText = item.options.map((o, i) => `${i + 1}. ${o}`).join("  ");
    for (const line of wrapPlainText(optsText, Math.max(12, safeWidth - 2))) {
      out.push({ spans: [{ text: `  ${line}`, style: { fg: "accent" } }] });
    }
  }
  if (verbose && item.verboseDetails.length > 0) {
    for (const detail of item.verboseDetails) {
      out.push({
        spans: [{ text: truncateCols(`  · ${detail}`, safeWidth), style: { fg: "muted" } }],
      });
    }
  }
  return out;
}

export function renderCoordinatorMainCanvas(
  state: CoordinatorViewState,
  width: number,
  height: number,
): StyledLine[] {
  const timelineLines: StyledLine[] = [];
  for (const item of state.timeline) {
    timelineLines.push(...renderTimelineItem(item, state.verbose, width));
  }
  if (timelineLines.length === 0) {
    timelineLines.push({
      spans: [
        {
          text: truncateCols(
            state.goal
              ? `Goal: ${state.goal}`
              : "Project Coordinator ready. Send a goal or message below.",
            width,
          ),
          style: { fg: "muted" },
        },
      ],
    });
  }

  // Reserve bottom space for focused/top inline blocker card (at most 1 prominent card, others reachable via Ctrl+G)
  const activeBlocker =
    state.pendingActions.find((a) => a.id === state.focusedActionId) ??
    state.pendingActions.find((a) => a.priority <= 3) ??
    null;
  const blockerSubKey = activeBlocker
    ? activeBlocker.trapId
      ? `trap:${activeBlocker.trapId}`
      : activeBlocker.taskId
        ? `resolve:${activeBlocker.taskId}`
        : activeBlocker.id
    : "";
  const blockerLines = activeBlocker
    ? renderBlockerCard(
        activeBlocker,
        state.focusedArea === "blocker",
        state.submittingIds.includes(blockerSubKey),
        width,
      )
    : [];

  const unreadBanner: StyledLine[] =
    state.scrollOffset > 0 && state.unreadUpdates > 0
      ? [
          {
            spans: [
              {
                text: truncateCols(
                  `↓ ${state.unreadUpdates} new update(s) · Press End / PageDown`,
                  width,
                ),
                style: { fg: "warning", bold: true },
              },
            ],
          },
        ]
      : [];

  const bodyHeight = Math.max(1, height - blockerLines.length - unreadBanner.length);
  const maxOffset = Math.max(0, timelineLines.length - bodyHeight);
  const offset = Math.min(state.scrollOffset, maxOffset);
  const end = timelineLines.length - offset;
  const start = Math.max(0, end - bodyHeight);
  const visibleTimeline = timelineLines.slice(start, end);
  while (visibleTimeline.length < bodyHeight) {
    visibleTimeline.push({ spans: [{ text: "" }] });
  }
  return [...visibleTimeline, ...unreadBanner, ...blockerLines].slice(0, height);
}

function renderTaskRow(
  task: CoordinatorTaskVm,
  selected: boolean,
  verbose: boolean,
  width: number,
  trapTaskIds: ReadonlySet<string>,
  trapActorIds: ReadonlySet<string>,
): StyledLine[] {
  const hasTrap =
    trapTaskIds.has(task.id) || (task.childActorId ? trapActorIds.has(task.childActorId) : false);
  const icon = hasTrap
    ? "!"
    : task.status === "needs_human_reconcile"
      ? "!"
      : task.status === "blocked"
        ? "✗"
        : task.pendingQuestion
          ? "?"
          : task.status === "done"
            ? "✓"
            : task.status === "running" || task.status === "verifying"
              ? "▶"
              : "○";
  const fg =
    hasTrap || task.status === "needs_human_reconcile" || task.status === "blocked"
      ? "warning"
      : task.status === "done"
        ? "success"
        : task.status === "running" || task.status === "verifying"
          ? "accent"
          : "muted";
  const marker = selected ? "›" : " ";
  const attempt = `${task.activeAttempt}/${task.maxAttempts}`;
  const label = `${marker} ${icon} ${task.id} · ${task.title} (${task.trackedStatus ?? attempt})`;
  const rows: StyledLine[] = [
    {
      bg: selected ? "menu.selected" : undefined,
      spans: [
        {
          text: padRightCols(label, width),
          style: { fg, bold: selected },
        },
      ],
      hit: { id: "coord-task", data: task.id, cursor: "pointer" },
    },
  ];
  if (verbose) {
    const details = [
      ...(task.trackedStatus ? [
        ...(task.priority ? [`priority=${task.priority}`] : []),
        ...(task.agentIds?.length ? [`agents=${task.agentIds.join(", ")}`] : []),
        ...(task.description ? [task.description] : []),
        ...(task.notes ?? []), ...(task.references ?? []),
      ] : [`worker=${task.workerTemplate}`]),
      ...(task.childActorId ? [`child=${task.childActorId.slice(0, 12)}`] : []),
      ...(task.worktreePath ? [`wt=${task.worktreePath}`] : []),
      ...(task.durationMs !== undefined ? [`${task.durationMs}ms`] : []),
    ].join(" · ");
    rows.push({
      spans: [{ text: truncateCols(`    ${details}`, width), style: { fg: "muted" } }],
    });
    if (task.lastProgressMessage) {
      rows.push({
        spans: [
          { text: truncateCols(`    ⋯ ${task.lastProgressMessage}`, width), style: { fg: "muted" } },
        ],
      });
    }
  }
  return rows;
}

export function renderCoordinatorInspector(
  state: CoordinatorViewState,
  width: number,
  height: number,
): StyledLine[] {
  const trapTaskIds = new Set(
    state.openTraps.map((t) => t.taskId).filter((v): v is string => Boolean(v)),
  );
  const trapActorIds = new Set(state.openTraps.map((t) => t.actorId));

  const tabBar: StyledLine = {
    spans: [
      {
        text: `[1] Tasks(${state.orderedTaskIds.length})`,
        style: { fg: state.activeTab === "tasks" ? "accent" : "muted", bold: state.activeTab === "tasks" },
        hit: { id: "coord-tab", data: "tasks", cursor: "pointer" },
      },
      { text: " " },
      {
        text: state.native ? "[2] Agents" : "[2] Outputs",
        style: { fg: state.activeTab === "outputs" ? "accent" : "muted", bold: state.activeTab === "outputs" },
        hit: { id: "coord-tab", data: "outputs", cursor: "pointer" },
      },
      { text: " " },
      {
        text: state.native ? "[3] Docs" : "[3] Memory",
        style: { fg: state.activeTab === "memory" ? "accent" : "muted", bold: state.activeTab === "memory" },
        hit: { id: "coord-tab", data: "memory", cursor: "pointer" },
      },
    ],
  };

  const sep: StyledLine = {
    spans: [{ text: "─".repeat(width), style: { fg: "muted" } }],
  };

  const content: StyledLine[] = [];
  if (state.activeTab === "tasks") {
    const groups: Array<{ label: string; fg: string; items: readonly CoordinatorTaskVm[] }> = [
      { label: "ACTION NEEDED", fg: "warning", items: state.taskGroups.actionNeeded },
      { label: "READY FOR REVIEW", fg: "accent", items: state.taskGroups.readyForReview },
      { label: "IN PROGRESS", fg: "thinking", items: state.taskGroups.inProgress },
      { label: "DONE", fg: "success", items: state.taskGroups.done },
    ];
    for (const g of groups) {
      if (g.items.length === 0) continue;
      content.push({
        spans: [{ text: truncateCols(`${g.label} (${g.items.length})`, width), style: { fg: g.fg, bold: true } }],
      });
      for (const task of g.items) {
        content.push(
          ...renderTaskRow(
            task,
            task.id === state.selectedTaskId,
            state.verbose,
            width,
            trapTaskIds,
            trapActorIds,
          ),
        );
      }
    }
    if (content.length === 0) {
      content.push({ spans: [{ text: state.native ? "(no tasks yet)" : "(no tasks scheduled)", style: { fg: "muted" } }] });
    }
  } else if (state.native && state.activeTab === "outputs") {
    const visibleAgents = Object.values(state.agents).filter((a) => !a.archived);
    const coordTok = (state.actor?.usage.input_tokens ?? 0) + (state.actor?.usage.output_tokens ?? 0);
    const workerTok = Object.values(state.childActors).reduce((sum, a) => sum + a.usage.input_tokens + a.usage.output_tokens, 0);
    if (coordTok + workerTok > 0) {
      const tot = coordTok + workerTok;
      content.push({
        spans: [{
          text: truncateCols(
            `Tokens ${formatCompactNumber(tot)} (Coord ${Math.round((coordTok / tot) * 100)}% / Workers ${Math.round((workerTok / tot) * 100)}%)`,
            width,
          ),
          style: { fg: "muted" },
        }],
      });
    }
    for (const agent of visibleAgents) {
      const childUsage = state.childActors[agent.id]?.usage;
      const tokStr = childUsage ? ` · ${formatCompactNumber(childUsage.input_tokens + childUsage.output_tokens)} tok` : "";
      const wtTag = agent.worktree ? (agent.worktreeApplied ? " [wt:applied]" : " [wt]") : "";
      const stallTag = agent.stallReason ? ` [STALLED: ${agent.stallReason}]` : "";
      content.push({
        spans: [{
          text: truncateCols(`${agent.label} · ${agent.status} [${agent.mode}]${wtTag}${stallTag}`, width),
          style: { fg: agent.stallReason || agent.status === "FAILED" ? "warning" : "accent" },
        }],
      });
      content.push({
        spans: [{
          text: truncateCols(`  ${agent.id} · ${agent.harness}${agent.modelProfile ? ` · ${agent.modelProfile}` : ""}${tokStr}`, width),
          style: { fg: "muted" },
        }],
      });
    }
    if (!visibleAgents.length) content.push({ spans: [{ text: "(no agents yet)", style: { fg: "muted" } }] });
  } else if (state.native && state.activeTab === "memory") {
    if (state.constraints.length > 0) {
      content.push({ spans: [{ text: truncateCols(`ACTIVE CONSTRAINTS (${state.constraints.length})`, width), style: { fg: "warning", bold: true } }] });
      for (const row of state.constraints) {
        content.push({ spans: [{ text: truncateCols(`  ${row.scope} · ${row.key}: ${row.text}`, width), style: { fg: "text" } }] });
      }
      content.push({ spans: [{ text: "" }] });
    }
    const documents = state.selectedDocument
      ? Object.entries(state.documents).filter(([path]) => path === state.selectedDocument)
      : Object.entries(state.documents);
    for (const [path, text] of documents) {
      content.push({ spans: [{ text: truncateCols(path, width), style: { fg: "accent", bold: true } }] });
      for (const line of wrapPlainText(text, Math.max(10, width - 2)).slice(0, state.selectedDocument ? Math.max(1, height - 4) : 4))
        content.push({ spans: [{ text: `  ${line}`, style: { fg: "muted" } }] });
    }
    if (!documents.length && !state.constraints.length) content.push({ spans: [{ text: "(no documents yet)", style: { fg: "muted" } }] });
  } else if (state.activeTab === "outputs") {
    const tasksWithOut = Object.values(state.tasks).filter(
      (t) =>
        t.changedFiles.length > 0 ||
        t.worktreePath ||
        t.verification ||
        t.status === "done",
    );
    if (tasksWithOut.length === 0) {
      content.push({ spans: [{ text: "(no outputs yet)", style: { fg: "muted" } }] });
    } else {
      for (const t of tasksWithOut) {
        const selected = t.id === state.selectedTaskId;
        const wtState = t.worktreeCleaned
          ? "cleaned"
          : t.worktreeApplied
            ? "applied"
            : t.worktreePath
              ? "pending-review"
              : "main";
        content.push({
          bg: selected ? "menu.selected" : undefined,
          spans: [
            {
              text: truncateCols(`${selected ? "›" : " "} ${t.id} [${wtState}]`, width),
              style: { fg: t.worktreeApplied ? "success" : "accent", bold: selected },
            },
          ],
          hit: { id: "coord-task", data: t.id, cursor: "pointer" },
        });
        if (t.verification) {
          content.push({
            spans: [
              {
                text: truncateCols(
                  `    gate: ${t.verification.ok ? "PASS" : "FAIL"} (${t.verification.passedChecks.length} ok, ${t.verification.failures.length} fail)`,
                  width,
                ),
                style: { fg: t.verification.ok ? "success" : "error" },
              },
            ],
          });
        }
        for (const f of t.changedFiles.slice(0, state.verbose ? 20 : 4)) {
          content.push({
            spans: [{ text: truncateCols(`    • ${f}`, width), style: { fg: "text" } }],
          });
        }
      }
    }
    content.push(
      { spans: [{ text: "" }] },
      { spans: [{ text: "PROJECT ARTIFACTS", style: { fg: "muted", bold: true } }] },
      { spans: [{ text: truncateCols("  • coordinator/plan.md", width), style: { fg: "muted" } }] },
      { spans: [{ text: truncateCols("  • coordinator/status.md", width), style: { fg: "muted" } }] },
    );
  } else {
    // Memory tab: Decisions (append-only) + Context (mutable conventions)
    content.push({
      spans: [
        {
          text: truncateCols(
            `DECISIONS (decisions.md · append-only) (${state.memory.decisions.length})`,
            width,
          ),
          style: { fg: "accent", bold: true },
        },
      ],
    });
    if (state.memory.decisions.length === 0) {
      content.push({ spans: [{ text: "  (no decisions recorded)", style: { fg: "muted" } }] });
    } else {
      for (const dec of state.memory.decisions) {
        for (const wrapped of wrapPlainText(`• ${dec}`, Math.max(10, width - 2))) {
          content.push({ spans: [{ text: `  ${wrapped}`, style: { fg: "text" } }] });
        }
      }
    }
    content.push({ spans: [{ text: "" }] });
    content.push({
      spans: [
        {
          text: truncateCols(
            `CONTEXT (context.md · mutable) (${state.memory.context.length})`,
            width,
          ),
          style: { fg: "warning", bold: true },
        },
      ],
    });
    if (state.memory.context.length === 0) {
      content.push({ spans: [{ text: "  (no shared conventions)", style: { fg: "muted" } }] });
    } else {
      for (const note of state.memory.context) {
        for (const wrapped of wrapPlainText(`• ${note}`, Math.max(10, width - 2))) {
          content.push({ spans: [{ text: `  ${wrapped}`, style: { fg: "muted" } }] });
        }
      }
    }
  }

  const footerHint: StyledLine = {
    spans: [
      {
        text: truncateCols(
          state.native
            ? state.activeTab === "outputs" ? "/peek <id> · /tell <id> <msg> · /steer <id> <msg> · /diff <id>"
              : state.activeTab === "memory" ? "/documents · /doc <path> · /constraints" : "↑↓ Select · v Verbose"
            : state.activeTab === "tasks"
            ? "↑↓ Select · Enter Peek · d Diff · v Verbose"
            : state.activeTab === "outputs"
              ? "d Diff · a Apply · c Cleanup"
              : "decisions.md (append) / context.md (mutable)",
          width,
        ),
        style: { fg: "muted" },
      },
    ],
  };

  const bodyCap = Math.max(1, height - 3);
  const visibleContent = content.slice(0, bodyCap);
  while (visibleContent.length < bodyCap) {
    visibleContent.push({ spans: [{ text: "" }] });
  }
  return [tabBar, sep, ...visibleContent, footerHint].slice(0, height);
}

export function renderDiffViewerLines(
  viewer: CoordinatorDiffViewerState,
  width: number,
  height: number,
): StyledLine[] {
  const header: StyledLine = {
    spans: [
      {
        text: truncateCols(
          `Gate Receipt & Worktree Diff › ${viewer.taskId}${viewer.worktreePath ? ` (${viewer.worktreePath})` : ""}`,
          width,
        ),
        style: { fg: "accent", bold: true },
      },
    ],
  };
  const hint: StyledLine = {
    spans: [
      {
        text: truncateCols(
          `↑↓/PgUp/PgDn Scroll · [i] 传话主控台 (@${viewer.taskId} ) · [a] Apply · [Esc] Close`,
          width,
        ),
        style: { fg: "muted" },
      },
    ],
  };
  const sep: StyledLine = { spans: [{ text: "─".repeat(width), style: { fg: "muted" } }] };

  const body: StyledLine[] = [];
  if (viewer.loading) {
    body.push({ spans: [{ text: "Loading worktree diff…", style: { fg: "muted" } }] });
  } else {
    if (viewer.error) {
      body.push({ spans: [{ text: truncateCols(`Error: ${viewer.error}`, width), style: { fg: "error" } }] });
    }
    if (viewer.verification) {
      body.push({
        spans: [
          {
            text: `Verification Gate: ${viewer.verification.ok ? "PASSED" : "FAILED"}`,
            style: { fg: viewer.verification.ok ? "success" : "error", bold: true },
          },
        ],
      });
      for (const pass of viewer.verification.passedChecks) {
        body.push({
          spans: [{ text: truncateCols(`  ✓ ${pass}`, width), style: { fg: "success" } }],
        });
      }
      for (const fail of viewer.verification.failures) {
        body.push({
          spans: [{ text: truncateCols(`  ✗ ${fail}`, width), style: { fg: "error" } }],
        });
      }
      body.push({ spans: [{ text: "" }] });
    }
    if (viewer.files.length > 0) {
      body.push({ spans: [{ text: "Changed Files:", style: { bold: true } }] });
      for (const f of viewer.files) {
        const stats =
          f.additions !== null && f.removals !== null ? ` (+${f.additions}/-${f.removals})` : "";
        body.push({
          spans: [
            {
              text: truncateCols(`  [${f.status}] ${f.path}${stats}`, width),
              style: { fg: "accent" },
            },
          ],
        });
      }
      body.push({ spans: [{ text: "" }] });
    }
    for (const raw of viewer.patchLines) {
      const style = raw.startsWith("+") && !raw.startsWith("+++")
        ? { fg: "success" }
        : raw.startsWith("-") && !raw.startsWith("---")
          ? { fg: "error" }
          : raw.startsWith("@@")
            ? { fg: "accent" }
            : raw.startsWith("diff ") || raw.startsWith("---") || raw.startsWith("+++")
              ? { bold: true }
              : { fg: "text" };
      body.push({ spans: [{ text: truncateCols(raw, width), style }] });
    }
    if (viewer.patchLines.length === 0 && viewer.files.length === 0 && !viewer.verification) {
      body.push({ spans: [{ text: "(no diff or verification details recorded)", style: { fg: "muted" } }] });
    }
  }

  const bodyHeight = Math.max(1, height - 3);
  const maxOff = Math.max(0, body.length - bodyHeight);
  const start = Math.min(viewer.scrollOffset, maxOff);
  const slice = body.slice(start, start + bodyHeight);
  while (slice.length < bodyHeight) {
    slice.push({ spans: [{ text: "" }] });
  }
  return [header, hint, sep, ...slice].slice(0, height);
}

export function renderCoordinatorLayoutMain(
  state: CoordinatorViewState,
  layout: TuiProtocolRenderLayout,
): StyledLine[] {
  if (state.diffViewer) {
    return renderDiffViewerLines(state.diffViewer, layout.width, layout.height);
  }
  if (layout.width < COORDINATOR_WIDE_MIN_COLS && state.drawerOpen) {
    return renderCoordinatorInspector(state, layout.width, layout.height);
  }
  return renderCoordinatorMainCanvas(state, layout.width, layout.height);
}

export function renderCoordinatorLayoutSidePanel(
  state: CoordinatorViewState,
  layout: TuiProtocolRenderLayout,
): StyledLine[] {
  if (layout.width < 20) {
    return [];
  }
  return renderCoordinatorInspector(state, layout.width, layout.height);
}
