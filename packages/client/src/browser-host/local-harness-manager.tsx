import React, { useEffect, useState } from "react";
import { Button } from "@duya/ui/primitives";
import { SettingsGroup, SettingsRow, SettingsSection } from "@duya/ui/settings";

type ManagedHarness = { id: string; name: string; version: string; harnessName: string; active: boolean };
type Mutation = "enable" | "disable";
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
        onChanged();
        setItems(await port.list());
      }
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setPending(false); }
  }
  return <SettingsSection title={t("Local Harnesses", "本地 Harness")}>
    <SettingsGroup>
      <SettingsRow title={t("Install a trusted artifact", "安装受信制品")}
        description={t("Choose the built artifact folder. Updating or uninstalling existing code is not available here; changing preferences does not stop active sessions.", "请选择已构建的 artifact 目录；这里不会更新或卸载已有代码，偏好变更也不会停止现有会话。")}
        control={<Button disabled={pending} onClick={() => void run(port.install)}>{t("Choose folder…", "选择目录…")}</Button>} />
      {items.map(item => <SettingsRow key={item.id} title={item.name}
        description={`${item.harnessName} · ${item.version} · ${item.active ? t("Enabled", "已启用") : t("Inactive or untrusted", "未启用或未受信")}`}
        control={<>
          <Button disabled={pending} onClick={() => void run(() => port.mutate(item.active ? "disable" : "enable", item.id))}>
            {item.active ? t("Disable", "停用") : t("Enable", "启用")}
          </Button>
        </>} />)}
    </SettingsGroup>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
  </SettingsSection>;
}
