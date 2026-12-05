# Duya 后台任务设计

> Design history. For the current user workflow and verification commands, see
> [Background tasks and sub-agents](coding-tasks.md).

状态：已实现显式后台 Bash 和 Coding 收件箱的首版子集。下文保留完整设计目标，实际范围以文末实现进度为准。

## 参考实现

| 项目 | 命令如何后台化 | 界面退出与任务所有权 |
| --- | --- | --- |
| Grok Build | 启动可以直接指定后台；也可以把已经运行的前台命令交给后台。运行时更改现有进程记录、用工具调用 ID 索引、通知原等待者，不重跑命令。支持任务 ID、输出快照/等待及结束通知。 | 本地 Pager 的退出测试明确要求回收后台子进程；不能把“后台化”理解为退出所有服务后依旧存活。 |
| Codex | Unified Exec 把有限时间的等待与进程寿命分开。到 yield 窗口仍在运行时返回进程句柄，可继续读取输出和写入 stdin；TUI 有 /ps、/stop。 | 另有本地 daemon 场景下的“退出界面但保持会话运行”；测试验证退 UI 不发中断给主/侧会话。这和单个 shell 句柄不是同一层能力。 |
| Duya 现状 | /process.run 基于单次 Kernel 调用，已有环境路由、授权、输出流和调用取消；工具一般等退出或超时才完成。 | CLI 可以附着共享 Kernel；不能由此推断所有本地 provider 或外部任务也独立于客户端，必须逐个核对拥有者。 |

