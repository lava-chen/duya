# Duya Live 工作台与验收

在 Desktop 的应用菜单选择 **Duya Live**。默认打开本地示例。点击「打开示例」和「共享示例时钟」，发送「时钟在哪里」「暂停时钟」「继续时钟」。这些命令只由内置示例窗口处理，不调用模型，不产生系统输入。点击「悬浮」可切换到置顶浮条，拖动状态区移动窗口。全局快捷键由用户勾选后注册，在窗口存续期间可用。

## 共享与停止

| 方式 | 发送内容 | 前提 |
| --- | --- | --- |
| 本地体验 | 仅内置窗口，大致每 1.1 秒采样一次 | 无模型 |
| 文字对话 | 每次提交的文字及有限文字历史 | 一个已就绪的 Duya OpenAI Codex 账户 |
| 窗口问答 | 文字及最近一帧 JPEG，历史保留文字 | 同上，Luna 需支持图像 |
| 实时语音 | 连续 JPEG、提交的文字和可选单声道 16 kHz PCM | 启动前在本地设置 DUYA_REALTIME_GEMINI_API_KEY，账户有 gemini-4-live 权限 |
| 实时语音与规划 | 同上，另将文字提问和最新帧交给 Luna | 两条路由均可用 |

网络模式可能计费。用户确认接收方后才能选择共享窗口。只接受 Electron 返回的窗口来源，无法确认来源时拒绝。语音输入默认关闭。静音禁用音轨并阻止音频发送，已经发出的数据无法撤回。「打断」清空本地播放并中止待处理规划，服务端仍可能继续推理。按当前窗口的 Esc、点击停止、关闭 Live、结束共享或断线均终止本次会话。重新开始需要重新授权，旧内容不会自动重发。标注仅在预览上绘制，不改变来源窗口。会话上限一小时，未做一小时真机验收。

## 实现边界

- Desktop 主进程通过独立内存分区、沙盒 preload、主框架与会话 ID 校验管理媒体授权和模型凭据。只读工作台直接使用 Host 进程中的 ModelRuntime，不会启动桌面控制 Provider，也不经过 Kernel 的模型授权通道。
- Live Agent 通过公开的 `@duya/agent-live/guidance` 提供只读提示词、计划替换、点标注与打断策略。语音和图片走同一条有界写入队列，读取独立。窗口问答只在提问时推理。Hybrid 并行返回两条建议，未把建议转换为桌面控制。
- Kernel Harness 的独立测试经过真实守护进程、Host 和受限路由。Realtime 与 Hybrid 同时提交合成音频、图像和文字。设备输入另在隔离 Xvfb 下验证受信事件、焦点、相邻字段、撤销和回执。没有把模型输出接到日常桌面。
- Linux Wayland 的原生单窗口来源识别、独立物理抢占和实际输入仍需单独验收。Windows、macOS、云模型质量和真实网络延迟均未在本次测试中验证。

## 产品对照

