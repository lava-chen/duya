import type {
  CommonControlState,
  HarnessExtension,
  ToolDefinition,
  ToolExecOutcome,
  ToolInvokeContext,
} from "../shared.js";
import type { JsonValue } from "@duya-ai/protocol";
import {
  CODING_QUESTION_UI_KIND,
  type CodingQuestionItem,
  type CodingQuestionOption,
} from "../../protocol.js";

export type QuestionOption = CodingQuestionOption;
export type QuestionPromptItem = CodingQuestionItem;

export interface QuestionExtensionOptions {
  /** Deterministic extension sort weight (default 15). */
  order?: number;
}

function parseQuestions(
  raw: unknown,
): { questions: QuestionPromptItem[] } | { error: string } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { error: "ask_user requires a non-empty 'questions' array" };
  }

  const questions: QuestionPromptItem[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return { error: `ask_user questions[${i}] must be an object` };
    }
    const obj = entry as Record<string, unknown>;
    const id = typeof obj.id === "string" ? obj.id.trim() : "";
    const question = typeof obj.question === "string" ? obj.question.trim() : "";
    if (!id) {
      return { error: `ask_user questions[${i}] requires a non-empty 'id'` };
    }
    if (!question) {
      return { error: `ask_user questions[${i}] requires a non-empty 'question'` };
    }

    let options: QuestionOption[] | undefined;
    if (obj.options !== undefined) {
      if (!Array.isArray(obj.options)) {
        return { error: `ask_user questions[${i}].options must be an array` };
      }
      options = [];
      for (let j = 0; j < obj.options.length; j++) {
        const opt = obj.options[j];
        if (!opt || typeof opt !== "object" || Array.isArray(opt)) {
          return { error: `ask_user questions[${i}].options[${j}] must be an object` };
        }
        const optObj = opt as Record<string, unknown>;
        const label = typeof optObj.label === "string" ? optObj.label.trim() : "";
        if (!label) {
          return { error: `ask_user questions[${i}].options[${j}] requires a non-empty 'label'` };
        }
        const description =
          typeof optObj.description === "string" && optObj.description.trim()
            ? optObj.description.trim()
            : undefined;
        options.push({ label, ...(description ? { description } : {}) });
      }
    }

    const multiSelect = typeof obj.multiSelect === "boolean" ? obj.multiSelect : undefined;
    questions.push({
      id,
      question,
      ...(options ? { options } : {}),
      ...(multiSelect !== undefined ? { multiSelect } : {}),
    });
  }

  return { questions };
}

/**
 * Pure extension providing `ask_user` via the generic interaction suspend primitive
 * (`uiKind: "coding.question"`), keeping the core loop unaware of question schemas.
 */
export function createQuestionExtension<
  TControl extends CommonControlState = CommonControlState,
>(options: QuestionExtensionOptions = {}): HarnessExtension<TControl> {
  const order = options.order ?? 15;

  const askUserTool: ToolDefinition = {
    readOnly: false,
    definition: {
      name: "ask_user",
      description:
        "Ask structured questions. Use wait (default) when the answer is required before continuing; use background only if independent work can continue. Only one background question request may be pending. Its receipt is not an answer; the actual user reply arrives separately.",
      inputSchema: {
        type: "object",
        properties: {
          waitMode: { type: "string", enum: ["wait", "background"], description: "Pause for the answer, or continue independent work while the question is pending." },
          questions: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                question: { type: "string" },
                multiSelect: { type: "boolean" },
                options: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      label: { type: "string" },
                      description: { type: "string" },
                    },
                    required: ["label"],
                  },
                },
              },
              required: ["id", "question"],
            },
          },
        },
        required: ["questions"],
      },
    },
    async execute(
      input: Record<string, unknown>,
      ctx: ToolInvokeContext,
    ): Promise<ToolExecOutcome> {
      if (input.waitMode !== undefined && input.waitMode !== "wait" && input.waitMode !== "background") {
        return { kind: "done", ok: false, output: null, error: "waitMode must be wait or background" };
      }
      const parsed = parseQuestions(input.questions);
      if ("error" in parsed) {
        return { kind: "done", ok: false, output: null, error: parsed.error };
      }

      if (input.waitMode === "background" && (parsed.questions.length > 5
        || new Set(parsed.questions.map(q => q.id)).size !== parsed.questions.length
        || JSON.stringify(parsed.questions).length > 8_192)) {
        return { kind: "done", ok: false, output: null, error: "Use up to five distinct questions within 8192 characters" };
      }
      const questionsJson = parsed.questions as unknown as JsonValue;
      return {
        kind: "suspend",
        reason: "awaiting_user_input",
        ...(input.waitMode === "background" ? { background: true } : {}),
        uiKind: CODING_QUESTION_UI_KIND,
        id: input.waitMode === "background" ? `q_background_${ctx.idempotencyKey}` : `q_${ctx.toolCallId ?? ctx.idempotencyKey}`,
        payload: {
          questions: questionsJson,
        },
      };
    },
  };

  return {
    name: "question",
    order,
    tools: [askUserTool],
  };
}
