# Durable Model Context

Coding Harness 在模型调用前保存最终的标准化请求。历史检查使用当时的请求清单，恢复中的调用使用原始 Ledger 键，新调用使用已保存的基础指令和当前可用的动态上下文。

## 源码现状与责任边界

| 机制 | 所在位置 | 与 Durable Model Context 的关系 |
| --- | --- | --- |
| Entries 与 Checkpoint | `kernel/crates/kernel-storage-sqlite/src/tx.rs` 的 `commit`、`bootstrap`、`walk_branch_entries` 和 `fork_actor` | Entries、Head 和控制状态在一次事务中提交。Bootstrap 沿 Checkpoint 所在分支读取祖先。Fork 创建新 Actor，并继承选定 Checkpoint 的 Entries 和控制状态。 |
| 内容存储 | `kernel/crates/kernel-storage-sqlite/src/codec.rs` 和 `kernel/crates/kernel-host/src/local_attachments.rs` | SQLite 对 Entries 和控制状态编码。现有 Host 附件仓按 Actor 和内容哈希存放受支持的媒体。Harness 将任意 JSON 片段存入现有 Entries，将附件 URI 和校验元数据保留在请求中。 |
| Effect Ledger | `kernel/crates/kernel-storage-sqlite/src/tx.rs` 的 `begin_effect`、`settle_effect` 和租约恢复逻辑 | 同一 Actor 的键绑定资源、动作和请求哈希。已结算调用返回缓存结果。可能已产生副作用的悬挂调用进入 `UNKNOWN`。 |
| 上下文组装 | `engine/context/prompt-builder.ts`、`engine/context/projector.ts`、`engine/mentions/index.ts` | 原有投影生成消息、压缩摘要和 Observation Mask。运行时通知已经是追加型 Entries。项目规则、Skill、扩展槽位和 Hook 仍由 Coding Harness 组装。 |
| 模型调用 | `engine/loop/actor.ts`、`engine/kits/model.ts`、`engine/context/compaction.ts` | 旧主循环用 Head 和计数生成调用键。新路径在 Hook 和预算检查后提交请求，用持久化请求 ID 派生键，再经现有 Harness SDK 调用模型。 |
| Actor Tree | `packages/client/src/browser-host/raw-session-view.tsx` | 产品通过现有 Actor Entries 展开请求及其上下文。普通对话在工具分组和 fallback 渲染前跳过模型审计 Entries，保留原有工具卡片。 |

所有上下文语义、重建与恢复策略都在 Coding Harness。宿主只通过现有模型资源描述公开模型路由和非凭证配置版本。Kernel 继续使用现有通用存储、权限和 Ledger 接口。

## 记录格式

| Entry | 内容 |
| --- | --- |
| `coding.context_content` | 规范化 JSON 片段及 SHA-256。同一分支已可达的片段复用同一哈希。常见片段包括系统提示词、工具定义、Hook 增补、消息头、消息组和模型参数。已有原始对话块使用 Entry ID、块位置和哈希引用。 |
| `coding.context_version` | Harness 协议、格式版本、Prompt 修订、基础指令引用、上一版本和按来源的新增、替换、移除。基础指令包括全局段、会话段、Surface Mode 和调用方提供的固定段。项目规则、Skill 目录、Memory、扩展槽位、Mention 和工具来源随请求重新确认。 |
| `coding.runtime_context` | 原有的追加型运行时通知。通知带访问范围指纹，新调用只投影当前范围的通知。更新产生新的因果记录。 |
| `coding.model_request` | Actor、请求 ID、Ledger 键、用途、模型 Profile、公开路由版本、原始 Head、上下文版本、压缩锚点、Observation Mask、访问来源、分项估算、有序内容引用和请求哈希。消息拓扑按 16 条消息分组，使连续请求共享稳定的组。 |
| `conversation.assistant_turn` / `coding.model_response` | 主循环把请求 ID 与响应、真实 Usage 和后续待执行工具原子提交。压缩调用使用独立响应 Entry，记录请求 ID 和实际 Usage。失败结果保存请求关联和错误码。 |

请求哈希覆盖 Coding Harness 传给 `/models/<profile>:complete` 的标准化请求。数组顺序、Cache Hint、Reasoning 参数、扩展提供的块和附件引用都参与哈希。通过 Coding engine 公开的 `rebuildModelRequest(entries, record)` 读取分支 Entries 可重建并校验。Provider 适配器仍负责生成实际 HTTP 负载，包括模型特定变换和附件解析。

已有会话在上线后首次成功保存新请求时建立基线。恢复默认继承该基线。显式 `systemPrompt` 更新或 `promptRevision` 变更会创建新基础版本。项目规则和 Skill 的模型可见变化按来源追加记录。内容变化和资源移除是不同事件，正在恢复的请求保留当时内容，已移除的 Workspace 来源会使恢复停止。

## 恢复状态机

