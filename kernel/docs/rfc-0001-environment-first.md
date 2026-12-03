# RFC 0001：Environment-first 执行环境架构

- 状态：Accepted（Phase 0、Phase 1 Kernel 部分已实现，见 §11）
- 范围：`kernel/`（协议、策略编译、本机后端、Host 接线）；产品侧迁移见 §10
- 替代：spec §8.6.2 中 `/process` 的 `cwd` / `allow_network` 语义与 §8.8 的全局 `--sandbox` 模式

## 1. 问题

当前 Kernel 把一个 Actor 的 `MountSpec[]` 同时当作三样东西：

| 角色 | 现状 | 后果 |
| --- | --- | --- |
| 工作目录 | CLI 把 `cwd` 挂到虚拟路径 `/workspace` | 绝对路径失真：venv shebang、pnpm/npm 符号链接、`cargo` target、git worktree 的 `.git` 文件、报错里的路径都指向不存在的位置 |
| 文件 ACL | `/fs` 只能看到挂载点 | 读取工作区外的工具链、依赖、文档必须逐个挂载 |
| 进程视野 | `bwrap` 用白名单拼出“最小 Linux” | 缺 `/etc/hosts`、`nsswitch.conf`、`passwd`，`HOME=/tmp` 为 tmpfs，`~/.cargo`、`~/.nvm`、`~/.local` 全部不可见，Vitest / Cargo / Node 频繁失败 |

另有三处安全缺陷：

1. `--sandbox best-effort` 是默认值，`bwrap` 缺失时**静默**退化为无沙箱。
2. `/process.run` 的 `allow_network` 由 Harness 传入——不可信的 Harness 可以自行打开网络。
3. 沙箱模式是 daemon 全局参数，无法按 Actor/会话选择。

结论：问题不是“沙箱少挂了几个目录”，而是缺少独立的 **Environment** 层。

## 2. 概念模型

| 对象 | 回答的问题 | 生命周期 | 所有者 |
| --- | --- | --- | --- |
| Environment | 在哪台机器 / 哪个运行实例执行？ | 长期（本机、SSH 主机、容器） | 产品保存与命名；Kernel 解析与路由 |
| Workspace | 当前在哪些目录工作？ | 每 Actor | Actor 绑定 |
| Security Policy | OS 层能访问什么？ | 每次调用动态合成 | Kernel 编译，后端实施 |
| Permission | 哪些操作需要用户授权？ | Grant / Trap 事件流 | Kernel 能力引擎 |
| Actor | 谁在执行、如何持久化与恢复？ | 持久 | Kernel |

**整台电脑本身就是一个 Environment，Workspace 只是其中的一组目录。** 沙箱是作用在 Environment 上的可选安全机制，不是 Agent 运行的前提。

```mermaid
flowchart TD
    Client["Client（CLI / Web / Desktop）"] -->|"spawn: environment + workspace + profile"| Kernel
    subgraph Kernel["Duya Kernel"]
        Binding["EnvironmentBinding（持久化）"] --> Compiler["Policy Compiler"]
        Grants["Grant / Trap 事件流"] --> Compiler
        Compiler -->|"EffectivePolicy（每次 invoke）"| Router["/fs · /process 路由"]
    end
    Router --> Local["Local Environment"]
    Router -.-> Remote["Remote Worker（SSH，Phase 3）"]
    Router -.-> Container["Container（Phase 3）"]
    Local --> Bwrap["bwrap 后端"]
    Local --> Host["无沙箱后端（Host profile）"]
```

### 责任边界（AGENTS.md）

- **Agent** 决定何时调用 `/fs`、`/process`、如何处理失败与重试，不感知后端。
- **Kernel** 只做：解析 Environment、合成并强制 EffectivePolicy、路由资源调用、持久化绑定与 Grant。
- **产品** 拥有 Environment 注册表（命名、SSH 凭据、默认目录、worktree 创建），向 Kernel 提交已解析的 `EnvironmentSpec`。

此变更触及核心层，因为 OS 隔离必须由持有能力的一方实施；Agent 或 Plugin 无法自证隔离。

