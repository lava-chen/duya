# 多服务商目录、第三方 OAuth 登录注入与 Desktop / TUI 模型管理界面升级

状态：active · 负责人：7462d681-a0ae-48d3-b125-2556d8eb0975 · 更新：2026-11-30
分支：`feat/provider-oauth-ui` · worktree：`/home/lavachen/Projects/duya/.claude/worktrees/provider-oauth-ui` · base：`005d1980381fab767dd78aea9c65da2a2c573cc0` · owner：7462d681-a0ae-48d3-b125-2556d8eb0975

## 目标与边界

对齐参考项目 `/home/lavachen/Projects/voxdesk` 与 `/home/lavachen/Projects/pi` 的能力与交互体验，为 Duya Desktop 和 TUI 统一升级多服务商目录、第三方 OAuth 登录注入模型（含 OpenAI Codex / ChatGPT Plus·Pro OAuth 与 OpenRouter PKCE OAuth）以及交互式模型管理界面：

1. **多服务商目录与 Codex 协议适配（`@duya/ai`）**
   - 扩展 `ProviderCatalogEntry`：新增分组 `group`（`oauth` / `vendor` / `thirdparty` / `cloud` / `local`）、地区家族 `family` + `region`（`cn` / `intl`）、搜索别名 `aliases`、`oauthProviderId`（`openai-codex` / `openrouter`）。
   - 新增内置服务商预设：`openai-codex`（ChatGPT Plus/Pro OAuth，注入 Codex 模型列表），并补全 VoxDesk 目录中的主流模型厂商 / 第三方聚合平台 / 云服务商 / 本地推理预设（百度千帆、腾讯混元、零一万物、百川智能、讯飞星火、商汤日日新、Mistral、Groq、Together、Fireworks、DeepInfra、NVIDIA NIM、Cohere、Perplexity、硅基流动 CN/Intl、AiHubMix、302.AI、七牛云、PPIO、无问芯穹、Novita、GitHub Models、Azure OpenAI、Cloudflare Workers AI、华为云、京东云、天翼云、llama.cpp、vLLM、Xinference、Jan）。
   - 在 `packages/ai/src/api/openai-responses.ts` 与 `runtime-adapter.ts` 支持 `openai-codex` 后端语义（`https://chatgpt.com/backend-api/codex`，`store: false`，`chatgpt-account-id` + `OpenAI-Beta: responses=experimental` + `originator` 请求头，不引入额外 IO）。
2. **Host OAuth 登录与刷新服务（`@duya/agent-protocol` + `@duya/host`）**
   - 在 `packages/agent-protocol/src/provider-catalog.ts` 扩展 OAuth 登录契约类型（`HostProviderOAuthStartResult`, `HostProviderOAuthStatus`, `HostProviderOAuthProviderId`）及 provider 详情中的 `authMode` / `oauthAccountId`。
   - 在 `packages/host/src/provider-management/oauth-service.ts` 实现 Host 侧 OAuth 会话管理器：
     - **OpenAI Codex (ChatGPT Plus/Pro)**：PKCE 浏览器登录（`http://localhost:1455/auth/callback` 回环监听 + 手动粘贴重定向 URL/code 兜底）+ 设备码登录（`device_code`），JWT 提取 `chatgpt_account_id`，自动写入 `[providers.openai-codex]` + 注入 Codex 模型列表 + 写入 `secrets.json`（`access` / `refresh` / `expires` / `accountId`）。
     - **OpenRouter**：PKCE 浏览器登录（回环监听 + 手动粘贴兜底），换取 API Key 并自动写入 `[providers.openrouter]` + `secrets.json`。
     - **运行期自动刷新**：`resolveProvider` / Host 刷新工具在 token 过期前自动用 `refresh_token` 刷新并持久化，不向前端或 TUI 暴露明文 token。
   - 在 `packages/host/src/http-server.ts` 与 `http-client.ts` 暴露 `/v1/local/providers/oauth/{start,status,submit,cancel,logout}`。
