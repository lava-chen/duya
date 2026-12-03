const en = {
  title: "Files",
  preview: "File preview",
  command: "Open file preview",
  location: "File location",
  unavailable: "Files unavailable",
  noWorkspace: "No active workspace",
  workspace: "Workspace",
  refresh: "Refresh files",
  loading: "Loading…",
  loadError: "Could not load files",
  empty: "Empty folder",
  readError: "Could not read file",
  select: "Select a file",
};
const zh: Record<keyof typeof en, string> = {
  title: "文件",
  preview: "文件预览",
  command: "打开文件预览",
  location: "文件位置",
  unavailable: "文件功能不可用",
  noWorkspace: "没有活动工作区",
  workspace: "工作区",
  refresh: "刷新文件",
  loading: "正在加载…",
  loadError: "无法加载文件",
  empty: "文件夹为空",
  readError: "无法读取文件",
  select: "选择文件",
};

export function fileMessages(locale: string): Record<keyof typeof en, string> {
  return locale.toLowerCase().startsWith("zh") ? zh : en;
}