## 3. 协议数据模型（`duya-protocol::environment`）

```rust
pub struct EnvironmentBinding {
    pub environment: EnvironmentSpec,   // 在哪里
    pub workspace: WorkspaceSpec,       // 在哪些目录
    pub profile: SecurityProfile,       // 基础策略
    pub overrides: PolicyOverrides,     // 会话级调整（声明式）
}

#[serde(tag = "kind")]
pub enum EnvironmentSpec {
    Local { id: String },                                    // "local:default"
    Ssh { id: String, host: String, user: Option<String>, port: Option<u16> }, // 保留
    Container { id: String, runtime: String, target: String },                  // 保留
}

pub struct WorkspaceSpec {
    pub roots: Vec<WorkspaceRoot>,      // 宿主机绝对路径，身份映射
    pub cwd: Option<String>,            // 默认 roots[0]
    pub alias: Option<String>,          // 兼容旧 Harness 的 "/workspace"
}

pub enum SecurityProfile { Host, Workspace, ReadOnly, Strict }
```

`SecurityPolicy` 是**声明式意图**，不泄漏任何后端的挂载模型：

```rust
pub struct SecurityPolicy {
    pub read: ReadScope,               // Host { deny } | Roots { roots, deny }
    pub write_roots: Vec<String>,
    pub network: NetworkAccess,        // Allow | Deny
    pub sandbox: SandboxRequirement,   // Required | Disabled
    pub env: EnvPolicy,                // Inherit | Core | Clean
    pub caches: CacheMode,             // Shared | Isolated
}
```

| Profile | 读取 | 写入 | 网络 | 沙箱 | 环境变量 | 缓存 |
| --- | --- | --- | --- | --- | --- | --- |
| `host` | 宿主机用户权限 | 宿主机用户权限 | 允许 | 无 | Inherit（仅剥离 `DUYA_*`） | — |
| `workspace`（推荐默认） | 全盘读取，遮蔽敏感路径 | 工作区（`.git/hooks` 只读）+ scratch + 工具链缓存子目录 | 允许（可覆盖） | 必需 | Core（白名单 + 剥离密钥/Token/`SSH_AUTH_SOCK`） | Shared |
| `read_only` | 全盘读取，遮蔽敏感路径 | 仅 scratch | 允许（可覆盖） | 必需 | Core（白名单 + 剥离密钥/Token/`SSH_AUTH_SOCK`） | Isolated |
| `strict` | 仅工作区 + 系统运行时 | 工作区 + scratch | 禁止 | 必需 | Clean | Isolated |

`host` 必须在 UI 上明确：关闭 OS 沙箱后审批仍然有效，但已批准的命令具有宿主机用户的全部权限。

## 4. 硬问题一：策略不能焊死在 `open()` 里

```rust
#[async_trait-free, Send futures]
pub trait EnvironmentProvider: Send + Sync {
    fn kind(&self) -> &'static str;
    fn capabilities(&self) -> EnvironmentCapabilities;
    async fn open(&self, spec: &EnvironmentSpec) -> Result<Arc<dyn Environment>>;
}

pub trait Environment: Send + Sync {
    async fn run_process(&self, req: ProcessRequest, policy: &EffectivePolicy,
                         io: ProcessIo) -> Result<ProcessOutcome>;
}
```

- `open(spec)` 只建立环境句柄（本机为常量；SSH 为长连接；容器为实例）。句柄是**运行时缓存**，按 `environment.id` 复用，不持久化。
- `EffectivePolicy` 在**每次** `invoke` 时合成并传入：

  `EffectivePolicy = compile(profile ⊕ overrides, workspace, active_grants, now)`

- 合成结果带 `rev`（JCS 规范化后的 SHA-256 前 16 位），写入 `/process` 结果的 `sandbox` 字段，便于审计与 Journal 回放对比。
- SQLite 持久化的是 `actors.environment_json`（可序列化的 Binding）与 `capability_grants`（已有），从不持久化 Handle。Checkpoint 恢复后重新 `open(spec)`，再按当时的 Grant 合成策略。

### 动态扩权（Runtime Grant）

扩权以 Grant 表达，复用已有的签发、过期、撤销与 Journal 审计：

