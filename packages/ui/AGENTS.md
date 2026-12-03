# @duya/ui

共享 React 视图与样式。Desktop 持有产品外壳的状态，Agent 插件拥有业务视图，Client/Kernel 提供数据与执行。共享组件不读取 Electron IPC、不打开 Kernel 连接，也不持有 Agent 业务状态。

## 目录与公开入口

- `styles/`：`@duya/ui/styles.css`，统一层序、语义变量与亮暗主题；插件 CSS 放 `duya.plugin` 并局部限定。
- `primitives/`、`settings/`、`shell/`：原子控件、逐行设置和宿主骨架。
- `workspace/`、`agent/`：受控布局和 Agent 通用视图，通过 props 接收数据及回调。
- 插件注册、会话渲染适配和 iframe 沙箱属于 `@duya/client/host`，不从这个包导出。

修改共享控件前读 [DESIGN_SPEC.md](./DESIGN_SPEC.md)。旧 Electron 渲染器不在此仓库，不要恢复其 IPC、store 或遗留导出。

## 验证

`npm run -w @duya/ui build` 检查活动源码；`node scripts/check-ui-boundaries.mjs` 检查依赖边界。涉及宿主装配时，运行 Desktop Electron 冒烟测试和 Web 前端构建。
