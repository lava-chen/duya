import type {
  CommonControlState,
  HarnessExtension,
  ToolDefinition,
  ToolExecOutcome,
  ToolInvokeContext,
} from "@duya/harness";

export type TodoItemStatus = "pending" | "in_progress" | "completed" | "cancelled";

export interface TodoItem {
  id: string;
  content: string;
  status: TodoItemStatus;
}

export interface TodoExtensionOptions {
  /** Deterministic extension sort weight (default 10). */
  order?: number;
}

const VALID_STATUSES = new Set<TodoItemStatus>([
  "pending",
  "in_progress",
  "completed",
  "cancelled",
]);

function parseTodoItems(raw: unknown): { items: TodoItem[] } | { error: string } {
  if (!Array.isArray(raw)) {
    return { error: "todo_write requires an 'items' array" };
  }
  const items: TodoItem[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return { error: `todo_write item[${i}] must be an object` };
    }
    const obj = entry as Record<string, unknown>;
    const id = typeof obj.id === "string" ? obj.id.trim() : "";
    const content = typeof obj.content === "string" ? obj.content.trim() : "";
    const status = typeof obj.status === "string" ? (obj.status as TodoItemStatus) : undefined;
    if (!id) {
      return { error: `todo_write item[${i}] requires a non-empty 'id'` };
    }
    if (!content) {
      return { error: `todo_write item[${i}] requires a non-empty 'content'` };
    }
    if (!status || !VALID_STATUSES.has(status)) {
      return {
        error: `todo_write item[${i}] status must be one of: pending, in_progress, completed, cancelled`,
      };
    }
    items.push({ id, content, status });
  }
  return { items };
}

function formatTodoWidgetLines(items: ReadonlyArray<TodoItem>): string[] {
  return items.map((item) => {
    const marker =
      item.status === "completed"
        ? "[x]"
        : item.status === "in_progress"
          ? "[~]"
          : item.status === "cancelled"
            ? "[-]"
            : "[ ]";
    return `${marker} ${item.id}: ${item.content}`;
  });
}

/**
 * Pure extension providing `todo_write`. Persists checklist state in its own
 * `tool_result` entries and updates the surface via generic `ctx.ui.setWidget`.
 */
export function createTodoExtension<
  TControl extends CommonControlState = CommonControlState,
>(options: TodoExtensionOptions = {}): HarnessExtension<TControl> {
  const order = options.order ?? 10;

  const todoWriteTool: ToolDefinition = {
    readOnly: false,
    definition: {
      name: "todo_write",
      description:
        "Replace the current session task checklist to track multi-step progress. Always send the full ordered list of items.",
      inputSchema: {
        type: "object",
        properties: {
          items: {
            type: "array",
            description: "Full ordered checklist replacing the previous list.",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                content: { type: "string" },
                status: {
                  type: "string",
                  enum: ["pending", "in_progress", "completed", "cancelled"],
                },
              },
              required: ["id", "content", "status"],
            },
          },
        },
        required: ["items"],
      },
    },
    async execute(
      input: Record<string, unknown>,
      ctx: ToolInvokeContext,
    ): Promise<ToolExecOutcome> {
      const parsed = parseTodoItems(input.items);
      if ("error" in parsed) {
        return { kind: "done", ok: false, output: null, error: parsed.error };
      }

      if (ctx.ui) {
        await ctx.ui.setWidget(
          "todo",
          parsed.items.length > 0 ? formatTodoWidgetLines(parsed.items) : null,
          { placement: "aboveEditor" },
        );
      }

      return {
        kind: "done",
        ok: true,
        output: {
          count: parsed.items.length,
          items: parsed.items,
        },
      };
    },
  };

  return {
    name: "todo",
    order,
    tools: [todoWriteTool],
  };
}