```json
{
  "resource_pattern": "/process",
  "actions": ["run"],
  "policy": "allow",
  "constraints": { "extra": { "environment": {
    "read_roots": ["/data/papers"],
    "write_roots": ["/home/me/.cache/huggingface"],
    "network": "allow",
    "sandbox": "disabled"
  } } },
  "expires_at_ms": 1767225600000
}
```

- 合成时只采纳**与本次调用匹配**且未过期、未撤销的 `allow` Grant 中的扩权；`ask` Grant 的扩权在 Trap 批准后的那次重入调用中生效（即“单次脱离沙箱执行”）。
- `sandbox: "disabled"` 扩权只在 Kernel 以 `--allow-sandbox-bypass` 启动时被接受，否则合成失败（fail-closed）。
- 后续将 `extra.environment` 提升为 `GrantConstraints` 的类型化字段；当前以 `kernel-environment::PolicyExpansion` 做 schema 校验。

## 5. 硬问题二：“全盘读 + 写限制”的落地细节

### 5.1 工具链缓存与 scratch

每个 Actor 分配会话级 scratch：`$XDG_RUNTIME_DIR/duya/env/<actor>`（回退 `~/.cache/duya/env/<actor>`），包含 `tmp/` 与 `cache/`：

- 始终重定向 `TMPDIR`、`TMP`、`TEMP`，并把 scratch `tmp/` 绑定到沙箱内 `/tmp`。
- `caches = Isolated`：额外重定向 `XDG_CACHE_HOME`、`npm_config_cache`、`PIP_CACHE_DIR`、`UV_CACHE_DIR`、`YARN_CACHE_FOLDER`、`GOCACHE`、`CARGO_TARGET_DIR` 不动（属于工作区）。
- `caches = Shared`：仅把显式工具缓存子目录加入写入根（`~/.cache/pip`、`~/.cache/uv`、`~/.cache/go-build`、`~/.cache/yarn`、`~/.cache/pnpm`、`~/.cache/node`、`~/.cache/ms-playwright`、`~/.cache/huggingface`、`~/.cache/pre-commit`、`~/.npm`、`~/.cargo/registry`、`~/.cargo/git`、`~/.cargo/.package-cache`、`~/.cargo/.package-cache-mutate`、`~/.cargo/.global-cache`、`~/.rustup/tmp`、`~/.bun/install/cache`、`~/.local/share/pnpm`、`~/go/pkg/mod`、`~/.gradle/caches`、`~/.m2/repository`），不放开整个 `~/.cache`，防止暴露桌面应用缓存与回退 scratch `~/.cache/duya`。
- scratch 在 Actor 终止时由 Host 清理；不进入 Journal。

### 5.2 遮蔽的边界情况

默认 deny 集合（可由 `overrides.deny_read` 追加）：`~/.ssh`、`~/.gnupg`、`~/.aws`、`~/.azure`、`~/.config/gcloud`、`~/.kube`、`~/.docker`、`~/.netrc`、`~/.git-credentials`、`~/.config/gh`、`~/.password-store`、`~/.local/share/keyrings`、`~/.mozilla`、`~/.config/google-chrome`、`~/.config/chromium`、`~/.duya`、`~/.cache/duya`（Kernel 数据库、产品配置与回退 scratch），以及：

- `/run/user/<uid>`、`/run/docker.sock`、`/var/run/docker.sock`、`/run/podman`。**文件系统 Unix socket 在只读绑定下仍可 `connect()`**（Linux 仅对 REG/DIR/LNK 检查只读挂载），且 `--unshare-net` 只隔离抽象 socket；不遮蔽这些路径等于把 ssh-agent、gpg-agent、D-Bus session 和 docker（≈root）交给沙箱。

编译规则（`bwrap` 后端）：

