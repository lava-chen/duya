import type { ToolInvokeContext } from "../shared.js";

type SearchResult = {
  matches: readonly unknown[];
  partial: boolean;
  reasons?: readonly string[];
};

const MAX_RECENT_SEARCHES = 24;
const mutationMarkers = new WeakMap<ToolInvokeContext["kernel"], object>();

/** A write-capable tool may change the workspace, even on a failed result. */
export function invalidateSearchProgress(kernel: ToolInvokeContext["kernel"]) {
  mutationMarkers.set(kernel, {});
}

// Never suppress a scan when the earlier result may reflect permissions or a concurrent change.
const BUDGET_REASONS = new Set(["scan_budget", "directory_budget", "file_budget", "line_too_long", "regex_timeout"]);

type Admission = { skippedRepeat: true; reasons: string[]; nextStep: string } | { release(): void };

function waitForScan(pending: Promise<void>, signal?: AbortSignal) {
  if (!signal) return pending;
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void pending.then(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    });
  });
}

export type SearchProgress = {
  before(key: string, signal?: AbortSignal): Promise<Admission>;
  finish(key: string, scope: string, result: SearchResult): string | undefined;
};

/** Volatile, bounded state for one built-in tool. Never caches file contents or grants. */
export function createSearchProgress() {
  let current: { actorId: string; turnId: string; kernel: ToolInvokeContext["kernel"]; marker?: object; guard: SearchProgress } | undefined;
  return (ctx: ToolInvokeContext): SearchProgress | undefined => {
    const state = ctx.controlState;
    const turnId = state && "activeTurnId" in state ? state.activeTurnId : undefined;
    if (typeof turnId !== "string" || !turnId || !ctx.actorId) {
      current = undefined;
      return;
    }
    const marker = mutationMarkers.get(ctx.kernel);
    if (current?.actorId === ctx.actorId && current.turnId === turnId &&
        current.kernel === ctx.kernel && current.marker === marker) return current.guard;
    const repeats = new Map<string, { scope: string; reasons: string[] }>();
    const inFlight = new Map<string, Promise<void>>();
    const guard: SearchProgress = {
      async before(key, signal) {
        for (;;) {
          signal?.throwIfAborted();
          const previous = repeats.get(key);
          if (previous) return {
            skippedRepeat: true,
            reasons: previous.reasons,
            nextStep: "Skipped an equivalent scan that already ended incomplete this turn. This is not evidence of absence. Change the directory or file filter, or use another search tool.",
          };
          const pending = inFlight.get(key);
          if (!pending) break;
          // Equivalent calls can be batched in parallel. Let the first finish
          // before deciding whether its result justifies skipping this one.
          await waitForScan(pending, signal);
        }
        let done!: () => void;
        inFlight.set(key, new Promise<void>(resolve => { done = resolve; }));
        return { release() { inFlight.delete(key); done(); } };
      },
      finish(key, scope, result) {
        if (result.matches.length || !result.partial || !result.reasons?.length ||
            !result.reasons.every(reason => BUDGET_REASONS.has(reason))) {
          // A successful or materially different outcome breaks this scope's streak.
          for (const [attempt, entry] of repeats) if (entry.scope === scope) repeats.delete(attempt);
          return;
        }
        const repeatedScope = [...repeats].some(([attempt, entry]) => attempt !== key && entry.scope === scope);
        if (repeats.size >= MAX_RECENT_SEARCHES) repeats.delete(repeats.keys().next().value!);
        repeats.set(key, { scope, reasons: [...result.reasons] });
        if (repeatedScope) return "Different searches in this scope have repeatedly ended incomplete and empty. Change the directory or file filter before drawing a conclusion.";
      },
    };
    current = { actorId: ctx.actorId, turnId, kernel: ctx.kernel, marker, guard };
    return guard;
  };
}
