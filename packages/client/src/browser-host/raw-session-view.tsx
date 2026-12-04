import React, { useEffect, useState, useSyncExternalStore } from "react";
import type { SessionHubPort, OpenSessionHandle } from "@duya/plugin/session";
import { Button } from "@duya/ui/primitives";

function RawSession({ session, zh, onError }: {
  session: OpenSessionHandle; zh: boolean; onError: (error: unknown) => void;
}) {
  const state = useSyncExternalStore(session.store.subscribe, session.store.getSnapshot);
  const usage = state.actor?.usage;
  const budget = state.actor?.budget;
  return <section aria-label={zh ? "Actor 记录" : "Actor records"}>
    <h2>{session.actorId}</h2>
    <p>{state.status}</p>
    {usage && budget && <dl aria-label={zh ? "预算" : "Budget"}>
      <dt>{zh ? "用量" : "Usage"}</dt><dd><pre>{JSON.stringify(usage, null, 2)}</pre></dd>
      <dt>{zh ? "限额" : "Limits"}</dt><dd><pre>{JSON.stringify(budget, null, 2)}</pre></dd>
    </dl>}
    {state.pendingTraps.map(trap => <section key={trap.trap_id} aria-label={zh ? "审批请求" : "Approval request"}>
      <p>{trap.resource}:{trap.action}</p>
      <Button onClick={() => void session.approveTrap(trap.trap_id).catch(onError)}>{zh ? "批准" : "Approve"}</Button>
      <Button onClick={() => void session.denyTrap(trap.trap_id).catch(onError)}>{zh ? "拒绝" : "Deny"}</Button>
    </section>)}
    <ol>{state.entries.map(entry => <li key={entry.entry_id}>
      <strong>{entry.kind}</strong>
      <pre>{JSON.stringify(entry.data, null, 2)}</pre>
    </li>)}</ol>
  </section>;
}

export function RawSessionView({ hub, zh }: { hub: SessionHubPort; zh: boolean }) {
  const { summaries, activeActorId } = useSyncExternalStore(hub.subscribe, hub.getSnapshot);
  const [error, setError] = useState("");
  const showError = (cause: unknown) => {
    if (cause instanceof Error && cause.name === "AbortError") return;
    setError(cause instanceof Error ? cause.message : String(cause));
  };
  useEffect(() => {
    let live = true;
    void hub.refreshSummaries().catch(cause => { if (live) showError(cause); });
    return () => { live = false; void hub.dispose(); };
  }, [hub]);

  const session = hub.getActive();
  return <section aria-label={zh ? "Actor 列表" : "Kernel actors"}>
    {error && <p role="alert">{error}</p>}
    <Button onClick={() => void hub.refreshSummaries().catch(showError)}>{zh ? "刷新" : "Refresh"}</Button>
    <ul>{summaries.map(item => <li key={item.actorId}>
      <Button aria-pressed={activeActorId === item.actorId} onClick={() => void hub.openOrFocus(item.actorId).catch(showError)}>
        {item.title || item.actorId} · {item.status}
      </Button>
    </li>)}</ul>
    {session && <RawSession key={session.actorId} session={session} zh={zh} onError={showError} />}
  </section>;
}
