# Harness 插件去特权化

## 启动链审计

| 入口 | 发现、启动和扩展 |
| --- | --- |
| CLI / TUI | 发行清单给出预装目录。Node 发现合并预装、用户与工作区目录，用户配置决定启用状态和默认 Harness。Contract Resolver 解析依赖和 Slot 后注册交互 Harness 与私有 Worker。Session 使用模板创建 Actor，Kernel 读取模板及 Slot 约束启动进程。CLI 按协议加载 Manifest 声明的客户端模块，TUI 激活同一目录中的 TUI Contribution。 |
| Desktop 开发版 | 开发启动脚本复用 Node Harness 解析和本地 Kernel 注册。渲染器连接 Kernel，Vite 提供官方 GUI 模块，Kernel 插件清单提供已安装的沙箱 UI。 |
| Desktop 发行版 / Web | Desktop 主进程负责 Kernel 连接，Web 连接受保护的 Kernel 端点。两端共享 ProductHost。已安装的沙箱 UI 有独立加载入口，可信进程内 GUI 仍依赖 Vite 预编译的模块清单。Web 静态服务不承担 Harness 注册。 |

CLI 基础启动已移除 Coding 注册、权限构造和客户端编解码的直接导入。Coding 通过 Manifest 声明客户端模块、命令和资源需求。Coordinator 的私有 Worker 走通用注册，其 Coding Slot 走现有 Contract。Notebook 使用相同的 Actor 注册，编辑器协议仍由 Notebook 实现。官方插件保留现有 ID，旧配置和 Contract 引用仍可解析。

ProductHost 的技能试用与本地技能挂载依据 Agent 的 `usesLocalSkills` 声明，由 Host 决定可用范围。尚有三个与官方实现有关的路径需要继续处理。Coordinator 运行时代码仍复用 Coding 导出的工具实现，CLI Memory 子命令仍有 Coding 会话导出策略，GUI 的原始会话诊断仍解析 Coding 的模型上下文条目。

## 本地运行包与授权

```sh
npm run typecheck
npm run -w @duya/cli build
npm run -w @duya/cli package -- --without-harnesses --output /tmp/duya-no-harness --kernel ./kernel/target/debug/duya-kerneld

node scripts/build-harness-artifact.mjs agents/coding /tmp/harness-artifacts/coding
node scripts/build-harness-artifact.mjs agents/coordinator /tmp/harness-artifacts/coordinator
node scripts/build-harness-artifact.mjs agents/notebook /tmp/harness-artifacts/notebook
node scripts/build-harness-artifact.mjs docs/examples/harness-echo /tmp/harness-artifacts/echo

duya plugin install-local /tmp/harness-artifacts/coding --trust
duya plugin disable builtin:duya-coding
duya plugin enable builtin:duya-coding
duya plugin uninstall builtin:duya-coding
```

本地运行包使用现有 `duya-plugin.json`。构建脚本打包 Node Harness、私有 Worker、已有的客户端模块和 TUI Contribution。已发布的 GUI 模块需要浏览器目标构建，本地运行包不包含官方可信进程内 GUI。用更新后的目录再次执行 `install-local` 可替换版本，授权绑定到该次安装的内容摘要。可在用户级 `plugins.json` 设置 `defaultHarness` 为已启用的交互 Harness 模板名。工作区可调整启用、默认项和绑定。工作区代码的执行授权须在用户级配置提供 `插件 ID@真实插件目录`。

## 剩余实施顺序

1. 让 Desktop 正式发行的本地 Kernel 复用 Harness 组合入口，并为 Desktop 和 Web 打通由本机可信策略授权的 GUI 模块加载及 Settings 生命周期。
2. 构建官方浏览器 Contribution 产物，在零预装 Desktop 和 Web 对同一组安装包验证。保留原有沙箱 IPC 和授权边界。
3. 为 Marketplace 接入可浏览的 Harness 产物和兼容性约束，区分发布者验证、内容校验和本机执行授权。确认下载后仍需独立授权，再运行全链路验收。

已安装 Coding 和 Coordinator 的真实 Kernel 委派可通过 `scripts/coordinator/native-runtime-smoke.mjs` 复验。将 `DUYA_TEST_PACKAGED_CLI` 指向零预装包根目录，将 `DUYA_TEST_HARNESS_ARTIFACTS` 指向三个官方运行包的父目录。模型上游由测试脚本模拟。

## 2026-12-09 验收

- 零预装 CLI 在空数据目录启动并提示安装。Coding、Coordinator、Notebook 分别通过本地安装命令装入同一客户端并创建 Kernel Session。Coding 经真实 Provider 请求测试上游并读取挂载文件，Notebook 写入挂载文件。用户默认值和每次运行指定的 Harness 均生效。
- Coding 和 Coordinator 的 TUI 扩展从安装目录加载。Notebook 当前无 TUI Contribution。TUI 的模型选择、MCP 审批、Steer 和 Fork 分别走真实 Kernel 回归。
- Echo 示例通过公开 Harness SDK 启动私有 Worker，Kernel 返回的 Worker grant 为空。重启 Kernel 后同一 Actor 从持久化检查点继续，禁用时撤销模板注册，重新启用、更新和卸载通过。
- 两种发行形态的 Coordinator smoke 都通过普通对话、工具审批、并行 Worker 和模型路由。SIGKILL 后，Coordinator 恢复了历史和 Worker 引用，中断的在途模型 effect 仍标记为 `UNKNOWN`，写入续跑断言超时。
