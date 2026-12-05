# AGENTS.md

Duya：本地优先的 AI Agent 工作台（Desktop / TUI / Web + Rust microkernel）。

## 仓库结构

| 路径 | 职责 |
| --- | --- |
| `kernel/` | 独立 Rust 工作区，包含 daemon、协议、存储、驱动、SDK 和跨进程验证 |
| `apps/desktop/` | Electron 主进程、preload、渲染入口、语音、桌面资源和安装包 |
| `apps/cli/` | CLI/TUI、产品运行时接线、发布打包和公开安装器 |
| `apps/web/` | 浏览器入口和 loopback BFF，通过 HTTP 连接现行 Host |
| `packages/` | 当前共享 npm 包：AI、Harness、Client 和 UI |
| `sdk/typescript/packages/` | Kernel 协议、Client SDK 和 Harness SDK |
| `scripts/` | npm 工作区构建、ABI 检查和开发工具 |

当前源码的 Desktop、TUI 和 Web 使用 Rust Kernel。TypeScript Host 是客户端和本机配置装配层，不承担 Actor 调度。旧版 TypeScript Host 安装包不代表当前源码。参见 [文档导航](docs/README.md) 和 [架构文档](docs/architecture.md)。

## Agent 与核心层的责任边界

实现功能前，先判断行为属于调用核心的 Agent，还是提供通用能力的 Harness / SDK / Kernel：

- Agent 自己负责 Agent 循环及其策略，包括何时调用模型、选择和编排工具、提示词与上下文构造、压缩、重试和停止条件。不要为了实现某个 Agent 的工作流或行为策略而把逻辑移入共享核心包或 Kernel。
- Harness、SDK 和 Kernel 提供稳定、通用、可组合的接口与机制，例如生命周期、协议、能力、持久化、效果执行和扩展点；它们不替 Agent 决定具体工作流。
- 扩展既有能力时，优先在 Agent 包中实现，并通过公开 SDK、Harness 扩展或 Plugin 接入底层能力。避免依赖私有实现或复制核心已有机制。
- 只有当多个 Agent 或产品确实需要同一项通用机制、且现有公开接口无法表达时，才扩展共享核心；核心变更应保持策略无关，并通过最小接口供 Agent 或 Plugin 调用。

设计或审查改动时，明确说明行为由谁负责、通过哪个公开接口接入；若改动触及核心层，说明为什么不能由 Agent 或 Plugin 实现。

## Git 工作流与多 Agent 协作

默认直接在 `master` 上开发和提交，不强制创建 Feature Branch、PR 或 worktree。仅在确实需要隔离（如长期重构、高风险实验或外部贡献）时再建分支或 worktree。

多个 Agent 或会话可能同时在同一工作区编辑不同文件。严禁覆盖或清理他人改动：

- **精确暂存**：只提交本次会话中你自己修改的文件，使用显式路径 `git add <path1> <path2>`；禁止 `git add -A` 或 `git add .`。
- **提交前核对**：执行 `git status` 确认暂存区只包含你的文件，不提交密钥、日志或临时产物。
- **禁止破坏性操作**：禁止 `git reset --hard`、`git checkout .`、`git clean -fd`、`git stash`、`git push --force`。
- **冲突处理**：遇到合并/变基冲突时，只解决你修改过的文件；若冲突涉及未修改文件，中止并询问用户。
- **提交格式**：Conventional Commits，英文、祈使句、小写、无句号、标题不超过 72 字符，例如 `fix(host): handle worker exit cleanly`。
- **发布**：打 tag（`kernel/v*`、`desktop/v*`、`cli/v*`、`web/v*`）或执行发布前须经用户明确确认；tag 版本须与对应 Cargo 或 npm 工作区清单一致。

## 常用命令

```bash
# Kernel，在 kernel/ 下执行
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
cargo build -p kerneld --bin duya-kerneld
node scripts/run-p0-e2e.mjs && node scripts/run-p1-e2e.mjs

# 产品，共用根目录 npm lockfile
npm ci
npm run -w @duya/desktop dev
npm run -w @duya/desktop build
npm run -w @duya/cli build
npm run -w @duya/web build
npm run -w @duya/web start
npm run typecheck
npx vitest run <test-file>
```

## 编码规范

- TypeScript 启用 strict；外部输入用 `unknown` 窄化，在信任边界使用已有 schema helper 或 `zod` 校验。
- 代码注释使用英文，解释“为什么”而非“做什么”。
- 生产代码使用所属包的结构化 logger，禁止 `console.log/warn/error`，禁止记录密钥或消息正文。
- UI 使用 `globals.css` 主题变量，同时适配 light / dark。
- UI 文案遵循 *"Avoid unnecessary secondary labels and descriptions. Let the layout do the explaining."* —— 优先通过布局、间距与层级表达关系，避免冗余说明文字，同时保留必要的字段标识、状态/错误反馈和无障碍名称。
- 修改 Electron `main` / `preload` 后，需重新构建（`npm run build:electron` 或 `npm run electron:build`）再做验证。

## 针对性验证

按改动范围选择验证，避免对无关模块重复跑全量测试：

- **TS / UI / Host 改动**：运行受影响模块的针对性单测（`npx vitest run <path>`）和 `npm run typecheck`。
- **Rust `kernel/` 改动**：运行 `npm run kernel:check` 与 `npm run kernel:test`；涉及协议、调度或驱动变更时加跑 `npm run kernel:conformance`。
- **打包 / 构建脚本改动**：运行 `npm run electron:build` 验证产物。
- 测试失败先定位根因，禁止吞掉退出码、跳过失败用例或放宽断言来换取通过。
