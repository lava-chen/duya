import React, { useEffect, useRef, useState } from "react";
import type { HostBridge, HostMenuAction } from "@duya/ui";
import { Button, Dialog, Menu, MenuItem, MenuSeparator, MenuSubmenu } from "@duya/ui/primitives";

export function AppMenu({ bridge, zh, collapsed, toggleSidebar, settings, home, openGuide, back, forward, onError }: {
  bridge: HostBridge; zh: boolean; collapsed: boolean;
  toggleSidebar(): void; settings(): void; home(): void; openGuide?: () => void;
  back?: () => void; forward?: () => void; onError(error: unknown): void;
}) {
  const [showShortcuts, setShowShortcuts] = useState(false);
  const lastEditor = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const trackEditor = (event: FocusEvent) => {
      if (!(event.target instanceof HTMLElement)) return;
      // Moving into a menu must not erase the editor the Edit action targets.
      if (event.target.closest('[role="menu"], .duya-app-menu-trigger')) return;
      lastEditor.current = event.target.closest<HTMLElement>('textarea, input, [contenteditable="true"]');
    };
    document.addEventListener("focusin", trackEditor);
    return () => document.removeEventListener("focusin", trackEditor);
  }, []);
  const t = (en: string, cn: string) => zh ? cn : en;
  const key = (shortcut: string) => `${bridge.menu?.platform === "darwin" ? "⌘" : "Ctrl+"}${shortcut}`;
  const editItems = [
    ["undo", t("Undo", "撤销"), key("Z")], ["redo", t("Redo", "重做"), key("Shift+Z")],
    ["cut", t("Cut", "剪切"), key("X")], ["copy", t("Copy", "复制"), key("C")],
    ["paste", t("Paste", "粘贴"), key("V")], ["selectAll", t("Select All", "全选"), key("A")],
  ] as const;
  const run = (action: HostMenuAction) => {
    const editing = editItems.some(([item]) => item === action);
    const editor = editing ? lastEditor.current : null;
    // Wait for the popup to return focus before handing the native action to Electron.
    requestAnimationFrame(() => {
      if (editor?.isConnected) editor.focus({ preventScroll: true });
      void bridge.menu?.run(action).catch(onError);
    });
  };
  const openDocs = () => void bridge.openExternal("https://www.duya.dev/docs/developers").catch(onError);
  return <>
    <Menu label={t("App menu", "App 菜单")} icon="menu" placement="bottom-start"
      triggerClassName="duya-icon-button duya-app-menu-trigger" panelClassName="duya-app-menu">
      {bridge.menu && <MenuItem onClick={() => run("live")}>Duya Live</MenuItem>}
      <MenuSubmenu label={t("File", "文件")}>
        <MenuItem onClick={settings}>{t("Settings", "设置")}</MenuItem>
        {bridge.menu && <><MenuSeparator /><MenuItem shortcut={key("W")} onClick={() => run("closeWindow")}>{t("Close Window", "关闭窗口")}</MenuItem></>}
      </MenuSubmenu>
      {bridge.menu && <MenuSubmenu label={t("Edit", "编辑")}>
        {editItems.map(([action, label, shortcut]) => <MenuItem key={action} shortcut={shortcut} onClick={() => run(action)}>{label}</MenuItem>)}
      </MenuSubmenu>}
      <MenuSubmenu label={t("View", "视图")}>
        <MenuItem onClick={toggleSidebar}>{collapsed ? t("Show Sidebar", "展开侧栏") : t("Hide Sidebar", "收起侧栏")}</MenuItem>
        {bridge.menu && <>
          <MenuSeparator />
          <MenuItem onClick={() => run("zoomIn")}>{t("Zoom In", "放大")}</MenuItem>
          <MenuItem onClick={() => run("zoomOut")}>{t("Zoom Out", "缩小")}</MenuItem>
          <MenuItem onClick={() => run("resetZoom")}>{t("Actual Size", "实际大小")}</MenuItem>
        </>}
      </MenuSubmenu>
      <MenuSubmenu label={t("Go", "前往")}>
        <MenuItem onClick={back} disabled={!back}>{t("Back", "后退")}</MenuItem>
        <MenuItem onClick={forward} disabled={!forward}>{t("Forward", "前进")}</MenuItem>
        <MenuSeparator />
        <MenuItem onClick={home}>{t("Harness library", "Harness 中心")}</MenuItem>
      </MenuSubmenu>
      <MenuSubmenu label={t("Help", "帮助")}>
        <MenuItem onClick={openDocs}>{t("Duya Documentation", "Duya 文档")}</MenuItem>
        {openGuide && <MenuItem onClick={openGuide}>{t("Getting started", "新手引导")}</MenuItem>}
        {bridge.menu && <>
          <MenuItem onClick={() => setShowShortcuts(true)}>{t("Keyboard Shortcuts", "键盘快捷键")}</MenuItem>
          <MenuSeparator />
          <MenuItem onClick={() => run("about")}>{t("About Duya", "关于 Duya")}</MenuItem>
        </>}
      </MenuSubmenu>
    </Menu>
    {showShortcuts && <Dialog title={t("Keyboard Shortcuts", "键盘快捷键")} onClose={() => setShowShortcuts(false)} closeLabel={t("Close dialog", "关闭弹窗")}
      footer={<Button onClick={() => setShowShortcuts(false)}>{t("Close", "关闭")}</Button>}>
      <dl className="duya-app-shortcuts">
        {[...editItems.map(([, label, shortcut]) => [label, shortcut]), [t("Close Window", "关闭窗口"), key("W")]]
          .map(([label, shortcut]) => <div key={label}><dt>{label}</dt><dd><kbd>{shortcut}</kbd></dd></div>)}
      </dl>
    </Dialog>}
  </>;
}
