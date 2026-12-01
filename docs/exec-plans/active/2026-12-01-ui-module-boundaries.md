# UI 模块边界与共享组件

状态：active · 负责人：本会话 · 更新：2026-12-01  
分支：codex/ui-module-boundaries · worktree：`/home/lavachen/.codex/worktrees/ui-module-boundaries/duya` · base：87bc2785dbed7f0cd4250b6c423c748f2efa69d8 · owner：本会话

## 目标与边界

在 kernel 重构之外，逐步建立 UI 业务模块、基础组件与样式的清晰归属。保留现有宿主与运行时协议。用户明确要求舍弃项目列表页面：首片删除该页面、路由与专属样式，保留项目工作区、侧栏项目操作与项目数据。

## 验收

- 项目列表页面及其视图分发、专属样式移除；曾保存该视图的用户启动后落到首页。
- 侧栏项目操作与项目工作区不受页面删除影响；相关测试和实际界面验证记录范围。
- 相关测试、类型与架构门禁记录基线及结果。

## 进度

- [x] 核对已有 UI 公共组件、样式与动画代码。
- [x] 删除项目列表页面及其专属样式，迁移旧视图状态。
- [x] 验证、提交并创建 PR。
- [ ] 后续选择保留的业务模块，盘点并收敛共享组件、样式 token 和模块边界；kernel 稳定后再接其适配器。

## 发现与决策

- `components/ui` 已有按钮、输入和弹窗基础，不另造平行组件体系。`Input` 与 settings 输入有差异，统一前需比较行为和视觉。
- agent-face 与 orb 多个文件相同，但 profiles 数据已不同，不能机械合并。
- 项目列表页原已没有其他源码导航入口；其删除不删除侧栏使用的项目创建与移除对话框。

## 验证记录

| SHA / dirty 范围 | 环境 | 命令或操作 | 退出码 / 结果 | 证据 |
| --- | --- | --- | --- | --- |
| 87bc2785d / 删除前 | Fedora Linux / Node v26.13.0 | hydration、ProjectGroupItem subscription、RemoveProjectConfirm 三个 Vitest 文件 | 0；22 项通过 | 删除前基线 |
| 87bc2785d / UI 删除与计划 dirty | 同上 | 同一组 Vitest 文件 | 0；23 项通过 | 增加旧视图状态迁移用例 |

| 87bc2785d / 同上 | Fedora Linux / Node v26.13.0 | `npm run architecture:check` | 0；无新增违规 | 保留既有 baseline |
| 87bc2785d / 同上 | Chrome / 本检出 Vite | 保存旧 `projects` 视图后启动实际 App | 首页显示，无页面异常 | 空 Electron bridge；未验证真实 IPC、侧栏完整操作 |

| 87bc2785d / 同上 | Fedora Linux / Node v26.13.0 | `npm run typecheck:all` | 0；无新增类型错误 | Electron gate 保留 163 项已知基线 |

## 接续 / 结果

首片已实现并完成上述验证，draft PR [#681](https://github.com/lava-chen/duya/pull/681) 待 review / CI 与用户授权集成；真实 IPC 和项目侧栏操作尚未端到端验证。回收：未集成，保留 worktree。下一步：核对 PR 检查，再选择保留的 UI 模块开展边界与共享组件收敛。
