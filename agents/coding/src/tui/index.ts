import {codingMcpSource,codingWorkspaceSources} from "../presentation/mention-inventory.js";
import {encodeCodingInput} from "../presentation/index.js";
export { getCodingTuiBashJobs } from "./process-jobs.js";
import type { ConversationToolResultEntry, PendingInteraction } from "../protocol.js";
import { formatSubagentToolCall, formatSubagentToolResult } from "./subagents.js";
import type { JsonValue } from "@duya-ai/protocol";
import {
  ANSI,
  compactJson,
  legacyLines,
  paint,
  truncateCols,
  type AnsiPalette,
  type DocumentBlock,
  type StyledLine,
  type TuiExtension,
  type TuiRenderContext,
} from "@duya/tui";
import {
  CODING_MCP_INSTALL_KIND,
  parseMcpInstallProposal,
  CODING_PROTOCOL_ID,
  CODING_QUESTION_UI_KIND,
  CODING_TRAITS,
  type CodingBashInput,
  type CodingBashOutput,
  type CodingEditInput,
  type CodingEditOutput,
} from "../protocol.js";

function makeToolBlock(id: string, key: string, lines: string[]): DocumentBlock[] {
  return [{ id, key, render: () => legacyLines(lines) }];
}

function formatCodingToolCall(
  name: string,
  input: Record<string, unknown>,
  cols: number,
  palette: AnsiPalette,
): string[] | null {
  const width = Math.max(20, cols - 4);
  const subagent = formatSubagentToolCall(name, input, width, palette);
  if (subagent) return subagent;
  if (name === "read" && typeof input.path === "string") {
    return [
      `  ${paint(palette.thinking, "> read")} ${paint(palette.muted, truncateCols(input.path, width - 8))}`,
    ];
  }
  if (name === "write" && typeof input.path === "string") {
    const lineCount = typeof input.data === "string" ? input.data.split("\n").length : 0;
    return [
      `  ${paint(palette.thinking, "> write")} ${paint(palette.muted, `${truncateCols(input.path, width - 20)} (${lineCount} lines)`)}`,
    ];
  }
  if (name === "edit" && typeof input.path === "string") {
    const edit: Partial<CodingEditInput> = input;
    const lines = [
      `  ${paint(palette.thinking, "> edit")} ${paint(palette.accent, truncateCols(input.path, width - 9))}`,
    ];
    if (Array.isArray(input.edits)) {
      lines.push(`    ${paint(palette.muted,`${input.edits.length} edit blocks`)}`);
      return lines;
    }
    if (typeof edit.oldText === "string") {
      for (const l of edit.oldText.split("\n").slice(0, 3)) {
        lines.push(
          `    ${paint(palette.diffDelBg + palette.diffDel, truncateCols(`- ${l}`, width - 4))}`,
        );
      }
    }
    if (typeof edit.newText === "string") {
      for (const l of edit.newText.split("\n").slice(0, 3)) {
        lines.push(
          `    ${paint(palette.diffAddBg + palette.diffAdd, truncateCols(`+ ${l}`, width - 4))}`,
        );
      }
    }
    return lines;
  }
  const bash: Partial<CodingBashInput> = input;
  if (name === "bash" && typeof bash.command === "string") {
    return [`  ${paint(palette.thinking, `$ ${truncateCols(bash.command, width - 4)}`)}`];
  }
  return null;
}

