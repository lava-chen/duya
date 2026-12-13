# RFC 0003 · 原生跨平台 Kernel

状态：Proposal（待实现与验证）

## 1. 背景与目标

Duya 应以同一套 Rust Kernel、协议和 SDK 支持 Linux、macOS、Windows，而非维护独立 Windows Kernel 或要求 WSL。当前的主要障碍是 OS 原语与宿主逻辑耦合，而非 Actor 模型本身。

基线源码（master, `0f94196`）：

- [kernel-host/src/server.rs](../crates/kernel-host/src/server.rs)：Control 与 Harness 两条 UDS 通道，NDJSON 帧与连接处理直接依赖 UnixStream；存在 Unix socket 的残留清理逻辑。
- [kerneld/src/main.rs](../crates/kerneld/src/main.rs)：UDS health、flock 实例锁、Unix 退出信号。
- [kerneld/src/execution_config.rs](../crates/kerneld/src/execution_config.rs)：Unix UID、mode 与 no-follow 打开检查。
- [kernel-env-local/src/lib.rs](../crates/kernel-env-local/src/lib.rs)：LocalEnvironment 直接持有 BwrapBackend，Linux 隔离与代理能力有平台限制。
- [RFC 0002](rfc-0002-harness-isolation.md)：Linux 已实现单文件 Harness 隔离启动，其专用通道与 Actor lease 认证必须保持。

以上是已定位的代码，不是完整编译错误清单。其他 Unix API、依赖、路径与脚本问题由 Windows 编译及运行测试进一步发现。

## 2. 架构决策

新增薄层 `kernel-platform` crate，统一 OS 原语，不引入新的 Agent Runtime、权限模型或插件系统。依赖方向为调用方指向平台层；平台层不得反向依赖 kernel-host、kernel-core 或 Environment 策略。

```text
kerneld ──────────┐
kernel-host ──────┼──> kernel-platform ──> Unix / Windows OS APIs
kernel-env-local ─┘
      │
      └──> kernel-environment (execution contract)

kernel-core / duya-protocol / kernel-storage-sqlite
      (existing mechanism and persistence, unchanged semantically)
```

建议模块：ipc、secure_file、instance_lock、process、shutdown。使用编译期 cfg 选择实现；优先统一函数和具体类型，不为每个原语引入 trait、factory 或动态注册表。Windows 专用依赖置于 target-specific Cargo dependencies。

平台层提供机制（打开连接、文件句柄、进程生命周期），不决定谁能调用、是否授权、应采用哪个执行 profile。认证与协议路由仍在 kernel-host，Actor grants / traps / effects 语义仍在现有 Kernel 层，沙箱能力及执行策略仍属于 kernel-env-local 与 Environment 契约。保持协议帧、Actor ABI、SQLite 格式、恢复与副作用结算语义兼容；不借跨平台工作重构这些机制。

## 3. IPC、身份与守护进程

Unix 保留 UDS；Windows 采用 byte-mode Named Pipe（Tokio server，Node.js / Rust client）。定义统一的本地 endpoint 类型或解析约定，区分 Unix 文件路径与 Windows pipe 名称；避免对 pipe 使用 path.join、文件删除或 socket 文件检查。CLI、Desktop、SDK 与 health 命令共用 endpoint 解析规则。现有 NDJSON、帧长度限制、背压及错误语义不变。

- 保留 Control 与 Harness 两个独立逻辑及物理 endpoint；Harness 只接受 Harness ABI 与有效 lease，禁止控制面方法。DACL 是 OS 访问门槛，不是应用身份认证。同 SID 或 PID 不是充分的授权证明；对端 PID 仅可用于诊断或辅助校验。
- Windows 首实例创建启用 first_pipe_instance，所有实例拒绝远程客户端，并设置显式 security descriptor。管道名按可信用户身份与实例身份隔离，避免固定全局名称；首实例冲突须安全失败，不连接未知服务或清理其资源。
- 客户端最小访问权限必须通过实际 Rust 与 Node.js/libuv 集成验证：FILE_GENERIC_WRITE 包含 FILE_CREATE_PIPE_INSTANCE，不能假设给同一 SID 通用写权限便能防止冒名实例创建。若纯 Node net 无法安全满足访问掩码或服务端身份校验，采用经验证的原生连接桥或其他受认证的本地传输；不可放宽 ACL 作为修复。明确同用户不可信进程与受隔离 Harness 的威胁边界；不要声称防御拥有同等用户权限且可读密钥的任意进程。
- 每次 connect 完成后先创建下一监听实例再交付已连接实例；处理 ERROR_PIPE_CONNECTED、PIPE_BUSY 与启动竞态。客户端只对明确瞬态错误作有上限的退避重试，认证失败不得重试为降级连接。重连不得改变 invoke/commit 的幂等或副作用处理。
- 实例锁优先复用独立 .kernel.lock 文件（Unix flock / Windows LockFileEx），持有至进程退出；endpoint/PID 等状态描述与锁分离。锁的身份必须与真实 data directory 一致，考虑 Windows 大小写、别名、junction 与跨登录会话；不能仅用 Local 命名 mutex 替代全目录互斥。崩溃后允许安全恢复，不凭 PID 或文件存在判断锁是否存活。
- 主要优雅退出通道为经过授权的 Control RPC（若目前没有相应方法，单独定义并审计）。前台使用 Ctrl+C / Unix 信号作为辅助，后台无窗口进程不依赖控制台信号。所有退出入口汇入同一 CancellationToken 与清理流程，确保停止后台任务、完成必要的持久化并释放锁；强制结束仍走已有恢复语义。

