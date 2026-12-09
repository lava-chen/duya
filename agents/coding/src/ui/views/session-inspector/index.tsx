import { displayViewImageResult, VIEW_IMAGE_TOOL } from "../../../presentation/index.js";
import React from "react";
import type { SessionSummary } from "@duya/plugin/session";
import type { SessionProjection } from "../../../presentation/projection";
import { BACKGROUND_TASKS_PANEL } from "../../extensions/panel-ids";
import type { UiExtension, UiWorkbenchContext } from "../../extensions/types";

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function nonnegativeNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function AgentTree({ parentId, sessions, select, ancestors }: {
  parentId: string;
  sessions: ReadonlyArray<SessionSummary>;
  select?: (actorId: string) => Promise<void> | void;
  ancestors: ReadonlySet<string>;
}) {
  const children = sessions.filter((session) => session.parentActorId === parentId && !ancestors.has(session.actorId));
  if (!children.length) return null;
  return <ul className="space-y-1 pl-3">{children.map((child) => {
    const nextAncestors = new Set(ancestors).add(child.actorId);
    return <li key={child.actorId}>
      <button type="button" disabled={!select} onClick={() => void select?.(child.actorId)} className="text-left hover:text-[var(--accent)]">{child.title || child.actorId} · {child.status}</button>
      <AgentTree parentId={child.actorId} sessions={sessions} select={select} ancestors={nextAncestors} />
    </li>;
  })}</ul>;
}

function SessionDetails({ projection, ctx }: { projection: SessionProjection; ctx: UiWorkbenchContext }) {
  const calls: Array<{ id: string; name: string; input: unknown }> = [];
  const results = new Map<string, Record<string, unknown>>();
  let inputTotal = 0;
  let outputTotal = 0;
  let latestInput: number | null = null;
  let usageCount = 0;
  for (const entry of projection.entries) {
    const data = record(entry.data);
    if (data?.kind === "conversation.assistant_turn") {
      if (Array.isArray(data.content)) {
        for (const block of data.content) {
          const value = record(block);
          if (value?.type === "tool_use" && typeof value.id === "string" && typeof value.name === "string") {
            calls.push({ id: value.id, name: value.name, input: value.input });
          }
        }
      }
      const usage = record(data.usage);
      const input = nonnegativeNumber(usage?.inputTokens);
      const output = nonnegativeNumber(usage?.outputTokens);
      if (input !== null && output !== null) {
        inputTotal += input; outputTotal += output; latestInput = input; usageCount++;
      }
    } else if (data?.kind === "conversation.tool_result" && typeof data.toolCallId === "string") {
      results.set(data.toolCallId, data);
    }
  }
  const knownIds = new Set(calls.map((call) => call.id));
  const orphanResults = [...results.entries()].filter(([id]) => !knownIds.has(id));
  const liveCalls = Object.values(projection.ephemeralByCallId).flatMap((call) => Object.values(call.toolCalls)).filter((call) => !knownIds.has(call.id));
  const processes = Object.values(projection.ephemeralByCallId).filter((call) => call.kind === "process");
  const children = ctx.sessions.some((session) => session.parentActorId === projection.actorId && session.actorId !== projection.actorId);
  return <div className="space-y-4 text-xs text-[var(--text)]">
    <section><h3 className="font-medium">Sub-agents</h3>
      {children ? <AgentTree parentId={projection.actorId} sessions={ctx.sessions} select={ctx.readSession ? actorId => { ctx.openPanel(BACKGROUND_TASKS_PANEL, undefined, { actorId }); } : undefined} ancestors={new Set([projection.actorId])} /> : <p className="text-[var(--muted)]">None</p>}
    </section>
    <section><h3 className="font-medium">Background processes</h3>
      {processes.length ? processes.map((process) => <details key={process.callId}><summary>{process.callId} · Running</summary><pre className="whitespace-pre-wrap break-words">{process.stdout}{process.stderr}</pre></details>) : <p className="text-[var(--muted)]">None</p>}
    </section>
    <section><h3 className="font-medium">Tool calls</h3>
      {calls.map((call) => { const result = results.get(call.id); return <details key={call.id}><summary>{call.name} · {result ? result.ok === true ? "OK" : result.ok === false ? "Error" : "Unknown" : "Pending"}</summary><div>Input</div><pre className="whitespace-pre-wrap break-words">{JSON.stringify(call.input, null, 2)}</pre>{result && <><div>Output</div><pre className="whitespace-pre-wrap break-words">{JSON.stringify(result.error ?? (result.toolName === VIEW_IMAGE_TOOL ? displayViewImageResult(result.output) : result.output), null, 2)}</pre></>}</details>; })}
      {orphanResults.map(([id, result]) => <details key={id}><summary>{typeof result.toolName === "string" ? result.toolName : id} · {result.ok === true ? "OK" : result.ok === false ? "Error" : "Unknown"}</summary><pre className="whitespace-pre-wrap break-words">{JSON.stringify(result.error ?? (result.toolName === VIEW_IMAGE_TOOL ? displayViewImageResult(result.output) : result.output), null, 2)}</pre></details>)}
      {liveCalls.map((call) => <details key={call.id}><summary>{call.name} · Running</summary><pre className="whitespace-pre-wrap break-words">{call.argsText}</pre></details>)}
      {!calls.length && !orphanResults.length && !liveCalls.length && <p className="text-[var(--muted)]">None</p>}
    </section>
    <section><h3 className="font-medium">Token usage</h3>
      {usageCount ? <><p>Reported input: {inputTotal.toLocaleString()} · Output: {outputTotal.toLocaleString()}</p><p>Latest reported input: {latestInput?.toLocaleString()}</p><p className="text-[var(--muted)]">Context window unavailable</p></> : <p className="text-[var(--muted)]">Unavailable</p>}
    </section>
  </div>;
}

export function createSessionInspectorUiExtension(): UiExtension {
  return { name: "builtin.ui.session-inspector", register(api) {
    // Session details is a low-frequency view: it stays in the overflow menu and command palette.
    api.registerPanelPage?.({ id: "builtin.session-details", title: "Session details", icon: "inspector", render: (_tab, ctx) => ctx.activeProjection ? <SessionDetails projection={ctx.activeProjection} ctx={ctx} /> : <p className="text-[var(--muted)]">No active session</p> });
    api.registerCommand?.({ id: "session-details", description: "Open session details", run: (ctx) => { ctx.openPanel("builtin.session-details"); } });
  } };
}
