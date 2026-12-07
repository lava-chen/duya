import {
  ANSI, compactJson, legacyLines, paint, prefixLines, truncateCols, wrapPlainText,
  type DocumentBlock, type TuiExtension, type TuiRenderContext,
} from "@duya/tui";

const CONVERSATION_TRAIT_ID = "duya.conversation/v1";
const AGENT_COMMANDS_ENTRY = "common.commands";
const AGENT_COMMAND_RESULT_ENTRY = "common.command_result";

type Content = { type: string; text?: string; name: string; input: Record<string, unknown> };
type ConversationUserMsgEntry = { content: Content[]; isSteer?: boolean };
type ConversationAssistantTurnEntry = { content: Content[]; stopReason: string };
type ConversationToolResultEntry = Parameters<TuiRenderContext["renderToolResult"]>[0];
type ConversationCompactionEntry = { summary: string };
type CommonSystemNoteEntry = { reason: string; detail?: unknown };

function renderProseBlocks(
  id: string,
  text: string,
  streaming: boolean,
  ctx: TuiRenderContext,
): DocumentBlock[] {
  return ctx.markdown
    .blocks(text, {
      ...ctx.linkContext,
      width: 80,
      themeId: ctx.theme,
      streaming,
      blockId: id,
    })
    .map((block) => ({
      ...block,
      render: (width: number) =>
        prefixLines(
          block.render(Math.max(1, width - (width > 2 ? 2 : 0))),
          width > 2 ? "  " : "",
        ),
    }));
}

function makeLineBlock(id: string, key: string, lines: string[]): DocumentBlock {
  return {
    id,
    key,
    render: () => legacyLines(lines),
  };
}

/**
 * Built-in TUI extension implementing generic `duya.conversation/v1` rendering
 * so any conversation-capable agent works seamlessly without protocol hardcoding.
 */