依据 [OpenAI 使用说明](https://help.openai.com/en/articles/20001745-using-skydive-on-your-mac)、[发布视频分镜](https://cutsheet.studio/launch-videos/openai-skydive-chatgpt-launch-video-2026) 和 [TechRadar 实测图集](https://www.techradar.com/ai-platforms-assistants/chatgpt/i-gave-chatgpt-skydive-control-of-my-mac-and-used-photoshop-without-touching-my-keyboard-it-was-as-wild-as-it-sounds)。图集原图连接失败，本次按官方操作说明和分镜文字核对交互。

| 参考行为 | Duya Live |
| --- | --- |
| 屏幕顶部显示状态，允许拖动 | 会话中切换到顶部置顶浮条，显示状态球、共享状态和字幕 |
| 可展开输入、切换麦克风 | 展开后聚焦输入框，已授权的麦克风可独立静音 |
| 可清除屏幕上的标注 | 预览区可手动清除，过期、打断、撤销时清除 |
| 快捷键唤起、停止与收起分开 | 可选 Ctrl/⌘+Shift+L 切换，Esc 一次结束共享，关闭窗口也结束共享 |
| 鼠标或键盘接管 | 日常桌面未开放控制，无法据此验证物理抢占 |

## 复现

从仓库根目录执行。离线测试不需要提供账号或密钥。

```sh
npm run electron:build
npm run typecheck
npm run architecture:check
node --test scripts/realtime-desktop/bridge.test.cjs agents/live/benchmarks/phase25-report.test.mjs
npx vitest run agents/live/src packages/ai/src/testing/providers/realtime-{gemini,openai}.test.ts packages/client/src/host/{model-inference-realtime,desktop-provider}.test.ts
npm run kernel:build
node kernel/scripts/run-live-runtime-e2e.mjs
node kernel/scripts/run-provider-receipt-e2e.mjs
xvfb-run -a node scripts/realtime-desktop/workbench-smoke.cjs
xvfb-run -a node scripts/realtime-desktop/adapter-smoke.cjs
xvfb-run -a node scripts/realtime-desktop/smoke.cjs
xvfb-run -a node scripts/realtime-desktop/observe-smoke.cjs
cargo test --manifest-path agents/live/native/desktop-provider/Cargo.toml
cargo test --manifest-path agents/live/native/desktop-provider/Cargo.toml --test kernel_panel -- --ignored
agents/live/native/desktop-provider/tests/run-kernel-input.sh
node agents/live/benchmarks/matrix.mjs fixture
node --test agents/live/benchmarks/matrix-transport.test.mjs
node agents/live/benchmarks/continuous-stress.mjs
```

`adapter-smoke.cjs` 启动已构建的 Desktop 和临时配置目录，通过真实菜单进入 Hybrid。模拟窗口选择器、麦克风设备、Gemini WebSocket 和 Luna HTTP 流，使用真实 ModelRuntime 与供应商适配器。验证窗口帧、音频、文字、工具回复、打断、静音及断线停止。它不测外部认证、收费、云端工具调用质量或设备音质。

## 四组实验

A 为 Generation，B 为 Generation 与 Motor，C 为 Realtime，D 并发请求 Realtime 和 Generation，一致后调用 Motor。输入为同一组 6 张合成表单图，依次换位和移除搜索框。A/C 只选择左右位置，使用已知区域中心。B/D 以首个预测按下位置计分。独立几何检查只能验证这些合成目标。记录每次失败、首个有限选择、预测和验证耗时及供应商可用的用量信息。小样本 p95 仅供诊断。

- `fixture` 用脚本返回已知答案，验证接线和计分。不能说明模型准确率。
- `dexter` 使用脚本选择和真实本地 Motor，需要 Linux、已固定的源码、Python 3.13 和检查点。
- `cloud` 使用真实 Luna 和 Gemini，Motor 为模拟。会发送合成图并可能计费。
- `all` 同时打开真实模型和本地 Dexter。仅当明确要调用云端时运行。
- `continuous-stress.mjs` 是独立调度压力测试。每组 30 次，检查目标在规划中消失、停止、延迟返回与停止后新帧。计时终点为本地失效，不能用作硬件释放时间。记录 CPU 和进程峰值 RSS。

```sh
d="$HOME/.cache/duya-live/dexter-d0599e34"
node agents/live/benchmarks/matrix.mjs dexter "$d/source" "$d/source/src/server/.venv/bin/python" "$d/model"
```

2026-12-17 本地验证中，四组模拟路线均完成 6 个场景，每组 4 个目标通过、2 个目标缺失时拒绝。压力测试没有迟到的结果进入几何验证。真实 Dexter 运行因可用内存低于已有的 10240 MiB 门槛未启动，复查时显存也低于 8192 MiB 门槛。单独的 Desktop 检查脚本 `apps/desktop/scripts/check-shell.mjs` 的文件清单仍为 10 项，当前 HEAD 已有 20 项，因此该检查失败。

四组实验另通过真实适配器的离线传输测试。测试进程拦截 HTTP 和 WebSocket，使用临时合成凭据。断言 18 次 Generation 请求携带 JPEG，12 个视频输入对应 12 次 Realtime 工具回复，检查用量记录和四组计分。没有真实云端调用。
