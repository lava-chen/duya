# RFC 0002 · Harness 隔离

Linux 已实现单文件 Harness 的显式隔离启动。第三方 Harness 的通用安装与运行支持仍在规划中。

`isolated_command` 可由控制面直接指定或注册为命名模板。它接受宿主机上一个绝对路径的可执行文件及参数。Kernel 通过 bubblewrap 启动该文件，提供系统动态库、私有临时目录、进程视图和专用 Unix socket。程序不继承宿主环境变量，工作区和控制面 socket 不会挂载，外部网络在进程命名空间中隔离。优先使用自包含 ELF，任意 Node 或 Python 项目还需要显式的运行时制备。启动失败按 Harness 崩溃处理。

专用 socket 的第一帧必须是携带 Actor lease 的 `hello`。它不会接受健康查询、注册 Harness 或资源等控制面 RPC。通过握手的连接只使用 Harness ABI。Harness 通过 `/fs`、`/process`、`/net` 请求资源时，仍由 Kernel 应用该 Actor 的 Grant、Trap 和执行策略。

原有 `command` 适用于受信任的本地 Harness。插件安装器后续需要显式选择信任级别、制备只读运行时、管理资源配额，并验证组件更新。选择本地 `host` Execution profile 时，授权给工具进程的宿主机访问权限由产品和操作方负责配置。

## SSH 与容器 Environment

CLI 的 `--environment` 接收目标 JSON。新建会话的 `--cwd` 和每个 `--root` 都使用目标机器上的绝对路径。

```json
{"kind":"ssh","id":"dev-box","host":"dev.example.com","user":"dev","port":22}
```

也支持 `{"kind":"container","id":"build","runtime":"podman","target":"<容器实例 ID>"}`，runtime 可用 `podman` 或 `docker`。先在目标的非交互 PATH 中安装同版 `duya-kerneld`。SSH 使用现有客户端身份和已校验的 known_hosts，明确关闭 agent 转发。容器需要由操作方预先启动并指定实例 ID。

本地 Kernel 负责授权、认证和提交。每次授权调用通过 stdio 启动一个目标 worker，由它计算目标侧用户和工作区策略，并执行 `/fs` 或 `/process`。worker 返回有界的 NDJSON 帧，传递增量、结果和用量。传输中断导致的未确认副作用以 unknown 结算。认证后的产品文件预览也使用目标 worker，并把可读取路径收窄到首个工作区根。

目标 worker 的隔离型 profile 需要目标能运行 bubblewrap。容器内选 `host` 时，命令以容器用户权限执行，运行时隔离来自外层容器。调用超时受 worker 的 60 秒执行上限约束。SSH 和容器均以单调用方式启动 worker，复用和管理远端长连接属于后续优化。

远端 `/net` 和 Shell 子进程的域名代理仍需单独的流量和审计契约。当前隔离型 Harness 面向单文件可执行程序。第三方 Node/Python 依赖制备与插件安装器信任策略仍待接入。
