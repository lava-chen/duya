# @duya/ui

面向 Agent 开发者的图形界面开发 SDK：React 视图组件、语义样式与公共 UI 契约（`AgentUiPlugin`、`HostContext`、`HostBridge`、`UiExtension`、`UiRendererRegistration`）。Desktop/Web 持有产品外壳，Agent 插件拥有业务视图，Client/Kernel 提供连接、投影与执行。`@duya/ui` 不读取 Electron IPC、不依赖 `@duya/client` 宿主实现、不负责插件发现/加载，也不持有 Agent 业务状态。

## 目录与公开入口

- `.`：导出公共 UI 组件与面向 Agent 的公共契约（`AgentUiPlugin`、`HostContext`、`HostBridge`、`UiExtension`、`UiRendererRegistration` 等）。
- `styles/`：`@duya/ui/styles.css`，统一层序、语义变量与亮暗主题；插件 CSS 放 `duya.plugin` 并局部限定。
- `primitives/`、`settings/`、`shell/`：原子控件、逐行设置和宿主骨架。
- `workspace/`、`agent/`：受控布局和 Agent 通用视图，通过 props 接收数据及回调。
- 宿主运行时（`ProductHost`、沙箱权限桥）属于 `@duya/client/host`；Coding 工作台细粒度扩展与多列布局属于 `@duya/agent-coding`，不从这个包导出。

修改共享控件前读 [DESIGN_SPEC.md](./DESIGN_SPEC.md)。旧 Electron 渲染器不在此仓库，不要恢复其 IPC、store 或遗留导出。

## 验证

`npm run -w @duya/ui build` 检查活动源码；`node scripts/check-ui-boundaries.mjs` 检查依赖边界。涉及宿主装配时，运行 Desktop Electron 冒烟测试和 Web 前端构建。
