const en = {
  codingSession: "Coding session", tools: "Workspace tools", toggleTools: "Toggle workspace tools", workspace: "Workspace",
  toggleSidebar: "Toggle sidebar", sidebar: "Sidebar", commands: "Commands (⌘K)", openCommands: "Open command palette", raw: "Raw", toggleRaw: "Toggle raw mode", panels: "Panels", togglePanels: "Toggle side panel", palette: "Command palette", filter: "Filter commands", search: "Search commands & panels…", noCommands: "No matching commands", panel: "Panel", expand: "Expand", restore: "Restore", toggleExpand: "Toggle expand", close: "Close",
};
const zh: Record<keyof typeof en, string> = {
  codingSession: "Coding 会话", tools: "工作区工具", toggleTools: "切换工作区工具", workspace: "工作区",
  toggleSidebar: "切换侧栏", sidebar: "侧栏", commands: "命令 (⌘K)", openCommands: "打开命令面板", raw: "原始数据", toggleRaw: "切换原始数据", panels: "面板", togglePanels: "切换侧面板", palette: "命令面板", filter: "筛选命令", search: "搜索命令和面板…", noCommands: "没有匹配的命令", panel: "面板", expand: "展开", restore: "还原", toggleExpand: "切换展开", close: "关闭",
};
export function shellMessages(locale: string): Record<keyof typeof en, string> {
  return locale.toLowerCase().startsWith("zh") ? zh : en;
}
