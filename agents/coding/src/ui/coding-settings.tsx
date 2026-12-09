import React, { useId, useSyncExternalStore } from "react";
import type { HostContext } from "@duya/ui";
import { Switch } from "@duya/ui/primitives";
import { SettingsGroup, SettingsRow, SettingsSection } from "@duya/ui/settings";

const key = "duya.coding.raw-conversation.v1";
const changed = "duya-coding-raw-conversation";
const read = () => typeof window !== "undefined" && localStorage.getItem(key) === "true";
const subscribe = (listener: () => void) => {
  const onStorage = (event: StorageEvent) => { if (event.key === key || event.key === null) listener(); };
  window.addEventListener(changed, listener);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(changed, listener);
    window.removeEventListener("storage", onStorage);
  };
};

export const useCodingRawConversation = () => useSyncExternalStore(subscribe, read, () => false);
export function setCodingRawConversation(value: boolean): void {
  localStorage.setItem(key, String(value));
  window.dispatchEvent(new Event(changed));
}

export function CodingSettings({ host }: { host: HostContext }) {
  const zh = host.locale.toLowerCase().startsWith("zh");
  const id = useId();
  const raw = useCodingRawConversation();
  return <SettingsSection title={zh ? "会话显示" : "Conversation display"}>
    <SettingsGroup>
      <SettingsRow title={<label htmlFor={id}>{zh ? "显示原始会话记录" : "Show raw conversation entries"}</label>}
        description={zh ? "显示原始记录，而不是分组后的对话视图。仅影响当前应用中的 Coding 界面。"
          : "Show raw entries instead of the grouped conversation. This only changes Coding’s display in this app."}
        control={<Switch id={id} checked={raw} onChange={() => setCodingRawConversation(!raw)} />} />
    </SettingsGroup>
  </SettingsSection>;
}
