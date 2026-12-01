# Kernel 接管与 Package 收敛

状态：active · 负责人：kernel-convergence · 更新：2026-12-01
分支：`codex/kernel-convergence` · worktree：managed `kernel-convergence` · base：`87bc2785d` · owner：本会话

## 目标与边界

将 Rust Kernel 放入本仓自包含的 `kernel/`，由它最终独占通用调度、消息、执行状态及资源机制。产品侧以 `packages/control-plane`、`packages/harness`、`packages/cli` 和 `apps/desktop`、`apps/web` 为主要组织方向；现有产品能力按职责合并，目录数量服从实际依赖与可测试性。Kernel 不依赖仓库外的 Duya 代码，拆出子树后仍能构建、生成协议并运行自身测试。

目标使用 pnpm workspace，包括 `apps/*`、`packages/*` 和 `kernel/sdks/typescript/packages/*`。当前仓库使用 npm workspaces 和 npm 锁文件；包管理器、构建脚本、CI、打包及 worktree 依赖配置必须一起迁移，不能仅添加配置文件假装切换完成。

## 验收

- 从独立复制的 `kernel/` 执行其构建、代码生成与 conformance；不依赖 Duya 产品路径。
- 真实 Kernel daemon 和 SDK 驱动至少一个产品 turn，验证流式输出、工具、审批、取消、重启恢复和 journal 回放；客户端看到的状态与持久记录一致。
- 每个被移除的旧机制有明确替代、数据迁移或兼容策略、真实链路测试和回滚条件；不得同时保留两个写入权威。
- Desktop、Web、CLI 各自完成受影响真实链路验收，原有产品配置、会话与插件数据可用。
- pnpm 安装、构建、类型检查、架构门禁、CI 与 Electron 打包均从同一检出复现。

## 进度

- [x] 对照当前 Duya 架构和 Kernel 草稿，确定前置依赖与初始迁移顺序。
- [ ] 确定 Kernel 源码的稳定快照及唯一写入位置，将完整子树导入 `kernel/`，验证独立构建。导入前记录来源和完整性；保留原目录，避免覆盖正在进行的工作。
- [ ] 完成 Kernel P0 daemon、SDK 和真实 conformance；按需要完成 P1 隔离、进程和 provider 能力。先验证功能再迁移生产调用。
- [ ] 设计并验证 npm 到 pnpm 的完整迁移，包括 lockfile、workspace 依赖、CI、原生依赖及打包；Kernel SDK 纳入 workspace。
- [ ] 清点并拆分产品协议与 Kernel 协议，定义 actor/session 身份、journal 序号、错误、取消、审批、权限及数据迁移映射。
- [ ] 先以单个真实客户端和受控 provider 接入 Kernel，完成单写入权威、恢复与回滚验证，再逐客户端切换。
- [ ] 将 `agent-core` 与适用的 `agent-runtime` 逻辑收敛为用户态 Harness；将 Host 的产品配置、项目、会话和插件职责收敛为 control plane。
- [ ] 根据已验证替代逐步迁移 FS、process、sandbox、模型、MCP 和 computer-use；清理遗留层和无调用方的契约，更新架构门禁及文档。
- [ ] 逐项处理 UI、数据、Bot、workflow、memory、gateway、voice、插件及输入功能的归属，保留产品能力；完成三端验证后删除旧链路。

## 发现与决策

- 当前独立 Kernel 工作目录没有 Git 提交，文件均未跟踪；已有 protocol、core 与 SQLite 存储草稿，但尚无 `kernel-host`、daemon、SDK 或 P0 conformance。`kernel-storage-sqlite/src/lib.rs` 引用的 `store` 和 `tx` 尚未出现在所见目录中。这里是开发中快照，不是可接管运行时的发布版本。
- 当前 Duya 会话 journal 与 workflow journal 有不同用途；迁移需分别定义事件与恢复语义，不能凭名称合并。`packages/bot` 和 `packages/workflow` 也须纳入清点。
- `tooling` 的 registry/assembly 未发现生产调用，但 `capabilities` 有 type-only 契约依赖；删除需清理出口、构建、架构规则及测试并核验实际调用，不能仅依据架构图。
- 初始迁移期间保留现行生产路径；仅当新路径满足验收并完成数据切换后才能退役原实现。P0 不提供 OS 强制隔离，不能据此移除现有 sandbox。

## 验证记录

| SHA / dirty 范围 | 环境 | 命令或操作 | 退出码 / 结果 | 证据 |
| --- | --- | --- | --- | --- |
| `87bc2785d` / 无 | Linux、Node 26.13.0 | 检查 Git 状态、架构图和 Kernel 工作目录 | 完成；Kernel 未提交且缺少 daemon / SDK | 两个工作目录的只读检查 |
| `87bc2785d` / 计划与入口 | Linux、Node 26.13.0 | `npm run typecheck:all` | 0；Electron 类型门禁为既有基线，无新增错误 | 当前 worktree |
| `87bc2785d` / 计划与入口 | Linux、Node 26.13.0 | `npm run architecture:check` | 0；无新增违规 | 当前 worktree |
| `87bc2785d` / 计划与入口 | Linux、Node 26.13.0 | `git diff --check`、`npm run check:encoding` | 均为 0 | 当前 worktree |

## 接续 / 结果

已建立迁移计划；尚未导入 Kernel、变更运行时或迁移包管理器。原 Kernel 工作目录未修改。此切片仅为规划，不能视为替换已完成。
回收：PR 未集成，保留 managed worktree。
下一步：在 Kernel 当前开发成果形成可识别的稳定快照后导入完整 `kernel/`，并在独立复制的子树执行构建和测试；记录缺失功能及结果。
