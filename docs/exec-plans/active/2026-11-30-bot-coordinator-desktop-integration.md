# Bot 与 Project Coordinator Desktop 全链路接入完善

状态：active · 负责人：Antigravity / 7104ab2f-ffe8-4155-ad6e-1ad06e2a860b · 更新：2026-12-01
分支：`codex/bot-coordinator-desktop` · worktree：`.claude/worktrees/bot-coordinator-desktop` · base：`1beb785eb` · owner：Antigravity

## 目标与边界

围绕 **Personal Bot** 与 **Project Coordinator** 在 Duya Desktop 的完整接入，按用户确认的策略（先在现有 DB 连续性 + `session`/`project` 工具面上修通并补全闭环；按 Slice 1 → 2 → 3 推进；Bot 同时修通 legacy 与 Host 双路径，暂不强制切换默认调度器），系统性补齐四个层面的关键缺口：

1. **Slice 1（后台逻辑 + Duya Agent 核心）**
   - **Project Coordinator**：
     - 修复 Desktop `router.ts` 保留 `dbSession.agent_profile_id` 并对 Coordinator 会话强制锁定 `'project-coordinator'`，避免唤醒或未显式传 profile 时退化为 `general-purpose`。
     - 在 `packages/host/src/session-service.ts` 强制校验 `sessionControlLeases`（接入 `local-host.ts` 与 `desktop-session-management.ts`），让用户接管工作会话真实拦截 Coordinator 的 `reply`/`cancel` 指令（返回 `control_lease_held`）。
     - 修复 `AgentProfileService.listUserVisible()` 过滤 `userVisible !== false`（隐藏内部 `project-coordinator` profile）。
     - 为 Coordinator 的 `project` 工具补齐 `update_task_status`（`pending | in_progress | completed`），强制项目归属校验、写入 `task.status_updated` 活动日志，且明确拒绝自动验收（`accepted`/`rejected` 返回 `user_action_required`）；补齐 Host 端 `project:tool` / `project:session-context` 的 `execution` attempt 关联与 superseded worker 拦截，以及 Desktop `desktopProjectToolService` 的 `stop()` 清理。
   - **Personal Bot**：
     - 修复 `apps/desktop/src/main/wake/channels.ts` 中 `runUsedChannelDelivery` 兼容 `'send_message'` 与旧名 `'SendMessage'`，消除每次正常回复后 3 次重复唤醒；修复 `reviveForChannelFailuresWake` 透传 `agentProfileId`。
     - 在 `apps/desktop/src/main/index.ts` 将 `getBotConnectorManager().start()` 与 `rearmPendingWakes()` 移至 `spawnAgentServer().then(...)` 就绪后启动，消除启动竞态与 backlog 丢失。
     - 修复 Desktop `db-bridge.ts` 中 `channel:deliver` 对 `gw-*` 全局网关会话的路由；在 `update-state.ts` + `tier-rpc.ts` 补齐 `sessionId` 透传与 `bot:<agentId> → actorAgentId` 安全校验（`IDENTITY_MISMATCH`）。
     - 修复 Host `BotDispatcher` 路径：`packages/data/src/bot-inbox.ts` 新增 `findBySourceEvent` / `hasActiveForBot` 消除 100 行分页上限问题；`desktop-host-api.ts` 接入 `sessionControlLeases` 拦截；`desktop-run-execution-api.ts` 透传 `input.origin` 并以单次 `probeActiveRun` 替代 500ms 空闲轮询惩罚。

2. **Slice 2（Desktop 连接层：Preload / IPC / 实时同步 / 状态持久化）**
   - **Project Coordinator**：
     - `HostProjectTaskState` 补齐 `acceptanceStatus`（并在 `packages/host/src/project-api.ts` 填充）；Desktop `projectWorkspace` 契约、IPC 与 Preload 暴露 `continuity`、`updateState`、`setTaskAcceptance`、`updateDecision`、`updateMemory` 及 `onStateChanged` 事件。
     - 在 `project-workspace-handlers.ts`、`run-feedback.ts` 与 `db-bridge.ts` 对租约变更、工作会话结算、spawn、continuity 与 `project:tool` 写入统一广播 `project:state-changed`。
     - `project-workspace-store.ts` 支持自动刷新、保留并回查 work session leases、`renewLease` 租约续期、租约冲突显式错误提示及任务验收/决策/记忆操作。
   - **Personal Bot**：
     - `db-handlers.ts` 中 `config:agents:list` 改为调用 `listConfigAgents()` 过滤软删除 Bot。
     - 修复 `preload/index.ts` 中 `botChannels.connect` 多字段凭证类型；修复 `BotSettingsPanel` 漏存 `reasoning` 与所有已连接渠道（含 QR 平台）显式断开按钮；修复 `conversation-store.ts` 持久化已有 `bot:<agentId>` 激活态。

