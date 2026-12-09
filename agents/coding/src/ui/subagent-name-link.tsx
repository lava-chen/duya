import React from "react";
import styles from "./subagent-task-card.module.css";

export function SubagentNameLink({ name, open, chinese }: { name: string; open: () => void; chinese: boolean }) {
  return <button type="button" className={styles.nameLink}
    aria-label={chinese ? `查看 ${name} 子会话` : `Open ${name} child session`}
    onClick={event => {
      event.stopPropagation();
      event.preventDefault();
      open();
    }}>{name}</button>;
}
