# Dreaming 产品化：源码审计与分阶段验收

基线：`eb43de0be` + 原工作区正在进行的 Dreaming 改动（未合入）。开发副本与原工作区隔离。本文同时区分「存在实现」「仅测试接线」「产品入口可用」。

| 链路 | 已有、应复用 | 缺口与改动模块 |
| --- | --- | --- |
| 存储、整理与治理 | `agents/dreaming/src/store.mts`、`storage/`、`runtime/`：SQLite 事务、增量窗口、候选审核、溯源、撤销代次、作用域 ID。 | 工作台直接消费治理操作；不能直接写 SQLite。现有作用域类型不等于产品入口都已可用。 |
| 插件生命周期 | `packages/plugin/src/node/services.ts` 能按激活计划启动/停止受信任服务；`agents/dreaming/src/plugin.mts` 实现 Provider 注册及卸载。 | 现有 factory 仅在 CLI `run/tui` 组合，不能随最后一个窗口或终端退出继续运行。应由独立于界面的已有本地 Host 运行边界拥有服务，验证重启、并发、取消。不把记忆业务放进 Kernel。 |
| 配置与设置 | Desktop/Web 的 Plugin Hub 能挂 `SettingsView`；本机 `config.plugins.*` 已共享 `plugins.json` 开关；模型目录已有 Provider/模型资料。 | Dreaming manifest 只有 Contract，没有 UI 贡献。现有授权和计划是独立的 `memory-projects.json`。需要 Host 统一管理并校验每个 Harness 选择及各独立授权，不以浏览器状态或工作区 JSON 作为权限依据。 |
| Contract 解析与 Actor 创建 | `packages/plugin/src/resolve-contracts.ts` 发现 provider，Manifest 不自动发资源权限；SDK 已能按调用者的 slot / grant / binding 消费；Dreaming 会话恢复已有收据校验。 | CLI 显式 `--memory-project` 仍是原路径，Desktop/Web `browser-host/session-host.ts` 经 `core/session.ts` 通用 spawn，没有受信任的会话前授权解析。必须在 Host 注入当前授权，不能让浏览器或 Harness 自签 grants/bindings。试点的固定 Provider/slot 仍待替换。 |
| 调度与证据 | `agents/dreaming/src/auto/` 有持久化租约、游标、退避与恢复；当前 CLI 轮询工作目录，校验模型外发目的地。 | 需要共享 Host 按明确授权的范围运行；`apps/cli/.../coding-export.ts` 只覆盖 Coding。通用 `duya.session-evidence/v1` 只有 schema 和契约草案，仍要接真实 exporter、验证 Actor 身份/条目/范围、脱敏与撤销。 |
| 管理与市场 | 插件 UI 有可信 Bundled、工作台与 settings 扩展点；Plugin Hub 可以管理安装态。 | 目前无 Dreaming 工作台、会话排除入口。其受信任后台 factory 目前由产品组合根注入，尚不能把 Marketplace 清单当作可执行服务授权。先保留 Bundled，不新增特殊安装通道。 |

## 当前已实现的独立授权增量

- `harness-sdk/memory` 支持提议权限下用同一 Contract 发现绑定元数据，不必授予读 slot，也不调用启动摘要或笔记读取；保留旧读路由。只有同资源、同 Provider 的 slot 才能成为该绑定的调用路由。
- Dreaming Host 会话计划可创建、恢复只有提议授权的 Actor。缺少启动摘要权限时不读摘要。Coding 根据公开 Contract 能力发现工具，不要求必须声明读能力才能提议。
- 非 Coding 示例在真实 Linux Kernel 上有两条路径：双作用域授权读取和仅允许提议。提议经真实 Provider / SQLite 创建待审核候选，不自动发布；证据用的是受信任的测试输入，不代表非 Coding 的生产会话证据导出已经完成。
- 未改变 Kernel、既有沙箱限制和原有项目试点的用户数据。

## 下一阶段和验收门槛

1. **一个受信任的常驻 Host 所有者**：复用插件服务、Provider 注册与持久化租约。解决现有受保护 CLI 进程仅认自己持有 MCP Provider 的限制。先验收两个客户端共享安全的服务所有者、未隔离的本地 stdio 不被默许、远端 MCP 不受影响。不存在已验证的所有者时继续拒绝，不放宽隔离。
2. **配置与会话闭环**：让 Desktop/Web/CLI/TUI 走同一个 Host 授权入口。启用、读取个人/工作区、贡献会话、提出更新分别判断；新增会话用最新配置，撤销只减不增，现有 Actor 已送出的模型上下文无法撤回。Provider 禁用立即拒绝新操作、取消后台任务；重新扩大权限走明确授权和新绑定。
3. **插件工作台与自动整理**：Dreaming 用标准插件 UI 贡献设置/管理界面；服务端复用事务、审核和撤销，默认人工。只有显式授权、可信证据和模型目的地校验就绪后才运行计划。独立完成后台、重启、撤销防复活、非 Coding 证据与真实模型验收，再标记产品化完成。

当时原基线和审计首批均复现同一 CLI 并发失败：第二个 `--memory-project` 启动被现有 MCP Host 的隔离所有权检查拒绝。不能将当前批次称为产品闭环。

## 后续批次：跨进程接线与真实 CLI 验收

- `d6be7b343`：并发失败并非 Kernel 不允许多会话绑定，而是原 Host 把「未抢到 MCP socket」和「无法验证其他 owner 的执行模式」混为一谈。现有 MCP owner 加了通用的共享保护租约和受限 owner 证明，不需要新的专用进程。旧 owner、异常退出的 stdio owner 仍不能被推定为安全。
- `56d456ee6`：现有自动整理的证据读取入口要求独立的工作区贡献授权，默认拒绝，可指定 Harness 与排除会话。读取记忆和提出更新均不隐含贡献。
- `6ab967c72`：显式 CLI 试点使用 Manifest 解析出的活动 Memory Contract、已隔离的 Coding 程序和 Host 绑定。非本地支持的 Provider 不会被悄悄替换；一进程一会话的试点退出时撤下授权、Actor 和临时模板。