3. **Desktop IPC 与 ProviderStore 接线（`apps/desktop`）**
   - 在 `apps/desktop/src/main/services/providers/provider-ipc-handlers.ts`、`apps/desktop/src/preload/index.ts`、`packages/ui/src/lib/ipc-client.ts` 暴露 `provider:oauthStart` / `provider:oauthStatus` / `provider:oauthSubmit` / `provider:oauthCancel` / `provider:oauthLogout`。
   - 在 `ProviderStore` / `router.ts` 解析 `openai-codex` 运行时配置（含过期刷新与 `chatgpt-account-id` / `OpenAI-Beta` header 注入）。
4. **Desktop 模型管理交互页面（`packages/ui`）**
   - 保持 Duya 的 UI 基础组件（`Input`, `Button`, `SettingsSegmented`, `SettingsInput`, `SettingsCard`, `globals.css` 主题变量，适配 light/dark，遵循简洁文案原则）。
   - 升级 `ProviderPickerView.tsx` 为 VoxDesk 风格两栏布局：顶部搜索框（支持 `Cmd/Ctrl+F`、中文别名、域名），左侧带计数的分组导航（全部 / 登录授权 / 模型厂商 / 第三方平台 / 云服务商 / 本地），右侧两列预设卡片（顶部自定义配置 + 家族合并展示「国内/国际 N 个版本」+ 已配置 / 支持登录徽标）。
   - 升级 `ProviderQuickConnect.tsx` 与 `ProviderEditView.tsx`：顶部 `ProviderPresetBar`（图标 + 名称 + 域名 + 地区 `SettingsSegmented` 切换 + 获取密钥链接 + 更换按钮），内置 **OAuth 一键登录授权**（支持浏览器授权 + 手动粘贴回调 URL + 设备码展示 + 登录成功自动注入模型）以及剪贴板读取密钥、实时拉取模型列表与连接测试。
5. **TUI `/provider` 与 `/model` 升级（`packages/cli`）**
   - 参考 Pi 的 `OAuthSelectorComponent` 与 `LoginDialogComponent`：
     - `/provider` 支持按分组 / 搜索选择内置预设与 OAuth 服务商，标注 `[OAuth]` / `[API key]` 及 `✓ configured` 状态。
     - 选择 OAuth 服务商（如 OpenAI Codex / OpenRouter）进入交互式登录流：打开/展示授权链接（或设备码），同时允许等待本地回调或手动粘贴回调 URL/授权码，成功后自动注入模型并支持一键设为默认。
     - `/model` 直接列出并可切换 OAuth 注入的 ChatGPT Codex 模型与所有新增服务商模型。

### 不在本次范围内
- 不修改遗留层 `packages/agent/`。
- 不将 OAuth 凭据明文返回给 renderer 或 TUI。
- 不修改 `scripts/architecture/layer-purity.ts` 的 `@duya/ai` IO 白名单。

## 验收

- `npx vitest run` 覆盖新增/修改的 `@duya/ai`、`@duya/host`、`@duya/cli`、`@duya/ui` 测试全绿。
- `npm run typecheck:all` 退出码 0。
- `npm run architecture:check` 退出码 0。
- `npm run build:packages`、`npm run build:cli-dev`、`npm run build:electron` 成功。
- 实际渲染/界面验证（Desktop UI 渲染与交互检查，TUI `/provider` + `/model` 流程检查）。

## 进度

- [x] 创建独立 worktree 并写入执行计划
- [x] 扩展 `@duya/ai` 多服务商目录与 Codex 协议支持
- [x] 实现 `@duya/agent-protocol` 与 `@duya/host` OAuth 登录、模型注入与刷新服务
- [x] 接线 `apps/desktop` IPC、preload 与运行时解析
- [x] 升级 `packages/ui` Desktop 模型管理与 OAuth 交互界面
- [x] 升级 `packages/cli` TUI `/provider` 与 `/model` 多服务商和 OAuth 登录流
- [x] 运行测试、类型检查、架构门禁与构建验证

