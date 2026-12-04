import React, { useMemo, useState } from "react";
import { Composer } from "@duya/ui/agent";
import { EmptyState } from "@duya/ui/workspace";
import type { UiShellRenderProps } from "../../extensions/types";
import { useUiLocale } from "../../workbench/runtime/locale";
import styles from "./conversation-stage.module.css";
import { UiSessionTimeline } from "../../workbench/runtime/activation";

/** The default central view is replaceable independently of the shell layout. */
export function SessionStage({ projection, registry, markdown, theme, rawMode, onSend, onSteer, onCancel, onRespondInteraction }: UiShellRenderProps) {
  const [draft, setDraft] = useState("");
  const zh = useUiLocale().toLowerCase().startsWith("zh");
  const running = Boolean(projection && (projection.running || Object.keys(projection.ephemeralByCallId).length));
  const activated = useMemo(() => ({
    registry, shell: null, markdown,
  }), [registry, markdown]);
  return <>
    <div className={styles.scrollRegion}>
      <div className={styles.timeline}>
        {projection
          ? <UiSessionTimeline projection={projection} activated={activated} theme={theme} rawMode={rawMode} respondInteraction={onRespondInteraction} />
          : <EmptyState className={styles.empty}>{zh ? "没有活动会话" : "No active session"}</EmptyState>}
      </div>
    </div>
    {onSend && (
      <div className={styles.composerDock}>
        <div className={styles.composerWidth}>
          <Composer value={draft} onChange={setDraft} label={zh ? "消息输入" : "Message input"}
            placeholder={running ? (zh ? "补充本轮指令…" : "Steer active turn…") : (zh ? "继续对话…" : "Send a message…")}
            submitLabel={running && onSteer ? (zh ? "补充指令" : "Steer") : (zh ? "发送" : "Send")}
            stopLabel={zh ? "停止" : "Stop"}
            onStop={running && onCancel ? () => void onCancel() : undefined}
            onSubmit={(text) => {
              setDraft("");
              if (running && onSteer) void onSteer(text); else void onSend(text);
            }} />
        </div>
      </div>
    )}
  </>;
}
