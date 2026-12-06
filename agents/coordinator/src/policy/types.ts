import type {
  CoordinatorInboundMessage,
  HumanResolutionDecision,
  ProjectControlState,
  TaskSpecInput,
  VerificationRule,
  WorkerTaskAction,
} from "../protocol.js";

export type PolicyAction =
  | {
      kind: "init_project";
      project_id: string;
      goal: string;
      tasks: TaskSpecInput[];
      memory_notes?: string[];
    }
  | {
      kind: "add_tasks";
      tasks: TaskSpecInput[];
    }
  | {
      kind: "cancel_tasks";
      task_ids: string[];
    }
  | {
      kind: "resolve_task";
      task_id: string;
      decision: HumanResolutionDecision;
      note?: string;
      updated_actions?: WorkerTaskAction[];
      updated_verify_rules?: VerificationRule[];
    }
  | {
      kind: "update_memory";
      notes: string[];
    }
  | {
      kind: "ask_human";
      question: string;
      options?: string[];
    }
  | {
      kind: "reply_user";
      message: string;
    };

export interface CoordinatorPolicy {
  decide(
    state: ProjectControlState | null,
    memory: string,
    event: CoordinatorInboundMessage,
  ): Promise<PolicyAction[]> | PolicyAction[];
}