## 4. 文件与路径安全

保留 execution.json 的可信来源、所有者、不可被非可信主体写入、64 KiB 上限及常规文件要求。Unix 保持原有 no-follow/UID/mode 校验；Windows 在同一打开句柄上读取 owner SID、DACL 与 file attributes/tag，并从该句柄读取数据。拒绝不可信 owner、可被非可信主体写入的权限、不能验证的安全描述符及不允许的 reparse point。区分 DACL 缺失与空 DACL，考虑继承 ACE、组权限、WRITE_DAC/WRITE_OWNER 等权限，而非将只读属性视为 ACL。

FILE_FLAG_OPEN_REPARSE_POINT 仅约束最终组件，不能单独防止父目录 junction/reparse 替换。可信 data directory 及父路径解析必须有独立的信任与验证边界；必要时采用句柄锚定路径解析或拒绝无法验证的路径。配置、锁与 endpoint 描述文件的创建和更新同样需要安全默认权限与竞态测试。不得以 Windows 上跳过 Unix 检查来修复编译。

审计 /fs 与 workspace 的 Windows 路径语义：盘符、UNC、设备路径、大小写敏感目录、ADS、保留名称、junction、路径穿越及重解析点。不能将 Unix 字符串前缀比较直接移植成 Windows 权限判断。保持目标 Environment 的路径解释边界（本地与远端路径不能混用）。

## 5. Host 进程与沙箱

将本地执行后端从 BwrapBackend 硬绑定逐步改为现有 Environment 契约下的平台实现。平台层负责进程创建、等待、取消及树管理；沙箱配置与是否满足 EffectivePolicy 的判断留在 Environment。

Windows Host 模式：

- 使用 Job Object 管理工具进程及后代，设置 KILL_ON_JOB_CLOSE，禁止无意 breakaway，不继承 job handle。创建时先挂起进程，成功绑定 Job 后再恢复主线程（或采用已验证的原子绑定机制）。绑定或恢复失败须终止并清理已创建进程，不能留下未受管控的进程。
- 验证嵌套 Job（包括 GitHub Actions runner）及进程启动、stdio/句柄继承、超时、取消和 daemon 崩溃语义；不假定 std::process::Command 能直接提供完整挂起/恢复能力。
- 区分结构化 argv 执行与用户明确选择的 shell 执行；验证 PATH/PATHEXT、PowerShell/cmd、.cmd/.bat 及 npm/pnpm 等入口。不可将任意不可信参数直接拼入 shell 命令字符串。
- 协议始终严格 UTF-8；工具输出与 IPC 分离处理。优先使用明确的输出编码或 UTF-8 工具模式，对非 UTF-8 输出保留原始字节或标记解码策略；覆盖中文路径及 CP936 等实际场景。

Job Object 不等于文件系统、网络或凭据安全沙箱。只允许用户明确选择且能满足 EffectivePolicy 的 Host 执行；需要 OS 隔离、网络限制或其他无法实现的约束时，在副作用发生前返回 SandboxUnavailable 或现有适当的结构化错误。不得自动从隔离 profile 降级为 Host。隔离型 Harness 无可用后端时同样拒绝启动。Kernel-mediated /fs 等能力仍执行自身授权策略，不应因 shell Host 模式放开而跳过。

| 能力 | Linux | macOS | Windows |
| --- | --- | --- | --- |
| 原生 Kernel / SDK | 保持现有 | 发布前实测 | Phase 1 目标 |
| Local Host | 保持现有 | 发布前实测 | Phase 1 目标 |
| 工具进程 OS 沙箱 | bwrap（运行时探测） | 未验证，不承诺支持 | Phase 2 评估 |
| 隔离型 Harness | 现有 Linux 实现 | 未验证则拒绝 | 无后端则拒绝 |
| 强制网络隔离 / Proxy | 现有 Linux 能力，按策略验证 | 未验证则拒绝 | 无后端则拒绝 |

