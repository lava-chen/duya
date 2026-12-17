# Phase 4 · Generation 与可信入口

状态：Generation 的可组合 Host 实现通过本地真实 Kernel+HTTP SSE 联合验收；**没有启用 Harness→Host 的生产入口**，也没有把 Phase 3 实验通道升级为生产。

- `packages/client/src/host/model-inference-caller.ts` 是可信同进程控制面。Host 集成者须从已认证服务端上下文确定 actor，并显式绑定已审核路线及 Kernel 授权代次。给应用的 handle 只以对象身份存在，不能把客户端提交的 actorId 用于 bind，也不能通过 JSON 重构 handle。解绑信号与 Kernel 撤销分别关闭租约。创建这个模块不代表 Desktop 或 Harness 已接入。
- `model-inference-generation.ts` 在同一 ModelRuntime 复用 complete 与现有适配器，兼容聚合和流式两种用法；旧 Kernel complete 资源、缓存/上下文逻辑、Coding 和 Dreaming 不变。新能力需要独立精确授权、固定账户、模型、配置修订和完整端点。阻止跨端点和 HTTP 重定向。流式队列上限为 256 个 delta 或 256 KiB，溢出报错并取消，无重放；本轮在新入口明确拒绝未解析的 blob_ref、裸 providerOptions 或未接入的原生状态引用。会话断开时丢弃迟到结果。旧 normalize 可能把未知 token 计成零；新 Host 不据此写“供应商已验证”用量。
- Kernel 的 Harness `hello`（`kernel-host/src/server.rs`）确实绑定自身 actor 和 epoch，invoke 不采用请求里的 actor ID。但 SDK 客户端现有 `resources.register_provider` 使用 `reverse_invoke=None`；真实受授权 Harness 对 CurrentConnection 资源的调用验证返回 `DRIVER_ERROR: CurrentConnection provider has no active reverse dispatcher`。另一条 UDS 路径的外层 actor_id 由 Kernel 写入，但 Host 无已验证的 Kernel peer 身份；仅靠同 UID 私有路径或 payload 字段不能证明它来自 Kernel。没有可复用的、已验证启动的反向生产调用通道。默认关闭，不能给实验通道包装一个公开 Actor ID RPC 解决。
- 下一步只有两条可信路线：明确接入已有能在同进程验证 actor 归属的生产 Host；或单独批准修改 Kernel Provider 接口，为 Host 提供验证来源的反向调用机制。前者不能用现有通用 Client actorId 参数替代服务端身份证明，后者不能绕过既定不改 Rust 约束。

## 复验

```sh
npm run -w @duya/ai build
npm run -w @duya/client build
node kernel/scripts/run-model-inference-phase4-generation-e2e.mjs
```

实际启动 Fedora duya-kerneld（sandbox enforce）和本地模拟 HTTP SSE。验证原 complete grant 不授予 Generation、跨 Actor/伪造序列化 handle/错误契约失败、配置修改不重定向、aggregate 与 stream 各产生一次请求、重定向 fail closed、过载终止、解绑或另一个管理连接撤销后实际上游 socket 关闭、不重试和未知收入不补记。真实协议传输不等于真实 OpenAI 服务，未调用付费模型。