export function createConversationTuiExtension(): TuiExtension {
  return {
    name: "builtin.conversation",
    order: 10,
    register(api) {
      api.registerRenderer({
        id: "builtin.conversation.commands_hide",
        tier: "trait",
        trait: CONVERSATION_TRAIT_ID,
        entryKind: AGENT_COMMANDS_ENTRY,
        renderEntry: () => [],
      });

      api.registerRenderer({
        id: "builtin.conversation.command_result",
        tier: "trait",
        trait: CONVERSATION_TRAIT_ID,
        entryKind: AGENT_COMMAND_RESULT_ENTRY,
        renderEntry: (entry, ctx) => {
          const data = entry.data as { text?: unknown; ok?: unknown } | null;
          if (!data || typeof data.text !== "string") return null;
          const lines = wrapPlainText(data.text, Math.max(16, ctx.cols - 4)).map((line) =>
            paint(data.ok === true ? ctx.palette.muted : ctx.palette.warning, line),
          );
          return [makeLineBlock(entry.entry_id, `${entry.entry_id}:${ctx.theme}`, lines)];
        },
      });

      api.registerRenderer({
        id: "builtin.conversation.user_msg",
        tier: "trait",
        trait: CONVERSATION_TRAIT_ID,
        entryKind: "conversation.user_msg",
        renderEntry: (entry, ctx) => {
          const data = entry.data as unknown as ConversationUserMsgEntry;
          if (!data || !Array.isArray(data.content)) return null;
          const badge = data.isSteer ? `${paint(ctx.palette.warning, "[steer]")} ` : "";
          const text = data.content
            .map((b) => (b.type === "text" ? b.text : `[${b.type}]`))
            .join(" ");
          const wrapped = wrapPlainText(text, Math.max(16, ctx.cols - 8));
          const lines = [
            `${paint(ctx.palette.user + ANSI.bold, "you")} ${badge}${paint(ctx.palette.promptBg + ctx.palette.text, ` ${wrapped[0] ?? ""} `)}`,
            ...wrapped
              .slice(1)
              .map((extra) => `    ${paint(ctx.palette.promptBg + ctx.palette.text, ` ${extra} `)}`),
          ];
          return [makeLineBlock(entry.entry_id, `${entry.entry_id}:${ctx.theme}`, lines)];
        },
      });

      api.registerRenderer({
        id: "builtin.conversation.assistant_turn",
        tier: "trait",
        trait: CONVERSATION_TRAIT_ID,
        entryKind: "conversation.assistant_turn",
        renderEntry: (entry, ctx) => {
          const data = entry.data as unknown as ConversationAssistantTurnEntry;
          if (!data || !Array.isArray(data.content)) return null;
          const blocks: DocumentBlock[] = [
            {
              id: entry.entry_id,
              key: `${entry.entry_id}:${ctx.theme}`,
              render: () => [
                {
                  spans: [
                    { text: "assistant", style: { fg: "accent", bold: true } },
                    { text: ` (${data.stopReason})`, style: { fg: "muted" } },
                  ],
                },
              ],
            },
          ];

          data.content.forEach((content, index) => {
            if (content.type === "thinking" && content.text) {
              const line = `  ${paint(ctx.palette.thinking, "[thinking]")} ${paint(
                ctx.palette.muted,
                truncateCols(content.text.replace(/\s+/g, " "), Math.max(18, ctx.cols - 16)),
              )}`;
              blocks.push(
                makeLineBlock(`${entry.entry_id}:${index}`, `${entry.entry_id}:${index}:${ctx.theme}`, [line]),
              );
            } else if (content.type === "text" && content.text) {
              blocks.push(...renderProseBlocks(`${entry.entry_id}:${index}`, content.text, false, ctx));
            } else if (content.type === "tool_use") {
              const callBlocks = ctx.renderToolCall(content.name, content.input);
              blocks.push(
                ...callBlocks.map((b, sub) => ({
                  ...b,
                  id: `${entry.entry_id}:${index}:${sub}`,
                })),
              );
            }
          });
          return blocks;
        },
      });

      api.registerRenderer({
        id: "builtin.conversation.tool_result",
        tier: "trait",
        trait: CONVERSATION_TRAIT_ID,
        entryKind: "conversation.tool_result",
        renderEntry: (entry, ctx) => {
          const data = entry.data as unknown as ConversationToolResultEntry;
          if (!data || typeof data.toolName !== "string") return null;
          return ctx.renderToolResult(data).map((b, idx) => ({
            ...b,
            id: `${entry.entry_id}:${idx}`,
          }));
        },
      });

      api.registerRenderer({
        id: "builtin.conversation.compaction",
        tier: "trait",
        trait: CONVERSATION_TRAIT_ID,
        entryKind: "conversation.compaction",
        renderEntry: (entry, ctx) => {
          const data = entry.data as unknown as ConversationCompactionEntry;
          if (!data || typeof data.summary !== "string") return null;
          const line = paint(
            ctx.palette.muted,
            `[compaction] ${truncateCols(data.summary, Math.max(20, ctx.cols - 15))}`,
          );
          return [makeLineBlock(entry.entry_id, `${entry.entry_id}:${ctx.theme}`, [line])];
        },
      });

      api.registerRenderer({
        id: "builtin.conversation.system_note",
        tier: "trait",
        trait: CONVERSATION_TRAIT_ID,
        entryKind: "common.system_note",
        renderEntry: (entry, ctx) => {
          const data = entry.data as unknown as CommonSystemNoteEntry;
          if (!data || typeof data.reason !== "string") return null;
          const line = `${paint(ctx.palette.warning, `[system:${data.reason}]`)} ${paint(
            ctx.palette.muted,
            compactJson(data.detail, Math.max(18, ctx.cols - 24)),
          )}`;
          return [makeLineBlock(entry.entry_id, `${entry.entry_id}:${ctx.theme}`, [line])];
        },
      });

      api.registerRenderer({
        id: "builtin.conversation.ephemeral_model",
        tier: "trait",
        trait: CONVERSATION_TRAIT_ID,
        renderEphemeral: (eph, ctx) => {
          if (eph.kind !== "model") return null;
          const blocks: DocumentBlock[] = [
            makeLineBlock(`${eph.callId}:hdr`, `${eph.callId}:hdr:${ctx.theme}`, [
              `${paint(ctx.palette.accent + ANSI.bold, "assistant")} ${paint(ctx.palette.muted, "(streaming)")}`,
            ]),
          ];
          if (eph.thinking) {
            blocks.push(
              makeLineBlock(`${eph.callId}:think`, `${eph.callId}:think:${eph.thinking.length}:${ctx.theme}`, [
                `  ${paint(ctx.palette.thinking, "[thinking]")} ${paint(
                  ctx.palette.muted,
                  truncateCols(eph.thinking.replace(/\s+/g, " "), Math.max(18, ctx.cols - 16)),
                )}`,
              ]),
            );
          }
          for (const tc of Object.values(eph.toolCalls)) {
            blocks.push(
              makeLineBlock(
                `${eph.callId}:tc:${tc.id}`,
                `${eph.callId}:tc:${tc.id}:${tc.argsText.length}:${ctx.theme}`,
                [
                  `  ${paint(ctx.palette.thinking, `> ${tc.name || "tool"}`)} ${paint(
                    ctx.palette.muted,
                    truncateCols(tc.argsText, Math.max(16, ctx.cols - 20)),
                  )}`,
                ],
              ),
            );
          }
          if (eph.text) {
            blocks.push(...renderProseBlocks(eph.callId, eph.text, true, ctx));
          }
          return blocks;
        },
      });
    },
  };
}
