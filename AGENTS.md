# AGENTS.md

Duya：本地优先的 AI Agent 工作台（Desktop / TUI / Web + Rust microkernel）。

## 仓库结构

| 路径 | 职责 |
| --- | --- |
| `kernel/` | 自包含 Rust microkernel（`kerneld`、协议、存储、驱动）及 TS/Python SDK，见 [kernel/README.md](kernel/README.md) |
| `packages/ui/` | 共享 React 渲染层，由 `apps/desktop/` 和 `apps/web/` 挂载 |
| `packages/agent-protocol/`, `agent-core/`, `agent-runtime/` | TS Harness 协议、零 IO 推理与执行引擎 |
| `packages/host/`, `packages/cli/` | Host worker、工具与 DB 桥；CLI / TUI 与 worker 构建入口 |
| `packages/command-catalog/` | Slash 命令唯一真源，Desktop / TUI 从此投影 |
| `packages/agent/` | 遗留层，正在退役，不新增实现 |

修改具体子包时，可按需阅读对应子目录下的 `AGENTS.md` 了解入口文件和排障定位。

## Git 工作流与多 Agent 协作

默认直接在 `master` 上开发和提交，不强制创建 Feature Branch、PR 或 worktree。仅在确实需要隔离（如长期重构、高风险实验或外部贡献）时再建分支或 worktree。

多个 Agent 或会话可能同时在同一工作区编辑不同文件。严禁覆盖或清理他人改动：

- **精确暂存**：只提交本次会话中你自己修改的文件，使用显式路径 `git add <path1> <path2>`；禁止 `git add -A` 或 `git add .`。
- **提交前核对**：执行 `git status` 确认暂存区只包含你的文件，不提交密钥、日志或临时产物。
- **禁止破坏性操作**：禁止 `git reset --hard`、`git checkout .`、`git clean -fd`、`git stash`、`git push --force`。
- **冲突处理**：遇到合并/变基冲突时，只解决你修改过的文件；若冲突涉及未修改文件，中止并询问用户。
- **提交格式**：Conventional Commits，英文、祈使句、小写、无句号、标题不超过 72 字符，例如 `fix(host): handle worker exit cleanly`。
- **发布**：打 tag（`desktop/v*`、`cli/v*`）或执行发布前须经用户明确确认；tag 版本须与对应 `package.json` 一致。

## 常用命令

```bash
# Desktop / Web / TUI 开发
npm run dev                  # Vite :3000
npm run electron:dev         # Vite + Electron
npm run dev:web              # Web 客户端
npm run build:cli-dev        # 首次或改动后构建 CLI + worker bundle
npm run dev:tui              # 运行 TUI (packages/cli/bundle/cli.cjs)

# 构建与检查（TypeScript）
npm run build:packages       # 按拓扑顺序构建 workspace 包
npm run typecheck            # 构建 workspace 包并检查 Desktop renderer 类型
npm run electron:build       # 构建 Electron 完整产物（打包或 E2E 前需要）
npx vitest run <test-file>   # 针对性运行单测
npm test                     # 全量 TS 单测（耗时较长，按需运行）

# Rust Kernel
npm run kernel:check         # cargo clippy -D warnings
npm run kernel:test          # cargo test --workspace
npm run kernel:conformance   # 构建 duya-kerneld 并运行 P0 + P1 E2E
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
