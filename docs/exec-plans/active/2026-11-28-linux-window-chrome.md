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
