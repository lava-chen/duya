import type { CoordinatorInboundMessage, ProjectControlState } from "../protocol.js";
import type { CoordinatorPolicy, PolicyAction } from "./types.js";

/**
 * Zero-LLM deterministic policy for Slice 1 demos, chaos regression tests,
 * and structured brief execution.
 */
export class ScriptedPolicy implements CoordinatorPolicy {
  decide(
    state: ProjectControlState | null,
    _memory: string,
    event: CoordinatorInboundMessage,
  ): PolicyAction[] {
    switch (event.kind) {
      case "project.start": {
        return [
          {
            kind: "init_project",
            project_id: event.project_id,
            goal: event.goal,
            tasks: event.tasks,
            memory_notes: event.memory_notes,
          },
          {
            kind: "reply_user",
            message: `Project ${event.project_id} initialized with ${event.tasks.length} task(s).`,
          },
        ];
      }
      case "project.message": {
        if (!state) {
          return [
            {
              kind: "reply_user",
              message: "Project has not been initialized yet; send project.start first.",
            },
          ];
        }
        const actions: PolicyAction[] = [];
        if (event.add_memory_notes && event.add_memory_notes.length > 0) {
          actions.push({ kind: "update_memory", notes: event.add_memory_notes });
        }
        if (event.cancel_task_ids && event.cancel_task_ids.length > 0) {
          actions.push({ kind: "cancel_tasks", task_ids: event.cancel_task_ids });
        }
        if (event.add_tasks && event.add_tasks.length > 0) {
          actions.push({ kind: "add_tasks", tasks: event.add_tasks });
        }
        if (event.text) {
          actions.push({
            kind: "reply_user",
            message: `Received message for ${state.project_id}: ${event.text}`,
          });
        }
        return actions;
      }
      case "project.resolve": {
        return [
          {
            kind: "resolve_task",
            task_id: event.task_id,
            decision: event.decision,
            note: event.note,
            updated_actions: event.updated_actions,
            updated_verify_rules: event.updated_verify_rules,
          },
          {
            kind: "reply_user",
            message: `Applied resolution '${event.decision}' for task ${event.task_id}.`,
          },
        ];
      }
      default:
        return [];
    }
  }
}
