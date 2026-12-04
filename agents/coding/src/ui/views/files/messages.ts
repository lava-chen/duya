const en = {
  title: "Files", command: "Open workspace files", unavailable: "Files unavailable",
  noWorkspace: "No active workspace", refresh: "Refresh file tree", loading: "Loading…",
  loadError: "Could not load this folder", empty: "Empty folder", readError: "Could not read file",
  select: "Open files appear here", selectHint: "Pick a file in the tree to preview it.",
  filter: "Filter loaded files", noMatches: "No matches in loaded folders", tree: "File tree",
  showTree: "Show file tree", hideTree: "Hide file tree", options: "File view options",
  collapse: "Collapse all folders", wrap: "Word wrap", previewTabs: "Preview tabs",
  tabs: "Open files", close: "Close", pin: "Keep tab open", position: "File tree position",
  left: "Left", right: "Right", find: "Find in file tree",
};
const zh: Record<keyof typeof en, string> = {
  title: "文件", command: "打开工作区文件", unavailable: "文件功能不可用",
  noWorkspace: "没有活动工作区", refresh: "刷新文件树", loading: "正在加载…",
  loadError: "无法加载此文件夹", empty: "文件夹为空", readError: "无法读取文件",
  select: "打开的文件会显示在这里", selectHint: "在文件树选择文件即可预览。",
  filter: "筛选已加载的文件", noMatches: "已加载的文件夹中没有匹配项", tree: "文件树",
  showTree: "显示文件树", hideTree: "隐藏文件树", options: "文件视图选项",
  collapse: "折叠所有文件夹", wrap: "自动换行", previewTabs: "预览标签页",
  tabs: "打开的文件", close: "关闭", pin: "保留标签页", position: "文件树位置",
  left: "左侧", right: "右侧", find: "在文件树中查找",
};

export function fileMessages(locale: string): Record<keyof typeof en, string> {
  return locale.toLowerCase().startsWith("zh") ? zh : en;
}
