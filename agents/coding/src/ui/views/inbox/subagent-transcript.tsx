import React, { useEffect, useState, useSyncExternalStore } from "react";
import { IconButton } from "@duya/ui/primitives";
import type { UiWorkbenchContext, ReadSession } from "../../extensions/types";
import { UiSessionTimeline } from "../../workbench/runtime/activation";
import styles from "./inbox.module.css";

type Handle = Awaited<ReturnType<ReadSession>>;

function Transcript({ handle, ctx }: { handle: Handle; ctx: UiWorkbenchContext }) {
  const projection = useSyncExternalStore(handle.store.subscribe, handle.store.getSnapshot, handle.store.getSnapshot);
  return <UiSessionTimeline projection={projection} theme={ctx.theme} rawMode={ctx.rawMode} />;
}

export function SubagentTranscript({ actorId, ctx, zh, back, name, taskBrief }: {
  actorId: string; ctx: UiWorkbenchContext; zh: boolean; back(): void; name?: string; taskBrief?: string;
}) {
  const [handle, setHandle] = useState<Handle>();
  const [failed, setFailed] = useState(false);
  const readSession = ctx.readSession;
  useEffect(() => {
    if (!readSession) return;
    let current = true;
    let opened: Handle | undefined;
    void readSession(actorId).then(result => {
      if (!current) return result.close();
      opened = result;
      setHandle(result);
    }).catch(() => { if (current) setFailed(true); });
    return () => {
      current = false;
      void opened?.close().catch(() => {});
    };
  }, [actorId, readSession]);
  const label = zh ? "子 Agent 会话" : "Subagent transcript";
  return <section aria-label={label}>
    <div className={styles.detailHeader}>
      <IconButton icon="back" autoFocus label={zh ? "返回后台任务" : "Back to background tasks"} onClick={back} />
      <strong>{name || label}</strong>
    </div>
    {taskBrief && <p className={styles.taskBrief}>{taskBrief}</p>}
    {handle ? <Transcript handle={handle} ctx={ctx} />
      : failed || !readSession ? <p role="alert">{zh ? "无法读取子 Agent 会话。" : "Could not read the subagent transcript."}</p>
      : <p role="status">{zh ? "正在读取会话…" : "Loading transcript…"}</p>}
  </section>;
}
