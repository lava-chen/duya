# Duya Model Inference · Phase 3 交接

当前只提供一条明确的本地实验链路：真实 duya-kerneld → 可信 Host → ModelRuntime → 注册的 Realtime 能力 → 内存 Mock Provider。测试用真实 Kernel 创建 Actor 和授权，由可信测试入口携带 Actor ID 发起；没有 Harness IPC/资源操作暴露入口，没有连接 Live、Coding、Dreaming、Desktop，也没有更改 Rust 调度器。Generation / complete 原路径不变。没有调用外部模型或抓取设备。

## 边界与所有权

- 单次解析：ModelRuntime.capability 调用通用 CapabilityRegistry；一个强类型契约经多个明确路线注册，同一路线重复注册被拒。目录能力不是权限。路由键包含 profile、模型身份、账户、完整规范端点、接口版本、修订。Kernel 资源名采用这些字段的 SHA-256；可信 Host 只接受这个独立资源的精确 allow grant，不接受 complete、通配授权、其他同类规则或未实现的非空约束。授权代次绑定 actor + grant ID；重授产生新 ID，旧会话不会恢复。
- 凭据：Host 复用 FileAccountStore，实验支持绑定 canonical origin + baseURL 的 API key；制造的 mock key 没有进入 Actor、日志或用量。OAuth、生产账号迁移和对接异构供应商不在本轮。路由/账户/版本配置变化需要关闭旧会话并建立新授权，不做运行中切换。
- 生命周期：Host 分配租约并经 Runtime 解析一次，随后在同一个租约内打开会话；provider 在传输层关闭自己的连接，Host 在关闭、撤销、权限过期、控制面断开时封闭本地收发。实验不自动恢复会话或重复发送，重新连接必须走新授权检查。不能证明外部已接收请求被“撤回”。
- 高频帧：实验每方向最多一个在途请求，无等待队列，超出并发或 64 KiB 拒绝，超限接收关闭；双向每次发送/交付只检查本地租约，不逐帧过 Runtime/Kernel。传输实现须在解帧/分配内存前另设边界。本轮只验 Mock Realtime。Action 后续必须同样有明确队列、过期/丢弃策略；Dexter 预测时不要逐次经过 Runtime。
- 撤销：Host 自己发起时先同步 fence 后发 RPC，RPC 未知不会在该 Host 重开。外部 revoke 可收到真实 Kernel 的 GRANT_REVOKED 或 GRANT_POLICY_CHANGED 并提前 fencing；并非内核和数据面的原子事务。真实 grants+actor 快照轮询兜底，实验 25 ms 轮询、150 ms 单调时钟有效期。查询发起时间计入有效期，过时响应、保护计时器延迟或事件循环恢复均不能放行过期数据。超时会关闭该数据面租约，不强行关闭共享 SDK 控制连接，已经发出的 RPC 并无 SDK 内建 deadline，只会在回执到达或连接关闭时回收，因此实验部署应使用专属可信 Host 连接。仅当前 Host 同进程可信使用；尚未有 Kernel 原生长会话撤销协议。测试也没有测量 OS 永久冻结时的远端失联处理。
- 用量：Host 注入同步持久化账本，记录按操作 ID + 递增序号的累计快照，去重相同序号、拒绝不一致重复与回退。维度注明供应商回执、本地观测或估算；撤销/断连为 incomplete，正常成功需要可信 Host 在收到真实终态时显式 settle。强杀不能补写未落盘信息。同一受信 Host/PID 命名空间且记录的 PID 确认不存在时才允许恢复专属 run 的断点；活 owner 拒绝，重复恢复幂等。未知供应商耗用缺省，不计零。本轮用量强杀是独立账本写进程的 SIGKILL，不宣称真实供应商子进程被杀后的精确核销。

## 重跑

```sh
npm run -w @duya/ai build
npm run -w @duya/client build
node kernel/scripts/run-model-inference-phase3-e2e.mjs
node kernel/scripts/run-model-inference-phase3-uds-e2e.mjs
```

ENV `DUYA_TEST_KERNEL` 可替换 Kernel 二进制。测试使用 sandbox enforce，单独创建临时 UDS、Actor、账号与 SQLite ledger，不复用用户进程/文件。测试使用源码中的实际 Kernel grant reply { grant_id }，与现有 SDK 声明的 { grant: ... } 不一致；本轮不改 SDK。

真实 Kernel + Mock Realtime：证明旧 complete 不可当新权限，账户端点改变拒绝，版本修订错误拒绝，同一契约两路线与重复拒绝，provider setup/send/result 在途撤销，下一个 grant generation/旧 handle 隔离，持有者断连，以及禁用通知时 watchdog 仍关闭。Mock 在已撤销操作产生迟到回执时不交付。合成账本子进程去重后 SIGKILL 可恢复原已知三类测量且状态 incomplete，不填补缺失维度。

独立 UDS 验证：Mock Provider 与 Host 通过真实 Unix socket 交换字节，第二个管理连接撤销时验证外部 peer 确实关闭、迟到结果和后续输入被拒；另测 provider peer 关闭后 Host 整体结束租约。以上不代表真实厂商验证。

一次本机测量（1000 次、1536 字节的 Mock 流轮转）：Host 通过 Kernel 授权 + Runtime 解析 + Mock setup 0.72 ms；带保护 p50 0.0091 / p95 0.0182 ms；独立拷贝基线 p50 0.0014 / p95 0.0018 ms（仅参考，非逐项剖析）。外部 revoke 通知可用时观察到 0.85 ms，禁用通知后 26.24 ms。均不是外部服务、编码或音视频真实延迟，也不是严格性能承诺。

**回归结果：** AI 包 160 项通过，AI/Client 类型检查和架构检查通过。Client 全量 32 通过、1 跳过、有 2 项失败：browser-host/plugin-hub 的读取次数预期 1 实际 2；desktop-provider 对 SIGKILL 的期望 FAILED、实际 UNKNOWN。没有改动这两个测试文件，未对工作树的其他并行改动建立干净基线，不将它们归类为已证实的历史失败。两条 Phase 3 E2E 均通过。

## 独立复跑

- Phase 2 单独复核：20 项聚焦测试通过，Dexter 金样用锁定的上游 Python 编码器再生成后逐字节一致；不是实际 Dexter 推理。
- Phase 3：42 个相关测试文件的 247 项测试通过；另有 2 项独立测试通过，覆盖 Buffer 双向隔离、超尺寸拒绝而不关闭健康连接、相同/冲突回执、计数回退和活进程恢复拒绝。真实 Kernel 主集成连续复跑 3 次通过，独立 Unix Provider socket 回归与旧 Kernel 撤销回归通过。Phase 3 开工前后的 Rust、Coding、Dreaming、Live 源码快照一致。
- 3 次独立复跑，每次 1,000 条 1,536 字节合成数据：建连约 1.06–1.48 ms；内存往返 p50 0.006–0.012 ms、p95 0.020–0.033 ms。外部撤销有通知时观察到 0.83–1.14 ms，故意取消通知时 27.12–28.38 ms。基线和保护版本都受计时精度、V8 热身及调度影响，不能把两者的简单差值当作固定的保护开销。
- 真实供应商、真实模型质量、生产 Harness IPC、真实设备：均未验证。

**停在 Phase 3。** 后续仍需生产授予入口与调用者身份绑定、实际厂商适配和真实计量绑定、外部 transport teardown/背压、真实 Kernel 会话撤销协议，以及真实 Live 验收；禁止将实验 route 直接暴露为生产能力。
