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
        "Pause and ask the user one or more structured questions when requirements or decisions cannot be inferred from the workspace.",
      inputSchema: {
        type: "object",
        properties: {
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
      const parsed = parseQuestions(input.questions);
      if ("error" in parsed) {
        return { kind: "done", ok: false, output: null, error: parsed.error };
      }

      const questionsJson = parsed.questions as unknown as JsonValue;
      return {
        kind: "suspend",
        reason: "awaiting_user_input",
        uiKind: CODING_QUESTION_UI_KIND,
        id: `q_${ctx.toolCallId ?? ctx.idempotencyKey}`,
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
