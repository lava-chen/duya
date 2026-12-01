# Kernel 接管与 Package 收敛

状态：active · 负责人：kernel-convergence · 更新：2026-12-01
分支：`codex/kernel-convergence` · worktree：managed `kernel-convergence` · base：`87bc2785d` · owner：本会话

## 目标与边界

将 Rust Kernel 放入本仓自包含的 `kernel/`，由它最终独占通用调度、消息、执行状态及资源机制。保留 UI、Desktop、Gateway 等产品界面与平台接入；Gateway 适配新的控制面。旧 Harness、运行时和其他非保留部分可大幅删除并重写，不以复用既有实现为目标。产品侧以 `packages/control-plane`、`packages/harness`、`packages/cli` 和 `apps/desktop`、`apps/web` 为主要组织方向，Gateway 的目录位置按依赖决定；目录数量服从实际依赖与可测试性。Kernel 不依赖仓库外的 Duya 代码，拆出子树后仍能构建、生成协议并运行自身测试。

目标使用 pnpm workspace，包括 `apps/*`、`packages/*` 和 `kernel/sdks/typescript/packages/*`。当前仓库使用 npm workspaces 和 npm 锁文件；包管理器、构建脚本、CI、打包及 worktree 依赖配置必须一起迁移，不能仅添加配置文件假装切换完成。

## 验收

- 从独立复制的 `kernel/` 执行其构建、代码生成与 conformance；不依赖 Duya 产品路径。
- 真实 Kernel daemon 和 SDK 驱动至少一个产品 turn，验证流式输出、工具、审批、取消、重启恢复和 journal 回放；客户端看到的状态与持久记录一致。
- 每个被移除的旧机制有明确替代、数据迁移或兼容策略、真实链路测试和回滚条件；不得同时保留两个写入权威。
- Desktop、Web、CLI 和 Gateway 各自完成受影响真实链路验收；对保留的产品配置、会话与插件数据明确迁移或兼容方案。
- pnpm 安装、构建、类型检查、架构门禁、CI 与 Electron 打包均从同一检出复现。

## 进度

- [ ] 改进架构与契约审查：核对已有文档重构分支，先修复可复现的审查失效，再清点文档与自动化的真实依赖，重建精简文档入口并安全保留历史。
- [ ] 优先退役 `packages/agent`：盘点并迁移有效的生产、构建和测试引用，保留仍有价值的测试与资源；验证 worker、打包与退役门禁后删除目录。
- [x] 对照当前 Duya 架构和 Kernel 草稿，确定前置依赖与初始迁移顺序。
- [ ] 确定 Kernel 源码的稳定快照及唯一写入位置，将完整子树导入 `kernel/`，验证独立构建。导入前记录来源和完整性；保留原目录，避免覆盖正在进行的工作。
- [ ] 完成 Kernel P0 daemon、SDK 和真实 conformance；按需要完成 P1 隔离、进程和 provider 能力。先验证功能再迁移生产调用。
- [ ] 设计并验证 npm 到 pnpm 的完整迁移，包括 lockfile、workspace 依赖、CI、原生依赖及打包；Kernel SDK 纳入 workspace。
- [ ] 清点并拆分产品协议与 Kernel 协议，定义 actor/session 身份、journal 序号、错误、取消、审批、权限及数据迁移映射。
- [ ] 先以单个真实客户端和受控 provider 接入 Kernel，完成单写入权威、恢复与回滚验证，再逐客户端切换。
- [ ] 基于 Kernel SDK 重新编写用户态 Harness，不以沿用 `agent-core` 或 `agent-runtime` 为前提；重新构建承接产品配置、项目、会话和插件职责的 control plane。
- [ ] 根据已验证替代逐步迁移 FS、process、sandbox、模型、MCP 和 computer-use；清理遗留层和无调用方的契约，更新架构门禁及文档。
- [ ] 保留 UI、Desktop 和 Gateway，验证 Gateway 的平台收发及到新控制面的完整链路；逐项决定其他产品功能的去留并验证保留部分。

## 发现与决策

