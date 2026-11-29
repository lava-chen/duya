# 多行输入框布局

状态：active · 负责人：Codex · 更新：2026-11-28
分支：codex/composer-multiline · worktree：本会话 managed worktree · base：e37742bbda4cbf41f5fce25658afd1f220b29980 · owner：本会话

## 目标与边界

主会话输入框采用文字在上、操作在下的布局，多行文字使用完整宽度；保留现有输入、附件和发送行为。范围：MessageInput 与验证。

## 验收

单行、多行及长文本可编辑；操作按钮在底部，长文本可滚动；相关测试与实际渲染验证。

## 进度

- [x] 对照参考图，记录测试基线
- [ ] 实现、验证并提交 PR

## 发现与决策

旧布局将操作按钮和编辑器放在同一行，多行时持续占用正文宽度。使用上下两层消除宽度变化和布局跳动。

## 验证记录

| SHA / dirty 范围 | 环境 | 命令或操作 | 退出码 / 结果 | 证据 |
| --- | --- | --- | --- | --- |
| e37742b / clean | Linux, Node 26.13.0 | MessageInput 两个测试文件 | 1，加载阶段失败 | 新检出缺少 @duya/plugin-core 构建产物 |

## 接续 / 结果

未合并；worktree 保留。下一步：构建依赖后复测，检查界面并创建 PR。

2026-11-28：用户要求先检查独立 HTML 原型。生产代码试改已撤回，待原型反馈后继续；原型位于本会话 visualization 目录。Chrome 以 1400×900 验证单行、多行、长文本：编辑区分别为 28、52、180 px，长文本 scrollHeight 316 px，操作栏均在编辑区下方。构建 `npm run build:packages` 退出 0；`npm run architecture:check` 退出 0。尚未提交或创建 PR；保留 managed worktree。下一步：根据用户对原型的反馈决定实现。

2026-11-28 原型反馈：单行与按钮同排、多行按钮下移；加号面板与输入框同色，增加 Plugins 和 MCP 入口。实现时核对后台：插件列表来自 `getPluginAPI().registry.list()`（仅启用项，选择保留 mention 语义）；MCP 读取 `fetchMCPInventorySnapshot()` 的有效配置与连接状态，现有服务器开关受 writable 和来源限制；不得把原型占位数据当实际服务。当前代码的加号固定项为附件和 Plan Mode / Deep Research / Goal，插件为动态项；MCP 原入口曾移出 context 列表。原型尚待用户审阅，未修改生产代码。

用户进一步确定：合并入口为 Plugin & MCP；二级页插件在前、本地 MCP 在后，提供搜索、Manage、点击引用和独立开关；插件所带 MCP 归插件，不重复列为本地 MCP。实现前须核对本地 MCP 来源识别、引用语义与配置写权限，避免把原型的示例行为视作已存在的后台能力。原型数据为示例，Manage 未接实际设置。

上下文圆环：用户要求删除点击后在输入框下展开的 ContextUsagePanel 及其接线；悬停与点击共用原悬停的 ContextUsageBreakdown 浮层，点击固定，再次点击取消固定，不占输入框下方空间。原型已模拟，正式实现需保留实际数据来源与无障碍交互。

用户补充：回到底部按钮移到输入框上方、靠左的可扩展操作行；远离底部时显示，点击回到底部。原型用示例对话验证显示、位置和点击，正式实现须复用现有滚动跟随与未读语义。

用户调整：输入框上方可扩展操作行整体靠右排列，替代此前靠左方案。

2026-11-29 用户改回：输入框上方可扩展操作行整体靠左排列。

## 2026-11-29 实现与验证