| 情况 | 处理 |
| --- | --- |
| 目标不存在 | 跳过（只读根下沙箱内无法创建）；`/fs` 侧仍按模式拒绝 |
| 目标是符号链接 | 遮蔽 `canonicalize` 后的真实路径；链接自身在只读视图中指向被遮蔽的目标 |
| 目录 | `--tmpfs <path>`，随后 `--remount-ro <path>` |
| 文件 | `--ro-bind /dev/null <path>` |
| 位于可写根之内（如 `repo/.env`） | 遮蔽排在所有绑定之后，按深度排序，保证覆盖生效；若挂载了过渡期 `alias`（`/workspace`），同步在别名路径上遮蔽；`<root>/.git/hooks` 在 `workspace` 模式下回设为 `--ro-bind` |
| glob（如 `**/.env`） | `bwrap` 无 glob：编译时在工作区内有界扫描（深度 ≤ 6，跳过 `node_modules`/`target`/`.git`）遮蔽已存在文件；运行期新建文件不遮蔽（文档化限制），`/fs` 侧在访问时按 glob 判定 |

挂载顺序：`--ro-bind / /` → 写入根 `--bind`（浅到深）→ 遮蔽（浅到深）→ `--dev /dev`、`--proc /proc`、scratch `/tmp`。另加 `--new-session`（防 `TIOCSTI` 注入）、`--die-with-parent`、`--unshare-pid/ipc/uts`，网络禁止时 `--unshare-net`（`bwrap` 会自行拉起 `lo`）。

### 5.3 跨平台

`SecurityPolicy` 是唯一的协议层表达。每个平台实现 `SandboxBackend`：

```rust
pub trait SandboxBackend: Send + Sync {
    fn name(&self) -> &'static str;
    fn probe(&self) -> BackendSupport;   // 能力：deny_read、write_restrict、net_isolate、glob
    fn wrap(&self, cmd: PreparedCommand, policy: &EffectivePolicy) -> Result<WrappedCommand>;
}
```

- Linux：`bwrap`（现）→ Landlock（Phase 2，用于 `/fs` helper 与无 userns 的环境）。
- macOS：Seatbelt profile，原生支持 `(deny file-read* (subpath ...))`，glob 用 `regex`。
- Windows：AppContainer / Restricted Token + ACL（Phase 3+）。
- 若后端 `probe()` 不能满足策略要求（如 `strict` 需要网络隔离），`wrap` 返回 `SANDBOX_UNAVAILABLE`，不降级。

## 6. 硬问题三：远程环境不是“SFTP + ssh exec”

SFTP 不经过远端沙箱，会让 `/fs` 与 `/process` 的视野和权限再次分裂。Phase 3 的做法：

1. 本地 `kerneld` 通过 SSH 拉起远端 `duya-env-worker`（与 `kernel-env-local` 同一份代码编译的精简二进制）。
2. 通过 SSH stdio 承载 NDJSON RPC（与 Provider ABI 同构：`env.fs.*`、`env.process.run` + Delta 流 + Cancel）。
3. 远端 worker 在目标机上执行 `/fs`、`/process` 与本机 `bwrap`；策略由本地 Kernel 合成后随每次调用下发。

对当前设计的约束（已在 Phase 1 落实）：

- `Environment` trait 方法全部返回 `Send` future，入参/出参均可序列化，不传递 `File`、`Dir`、FD 或共享内存。
- 流式输出通过 `DeltaSender` 通道，取消通过 `CancellationToken`，二者都可映射为 RPC 帧。
- `kernel-core` 不引入任何 Environment I/O 假设。

## 7. 硬问题四：`/fs` 与 `/process` 的统一实施

两者消费**同一个** `EffectivePolicy`，实施手段不同：

- `/process`（不可信子进程）：必须 OS 沙箱。
- `/fs`（Kernel 自身的驱动）：不为每次读取 fork 沙箱。
  - 编译出身份映射挂载表：读取范围为 `Host` 时生成 `/` 只读挂载，写入根生成同路径读写挂载；继续使用 `cap-std` 根目录锚定与 `O_NOFOLLOW`。
  - deny 判定：若目标存在则规范化完整路径，若目标尚未创建（如新建 `**/.env`）则沿父链找到最近存在的祖先目录做 `canonicalize` 后拼接尾部再匹配 `deny`；同时在 `workspace` 模式下禁止向 `<root>/.git/hooks` 写入。Phase 2 通过 `/proc/self/fd/<fd>` + `openat2(RESOLVE_BENEATH | RESOLVE_NO_MAGICLINKS)` 消除 TOCTOU；高风险部署把 `/fs` 放进 Landlock 约束的 helper 进程。

