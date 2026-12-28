import React, { useEffect, useState } from "react";
import { Button } from "@duya/ui/primitives";
import { SettingsGroup, SettingsRow, SettingsSection } from "@duya/ui/settings";

export type ManagedHarness = {
  id: string; name: string; version: string; harnessName: string; active: boolean;
  launchStatus: { ok: true; harnessName: string; protocol: string } | { ok: false; reason: string };
};
type Mutation = "enable" | "disable" | "uninstall";
export interface LocalHarnessPort {
  list(): Promise<ManagedHarness[]>;
  install(): Promise<{ id: string; message: string; runtimeWarning?: string } | null>;
  mutate(action: Mutation, id: string): Promise<{ id: string; message: string; runtimeWarning?: string } | null>;
}

export function LocalHarnessManager({ port, zh, onChanged }: {
  port: LocalHarnessPort; zh: boolean; onChanged(): void;
}) {
  const [items, setItems] = useState<ManagedHarness[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [confirmUninstall, setConfirmUninstall] = useState("");
  useEffect(() => {
    let live = true;
    void port.list().then(value => { if (live) setItems(value); })
      .catch(reason => { if (live) setError(reason instanceof Error ? reason.message : String(reason)); });
    return () => { live = false; };
  }, [port]);
  const t = (en: string, cn: string) => zh ? cn : en;
  async function run(task: () => ReturnType<LocalHarnessPort["install"]>) {
    if (pending) return;
    setPending(true); setError(""); setNotice("");
    try {
      const result = await task();
      if (result) {
        setNotice(result.runtimeWarning ? `${result.message} ${result.runtimeWarning}` : result.message);
        setConfirmUninstall("");
        onChanged();
        setItems(await port.list());
      }
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setPending(false); }
  }
  return <SettingsSection title={t("Local Harnesses", "本地 Harness")}>
    <SettingsGroup>
      <SettingsRow title={t("Install a trusted artifact", "安装受信制品")}
        description={t("Choose the built artifact folder. Only exact approved bytes are registered; untrusted or incompatible packages are refused.", "请选择已构建的 artifact 目录；仅注册审批通过的精确字节，未授信或不兼容的包会被拒绝。")}
        control={<Button disabled={pending} onClick={() => void run(port.install)}>{t("Choose folder…", "选择目录…")}</Button>} />
      {items.map(item => <SettingsRow key={item.id} title={item.name}
        description={`${item.harnessName} · ${item.version} · ${item.launchStatus.ok ? (item.active ? t("Enabled", "已启用") : t("Inactive or untrusted", "未启用或未受信")) : item.launchStatus.reason}`}
        control={<>
          <Button disabled={pending} onClick={() => void run(() => port.mutate(item.active ? "disable" : "enable", item.id))}>
            {item.active ? t("Disable", "停用") : t("Enable", "启用")}
          </Button>
          {confirmUninstall === item.id
            ? <Button disabled={pending} onClick={() => void run(() => port.mutate("uninstall", item.id))}>
                {t("Confirm uninstall", "确认卸载")}
              </Button>
            : <Button disabled={pending} onClick={() => setConfirmUninstall(item.id)}>
                {t("Uninstall", "卸载")}
              </Button>}
        </>} />)}
    </SettingsGroup>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
  </SettingsSection>;
}