- 已实现主会话单行同排、多行全宽正文与底部按钮；加号面板支持搜索、模式、附件及 Plugin & MCP 二级页。插件读取注册表，选择沿用 plugin mention；MCP 单列 settings 来源，插件来源不重复；开关写 TOML 配置并依现有后端通知 worker，状态事件刷新。Manage 打开扩展页面。
- MCP 当前无结构化服务器引用协议：选择服务器只向消息插入 `MCP server: <name>` 文本，不保证模型调用该服务器。插件引用仍使用现有结构化 plugin mention。
- 圆环移除输入框下方的 ContextUsagePanel；悬停与点击固定复用同一 composition 浮层。回底按钮移至输入框上方左侧，不改变跟随与未读清除行为。
- 基线 e37742bb、Linux、Node 26.13.0：构建依赖后 MessageInput、粘贴、RichTextInput 3 文件 18 项通过；初次缺构建产物的加载失败见上。改动后 e37742bb + 本任务 dirty：6 文件 55 项通过，包含新增菜单与权限、圆环测试。Chrome 实际渲染当前检出：深浅主题、单行/换行/长文本（28/48/150px，长文本滚动）、菜单搜索与返回、模拟插件引用插入光标处通过；不是实际 Electron IPC 验收。
- `npm run architecture:check` 退出 0，无新增违规。完整类型门禁与 PR 状态见本轮交付结果；尚未合并。工作检出依赖为主检出共享链接，未执行安装。远端 master 现为 935388fe1，较 base 前进 22 提交，相关输入框文件无差异；锁文件已变化，保留分支等待 CI 和后续同步。
- 未提交范围：本计划、ChatView、MessageInput、MessageList、RichTextInput、ContextUsageRing、ComposerContextMenu 与相应测试；无发布或合并。下一步：完成类型检查、提交并创建 draft PR；评估结构化 MCP 引用及真实 IPC 验收。
- `npm run typecheck:all` 退出 0（e37742bb + 本任务 dirty；Electron gate 既有 baseline 164 项，无新增类型错误）；后续权限选择器与返回图标的小调整另运行 UI 类型检查。`npm run architecture:check` 再次退出 0。实际 MCP 配置/worker 联动和完整桌面验收尚未执行。

交付：实现提交 `392e00a16`，草稿 PR [#671](https://github.com/lava-chen/duya/pull/671)，目标 master；未授权合并。保留 managed worktree 与分支，待最新 head 的 CI/review、目标分支同步评估和真实 Electron / MCP worker 验收。工作树未回收；构建产物与依赖链接为 ignored 本地状态。下一步：在独立 userData 环境用真实桌面配置验证插件引用、开关及本地 MCP 状态，再处理结构化 MCP 引用需求。

### Electron 验证补充（2026-11-29）

- 基于实现提交 `392e00a16`，Linux、Electron SQLite ABI 只读探测可加载；为避免改写共享依赖，使用 `npm_config_ignore_scripts=true npm run electron:build`，退出 0。构建改写的两个已跟踪 Host bundle 已恢复到提交内容，构建产物留在本检出 ignored 目录。
- `DUYA_TEST=1 npm_config_ignore_scripts=true npx playwright test --config=e2e/playwright.config.ts --project=ipc e2e/ipc/composer-context.spec.ts`：退出 0，1/1。真实 Electron、preload、隔离 namespace 验证插件注册表读取、开关关闭/开启、引用标签，以及 settings 来源 MCP 开关与配置写入。测试为 preview 模式；日志有 `Desktop Host task API is not running`，不能证明运行中 worker 热重连。
- `--project=smoke e2e/smoke/plugin-ui-surface-smoke.spec.ts`：首次 1/2 通过；worker 用例在 `.welcome-project-dropdown-trigger` 不可见处超时。更新为现有可见的无项目会话入口及权限菜单后单跑 worker 用例，仍失败：`toolCallsSent` 预期 2、实际 0；请求含 `tool_catalog` / `tool_invoke`，没有 fixture 所期待的直接插件工具名。未在 base 单独复现，不断言是否既有；真实 worker 对该插件的工具调用未通过。
- 草稿 PR #671 保留；最终提交前重新执行类型与架构门禁。下一步：在真实运行的 Host/worker 上核对本地 MCP 开关热重连，并调查 smoke 用例与延迟工具发现的契约；另行确定 MCP 是否需要结构化引用。

补测：`composer-context.spec.ts` 第二轮退出 0，额外验证插件重新启用后通过真实 Electron UI 插入 plugin mention 标签；生产代码另修正空文本长占位符不应触发多行，并在选择模式后关闭菜单。相关测试与 UI 类型检查在此之后重跑；完整 worker 链路仍受上述未判因失败限制。

最终隔离 IPC 用例将本地 MCP fixture 改为当前 Node 可执行文件以兼容平台，重跑 1/1 通过。worker smoke 的请求中插件 MCP 已进入能力目录，但直连工具未列入请求；测试服务仅匹配直接工具名。仍需对照 base 和按需工具发现契约，暂不宣称回归归属。
