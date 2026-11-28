# 依赖治理与安全审计

状态：active · 负责人：Codex · 更新：2026-11-28
分支：chore/dependency-cleanup · worktree：dependency-cleanup/duya · base：e37742bbda4cbf41f5fce25658afd1f220b29980 · owner：本会话

## 目标与边界

核实锁文件审计、优先修复可验证的安全更新，记录无法直接修复的依赖、兼容和原生构建风险。修改锁文件及必要的依赖声明；复杂替换按独立切片处理。

## 验收

记录审计前后结果、依赖变更和相关运行验证；提交前运行类型与架构门禁。未验证的运行路径不宣称已修复。

## 进度

- [x] 分配独立检出并记录初始审计。
- [x] 限定覆盖 concurrently 的 shell-quote 并验证安装及基本启动器行为。
- [x] 创建 [draft PR #659](https://github.com/lava-chen/duya/pull/659)。
- [x] 将 updater 更新到修复 redirect 凭据泄漏的版本，核验构建与依赖树；打包更新流程待实际验收。
- [x] 两个 ZIP 入口拒绝符号链接并做归档回归；受影响依赖仍待替换。
- [x] 防护语音 tar.gz 路径穿越和符号链接，并覆盖普通文件、同目录库链接和恶意归档；真实发行包安装待验收。
- [ ] 余下生产依赖、React peer 和安装脚本分别评估。

## 发现与决策

- 初始完整审计 70（8 low、18 moderate、42 high、2 critical）；omit=dev 为 53（7 low、9 moderate、37 high、0 critical）。审计按受影响包计数，不等于独立可利用漏洞数。
- 两个 critical 包为开发依赖 concurrently 和其传递依赖 shell-quote；生产树含 extract-zip、axios、electron-updater 等，需单独评估暴露路径。
- `concurrently@9.2.1` 精确依赖 `shell-quote@1.8.3`；仅覆盖此链为 1.12.0，完整审计变为 68（critical 0），生产审计仍为 53。`npm update shell-quote --legacy-peer-deps` 未更新该精确依赖并大幅重写锁文件，已撤回其生成的锁文件。
- `extract-zip` 在 Desktop 技能 ZIP 导入和 voice runtime 下载 ZIP 解压中使用；[GHSA-jmr9-qjv8-65gv](https://github.com/advisories/GHSA-jmr9-qjv8-65gv) 与 [GHSA-7pqw-9j4j-h8q3](https://github.com/advisories/GHSA-7pqw-9j4j-h8q3) 报告符号链接逃逸且无修复版本；需要设计并测试安全替代方案，不据此声称已证实攻击链。
- updater 当前为 6.8.3，携带 `builder-util-runtime@9.5.1`；[GHSA-p2f4-r6v6-j797](https://github.com/advisories/GHSA-p2f4-r6v6-j797) 的修复版本为 9.7.0。锁定更新到 6.8.11 后使用 9.7.0；axios 需另外评估。
- 语音 Linux tar.gz 曾直接拼接归档路径并写入，且不校验链接目标。现限制输出目录为空、条目位于目录内、不穿过符号链接；只允许无 `..` 的相对符号链接目标。后者可能拒绝合法的跨目录链接，真实发行包兼容性待验。
- 2026-11-28 用 `gh api repos/ggml-org/whisper.cpp/releases/latest` 查询得到 `v1.9.6`、assets 空列表；当前无法用该版本资产验证实际发行包，与新链接限制是否兼容仍未知。
- React 19 与 @lobehub/ui 传递引入的 @emoji-mart/react 的 peer 声明不兼容。不可因压制警告而宣称兼容。

## 验证记录

| SHA / dirty 范围 | 环境 | 命令或操作 | 退出码 / 结果 | 证据 |
| --- | --- | --- | --- | --- |
| e37742bb，主检出既有两个 bundle 改动 | Linux x86_64、Node 26.13.0、npm 11.20.0 | npm audit --json；npm audit --omit=dev --json | npm audit 报漏洞；汇总分别 70 和 53 | npm registry 当前审计 |
| e37742bb | 同上 | npm audit fix --dry-run --json | 130；解析 peer 警告后耗时过长，主动中断，无修复方案 | 未执行 force |

| e37742bb + package.json、package-lock.json、计划 | 同上 | npm ci --force --no-audit --no-fund | 0；1602 包；better-sqlite3 和 node-pty Electron 重建完成；7 项脚本警告 | 独立 node_modules；force 用于已有 peer 冲突，不是 audit fix --force |
| 同上 | 同上 | concurrently 双子进程前后对照 | 0；基线和更新后各两个子进程正常退出 | 开发启动器局部冒烟 |
| 同上 | 同上 | npm audit --json / npm audit --omit=dev --json | 均 1（报告漏洞）；68 / 53，critical 均 0 | 生产复查第一次 TLS 失败，重试成功 |
| 同上 | 同上 | npm run typecheck:all；npm run architecture:check | 均 0；无新增类型或架构违规 | 既有 baseline 保留 |
| 同上 | 同上 | electron:dev | 未运行；127.0.0.1:3000 已被占用 | 未验证完整 Electron 启动与实际界面 |

| cd1e0fce + package-lock、计划 | 同上 | npm ci --force --no-audit --no-fund | 0；Electron 原生重建完成；原有 peer 与 7 项脚本警告仍在 | 独立依赖目录 |
| 同上 | 同上 | npm audit --omit=dev --json | 1；51 项（7 low、9 moderate、35 high、0 critical） | updater 与 builder-util-runtime 不再报告 |
| 同上 | 同上 | 跨域 redirect 请求头局部断言 | 0；PRIVATE-TOKEN 和 Authorization 被移除，Accept 保留 | 直接调用 builder-util-runtime@9.7.0 的 redirect 选项处理；未模拟实际网络 |
| 同上 | 同上 | npm run electron:build；npm run architecture:check；npm run typecheck:all | 均 0 | 未执行打包应用内检查、下载和安装更新 |

| ae8700648 干净基线 | Linux x86_64、Node 26.13.0、npm 11.20.0 | vitest：voice env + system skills GUI | 0；2 文件 17 测试通过 | 修改前执行 |
| ae8700648 + Desktop / voice 源码、测试与计划 | 同上 | vitest：两个 ZIP 测试、TAR 测试及基线文件 | 0；5 文件 31 测试通过 | 实际 ZIP、TAR fixture；符号链接用例在 Windows 跳过 |
| 同上 | 同上 | npm run electron:build；npm run typecheck:all；npm run architecture:check | 均 0 | 一次测试跨包引用触发两项新架构违规，移回各包后消失；未更新 baseline |
| 同上 | 同上 | Playwright 真实 Electron、preview 构建、恶意技能 ZIP IPC | 失败：首次 90s 超时；第二次在 IPC 返回符号链接拒绝后，app.close 收尾卡住并于 45s 超时；两次均中断 runner，退出码 130 | `.tmp-test/archive-ipc/zip-ipc.spec.cjs`；第二次日志确认实际 IPC 拒绝，但整体测试未通过，无法算完整验收；无残留测试 Electron 进程 |

## 接续 / 结果

已实现并局部验证首个开发依赖修复；未合并，保留 managed worktree。未批准安装脚本；未修改共享检出既有 bundle 改动。PR #659 待 CI、review 和授权集成；下一步定位真实 Electron 测试关闭阶段超时并重新验收；验证真实 whisper 发行包对链接限制的兼容性，再替换 extract-zip、处理 axios 和安装策略。