源码：[Grok 任务指南](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/20-background-tasks.md)、
[前后台切换](https://github.com/xai-org/grok-build/blob/2bdd1d6/crates/codegen/xai-grok-tools/src/computer/local/terminal.rs#L2047-L2099)、
[退出回收测试](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager-pty-harness/tests/pty_e2e/background_task_reaped_on_quit.rs)；
[Codex Unified Exec](https://github.com/openai/codex/blob/b7056f3408/codex-rs/core/src/unified_exec/process_manager.rs#L640-L751)、
[daemon 后台退出测试](https://github.com/openai/codex/blob/main/codex-rs/tui/src/app/tests/background_exit_tests.rs)；
[Duya ProcessDriver](../kernel/crates/kernel-drivers/src/process.rs)。

## 决策：后台化是放开等待，不是把命令搬家

进程从启动就由 Kernel 为其 Environment 下的进程监督器托管，前台只是
Client 或 Harness 当前正在等待。Ctrl+B、打开另一会话、关闭窗口，不应重启
进程、改变工作目录、增加权限或把命令拼接成 shell 后台脚本。

任务面板可汇总命令、子 Actor、定时任务，但底层仍是独立机制：
**命令是 ProcessJob，Agent 是 Actor，定时执行是 Alarm / Scheduler。**
首版只新增 ProcessJob 能力。子 Actor 可以充当并行执行策略，不替代进程监管。

## P0：先把有限命令和 Dev Server 跑通

- Kernel/Environment：从同一个受沙箱约束的启动原语派生 /process.run
  和持久句柄型操作。新命令先有稳定 JobId，按现有 Effect Ledger 的幂等键开始一次。
  /process.run 保持原先等待/取消兼容语义，不偷偷把已授权的短时调用改成无限后台。
- 最小操作：start、inspect/list、read(cursor, limit)、wait(deadline)、cancel。
  启动返回 JobId，可选等待一小段时间后返回当前进度；等待超时只返回状态。
  stop 通过监督器向原进程组发信号，等待确认回收后才标记取消。P0 只接 pipe，
  不交互写 stdin，不做 PTY 和持久跨重启服务。
- SQLite 存 JobId、所属 Actor、Environment、启动时间、有效权限范围、进程身份、
  deadline 与终态；输出走有界日志段，按单调 cursor 拉取。主动通知仅发终态
  或经过过滤的进度，长输出不刷进模型上下文；超出保留预算时显式返回缺口。
- 新建 Job 时做资源授权。读取、写入和取消都检查所有权及调用者身份，
  不把裸操作系统 PID 当控制句柄。挂起等待不延长原授权的时间上限；
  grant 被撤销时不接受新控制，并按策略停掉受影响的后台进程。
- Coding：默认短命令等待，长命令达到 yield 预算后返回 JobId；
  对明确要结果的流程可以 park 等同一 Job。完成事件送回所属 Actor 的内部队列，
  按 jobId 和状态去重，不充当来自用户的新指令。
- Client：Coding TUI 的 Ctrl+B / Desktop 的「移到后台」需绑定到具体 JobId；
  Jobs 面板展示运行中、成功、失败、超时、取消和无法确认，而不是只显示 PID。
  查看或脱离等待无需创建第二个 Actor，不复制会话。

## 退出与恢复矩阵

| 场景 | P0 承诺 |
| --- | --- |
| 关闭 TUI / Desktop，Kernel 与执行环境仍活着 | 继续运行；重连拉取原 Job 和输出。 |
| 取消本次前台等待 / 按 Ctrl+B | 不杀进程；保留原 JobId、日志与沙箱。 |
| 用户点击停止 Job | 回收整个进程组，持久化真实终态。 |
| 主动关闭 Kernel | 停止受管进程，尽可能记录取消或退出。 |
| Kernel 崩溃、远程 Worker 失联、主机重启 | 保留已提交记录和日志；无法证明原进程状态时明确标为 UNKNOWN，不按 PID 猜测，也不自动重跑副作用。 |

有一点要单独验：关前端不能把 Kernel 或必要的本地 provider 一并收掉。
本轮 MCP supervisor 仍由本地 Host 拥有，前端退出后恢复一个完整 Agent
任务不在 P0 承诺范围。P0 先证明单个命令和日志与前端生命周期解耦。

## 后续，不抢第一版

1. P1：PTY、stdin、resize、单写多读、会话重连；完善取消、权限撤销和进程组测试。
2. P2：真需要跨 Kernel 重启时再引入独立持久监督器与重新附着，验证执行身份、
   启动时刻、机器 boot ID 和隔离环境仍匹配后才重新接管。不能验证就保持 UNKNOWN。
3. P3：把 Actor 的后台执行、告警和监控投影到同一个任务中心；按需加通知偏好，
   不用一种 Job 数据类型强行替代已有 Actor 和 Alarm。

## 首版验收

在临时工作区跑一个持续输出计数的命令。等到第一行后按 Ctrl+B，期间再执行
另一个任务；关闭 TUI，再用 Desktop 附着原 Kernel。必须能看到**同一个 JobId、
同一次启动证据、连续的输出 cursor**。点击停止并确认子进程已回收。
另做一次 Kernel 崩溃验证，确保状态清晰、不会偷偷重跑命令。

## 实现进度：显式后台 Bash + Coding 收件箱

已实现首版子集。Coding 的 `bash` 接受 `background: true`：经同一
`/process.run` Grant 和审批，用本机必需沙箱启动有超时的任务，立即返回
`job_id`。旧版 Kernel 不认识这个参数，验证时请同时更新 Kernel 和
Coding。前台 Bash 不变；远程、无沙箱环境不支持后台模式。

Kernel 在同一事务中提交启动记录和幂等启动回执；结束时把状态与有界输出
投递给所属 Actor。Kernel 重启时把未确认的任务记为 `unknown`，不会重跑。
Coding 将真实启动或结束记录投影到 Web/Desktop 右侧「后台任务」面板。
子 Agent 的任务状态与结果可通过 Coding 时间线和子任务卡查看。Bash 完成只更新视图，不启动模型轮次，
不会把输出当成用户消息。子 Agent 的既有显式等待仍能按原工具调用续跑。

首版面板是会话视图，不是全局进程管理器；当时尚不包含逐任务停止、持久输出游标、
PTY、运行中前后台转换或进程跨 Kernel 重启附着。关闭 UI 只有在 Kernel
仍存活时才保留运行中的后台进程。

使用真实 Kernel、临时工作目录和本地假模型执行
`node agents/coding/scripts/background-e2e.mjs`。该验证需要支持
Bubblewrap 的本机 Kernel 和已构建的 Coding / Client 包。

## 第二版：单任务停止、实时日志与前台解除等待

本机沙箱支持时，Coding 的普通 Bash 也由同一个进程监督器启动，前台依旧
等待真实退出结果。TUI 和 Web/Desktop 的 Ctrl+B 以及任务面板里的
「转入后台」只解除该工具调用的前台等待，不改变 PID、沙箱、权限或超时，
也不会重跑命令。已解除的旧工具调用不会重新挂起；可以继续通过任务面板
跟踪同一个任务的输出。TUI 用 `/jobs` 快速查看最近任务。

Web/Desktop 的后台任务面板能够增量读取 stdout/stderr，以及请求停止
单个任务。状态以 Kernel 报告为准，点击停止不会取消会话或其它任务。
实时输出只保留有界片段，重新连接同一活着的 Kernel 可按游标读取；
Kernel 重启不恢复实时输出或进程，保留有界的终态记录，不确定的标记
`unknown`。接入仍不包含 PTY 或写 stdin。远程、不带必需本机沙箱的
普通前台 Bash 保持兼容，不提供 Ctrl+B 后台切换。

真实 Kernel 验收用例：`node agents/coding/scripts/process-controls-e2e.mjs`。
