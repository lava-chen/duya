import React, { useEffect, useId, useState, useSyncExternalStore } from "react";
import type { HostContext } from "@duya/ui";
import { Button, Select, Switch } from "@duya/ui/primitives";
import { SettingsGroup, SettingsRow, SettingsSection } from "@duya/ui/settings";
import {
  normalizePermissionMode,
  type CodingPermissionPreset,
  type PermissionRule,
} from "../permissions.js";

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

type StoredRuleRow = PermissionRule & { workspace?: string };
type PermissionsListReply = { defaultMode: CodingPermissionPreset; rules: StoredRuleRow[] };

export function CodingSettings({ host }: { host: HostContext }) {
  const zh = host.locale.toLowerCase().startsWith("zh");
  const id = useId();
  const modelId = useId();
  const permModeId = useId();
  const raw = useCodingRawConversation();
  const service = host.pluginService;
  type TitleSettings = { choice: string; models: { id: string; label: string; account: string }[] };
  const [settings, setSettings] = useState<TitleSettings>();
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const [permState, setPermState] = useState<PermissionsListReply>();
  const [permBusy, setPermBusy] = useState(false);
  const [permFailed, setPermFailed] = useState(false);

  useEffect(() => {
    let live = true;
    void service?.("coding-title-settings").then(value => {
      if (live && value && typeof value === "object" && "models" in value) setSettings(value as TitleSettings);
    }).catch(() => {});
    void service?.("coding-permissions-list").then(value => {
      if (live && value && typeof value === "object" && "rules" in value) {
        const reply = value as { defaultMode?: unknown; rules?: StoredRuleRow[] };
        setPermState({
          defaultMode: normalizePermissionMode(reply.defaultMode) ?? "auto",
          rules: Array.isArray(reply.rules) ? reply.rules : [],
        });
      }
    }).catch(() => {});
    return () => { live = false; };
  }, [service]);

  const changeModel = async (choice: string) => {
    if (!service || !settings) return;
    setSaving(true);
    setFailed(false);
    try {
      await service("coding-title-settings-save", choice);
      setSettings({ ...settings, choice });
    } catch { setFailed(true); }
    finally { setSaving(false); }
  };

  const changeDefaultPermMode = async (mode: CodingPermissionPreset) => {
    if (!service || !permState) return;
    setPermBusy(true);
    setPermFailed(false);
    try {
      await service("coding-permissions-set-default-mode", { mode });
      setPermState({ ...permState, defaultMode: mode });
    } catch { setPermFailed(true); }
    finally { setPermBusy(false); }
  };

  const removeRule = async (rule: StoredRuleRow) => {
    if (!service || !permState) return;
    setPermBusy(true);
    setPermFailed(false);
    try {
      const updated = await service("coding-permissions-remove-rule", {
        id: rule.id,
        scope: rule.scope,
        workspace: rule.workspace,
      }) as PermissionsListReply;
      setPermState({
        defaultMode: normalizePermissionMode(updated?.defaultMode) ?? permState.defaultMode,
        rules: Array.isArray(updated?.rules) ? updated.rules : permState.rules.filter(r => r !== rule),
      });
    } catch { setPermFailed(true); }
    finally { setPermBusy(false); }
  };

  return <>
    <SettingsSection title={zh ? "会话显示" : "Conversation display"}>
      <SettingsGroup>
        <SettingsRow title={<label htmlFor={id}>{zh ? "显示原始会话记录" : "Show raw conversation entries"}</label>}
          description={zh ? "显示原始记录，而不是分组后的对话视图。仅影响当前应用中的 Coding 界面。"
            : "Show raw entries instead of the grouped conversation. This only changes Coding’s display in this app."}
          control={<Switch id={id} checked={raw} onChange={() => setCodingRawConversation(!raw)} />} />
        {settings && <SettingsRow title={<label htmlFor={modelId}>{zh ? "会话标题模型" : "Conversation title model"}</label>}
          description={failed ? (zh ? "未保存，请重试。" : "Not saved. Try again.")
            : (zh ? "仅将首条文字的一小段发给所选模型。自动模式按目录价格选择预计成本最低的模型；无可比价格时保留原文。"
              : "Only a short excerpt of the first message goes to this model. Auto uses the lowest estimated catalog cost, or keeps the original text when no prices are known.")}
          control={<Select id={modelId} value={settings.choice} disabled={saving} onChange={event => { void changeModel(event.currentTarget.value); }}>
            <option value="auto">{zh ? "自动（最低成本）" : "Auto (lowest cost)"}</option>
            <option value="off">{zh ? "仅用首条消息" : "Use first message only"}</option>
            {!["auto", "off"].includes(settings.choice) && !settings.models.some(model => model.id === settings.choice) &&
              <option value={settings.choice}>{zh ? "已选模型不可用" : "Selected model unavailable"}</option>}
            {settings.models.map(model => <option key={model.id} value={model.id}>{model.label} · {model.account}</option>)}
          </Select>} />}
      </SettingsGroup>
    </SettingsSection>
    {permState && <SettingsSection title={zh ? "权限与记忆规则" : "Permissions"}>
      <SettingsGroup>
        <SettingsRow title={<label htmlFor={permModeId}>{zh ? "新会话默认权限模式" : "Default permission mode"}</label>}
          description={permFailed ? (zh ? "未能保存，请重试。" : "Not saved. Try again.")
            : (zh ? "仅控制新建会话的审批策略；沙箱隔离与安全边界始终生效。"
              : "Applies to new sessions. Sandbox isolation and hard boundaries always apply.")}
          control={<Select id={permModeId} value={permState.defaultMode} disabled={permBusy}
            onChange={event => {
              const mode = normalizePermissionMode(event.currentTarget.value);
              if (mode) void changeDefaultPermMode(mode);
            }}>
            <option value="auto">Auto</option>
            <option value="ask">Ask</option>
            <option value="full-pass">Full Pass</option>
          </Select>} />
        {permState.rules.map(rule => {
          const scopeLabel = rule.scope === "global"
            ? (zh ? "全局" : "Global")
            : (rule.workspace?.split(/[\\/]/).filter(Boolean).at(-1) ?? (zh ? "工作区" : "Workspace"));
          return (
            <SettingsRow key={`${rule.id}:${rule.workspace ?? "global"}`}
              title={rule.label}
              description={`${rule.action === "deny" ? (zh ? "阻止" : "Deny") : (zh ? "允许" : "Allow")} · ${scopeLabel}`}
              control={<Button disabled={permBusy} onClick={() => { void removeRule(rule); }}>
                {zh ? "移除" : "Remove"}
              </Button>} />
          );
        })}
      </SettingsGroup>
    </SettingsSection>}
  </>;
}