## 8. 失败语义：默认 fail-closed

- 绑定了 Environment 的 Actor：`sandbox = Required` 时后端不可用 → `SANDBOX_UNAVAILABLE`（错误信息提示安装 `bwrap` 或切换 `host` profile）。
- 未绑定的旧 Actor：保留旧行为（虚拟挂载 + `--sandbox`），`best-effort` 降级时在结果中返回 `sandboxed: false` 并记录 warn；Phase 2 移除。
- `/process.run` 结果新增 `sandbox: { backend, profile, rev }`。

## 9. 委派与派生（spawn / fork）

- 子 Actor 继承父 Binding；`syscall.spawn` 的 `ChildMountSpec` 只能收窄工作区根。
- Profile 严格度格：`host < workspace < read_only < strict`，子 Actor 只能取更严格者；网络只能 `allow → deny`。
- `client.fork` 可替换 Binding（控制面可信）。

## 10. 产品侧迁移

| 步骤 | 内容 |
| --- | --- |
| 10.1 | CLI/Desktop spawn 传 `environment`：`{ environment: { kind: "local", id: "local:default" }, workspace: { roots: [{ path: cwd }], alias: "/workspace" }, profile: "workspace" }` |
| 10.2 | Harness 从 `bootstrap.workspace` 读取 `cwd` 与 roots，移除硬编码 `"/workspace"`；之后去掉 `alias` |
| 10.3 | 产品新增 `~/.duya/environments.json`（命名、SSH、默认目录、worktree），Kernel 只接收解析后的 spec |
| 10.4 | Desktop “New environment” 对话框：Local / SSH / Container，Workspace folders，Security profile，Environment variables |

## 11. 分阶段计划与验收

| 阶段 | 内容 | 验收 |
| --- | --- | --- |
| Phase 0 | `bwrap` 补齐 `/etc/hosts`、`nsswitch.conf`、`passwd`、`group`、`localtime`、`host.conf`、`gai.conf`；`--new-session`；`trap_resolved` 作为 `control` 消息恢复挂起调用（工作区已实现） | 旧路径下 `getent hosts localhost`、`id -un` 在沙箱内成功 |
| Phase 1 | 协议类型、`kernel-environment`（策略合成 + trait）、`kernel-env-local`（bwrap / host 后端、scratch、遮蔽）、Host 接线、`actors.environment_json`（schema v3）、bootstrap 暴露 workspace | 单测覆盖合成/扩权/遮蔽；沙箱内可读 `~/.cargo`、不可读 `~/.ssh`、不可写工作区外；缺 `bwrap` 时 fail-closed |
| Phase 1b | 产品侧 10.1–10.2 | `npx vitest run` 与 `cargo test` 可在 `workspace` profile 下由 Coding Agent 执行 |
| Phase 2 | `openat2` / Landlock、macOS Seatbelt、`extra.environment` 类型化、移除旧 best-effort | 跨平台一致性测试 |
| Phase 3 | `duya-env-worker` + SSH、容器后端、Desktop 环境管理 | 远程 `/fs` 与 `/process` 视野一致 |

## 12. Crate 结构

```text
kernel/crates/
  duya-protocol/        # + environment.rs（Binding、SecurityPolicy 声明式类型）
  kernel-core/          # 不变（纯状态机）
  kernel-environment/   # 策略合成、EffectivePolicy、Environment/Provider/SandboxBackend trait（无平台代码）
  kernel-env-local/     # 本机 Environment：bwrap 与 host 后端、scratch、遮蔽编译
  kernel-drivers/       # /process 按 DispatchContext.policy 路由到 Environment
  kernel-host/          # 每次 invoke 合成 EffectivePolicy；管理 Environment 句柄缓存
```

依赖 DAG：`duya-protocol ← kernel-core ← kernel-environment ← kernel-env-local ← kernel-drivers ← kernel-host ← kerneld`。