3. **Slice 3（Desktop UI 交互与样式打磨，含参考图驱动的 Personal Bot 升级）**
   - **侧栏与可达性**：修复 `app-sidebar.tsx` 默认 `isDateGrouped` 被旧 `projectGroupBy: 'byDate'` 覆盖导致 `ProjectGroupItem` 默认不可见的问题；补齐项目组行 Coordinator `.active` 高亮与 Personal Bot 实时状态圆点；`App.tsx` 补齐 `'project'` 能力门禁与打开中加载态；`ChatView.tsx` 修复空白只读工作会话绕过 `readOnly`。
   - **Project Coordinator 工作台**：`ProjectWorkspaceView` 消除三层叠 Header（收敛为单顶栏 + 可折叠面板切换 + 错误提示 + 实时推送订阅 + 转发 `hostSendError`/`hostPermission`）；`ProjectWorkPanel` 升级为 `Work` / `Activity` / `Memory` 三标签面板（含任务显式 Accept/Reject 验收、工作会话状态与面板内交还、时间线动态、Decision/Memory 审阅）；`ProjectSessionBanner` 增加 2 分钟租约心跳续期与实时同步。
   - **Personal Bot 对话与 Companion UI**：
     - 参照用户提供的 Muse 风格界面，新建右侧可折叠 `BotCompanionPanel`（居中 72px 头像 + 右下角编辑按钮 + 名称与实时在线状态 + 3 图标分段胶囊标签页：预定任务与动态时间线 / 已连接渠道 / 记忆与资料，全部接入真实 IPC 数据，且在 Coordinator 模式不挂载）。
     - 升级 `bot.css` 柔和对话气泡配色（明暗主题自适应）与轻阴影悬浮胶囊输入框，补齐 `BotDirectChatView` 错误横幅、Coordinator 实时流式气泡、内部消息过滤、气泡送达态、`ContextUsageRing` 与完整中英文 i18n；修复 `bot.css` / `BotSettingsPanel` / `BotRoutinesSection` / `BotSendCard` / `BotDeliveryReceipts` 未定义 CSS 变量与亮暗主题高亮配色。

**本次不做（留待 Slice 4 / 后续 PR）**：Coordinator §14 新 7 类文件工具骨架重构、Personal Bot 强制切默认调度器至 Host 模式、Web/多机/自动 merge、未经授权的合并或发布。

关联：[Project Coordinator 主计划](2026-11-02-project-coordinator.md) · [Coordinator 提示词系统](2026-11-06-project-coordinator-prompts.md) · [Personal Bot 框架](2026-10-25-personal-bot-framework.md) · [Host 与 Gateway 解耦](2026-11-28-host-gateway-decoupling.md)

## 验收

- [x] 基线验证记录完整（构建、架构门禁、基线单测）
- [x] Slice 1 后端与 Agent 核心单测与集成测试全部通过
- [x] Slice 2 Desktop IPC / Preload / Store 测试全部通过
- [x] Slice 3 UI 单测与真实 Electron 桌面端到端冒烟（明暗双主题截图）全部通过
- [x] 最终交付门禁（`typecheck:all`、`architecture:check`、`architecture:worker-module-state`、`electron:build`）全部通过

## 进度

- [x] 创建独立 worktree `codex/bot-coordinator-desktop` 并配置依赖 overlay
- [x] 记录基线验证结果
- [x] Slice 1：后台逻辑与 Duya Agent 核心修复（Coordinator + Bot）
- [x] Slice 2：Desktop IPC / Preload / 实时推送与持久化补齐
- [x] Slice 3：Desktop UI 交互与样式全面打磨（含参考图风格 Bot Companion UI、亮暗主题与 i18n）
- [x] 全量门禁、真实 Electron / UI 实机截图验收与 PR 交付准备