Windows 后续评估 AppContainer、Restricted Token、Low Integrity、容器或其他方案，比较文件、网络、进程、凭据及工具链兼容性；这些机制单独使用均不应被默认视为完整沙箱。macOS 后端同样需要独立选型与安全验证，不假定 sandbox-exec 已接入。

## 6. 实施与发布

### Phase 0 — 技术验证

- 提取最小 IPC 接口，Windows CI 验证 kerneld / Rust / Node.js NDJSON 双向连接，Control/Harness 分离、DACL 与客户端访问掩码、并发及重连。
- 验证 Job Object 挂起绑定、子孙进程取消与失败清理。
- 验证 execution.json 句柄级安全检查、data directory 实例锁及可信 endpoint 发现的最小闭环。
- 扫描 Windows target 编译错误，评估现有 SDK/CLI/Desktop 的依赖与路径差异；根据实测决定 Phase 1 工作量。Spike 不等于安全可发布实现。

### Phase 1 — 原生 Host 支持

- 完成平台接口和 Windows 后端、优雅退出、文件与路径安全、进程生命周期，以及不支持策略的 fail-closed。
- 对齐 SDK 与产品端的 endpoint、能力探测、Host 显式选择、错误提示、安装与升级。
- 执行下列验收矩阵；只发布已通过的平台和模式。

### Phase 2 — 完整隔离

- 独立评估 Windows/macOS 沙箱和 Harness 隔离、网络策略、工具链兼容性；不改变 Kernel ABI 来迁就某个平台。
- 经负面安全测试与文档更新后再宣称支持。

发布策略（提案，需维护者确认）：Linux/macOS 各自通过发布验收即可独立发布，不默认让 Windows 阻塞 RC.1；若维护者仍要求三端齐发，则 Phase 1 是 Windows 发布的硬门槛，不允许通过禁用安全检查来满足发布时间。没有实测前不承诺具体工期，也不承诺 macOS 或 Windows 沙箱已经可用。

## 7. 验收与回归

在 ubuntu / macOS / windows 原生 CI 上执行相应目标，不能以 WSL 测试替代 Windows 测试。支持的架构以 release matrix 实际覆盖为准。

- [ ] Cargo build/test、SDK typecheck/test，原生 release artifact 与安装后版本/health 验证。
- [ ] daemon 启动、双实例竞争、优雅退出、强制退出与重启恢复；锁、endpoint 不冲突、不被错误清理。
- [ ] Rust 与 Node.js 双向连接、并发、断连、帧上限、恶意抢注/未授权连接、远程连接拒绝；Harness 不可调用 Control RPC。
- [ ] 配置安全：正确权限可读；其他主体可写、错误 owner、reparse/junction、路径替换、超限与非法内容均拒绝；测试所需的额外身份/环境不能用普通单用户 CI 的成功替代。
- [ ] /fs 工作区权限与 Windows 路径别名/穿越/ADS 测试；模型调用、Host 工具调用及授权审批闭环。
- [ ] 进程树超时、取消、daemon 异常退出、Job 绑定失败；没有遗留未受管控的子进程；覆盖 PATH/PATHEXT、中文输出、shell 参数边界。
- [ ] 不支持的隔离、网络策略及 Harness 隔离在执行前明确失败；无静默降级；Linux bwrap 回归。
- [ ] Actor checkpoint/ack、重启恢复、重复 invoke 与 unknown effect 结算语义不变。
- [ ] Release 文档与 CLI/UI 能力提示与实测一致；平台限制公开说明。

## 8. 参考

- [Tokio Named Pipe ServerOptions](https://docs.rs/tokio/latest/tokio/net/windows/named_pipe/struct.ServerOptions.html)
- [Microsoft: Named Pipe Security and Access Rights](https://learn.microsoft.com/en-us/windows/win32/ipc/named-pipe-security-and-access-rights)
- [Microsoft: CreateNamedPipeW](https://learn.microsoft.com/en-us/windows/win32/api/namedpipeapi/nf-namedpipeapi-createnamedpipew)
- [Microsoft: Job Objects](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects)
- [Microsoft: Process Creation Flags](https://learn.microsoft.com/en-us/windows/win32/procthread/process-creation-flags)
- [Microsoft: AssignProcessToJobObject](https://learn.microsoft.com/en-us/windows/win32/api/jobapi2/nf-jobapi2-assignprocesstojobobject)

本 RFC 只提出设计与验收要求，不代表已经实现、通过 Windows CI 或完成安全评审。
