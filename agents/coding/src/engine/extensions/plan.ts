import { randomUUID } from "node:crypto";
import type { JsonValue } from "@duya-ai/protocol";
import type { CodingControlState } from "../../protocol.js";
import { CODING_PLAN_STATE, CODING_PLAN_TOOL, readPlanDraft } from "../../wire/plan.js";
import type { HarnessExtension } from "./types.js";

const slot = "coding.plan";
const submit = CODING_PLAN_TOOL;
const setPlan = (state: CodingControlState, value: JsonValue): CodingControlState => ({
  ...state, extensionState: { ...state.extensionState, [slot]: value },
});
const marker = (epoch?: string) => ({
  kind: CODING_PLAN_STATE, data: { kind: CODING_PLAN_STATE, ...(epoch ? { epoch } : {}) },
});
const canChange = (state: CodingControlState) => !(
  state.phase !== "idle" || state.activeTurnId || state.pendingToolCalls.length || state.pendingTrap ||
  state.pendingTraps?.length || state.pendingInteraction
);
const readonlyTools = new Set(["read", "grep", "glob"]);
function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}
function stateOf(state: CodingControlState) {
  const value = object(state.extensionState?.[slot]);
  const epoch = value?.epoch;
  const approved = value?.approved;
  return {
    epoch: typeof epoch === "string" ? epoch : undefined,
    approved: typeof approved === "string" ? approved : undefined,
    approvedRevision: typeof value?.revision === "string" ? value.revision : undefined,
  };
}

export function createPlanExtension(): HarnessExtension<CodingControlState> {
  return {
    name: slot,
    hooks: {
      async admitUserInput(message, state, rt) {
        const raw = object(message.payload)?.plan;
        const { epoch } = stateOf(state);
        if (raw === undefined && (!epoch || !canChange(state))) return;
        const plan = object(raw);
        if (!canChange(state)) throw new Error("Finish or cancel the current turn before changing Plan mode");
        if (raw === undefined || plan?.action === "start") {
          const nextEpoch = randomUUID();
          return { state: setPlan(state, { epoch: nextEpoch }), entries: [marker(nextEpoch)] };
        }
        if (plan?.action !== "approve" || typeof plan.revision !== "string" || !epoch) {
          throw new Error("There is no active plan revision to approve");
        }
        const draft = readPlanDraft(await rt.readEntries(), epoch);
        if (!draft || draft.revision !== plan.revision) throw new Error("Plan revision changed. Review the latest plan first.");
        return {
          state: setPlan(state, { approved: draft.markdown, revision: draft.revision }),
          entries: [marker()],
        };
      },
    },
    toolPolicy(state) {
      return stateOf(state).epoch
        ? tool => (tool.readOnly === true && readonlyTools.has(tool.definition.name)) ||
          tool.definition.name === "ask_user" || tool.definition.name === submit
        : undefined;
    },
    async contextSlots({ state }) {
      const { epoch, approved } = stateOf(state);
      if (epoch) return { dynamicTail: [
        "Plan mode is active. Explore the repository without making changes. Ask focused questions if needed, then call submit_plan with an actionable Markdown plan and verification steps. End the turn and wait for the user to approve the revision; do not implement it.",
      ] };
      return approved ? { dynamicTail: [`The user approved this project plan:\n${approved}`] } : {};
    },
    tools: [{
      definition: {
        name: submit,
        description: "Submit a Markdown implementation plan for user review while Plan mode is active.",
        inputSchema: {
          type: "object", additionalProperties: false, required: ["markdown"],
          properties: { markdown: { type: "string", minLength: 1, maxLength: 2500 } },
        },
      },
      async execute(input, ctx) {
        const epoch = ctx.controlState && stateOf(ctx.controlState as CodingControlState).epoch;
        const text = typeof input.markdown === "string" ? input.markdown.trim() : "";
        if (!epoch || !text || Buffer.byteLength(text) > 2500) {
          return { kind: "done", ok: false, output: null, error: "Plan mode and 1–2500 bytes of Markdown are required" };
        }
        return { kind: "done", ok: true, output: { epoch, markdown: text } };
      },
    }],
    commands: [{
      name: "plan",
      description: "Explore without writing, review a plan, or approve a revision",
      argument: "[on|status|off|approve <revision>]",
      async execute(argument, rt, message) {
        if (message.sender.kind !== "client") throw new Error("Only a client can control Plan mode");
        if (!canChange(rt.state)) {
          throw new Error("Finish or cancel the current turn before changing Plan mode");
        }
        const [action = "on", revision, ...rest] = argument.trim().split(/\s+/u).filter(Boolean);
        const { epoch, approvedRevision } = stateOf(rt.state);
        const save = (plan: JsonValue, activation?: string) => rt.commit({
          controlState: setPlan(rt.state, plan), appendEntries: [marker(activation)],
        });
        if (action === "on" && !revision) {
          if (!epoch) { const activation = randomUUID(); await save({ epoch: activation }, activation); }
          return "Plan mode is on. Send a task to explore without editing.";
        }
        if (action === "off" && !revision) {
          await save(null);
          return "Plan mode is off. No plan was approved.";
        }
        if (action !== "status" && action !== "approve" || rest.length ||
            (action === "status" ? revision : !revision)) {
          throw new Error("Usage: /plan [on|status|off|approve <revision>]");
        }
        if (!epoch) {
          if (action === "approve") {
            if (revision === approvedRevision) return "Plan already approved.";
            throw new Error("Plan mode is not active");
          }
          return "Plan mode is off.";
        }
        const draft = readPlanDraft(await rt.readEntries(), epoch);
        if (!draft) {
          if (action === "approve") throw new Error("No plan to approve");
          return "Plan mode is on. No plan has been submitted.";
        }
        if (action === "status") return `${draft.markdown}\n\nApprove: /plan approve ${draft.revision}`;
        if (revision !== draft.revision) throw new Error("Plan revision changed. Run /plan status before approving.");
        await save({ approved: draft.markdown, revision: draft.revision });
        return "Plan approved. Send a message to begin implementation.";
      },
    }],
  };
}