## 发现与决策

- 2026-11-30：经三路只读源码审计确认 4 层核心缺口，用户确认先在现有 DB 连续性 + `session`/`project` 工具面上闭环，按 Slice 1 → 2 → 3 推进，Bot 双路径并行修复但不强制切默认调度器。
- 2026-12-01：`packages/host/tests/worker-product-runtime/turn-assembly-seam.test.ts` 将 `PROGRESS_UPDATE_TOOL` 锁定为引擎级进度追踪，保留不改动；`packages/host/tests/bot-resident.test.ts` 依赖 standalone `local-host` 不强制挂 `BotSchedulerStore`，避免误破坏。
- 2026-12-01：`architecture:worker-module-state` 拦截了 `tool-service.ts` 中的模块级 `Set` 声明，改为纯类型守卫函数 `isAllowedTaskStatus()` 后通过门禁。
- 2026-12-01：响应用户提供的 Muse 风格参考图，在 Personal Bot 直聊页新增可折叠右侧 `BotCompanionPanel`（居中头像/状态、三图标分段胶囊、预定任务、按日分组动态时间线、渠道与记忆）并优化柔和气泡与悬浮输入栏。
- 2026-12-01：实机截图检查发现侧栏 Personal Bot 状态圆点复用 `.sidebar-tab-badge` 被拉宽为胶囊，已改为独立 `7×7` 圆点并复验确认。

## 验证记录

| SHA / dirty 范围 | 环境 | 命令或操作 | 退出码 / 结果 | 证据 |
| --- | --- | --- | --- | --- |
| `1beb785eb`（基线，clean） | Fedora Linux / Node `v22.23.1` | `npm run build:packages` | 0（22/22 包） | 会话基线记录 |
| `1beb785eb`（基线，clean） | Fedora Linux / Node `v22.23.1` | `npm run architecture:check` | 0（`total: 3225`, 0 新增） | 会话基线记录 |
| `1beb785eb`（基线，clean） | Fedora Linux / Node `v22.23.1` | 15 个受影响 Vitest 测试文件 | 0（15/15 文件，179/179 用例） | 会话基线记录 |
| `1beb785eb` + Slice 1–3 全量工作树 | Fedora Linux / Node `v22.23.1` | `npm run electron:build` + `npm run build` | 0（含 worker/cli/gateway/renderer/electron） | 本会话任务 `task-675` / `task-744` |
| `1beb785eb` + Slice 1–3 全量工作树 | Fedora Linux / Node `v22.23.1` | `npx playwright test ... e2e/smoke/bot-coordinator-desktop-smoke.spec.ts` | 0（1/1 通过，17.8s；明暗双主题 4 张实机截图） | `docs-local/research/bot-coordinator-desktop/{bot,coordinator}-{light,dark}.png` |
| `1beb785eb` + Slice 1–3 全量工作树 | Fedora Linux / Node `v22.23.1` | `node scripts/ensure-sqlite-abi.mjs node && npx vitest run`（22 个受影响文件） | 0（22/22 文件，234/234 用例通过） | 本会话步骤 757 |
| `1beb785eb` + Slice 1–3 全量工作树 | Fedora Linux / Node `v22.23.1` | `npm run typecheck:all && npm run architecture:check && npm run architecture:worker-module-state` | 0（全部类型门禁、编码/清单/测试收集、0 新增边界违规、0 新增 worker 模块状态） | 本会话任务 `task-760` |

## 接续 / 结果

- 状态：Slice 1 / Slice 2 / Slice 3 已全部实现并在独立 worktree 完成全量构建、单测、门禁与真实 Electron 端到端截图验证；准备提交分支并创建 PR。
- 回收：未回收（PR 尚未审查合并，按规则保留 worktree `.claude/worktrees/bot-coordinator-desktop` 与分支 `codex/bot-coordinator-desktop`）。
- 后续（Slice 4）：Coordinator §14 新 7 类文件工具重构、Bot 默认调度器切换到 Host 模式评估、用户授权后再执行 PR 合并与 worktree 回收。