| 情况 | Harness 行为 |
| --- | --- |
| 新调用 | 检查实时授权，加载当前规则和 Skill，组装前缀、消息、工具与附件，运行 Mention 和 Hook，执行预算检查，原子提交快照和待处理指针，再调用 Kernel。 |
| 请求已保存，Ledger 尚无 Intent | 同一个 Actor 在授权、工作区来源、模型绑定和哈希检查通过后提交同一个键与请求。 |
| Ledger 已结算，助手响应尚未提交 | 使用同一个键与请求进入现有缓存分支，原子提交助手响应和待执行工具，再清除待处理指针。 |
| Ledger 为 UNKNOWN | 模型调用使用现有 `sideEffect` 选项，以覆盖 Provider 已受理或已计费的情况。保留 Ledger 的未知状态，记录失败关联。授权操作者可通过现有 `effects.resolve` 凭证据对账。 |
| 授权、模型绑定或 Workspace 来源失效 | 终止该请求的恢复。下一条新消息按当前动态资源组装。 |
| Park 或进程重启 | 从 Checkpoint 读取上下文版本和待处理请求。正常 Park 的已完成回合沿用基础版本。 |
| Fork 到历史 Checkpoint | 继承该点的上下文版本与会话 Entries。待处理请求的所有者必须匹配当前 Actor，子分支为新请求生成自己的键。父 Actor 专属的本地附件在新请求中显示为不可用。 |
| Observation Mask 或 Compaction | 后续请求引用新锚点与投影片段。历史请求仍使用当时的清单，前台压缩以源范围和块序号查找已保存的调用。后台预计算只执行单请求压缩，避免与前台交叉提交多块状态。 |

## 实施与验证

1. 接通 Checkpoint、内容片段、最终请求清单和 Effect Ledger，覆盖主循环及压缩调用。
2. 按最终请求计算本地估算，分别归因 System Prompt、Project Rules、Skills、Memory、Conversation、Runtime Context、Tools、MCP Tools 和 Attachments。保留预算校准后的估计值及 Provider 原始 Usage。
3. 在 Kernel 诊断的 Actor Tree 展开 Context Version、Runtime Context、请求、原始 Entry 引用和 Usage。消息和内容在展开时渲染。
4. 针对性测试覆盖恢复、上下文变化、授权撤销、Fork、按旧 Checkpoint 恢复、压缩、请求哈希、片段复用和 Cache Hint。真实 Kernel 与模拟 Provider 故障注入测试分别杀掉已结算和仍在途的 Coding 进程，检查 Ledger 和 Provider 调用数。

## 边界与后续工作

- 上线前的调用只有旧 Entries，无法恢复当时运行时才存在的字段。已有 Actor 从首个新快照开始积累完整请求。
- 仓库提供从历史 Checkpoint Fork 的入口。独立的原地 Rewind、永久删除 Actor 以及对跨 Fork 引用做回收的 API 尚未存在。新增内容和原有 Entries 在同一 SQLite 生命周期内，外部附件继续受现有附件作用域约束。
- Bootstrap 仍返回整条因果链并受现有帧大小限制。片段复用降低重复存储，超大历史仍需要通用的分段 Bootstrap。持久化内容具有与原对话 Entries 相同的敏感性。
- 后台压缩若在结算后、响应 Entry 提交前崩溃，Provider 结果保留在 Ledger。诊断中的压缩响应行受该窗口影响。没有向真实商业 Provider 运行 Cache 命中率对照或计费测试。

## 修改文件清单

- 持久化及预算 `engine/context/durable-request.ts`、`prompt-builder.ts`、`projector.ts`、`request-stats.ts`、`compaction.ts`、`staged-compaction.ts`。
- 调用及实时资源 `engine/loop/actor.ts`、`engine/index.ts`、`engine/kits/model.ts`、`engine/kits/tools/registry.ts`、`engine/mentions/index.ts`、`engine/prompt/project-rules.ts`，以及 Coordinator 的 `src/engine/native-coordinator.ts`。
- 数据契约 `src/protocol.ts`、`src/wire/conversation.ts`、`src/wire/model-context.ts`。
- Host 与诊断 `packages/client/src/host/providers.ts`、`packages/client/src/browser-host/actor-model-context.tsx`、`raw-session-view.tsx`。
- 对话渲染 `src/ui/workbench/runtime/activation.tsx`、`tool-groups.tsx`、`tool-groups.test.tsx`、`src/tui/index.ts`、`src/tui/index.test.ts`。
- 验证 `engine/context/durable-request.test.ts`、`compaction.test.ts`、`request-stats.test.ts`、`engine/loop/delegated-lifecycle.test.ts`、`engine/kits/tools/registry.test.ts`、`packages/client/src/browser-host/actor-model-context.test.tsx`、`packages/client/src/browser-host/raw-session-e2e.test.tsx` 和 `apps/cli/src/durable-model-context-e2e.test.ts`。
- 文档 `agents/coding/README.md` 和本文。