这不是最终的产品路径。常驻平台服务、桌面/网页共用的会话配置与持久化用户授权、插件设置、Memory 工作台及其真实 Desktop 验收仍未完成。不能把带真实 Kernel 的 CLI 用例（使用测试模型）写成真实模型或 Desktop 验收。生产 UI 的下一步是把现有 Session 创建入口和插件生命周期接到同一个可信 Host 服务，再令插件 UI 消费它，而不是从渲染层直接读数据库或授予资源。

## Desktop 批次：持久化设置、受保护会话与工作台

- 通过已有的本机授权配置通道保存绑定到插件 ID 的偏好，带修订号检查。Desktop/Web 的可信设置在连接同一个本机 Kernel 时使用同一个配置文件，未新增配置数据库。Kernel 不解释记忆字段。
- Dreaming 使用 Bundled Manifest 声明 UI，通过 Plugin Hub 管理其启停。通用 Harness 设置组件从消费/提供 Contract 判定是否展示 Memory 区域。
- Linux Desktop 的 Coding 新会话可使用已启用、已明确授权的个人或单工作区读取绑定；Main 重建受保护环境和权限，不采用渲染层提供的权限、挂载或元数据。复用已经提交的 MCP 保护租约，Provider 随可信插件服务启停。已授予读权限与自动整理、提议是不同能力。
- Memory 工作台可读取、搜索和撤销已发布条目、编辑显式用户规则；Host 只提供操作接口，渲染层不能打开底层 SQLite。工作区范围来自当前已配置的授权。
- 真实 Electron、Kernel 验证了标准插件启用、设置保存、重启读回、写入与撤销。单独使用现有真实模型服务，在隔离 Kernel 通过 Desktop 的创建会话 IPC 验证了 Coding 能返回只保存在个人记忆中的合成验证短语。验收未复制或打印 OAuth 凭据；没有把默认模型从测试 UI 中重写成全局默认。
- 仍未完成：后台整理、通用 Session Evidence、贡献/提议运行时、UI 审核及手动整理、非 Coding 的 Desktop 隔离适配、其它客户端的统一会话入口、现有会话的跨 Host 重启恢复。相关 UI 控制保持不可用，不把保存偏好当作运行时生效。当前不是产品级全链路通过。

复跑：构建 Kernel 与 Desktop，运行 `node apps/desktop/scripts/smoke-memory-settings.mjs`。HUD 截图指定 `DUYA_MEMORY_SCREENSHOTS`。只有准备好已授权的真实本机模型服务时才设置 `DUYA_MEMORY_REAL_MODEL_HOST_DIR`；不设置则不调用模型。测试仅写临时隔离数据目录。

### Desktop session contribution, reflection and review

- Coding opt-in is separate from memory read. The trusted Linux Desktop Host admits only newly launched, isolated sessions in the explicitly selected workspace. It stores Actor/template/workspace/authorization-revision identity, not transcript text. The generic evidence boundary validates a trusted projection, emits `duya.session-evidence/v1`, redacts credentials, preserves source entry IDs, and feeds the existing extractor through a compatibility adapter. Only settled turns contribute; unapproved actors are never read. An exclusion tombstone prevents launch replay from re-admitting a session. Authorization is rechecked during export, before inference, at staging and again at review.
- To try: enable Dreaming in Plug-ins; in Coding → Memory select Dreaming, choose the workspace, and grant session contribution (and workspace reads if desired). In Dreaming → Reflection choose a registered model profile, enable automatic reflection, set the interval and confirm any remote model destination. The model sees only positive-selected conversation text; attachments, tool output and hidden reasoning are not exported. An idle completed session can be reflected after the configured interval; a saved periodic schedule continues after closing the window while Desktop is running. Quit stops the app, not just its window.
- In Memory workbench choose the workspace to inspect task history and draft changes, open authorized source excerpts, approve or reject the candidate, or permanently exclude individual sessions. The current version and revocation epoch must still match at publication. Default is manual publication; the existing automatic engine does not provide an automatic publication policy. New permissions do not retroactively admit sessions, and saving a new Harness authorization revision invalidates older admissions.
- The session-evidence boundary can accept another trusted Harness projection, but the bundled production registration currently supplies only Coding. Web, CLI and TUI have not yet adopted Desktop’s trusted admission and scheduler. Proposals from the foreground Harness are not enabled in Desktop. No executable Marketplace distribution changes were made.

Smoke commands (use an isolated profile; the two cases use synthetic prompts):
```sh
npm run build:packages
npm run -w @duya/desktop typecheck:source
npm run architecture:check
npm run sdk:check-boundaries
npm run build:electron
npm run -w @duya/desktop build:renderer -- --minify false
DUYA_SMOKE_HEADLESS=1 node apps/desktop/scripts/smoke-memory-settings.mjs
DUYA_MEMORY_REAL_MODEL_HOST_DIR="$HOME/.duya" node apps/desktop/scripts/smoke-memory-reflection.mjs
```

The live smoke is not an acceptance of arbitrary provider configurations. It uses
native Electron and the real local Rust Kernel, an isolated temporary workspace
and the operator's existing authenticated model provider through a controlled
loopback adapter. Credentials are neither copied nor exposed to the renderer.
The Desktop settings and workbench use normal UI controls. The synthetic chat is
sent through the corresponding trusted session entry point and Kernel channel.