- 本地 `codex/docs-harness-overhaul` 的 `14d5ac69b` 是 2026-11-29 文档规则整理成果，基于 `935388fe1`，与当前主线已分叉；复用具体修复前须在当前检出重新验证。
- 当前 `node scripts/ipc-contract-census.mjs` 退出 2：仍扫描不存在的 `electron/`；旧分支有 Desktop 新路径修复，可先移植并验证。现有 docs 有 465 个受跟踪文件，发布脚本、测试清单和计划检查有实际路径依赖，重置前先迁移这些依赖并保存历史。
- 已将本次工作树的 `docs/` 归档到忽略路径 `docs-local/research/docs-reset/docs-before-reset-5e5d6ff3d.tar.gz`；SHA-256 `60c274460c32a11e5c2140d67711b2182b134307760e47944d1f2297b8b27f2b`，包含本次计划未提交的变更，归档留在该 worktree，回收前必须另行保存。
- 已从旧分支移植 IPC census 新目录修复，排除测试目录、注释以及 `ipcMain.handle` 的变量参数；该静态扫描不解析动态频道或运行时接线，结果为候选，不是已验证缺陷。
- 当前独立 Kernel 工作目录没有 Git 提交，文件均未跟踪；已有 protocol、core 与 SQLite 存储草稿，但尚无 `kernel-host`、daemon、SDK 或 P0 conformance。12 月 1 日复查时 SQLite 的 `store` 和 `tx` 已出现；源码仍在变化，这不是可接管运行时的发布版本。
- 当前 Duya 会话 journal 与 workflow journal 有不同用途；迁移需分别定义事件与恢复语义，不能凭名称合并。`packages/bot` 和 `packages/workflow` 也须纳入清点。
- Gateway 当前通过子进程 IPC 连接 Desktop 主进程，主进程又使用 Host 的消息镜像、会话映射等接口；保留 Gateway 包本身不等于这些接线可以原样保留，切换时要覆盖平台入站、授权、会话路由与出站回复。
- `tooling` 的 registry/assembly 未发现生产调用，但 `capabilities` 有 type-only 契约依赖；删除需清理出口、构建、架构规则及测试并核验实际调用，不能仅依据架构图。
- `9977de919` 上退役门禁报告 OPEN：772 条活动命中、752 条标为阻塞、10 条未核验 selector；其中 654 条在测试范围，须区分历史静态字符串和真正文件依赖，不得用放宽门禁代替迁移。
- MCP conformance L1–L9 已从旧包移至 Host 测试目录，直接引用 Host 和 Runtime；渠道测试及 memory-search 测试已转到实际所有者。旧目录中仍有元数据与测试依赖，尚不能删除。
- 用户授权大幅删除和重写旧实现；保留旧生产路径只作为开发阶段的过渡，不是重用其架构的要求。替换路径验证通过并处理保留数据后再切换；P0 不提供 OS 强制隔离，不能据此声称具备隔离能力。

## 验证记录

| SHA / dirty 范围 | 环境 | 命令或操作 | 退出码 / 结果 | 证据 |
| --- | --- | --- | --- | --- |
| `87bc2785d` / 无 | Linux、Node 26.13.0 | 检查 Git 状态、架构图和 Kernel 工作目录 | 完成；Kernel 未提交且缺少 daemon / SDK | 两个工作目录的只读检查 |
| `87bc2785d` / 计划与入口 | Linux、Node 26.13.0 | `npm run typecheck:all` | 0；Electron 类型门禁为既有基线，无新增错误 | 当前 worktree |
| `87bc2785d` / 计划与入口 | Linux、Node 26.13.0 | `npm run architecture:check` | 0；无新增违规 | 当前 worktree |
| `87bc2785d` / 计划与入口 | Linux、Node 26.13.0 | `git diff --check`、`npm run check:encoding` | 均为 0 | 当前 worktree |
| `ab4eae9fd` / 计划修订 | Linux、Node 26.13.0 | `npm run typecheck:all`、`npm run architecture:check`、`git diff --check` | 均为 0；无新增架构或类型门禁问题 | 当前 worktree |
| `9977de919` / 迁移切片 | Linux、Node 26.13.0 | 三项 conformance、渠道、memory-search 测试迁移前后 | 迁移前后均 0，54/54 通过 | 当前 worktree |
| `9977de919` / 迁移切片 | Linux、Node 26.13.0 | 五项架构历史与边界测试 | 迁址后初次 1/150 失败：census 未登记测试迁址；登记真实迁址后 150/150 通过 | 当前 worktree |
| `9977de919` / 迁移切片 | Linux、Node 26.13.0 | `npm run typecheck:all`、`npm run architecture:check`、`npm run check:test-coverage` | 均为 0；无新增架构或类型门禁问题 | 当前 worktree |
| `5e5d6ff3d` / IPC census 与计划 | Linux、Node 26.13.0 | `node scripts/ipc-contract-census.mjs` | 修改前退出 2：`electron/` 不存在；修改后退出 0，报告 42 条静态候选，尚未逐项验证 | 当前 worktree |
| `5e5d6ff3d` / IPC census 与计划 | Linux、Node 26.13.0 | `npx vitest run scripts/__tests__/ipc-contract-census.test.ts` | 0，2/2；初次运行识别出注释误报，修复后通过 | 当前 worktree |
| `5e5d6ff3d` / IPC census 与计划 | Linux、Node 26.13.0 | `npm run typecheck:all`、`npm run architecture:check`、`npm run check:test-coverage` | 均为 0 | 当前 worktree |

## 接续 / 结果

已迁移部分旧 Agent 测试引用并修复 IPC 审查工具；[draft PR #680](https://github.com/lava-chen/duya/pull/680) 未合并。尚未删除旧 Agent 或重置 docs，也未导入 Kernel、变更运行时或迁移包管理器。原 Kernel 工作目录未修改。
回收：PR 未集成，保留 managed worktree。
下一步：迁移文档重置会影响的发布、测试清单、计划检查和根规则入口，建立精简可用的替代文档；随后继续旧 Agent 退役并验证 worker。
