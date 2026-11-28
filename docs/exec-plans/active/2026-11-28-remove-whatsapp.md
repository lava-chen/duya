# 移除 WhatsApp 接入

状态：active · 负责人：Codex · 更新：2026-11-28
分支：codex/remove-whatsapp · worktree：本任务 managed worktree · base：65a004e2a1626172aa79828c70c5209772388551 · owner：本会话

## 目标与边界

移除 WhatsApp Web 与 Cloud 适配器和专属依赖；移除 Channel 设置页，保留其他平台后台；移除 Linux 顶部独立菜单行，保留应用菜单和窗口控制；侧栏拖动指示改为等宽竖线；保留历史记录，通过 PR 集成 master。

## 验收

核对无 WhatsApp 运行时接入和依赖；保留其他网关后台；验证 Channel 页及 Linux 顶栏、应用菜单和窗口控制。

## 进度

- [x] 核对两条适配器和依赖链，创建独立检出。
- [x] 移除两条适配器、入口及依赖；记录基线和局部验证。
- [ ] PR、最新 CI、合并及合并后验证。

## 发现与决策

Web 适配器通过 whatsapp-web.js 引入 Puppeteer；Cloud 是独立适配器。已有用户配置和会话数据不应直接删除。

## 验证记录

基线 SHA 65a004e2，Linux，Node v26.13.0：相关 Vitest 2 文件 / 35 项通过（退出 0）。

修改后：gateway Vitest 19 文件 / 165 项通过；typecheck:all、architecture:check、electron:build、bundle:verify 均退出 0。Electron 构建未找到 marketplace checkout，未包含内置 marketplace 插件。使用本检出 Vite + 本地 Playwright/Chrome 模拟桌面接口验证设置页：四个剩余平台显示，WhatsApp 不显示；真实 Electron 验收首次失败：测试持久状态导航未进入设置页；Playwright MCP 不可用。锁文件已无 Puppeteer。分类测试最初因 4 个已删除 Web 适配器路径未登记而失败；补充逐路径退役记录后 30/30 通过，plan:sync 和 architecture:check 均退出 0。

## 接续 / 结果

现有 WhatsApp 凭据和会话数据不删除。新增范围：网关及窗口相关 Vitest 20 文件 / 170 项通过；typecheck:all、architecture:check、electron:build 和 bundle:verify 退出 0；独立依赖目录不设置跳过变量的 npm ci 退出 0。真实 Electron + 本地 Playwright 验证侧栏应用菜单可打开、Channel 设置导航不存在（1 项通过）；两次中间验收因测试选择器不唯一失败，修正后通过。侧栏拖动采用当前检出的 Vite 与真实 Electron：悬停及拖动时线宽均为 2px，拖动后侧栏宽度增加，截图检查通过；临时测试报告 1 passed，但关闭后进程未退出，手工中断（退出 130）。Playwright MCP 不可用；系统窗口控制覆盖层的拖动、最小化、最大化和关闭未验收。构建未找到 marketplace checkout。成果提交 b197c379e 与 1246a3bfd；[draft PR #650](https://github.com/lava-chen/duya/pull/650) 已创建，CI 待最新提交重跑；保留 worktree。下一步：核对最新 PR head 的必需 CI/review 后集成。


2026-11-28：用户要求移除根规则中“未满足验收或仍有未评估风险时保留 draft”的规定；保留最新 head 的必需 CI / review 与集成授权要求。窗口控制实际交互仍未验证，作为交付限制记录，不再作为单独的合并前置条件。