## 发现与决策

- `@duya/ai` 处于架构 `core` 层，禁止新增 bare `fetch(` / `node:*` IO；所有 OAuth 回调监听与 token 交换统一放在 `@duya/host`（`host` 层），Desktop 与 TUI 共享同一 Host OAuth 服务。
- `openai-codex` 使用 OpenAI Responses 协议（`https://chatgpt.com/backend-api/codex/responses`），与 Duya 现有的 `createOpenAIResponsesClient` 高度一致，支持 `store: false`、`parallel_tool_calls: true` 与 Codex 所需 headers（`chatgpt-account-id`、`OpenAI-Beta: responses=experimental`、`originator`）。
- `openai-codex` 放在 `BUILTIN_CATALOG_ENTRIES` 尾部扩展列表中，避免被 `remote-probe.ts` 的 `openai-` 前缀匹配误命为静态目录，同时 Desktop/TUI 按 `PRESET_GROUP_ORDER` 将 `oauth` 分组排在首位展示。

## 验证记录

| SHA / dirty 范围 | 环境 | 命令或操作 | 退出码 / 结果 | 证据 |
| --- | --- | --- | --- | --- |
| `005d19803` + 本次改动 | Linux / Node v26.13.0 | `npx vitest run packages/ai/test/catalog-data.test.ts packages/ai/test/model-catalog-consistency.test.ts packages/ai/test/runtime-adapter.test.ts packages/host/tests/provider-oauth-service.test.ts packages/host/tests/provider-management*.test.ts packages/ui/src/lib/providers/__tests__/presets.test.ts` | 0 (65/65 passed) | 全绿 |
| `005d19803` + 本次改动 | Linux / Node v26.13.0 | `npx vitest run packages/cli/src/tui/slash/__tests__/provider.test.ts packages/ui/src/components/providers/__tests__/ProviderQuickConnect.test.tsx packages/ui/src/components/providers/__tests__/ProviderAddButton.test.tsx packages/ui/src/components/providers/__tests__/ProviderList.test.tsx packages/ui/src/components/settings/__tests__/ProviderManagement.test.tsx` | 0 (50/50 passed) | 全绿 |
| `005d19803` + 本次改动 | Linux / Node v26.13.0 | `npm run typecheck:all`（含全部 22 包构建 + electron/cli/web/voice/evals 门禁） | 0 | 0 新增类型错误 |
| `005d19803` + 本次改动 | Linux / Node v26.13.0 | `npm run architecture:check` | 0 | 0 新增架构违规 |
| `005d19803` + 本次改动 | Linux / Node v26.13.0 | `npm run build:cli-dev && npm run build:electron` | 0 | worker-entry.js / cli.cjs / dist-electron 构建成功 |
| `3a440c471` + UI 统一打磨 | Linux / Node v26.13.0 | `npx vitest run ModelProviderSelector / ProviderList / ProviderAddButton / ProviderQuickConnect / ProviderManagement` + `@duya/ui build` + `architecture:check` | 0 (32/32 passed) | 聊天模型浮层防遮挡 + 全部设置页 P3–P5 统一布局 + 模型开关卡片全绿 |

## 接续 / 结果

- 已实现并本地验证通过（单元/组件测试 115 项全绿、`typecheck:all`、`architecture:check`、`build:cli-dev`、`build:electron` 全通过）；真机浏览器 OAuth 真实账号授权与 Electron 实机界面目视待用户确认。
- 分支 `feat/provider-oauth-ui` 尚未推送或开 PR，worktree 保留原位。
回收：未回收（待推送、PR review/CI 与用户授权集成）。
下一步：由用户确认后推送分支、创建 PR，并在真实 Desktop / TUI 中完成一次 Codex OAuth 登录实测。
