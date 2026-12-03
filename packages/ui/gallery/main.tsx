import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Button, Dialog, Icon, IconButton, ListRow, ListSectionHeader, Menu, MenuItem, Select, Switch } from "../src/primitives";
import { SettingsGroup, SettingsLayout, SettingsNavigation, SettingsRow } from "../src/settings";
import { ActivityRail, ShellFrame } from "../src/shell";
import { TabBar } from "../src/workspace/tab-bar";
import "../src/styles/index.css";
import "./gallery.css";

const categories = [
  { id: "appearance", label: "外观", icon: <Icon name="appearance" /> },
  { id: "models", label: "模型", icon: <Icon name="models" /> },
];

function Gallery() {
  const [theme, setTheme] = useState<"light" | "dark">("dark");
  const [dialog, setDialog] = useState(false);
  const [settings, setSettings] = useState(false);
  const [category, setCategory] = useState("appearance");
  const toggleTheme = () => setTheme(current => current === "dark" ? "light" : "dark");
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!settings && event.shiftKey && event.code === "KeyT") toggleTheme();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [settings]);
  const rail = settings
    ? <SettingsNavigation items={categories} active={category} onSelect={setCategory}
      label="设置分类" backLabel="返回" searchLabel="搜索设置" emptyLabel="未找到匹配的设置" onBack={() => setSettings(false)} />
    : <div className="gallery-rail">
      <div className="gallery-tools">
        <IconButton icon="panel" label="切换主题" shortcut={["⇧", "T"]} onClick={toggleTheme} />
        <IconButton icon="settings" label="设置" onClick={() => setSettings(true)} />
      </div>
      <ListSectionHeader actions={[
        <IconButton icon="plus" label="新建会话" />,
        <IconButton icon="filter" label="筛选" />,
        <IconButton icon="folderPlus" label="新建文件夹" />,
      ]}>今天</ListSectionHeader>
      <ListRow selected actions={[
        <IconButton icon="pin" label="置顶" />,
        undefined,
        "2h",
      ]}>工作笔记</ListRow>
      <div className="gallery-menu">
        <Menu label="会话操作">
          <MenuItem icon="pin" shortcut="⇧⌘P">置顶会话</MenuItem>
          <MenuItem icon="archive" shortcut="⌘E">归档会话</MenuItem>
        </Menu>
      </div>
    </div>;
  return <div className="gallery">
    <ShellFrame theme={theme} settings={settings} rail={<ActivityRail label={settings ? "设置" : "工作区"}>{rail}</ActivityRail>}>
      {settings
        ? <SettingsLayout title={categories.find(item => item.id === category)!.label}>
          <SettingsGroup>
            <SettingsRow title="深色模式" control={<Switch aria-label="深色模式" checked={theme === "dark"}
              onChange={event => setTheme(event.currentTarget.checked ? "dark" : "light")} />} />
            <SettingsRow title="配置" control={<Button onClick={() => setDialog(true)}>打开配置</Button>} />
            <SettingsRow title="界面语言" description="用于导航、菜单和提示文字。"
              control={<Select aria-label="界面语言" defaultValue="system"><option value="system">跟随系统</option></Select>} />
          </SettingsGroup>
          {dialog && <Dialog title="配置" onClose={() => setDialog(false)}><Button onClick={() => setDialog(false)}>关闭</Button></Dialog>}
        </SettingsLayout>
        : <div className="gallery-workspace"><TabBar label="工作区标签页" items={[{ id: "notes", label: "工作笔记" }]} selected="notes" onSelect={() => {}} /></div>}
    </ShellFrame>
  </div>;
}

createRoot(document.getElementById("root")!).render(<Gallery />);