function formatCodingToolResult(
  data: Omit<ConversationToolResultEntry, "kind">,
  cols: number,
  palette: AnsiPalette,
): string[] | null {
  if (!data.ok) return null;
  const icon = paint(palette.success, "✓");
  const width = Math.max(20, cols - 6);
  const out = data.output as Record<string, unknown> | null;

  const subagent = formatSubagentToolResult(data.toolName, out, width, palette);
  if (subagent) return subagent;

  if (data.toolName === "read" && out && typeof out.bytes_read === "number") {
    return [`  ${icon} ${paint(palette.muted, `read ${out.bytes_read} bytes`)}`];
  }
  const fileWrite: Partial<CodingEditOutput> | null = out;
  if ((data.toolName === "edit" || data.toolName === "write") && fileWrite?.changed === false) {
    return [`  ${icon} ${paint(palette.muted, `${data.toolName}: no changes`)}`];
  }
  if ((data.toolName === "write" || data.toolName === "edit") && typeof fileWrite?.bytes_written === "number") {
    return [`  ${icon} ${paint(palette.muted, `${data.toolName} ${fileWrite.bytes_written} bytes`)}`];
  }
  const processRun: Partial<CodingBashOutput> | null = out;
  if (data.toolName === "bash" && typeof processRun?.exit_code === "number") {
    const lines = [`  ${icon} ${paint(palette.muted, `bash exit=${processRun.exit_code}`)}`];
    const stdout = typeof processRun.stdout === "string" ? processRun.stdout.trim() : "";
    if (stdout) {
      for (const l of stdout.split("\n").slice(-3)) {
        lines.push(`    ${paint(palette.muted, truncateCols(l, width - 2))}`);
      }
    }
    return lines;
  }
  if (data.toolName === "todo_write" && out && typeof out.count === "number") {
    return [`  ${icon} ${paint(palette.muted, `todo_write (${out.count} items)`)}`];
  }
  return [
    `  ${icon} ${paint(palette.muted, `${data.toolName}: ${compactJson(data.output, Math.max(16, width - data.toolName.length - 2))}`)}`,
  ];
}

function renderCodingQuestionInteraction(req: PendingInteraction, cols: number): StyledLine[] {
  const payload = req.payload as {
    questions?: Array<{
      id?: string;
      question?: string;
      options?: Array<{ label?: string }>;
    }>;
  } | null;
  const questions = Array.isArray(payload?.questions) ? payload.questions : [];
  const first = questions[0];
  if (!first?.question) {
    return [
      {
        spans: [
          { text: "Input requested. Type your response or /cancel", style: { fg: "warning" } },
        ],
      },
    ];
  }
  const lines: StyledLine[] = [
    {
      spans: [
        { text: "[question] ", style: { fg: "warning", bold: true } },
        { text: truncateCols(first.question, Math.max(20, cols - 12)), style: { fg: "text" } },
      ],
    },
  ];
  if (Array.isArray(first.options) && first.options.length > 0) {
    const optsText = first.options.map((o, i) => `${i + 1}. ${o.label ?? ""}`).join("  ");
    lines.push({
      spans: [
        { text: `  ${truncateCols(optsText, Math.max(20, cols - 4))}`, style: { fg: "muted" } },
      ],
    });
  }
  lines.push({
    spans: [
      {
        text: "  Enter answer (or choice number) and press Enter, or /cancel",
        style: { fg: "muted" },
      },
    ],
  });
  return lines;
}

function formatCodingQuestionResponse(
  pending: PendingInteraction,
  raw: string,
): JsonValue | undefined {
  const payload = pending.payload as {
    questions?: Array<{
      id?: string;
      options?: Array<{ label?: string }>;
    }>;
  } | null;
  const first = Array.isArray(payload?.questions) ? payload.questions[0] : undefined;
  if (!first?.id) return undefined;

  let chosen = raw;
  if (/^\d+$/.test(raw) && Array.isArray(first.options)) {
    const idx = Number.parseInt(raw, 10) - 1;
    const opt = first.options[idx];
    if (opt?.label) chosen = opt.label;
  }
  return { [first.id]: chosen };
}

/**
 * Coding Agent TUI extension (`duya.coding/v1`).
 *
 * Isolates all Coding presentation (edit diffs, bash process streaming,
 * file I/O summaries, and `coding.question` interaction prompts) inside `@duya/agent-coding`.
 * The CLI installs this presentation alongside its bundled Agent.
 */
