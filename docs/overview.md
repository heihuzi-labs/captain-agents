# 项目架构总览（派活工作台 / `xagents`）

<!-- 写作要求：只记录当前代码的客观事实与真实入口，不逐行翻译代码，不塞待办清单和每日进度；代码结构变了必须在同 PR 同步改它。 -->

> 只记录当前代码真实结构与关键入口，不写过程日记和待办事项；每次改动核心模块、调用边界或数据流，必须在本 PR 内同步更新本文档。

## 1. 产品定位与技术栈

- **一句话定位**：**船长派活 · 派活工作台**（`xagents`，当前源码版本见 [package.json](../package.json#L3)，登记处默认 `~/.xagents`，可用环境变量 `XAGENTS_HOME` 覆写），让 AI 负责人通过 CLI 将明确边界的任务派给本机或跨机的外部 AI CLI（Codex / Grok / Cursor / 借 Codex 跑的 DeepSeek），由平台统一负责副本隔离、看管采集、隔离外验收与拍板归档；桌面应用供主人看进度、拍板/留言/设置及在项目群聊 `@选手` 派活。
- **运行形态**：「一份核心 + 两个外壳」——命令行外壳（[bin/xagents](../bin/xagents#L1) 由 Node 直接运行 `src/cli/cli.ts`，不编译）与桌面应用外壳（[electron.vite.config.ts](../electron.vite.config.ts#L1)，入口 `out/main/index.js`）共用 `src/core/`。
- **主要语言与框架**：Node `>=24`、TypeScript `7.0.2`（`strict` + `erasableSyntaxOnly`，见 [tsconfig.json](../tsconfig.json#L1)）、Electron `44.4.5`、React `19.3.0`、electron-vite `5.0.0`、electron-builder `26.15.3`。
- **运行时生产依赖（仅 4 个，[package.json](../package.json#L29-L34)）**：`@anthropic-ai/sandbox-runtime@0.0.77`（macOS 外层隔离）、`koffi@3.3.2`（Windows 零 PowerShell 系统接口）、`react@19.3.0`、`react-dom@19.3.0`（Markdown 安全排版由零依赖自研组件 `RichText.tsx` 完成）。

## 2. 系统模块划分与核心入口

| 模块 | 核心职责 | 关键入口（文件路径:行号） |
|---|---|---|
| CLI 外壳 | 参数解析、命令路由、终端表格/状态输出 | `bin/xagents:1`、`src/cli/cli.ts:160`（`main`） |
| 核心路径与原子存储 | 登记目录解析、原子写文件（先临时文件再改名）、目录锁与项目配置读写 | `src/core/paths.ts:40`（`paths`）、`src/core/fsx.ts:54`（`writeAtomic`）、`src/core/fsx.ts:102`（`withLock`）、`src/core/settings.ts:23`、`src/core/project.ts:43`（`addProject`） |
| 选手名单、策略与模型 | 全仓唯一选手表与不可放宽底线、AI 级与模型级策略校验、模型发现缓存、自定义 Codex 端点解析 | `src/core/roster.ts:54`（`builtinRoster`）、`src/core/roster.ts:75`（`floor`）、`src/core/policy.ts:74`（`checkChoice`）、`src/core/models.ts:97`（`refreshModels`）、`src/core/endpoint.ts:77`（`parseEndpoint`） |
| 派活、运行包、看管与隔离 | 派活把关、防降级运行包快照、独立看管进程、环境变量过滤、双平台隔离与自检、Win32 原生接口 | `src/core/dispatch.ts:45`（`dispatch`）、`src/core/run-package.ts:120`（`prepareRun`）、`src/core/runner.ts:45`（`runWorker`）、`src/core/workers.ts:143`（`command`）、`src/core/sandbox.ts:67`（`codexPermissions`）、`src/core/srt-open.ts:10`（`wrapOpenCommand`）、`src/core/selfcheck.ts:54`（`platformIsolations`）、`src/core/platform.ts:9`、`src/core/native-windows.ts:36` |
| 验收、拍板、打分与清理 | 隔离外命令验收、真实验收截图记录、采用/放弃/重做、打分、删除副本保留补丁与旧日志瘦身 | `src/core/verify.ts:144`（`verify`）、`src/core/real.ts:82`（`recordRealCheck`）、`src/core/decide.ts:13`（`decide`）、`src/core/rate.ts:15`（`rate`）、`src/core/commands.ts:84`（`clean`）、`src/core/slim.ts:30`（`slimOld`） |
| 体检、额度与一键接入 | 项目静态/临时副本动态体检、三家额度采集（含 Python 伪终端桥）、5 家 AI 规则一键安全接入/撤回 | `src/core/project-check.ts:144`（`checkProject`）、`src/core/project-check-run.ts:31`（`dynamicChecks`）、`src/core/quota.ts:129`（`queryCodexQuota`）、`src/core/pty-bridge.py:1`、`src/core/connect.ts:172`（`connect`/`disconnect`） |
| 协作与跨机派活 | 项目群聊串行调度、搭档审改双角色（已降为 CLI 与只读历史）、Mac→Mac SSH 跨机派活与接收端入口 | `src/core/chat.ts:20`、`src/core/chat-engine.ts:233`（`runChat`）、`src/core/team-engine.ts:304`（`runTeam`）、`src/core/machines.ts:376`（`remoteRun`）、`src/core/remote.ts:40`（`remoteMain`） |
| 桌面后台、预加载与界面 | Electron 窗口安全边界、IPC 动作锁、登记处监听与只读视图构建、跨机状态后台轮询、签名在线更新、React 统一 UI | `app/main/index.ts:187`、`app/main/security.ts:6`（`securePreferences`）、`app/main/actions.ts:34`、`app/main/watch.ts:11`（`watchRegistry`）、`app/main/remote-poll.ts:7`（`remotePoller`）、`app/main/updater.ts:23`（`createUpdater`）、`app/preload/index.ts:65`（`window.xa`）、`app/shared/ipc.ts:8`（`channels`）、`src/core/view.ts:29`（`buildView`）、`app/renderer/App.tsx:19`、`app/renderer/ui/index.ts:1`、`app/renderer/ui/RichText.tsx:53` |
| 打包、发版与自动化守卫 | 平台依赖展开、打包 AST 检查、双源下载发版、架构/UI/打包静态守卫 | `scripts/pack.mjs:8`、`scripts/prepare-platform.mjs:68`、`scripts/check-desktop-bundle.mjs:11`、`scripts/release/publish-store.mjs:82`、`release/config.json:1`、`test/architecture.test.ts:6`、`test/ui-spec.test.ts:1`、`test/package.test.ts:71` |

## 3. 模块调用边界与单向依赖

- **允许的调用方向**：
  - 命令行链路：`src/cli/` → `src/core/`
  - 桌面应用链路：`app/renderer/` → `window.xa`（[app/preload/index.ts:65](../app/preload/index.ts#L65) 冻结白名单）→ `app/main/`（`trustedSender` + `actions.ts` 参数与锁校验）→ `src/core/`
- **禁止反向依赖与安全红线（机械守卫强制执行）**：
  - **核心层隔离**（[test/architecture.test.ts:6](../test/architecture.test.ts#L6)）：`src/core/` 严禁引用 `src/cli/` 或 `app/`；`src/` 与 `app/` 全量禁用显式 `any`；禁止在 `src/core/roster.ts` 之外硬编码选手名。
  - **渲染与窗口沙箱**（[app/main/security.ts:5-8](../app/main/security.ts#L5-L8)）：窗口固定 `contextIsolation: true`、`sandbox: true`、`nodeIntegration: false`，生产 CSP `connect-src 'none'`；界面内容一律经 [RichText.tsx:53](../app/renderer/ui/RichText.tsx#L53) 当纯文字渲染，不当网页代码插入；桌面应用只为在线更新联网，窗口内只通过 `xa-icon://` 只读协议读 `~/.xagents/icons/`。
  - **UI 规范守卫**（[test/ui-spec.test.ts:1](../test/ui-spec.test.ts#L1)）：自动校验 `tokens.css` 浅/深色 WCAG 对比度 `>= 4.5:1`，禁止页面直接使用原生 `<img>`、`<dialog>`、`type="checkbox"`、`confirm/alert` 或硬编码颜色/非 token 像素值，所有统一组件与 CSS 变量必须在 [docs/ui-spec.md](./ui-spec.md) 登记。
  - **打包 AST 守卫**（[scripts/check-desktop-bundle.mjs:11](../scripts/check-desktop-bundle.mjs#L11)）：扫描 `out/main` 与 `out/preload` 拒绝未打包的外部依赖与动态加载，全仓仅放行 [native-windows.ts:28](../src/core/native-windows.ts#L28) 运行时按需加载 `koffi`。

## 4. 核心数据流与唯一真相源

- **派活主链路**：
  1. CLI 调用 `dispatch()`（[src/core/dispatch.ts:45](../src/core/dispatch.ts#L45)）依次检查 `--summary`、策略、项目归档、worktree 路径、主仓库未提交改动、额度停派线与平台/自检状态，加 `cache/dispatch` 锁原子登记；
  2. 在隔离外检查/刷新选手登录，开独立 `git worktree` 并运行项目 `setup`；
  3. `prepareRun()`（[src/core/run-package.ts:120](../src/core/run-package.ts#L120)）将当前 `src/`、`sandbox/`、`rules.md` 固化进任务 `runtime/` 快照，续接轮校验权限绝不弱于上一轮；
  4. 独立看管进程 `runWorker()`（[src/core/runner.ts:45](../src/core/runner.ts#L45)）先经 `workerEnv()` 剥离含敏感词的环境变量再启动隔离选手，每 2 秒采样休眠并增量解析 JSONL 流写入 `job.json`；
  5. 跑完后在隔离外运行 `verify()` / `recordRealCheck()`，再由主人或负责人 `decide()` + `rate()`，最后 `cleanJobs()` 保留 `diff.patch` 并删除 worktree 与分支。
- **桌面单向视图流**：`watchRegistry()`（[app/main/watch.ts:11](../app/main/watch.ts#L11)）监听 `~/.xagents/` 变更，调用纯只读 `buildView()`（[src/core/view.ts:29](../src/core/view.ts#L29)，叠加 `readRemoteBoard()` 逐字段白名单重建的远端只读缓存）向渲染进程推送整份 `View`；界面所有拍板/留言/群聊/设置操作通过 `window.xa` 回主进程经串行锁修改登记处。
- **唯一真相源**：`~/.xagents/`（含 `config.json`、`projects/*.json`、`jobs/<id>/job.json`、`batches/*.json`、`chats/<id>/`、`teams/<id>/`、`machines.json`、`hosted/`、`remote/<machine>/<jobId>/`、`deepseek/`、`cursor/<hash12>/`、`cache/`、`icons/`；见 `src/core/sandbox.ts:24`、`src/core/sandbox.ts:100`、`src/core/machines.ts:522`）。所有登记文件必须通过 `writeAtomic()`（先写临时文件再改名）写入，修改任务/群/小队状态必须在 `withLock()` 内“读 → 改 → 写”。
- **留存与清理时机**：`prunePackages()` 仅保留最近 2 轮 `runtime/` 运行包；`cleanJobs()` 保留 `job.json`、`diff.patch` 与评分并清理 worktree/分支；`slimOld()`（[src/core/slim.ts:12-15](../src/core/slim.ts#L12-L15)、[src/core/slim.ts:52](../src/core/slim.ts#L52)）仅对「已结束、已拍板、已打分、副本已清理、满 `settings.storage.days` 天」的旧任务，将其 `run.log`、`runtime`、`stderr.log`、`supervisor.log`、`setup.log` 移进废纸篓（`moveToTrash`），不直接硬删。

## 5. 常用验证命令（与现状说明）

- `npm run typecheck`：检查根目录、`app/main`、`app/preload`、`app/renderer` 4 份 TypeScript 配置。
- `npm test`：运行 `test/*.test.ts`（核心单测 + 架构红线 + UI 规范守卫 + 打包守卫；全不联网、不碰真实 `~/.xagents`，Windows 专属或 macOS 专属用例按平台跳过）。
- `npm run test:ui`：运行 Vitest + Testing Library 组件与 1000 任务性能预算测试。
- `npm run build`：electron-vite 构建桌面应用产物到 `out/`。
- `npm run test:e2e`：Playwright 真实 Electron 窗口冒烟测试（**隔离环境无法启动桌面窗口，由负责人在真机验收**）。
- `npm run verify`：依次执行 `typecheck → test → test:ui → build → test:e2e`。

## 6. 核心子系统与决策索引

- **派活、运行包防降级、看管与双平台安全隔离**：[docs/modules/dispatch-and-isolation.md](./modules/dispatch-and-isolation.md)
- **项目群聊、搭档小队、跨机派活、体检与一键接入**：[docs/modules/collaboration-and-machines.md](./modules/collaboration-and-machines.md)
- **桌面应用安全架构、单向视图流、在线更新与打包**：[docs/modules/desktop-and-updater.md](./modules/desktop-and-updater.md)
- **重大决策记录**：[docs/decisions/](./decisions/)（模板见 [TEMPLATE.md](./decisions/TEMPLATE.md)，仅不可逆重大架构与契约决策按需建立）
- **既有设计说明与规范档案（只查不囤过程草稿）**：总体设计 [design.md](./design.md)、桌面端 [design-desktop.md](./design-desktop.md)、指挥与评分 [design-commander.md](./design-commander.md)、Windows 适配 [design-windows.md](./design-windows.md)、协作与群聊 [design-team.md](./design-team.md)、跨机派活 [design-machines.md](./design-machines.md)、在线更新 [design-update.md](./design-update.md)、一键接入 [design-connect.md](./design-connect.md)、模型发现 [design-models.md](./design-models.md)、联网规则 [design-network.md](./design-network.md)、项目体检 [design-scan.md](./design-scan.md)、界面唯一规范 [ui-spec.md](./ui-spec.md)、发版清单 [release-checklist.md](./release-checklist.md)、Windows 真机验证 [windows-real-machine.md](./windows-real-machine.md)。
