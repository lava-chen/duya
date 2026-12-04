const en = {
  title: "Changes", command: "Open code review", unavailable: "Code review unavailable", noWorkspace: "No active workspace",
  notGit: "The workspace root is not a Git repository.", empty: "No changes", error: "Could not load changes",
  diffError: "Could not load diff", loading: "Loading…", loadingDiff: "Loading diff…", filters: "Review options",
  uncommitted: "Uncommitted changes", compare: "Compare against", working: "working tree", search: "Filter changed files",
  branchSearch: "Search branches", noMatch: "No matching files", files: "Changed files", showFiles: "Show files",
  hideFiles: "Hide files", fileListPosition: "File list position", left: "Left", right: "Right", refresh: "Refresh",
  group: "Group files by folder", collapse: "Collapse all files", expand: "Expand visible files",
  sideBySide: "Side by side", wrap: "Word wrap", whitespace: "Hide whitespace-only changes", words: "Highlight changed text",
  viewed: "Viewed", markViewed: "Mark as viewed", unmarkViewed: "Mark as unviewed", open: "Open file",
  actions: "File actions", binary: "No text diff available for this file.", truncated: "Diff preview truncated.",
  moreFiles: "Showing up to 250 changed files.", chooseFile: "Select a changed file to review.",
  noText: "No line changes to display.", unchanged: "unchanged lines", copy: "Copy",
  copyRelative: "Relative path", copyAbsolute: "Absolute path", copyName: "Filename", copyError: "Could not copy the path.",
  fileStatus: "File status", detached: "HEAD",
};
type Keys = keyof typeof en;
const zh: Record<Keys, string> = {
  title: "改动", command: "打开改动审查", unavailable: "改动审查不可用", noWorkspace: "没有活动工作区",
  notGit: "工作区根目录不是 Git 仓库。", empty: "没有改动", error: "无法加载改动",
  diffError: "无法加载差异", loading: "正在加载…", loadingDiff: "正在加载差异…", filters: "审查选项",
  uncommitted: "未提交改动", compare: "与分支比较", working: "工作区", search: "筛选改动文件",
  branchSearch: "搜索分支", noMatch: "没有匹配的文件", files: "改动文件", showFiles: "显示文件列表",
  hideFiles: "隐藏文件列表", fileListPosition: "文件列表位置", left: "左侧", right: "右侧", refresh: "刷新",
  group: "按文件夹分组", collapse: "折叠所有文件", expand: "展开可见文件",
  sideBySide: "左右对比", wrap: "自动换行", whitespace: "隐藏纯空白改动", words: "高亮行内改动",
  viewed: "已查看", markViewed: "标记为已查看", unmarkViewed: "取消已查看标记", open: "打开文件",
  actions: "文件操作", binary: "此文件没有可显示的文本差异。", truncated: "差异预览已截断。",
  moreFiles: "最多显示 250 个改动文件。", chooseFile: "选择改动文件开始审查。",
  noText: "没有可显示的行改动。", unchanged: "行未改动", copy: "复制",
  copyRelative: "相对路径", copyAbsolute: "绝对路径", copyName: "文件名", copyError: "无法复制路径。",
  fileStatus: "文件状态", detached: "HEAD",
};
export const reviewMessages = (locale: string): Record<Keys, string> => locale.toLowerCase().startsWith("zh") ? zh : en;
