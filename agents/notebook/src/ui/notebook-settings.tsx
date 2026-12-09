import React, { useId, useState } from "react";
import type { HostContext } from "@duya/ui";
import { Switch } from "@duya/ui/primitives";
import { SettingsGroup, SettingsRow, SettingsSection } from "@duya/ui/settings";
import { NotebookModelSettings } from "./model-selection.js";

const key = "duya.notebook.restore-last-note.v1";
export function shouldRestoreLastNote(): boolean {
  try { return localStorage.getItem(key) !== "false"; } catch { return true; }
}

export function NotebookSettings({ host }: { host: HostContext }) {
  const zh = host.locale.toLowerCase().startsWith("zh");
  const id = useId();
  const [restore, setRestore] = useState(shouldRestoreLastNote);
  return <>
    <NotebookModelSettings config={host.canCreateLocalSessions ? host.config : undefined} zh={zh} />
    <SettingsSection title={zh ? "打开笔记库" : "Opening a vault"}>
      <SettingsGroup>
        <SettingsRow title={<label htmlFor={id}>{zh ? "恢复上次打开的笔记" : "Restore the last note"}</label>}
          description={zh ? "再次打开已有授权的笔记库时，打开上一份笔记，而不是空白标签页。"
            : "When reopening an authorized vault, open your last note instead of an empty tab."}
          control={<Switch id={id} checked={restore} onChange={() => {
            localStorage.setItem(key, String(!restore));
            setRestore(!restore);
          }} />} />
      </SettingsGroup>
    </SettingsSection>
  </>;
}
