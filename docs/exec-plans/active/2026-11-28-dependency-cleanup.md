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
- [ ] 余下生产依赖、React peer 和安装脚本分别评估。

## 发现与决策

- 初始完整审计 70（8 low、18 moderate、42 high、2 critical）；omit=dev 为 53（7 low、9 moderate、37 high、0 critical）。审计按受影响包计数，不等于独立可利用漏洞数。
- 两个 critical 包为开发依赖 concurrently 和其传递依赖 shell-quote；生产树含 extract-zip、axios、electron-updater 等，需单独评估暴露路径。
- `concurrently@9.2.1` 精确依赖 `shell-quote@1.8.3`；仅覆盖此链为 1.12.0，完整审计变为 68（critical 0），生产审计仍为 53。`npm update shell-quote --legacy-peer-deps` 未更新该精确依赖并大幅重写锁文件，已撤回其生成的锁文件。
- `extract-zip` 在 Desktop 技能安装和 voice runtime 解压中使用；漏洞是否可利用需检查来源和边界。axios 与 electron-updater 仍需分别处理。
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

## 接续 / 结果

已实现并局部验证首个开发依赖修复；未合并，保留 managed worktree。未批准安装脚本；未修改共享检出既有 bundle 改动。PR #659 待 CI、review 和授权集成；下一步逐项处理生产依赖和安装策略。
