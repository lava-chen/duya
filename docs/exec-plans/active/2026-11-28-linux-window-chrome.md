# Linux 窗口顶部

状态：active · 负责人：Codex · 更新：2026-11-28
分支：codex/linux-window-chrome · worktree：/home/lavachen/.codex/worktrees/linux-window-chrome/duya · base：b284514146c87b40d285116557371ff12ef7b265 · owner：本会话

## 目标与边界

Linux 窗口采用紧凑的单行菜单与窗口控制，参照用户截图；保留应用内部布局与其他平台行为。涉及 Desktop 窗口及 UI 标题栏。

## 验收

实际 Linux Electron 窗口验证菜单、拖动、最小化、最大化、关闭、主题和窗口边框；执行相关测试、Electron 构建、类型及架构门禁。记录环境、退出码与基线。

## 进度

- [x] 定位当前 Linux 双层标题栏来源并创建独立检出。
- [x] 实现窗口顶部；视觉与交互验收未完成。
- [x] 提交并创建草稿 PR。

## 发现与决策

当前 Linux 使用原生标题栏和独立 Electron 菜单栏；Windows 使用标题栏 overlay。独立检出已安装依赖；Puppeteer 浏览器下载失败后跳过下载重试成功。

## 验证记录

| SHA / dirty 范围 | 环境 | 命令或操作 | 退出码 / 结果 | 证据 |
| --- | --- | --- | --- | --- |
| b284514 / 干净基线 | Linux | 源码检查 | 完成 | window-manager.ts |
| b284514 / 计划文件 | Linux Node 26.13 | 窗口相关 Vitest 基线 | 1 | 内部包尚未构建，找不到 plugin-core |
| b284514 / 标题栏源码 dirty | Linux Node 26.13 | 窗口相关 Vitest | 0，5/5 | 构建内部包后通过 |
| b284514 / 标题栏源码 dirty | Linux Node 26.13 | npm run architecture:check | 0 | 无新增违规 |
| b284514 / 标题栏源码 dirty | Linux Node 26.13 | npm run electron:build | 0 | ripgrep 下载失败、内置 marketplace 缺失；构建完成 |
| b284514 / 标题栏源码 dirty | Linux Node 26.13 | npm run typecheck:all | 0 | 既有 Electron 类型基线内 |

## 接续 / 结果

草稿 PR：https://github.com/lava-chen/duya/pull/647。已实现 Linux overlay 与菜单栏初版，未完成实际视觉和拖动、菜单、窗口按钮验收；Playwright MCP 不可用，agent-desktop 未识别测试窗口。第一次测试启动因错误的 namespace 参数尝试访问既有数据库，被 owner lock 拒绝；第二次隔离启动使用 /tmp/duya-linux-window-test，并在 ~/.duya/test-namespaces/linux-window-chrome 产生测试插件缓存，进程均已退出。未合并，保留检出与忽略产物。
下一步：在可用的 Playwright MCP 和 Linux 桌面中验收真实窗口，检查 light/dark、窗口控制、拖动、菜单及不同窗口管理器的圆角阴影，再按结果修复。


## 2026-11-28 规则调整与接续

用户要求移除 UI 必须使用 Playwright MCP 的规定；根规则和测试指南改为使用可用工具进行实际界面验证。基于 661ba7d0，dirty 为 AGENTS.md、测试指南及本计划；Linux Node 26.13：`npm run architecture:check` 和 `npm run typecheck:all` 均退出 0。

尝试本地 Playwright 启动隔离 Electron（`DUYA_TEST=1`、独立 userData 与数据根、preview 模式），超过一分钟没有取得窗口结果，终止测试进程及其孤儿 agent-server；无法判定窗口外观或交互通过。测试数据留在 `/tmp/duya-window-inspect`，并可能产生该 namespace 的插件缓存。PR 仍须真实窗口验收；下一步定位 Electron 启动失败并完成验证，之后核对最新 head 的 CI 和 review 再集成。

随后通过本地 Playwright 第二次启动隔离 Electron，成功看到 File / Edit / View / Help 并点击打开菜单，renderer 截图已检查（`/tmp/duya-window-check.png`）。桌面截图被其他窗口遮挡，未能验证原生按钮、拖动和窗口外框；因此真实窗口验收仍未完成。规则调整提交 `d78305ac0`，等待最新 CI。下一步验证系统窗口交互后再集成。