export function createCodingTuiExtension(): TuiExtension {
  return {
    name: "duya.agent-coding.tui",
    order: 50,
    register(api) {
      api.registerComposerInput?.({
        protocol:CODING_PROTOCOL_ID,
        sources:({actorId,workspace,listResources})=>[...codingWorkspaceSources(workspace,actorId),
          ...(listResources?[codingMcpSource(listResources)]:[])],
        encode:({text,mentions},opts)=>encodeCodingInput(text,{...opts,mentions}),
      });
      api.registerProtocolTraits?.(CODING_PROTOCOL_ID, CODING_TRAITS);
      api.registerRenderer({
        id: "duya.coding.turn_state",
        tier: "protocol",
        protocol: CODING_PROTOCOL_ID,
        entryKind: "coding.turn_state",
        // The status projection consumes these entries; the raw inspector still shows them.
        renderEntry: () => [],
      });
      api.registerRenderer({
        id: "duya.coding.runtime_context",
        tier: "protocol",
        protocol: CODING_PROTOCOL_ID,
        entryKind: "coding.runtime_context",
        renderEntry: () => [],
      });
      api.registerRenderer({
        id: "duya.coding.model_profile",
        tier: "protocol",
        protocol: CODING_PROTOCOL_ID,
        entryKind: "coding.model_profile",
        // The footer projects the current profile; raw mode keeps the durable record.
        renderEntry: () => [],
      });
      api.registerRenderer({
        id: "duya.coding.inbox.item",
        tier: "protocol",
        protocol: CODING_PROTOCOL_ID,
        entryKind: "coding.inbox.item",
        // Task views consume these records independently of the conversation timeline.
        renderEntry: () => [],
      });
      api.registerRenderer({
        id: "duya.coding.tool_call",
        tier: "protocol",
        protocol: CODING_PROTOCOL_ID,
        renderToolCall: (name, input, ctx: TuiRenderContext) => {
          const lines = formatCodingToolCall(name, input, ctx.cols, ctx.palette);
          if (!lines) return null;
          return makeToolBlock(
            `coding:tc:${name}`,
            `${name}:${ctx.theme}:${JSON.stringify(input)}`,
            lines,
          );
        },
      });

      api.registerRenderer({
        id: "duya.coding.tool_result",
        tier: "protocol",
        protocol: CODING_PROTOCOL_ID,
        renderToolResult: (entry, ctx: TuiRenderContext) => {
          const lines = formatCodingToolResult(entry, ctx.cols, ctx.palette);
          if (!lines) return null;
          return makeToolBlock(
            `coding:tr:${entry.toolCallId}`,
            `${entry.toolCallId}:${ctx.theme}`,
            lines,
          );
        },
      });

      api.registerRenderer({
        id: "duya.coding.ephemeral_process",
        tier: "protocol",
        protocol: CODING_PROTOCOL_ID,
        renderEphemeral: (eph, ctx: TuiRenderContext) => {
          if (eph.kind !== "process") return null;
          const lines = [
            `  ${paint(ctx.palette.thinking, "bash")} ${paint(ctx.palette.muted, `${ANSI.dim}(running)${ANSI.reset}`)}`,
          ];
          const combined = (eph.stdout + eph.stderr).trim();
          if (combined) {
            for (const l of combined.split("\n").slice(-4)) {
              lines.push(
                `    ${paint(ctx.palette.muted, truncateCols(l, Math.max(18, ctx.cols - 6)))}`,
              );
            }
          }
          return makeToolBlock(eph.callId, `${eph.callId}:${eph.lastChunkIndex}:${ctx.theme}`, lines);
        },
      });

      api.registerRenderer({
        id: "duya.coding.mcp-install",
        tier: "protocol",
        protocol: CODING_PROTOCOL_ID,
        uiKind: CODING_MCP_INSTALL_KIND,
        renderInteraction: (req, cols) => {
          const proposal = parseMcpInstallProposal(req.payload);
          if (!proposal) return legacyLines(["Invalid MCP installation request. Press Esc to cancel."]);
          const details = proposal.transport.kind === "http" ? proposal.transport.url
            : JSON.stringify([proposal.transport.command, ...proposal.transport.args]);
          // Do not allow confirmation of a command whose preview cannot be inspected in the TUI.
          const width = Math.max(4, cols - 4);
          const chunks: string[] = [];
          let line = "";
          for (const character of details) {
            if (truncateCols(line + character, width) !== line + character) {
              chunks.push(line);
              line = "";
            }
            line += character;
          }
          chunks.push(line);
          return legacyLines([
            "Add MCP '" + proposal.id + "' to this user's Duya configuration?",
            ...chunks,
            proposal.transport.kind === "stdio" ? "This runs a local program as your user." : "This connects to the shown server.",
            "Type INSTALL to confirm, or SKIP to decline. Existing session permissions are unchanged.",
          ]);
        },
      });

      api.registerRenderer({
        id: "duya.coding.question",
        tier: "protocol",
        protocol: CODING_PROTOCOL_ID,
        uiKind: CODING_QUESTION_UI_KIND,
        renderInteraction: (req, cols) => renderCodingQuestionInteraction(req, cols),
        formatInteractionResponse: (req, rawInput) => formatCodingQuestionResponse(req, rawInput),
      });
    },
  };
}

export default createCodingTuiExtension;
