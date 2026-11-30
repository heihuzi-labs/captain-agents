# 派活工作台（xagents）项目规则

给在这个仓库里干活的人和助手看。架构总览见 [docs/overview.md](docs/overview.md)，核心子系统深读见 `docs/modules/`，重大架构决定见 `docs/decisions/`；总体设计见 [docs/design.md](docs/design.md)，桌面应用见 [docs/design-desktop.md](docs/design-desktop.md)，界面规范见 [docs/ui-spec.md](docs/ui-spec.md)。

## 说话

- 对主人的一切回复用中文大白话：先说做了什么、怎么验证的、有没有坑，少用术语。代码、命令、提交说明可以用英文。
- 界面上的字全部中文、给人看：只写人需要知道的，不写会引起误会的猜测（比如“可能卡住”），状态用颜色表达。

## 技术约定

- 现在是“命令行 + 桌面应用”，两边共用 `src/core/` 一份核心；命令行在 `src/cli/`，桌面应用在 `app/`（`main` 后台、`preload` 桥、`renderer` 界面、`shared` 共用类型）。规则只写在核心里，两个外壳不重复写。
- Node 24 + TypeScript，只用可擦除的写法（不用 `enum`、`namespace`、参数属性）。
- 命令行入口是 `bin/xagents`（`package.json` 的 `bin`），由 Node 直接运行 `src/cli/cli.ts`，不编译。桌面应用用 electron-vite：`npm run dev` 开发，`npm run build` 构建，应用入口 `out/main/index.js`。
- 运行时依赖（`package.json` 的 `dependencies`）：`@anthropic-ai/sandbox-runtime`（选手隔离）、`koffi`（只在 Windows 上用：直接调系统接口来防休眠、读进程列表、送进回收站、查微软商店应用包路径，不在后台启动 PowerShell，见 [docs/design-windows.md](docs/design-windows.md) 第 13 节）和桌面界面用的 `react`、`react-dom`（Markdown 安全排版由零依赖的 `app/renderer/ui/RichText.tsx` 实现）。开发依赖是构建、打包、类型检查、测试、截图这几类工具（Electron、electron-vite、Vitest、Playwright 等）。加任何依赖先说明理由。
- 写登记文件一律先写临时文件再改名；改任务记录一律在锁里“读 → 改 → 写”。

## 测试与验收

- 三层测试，都不联网，不碰真实的 `~/.xagents`（用临时 `XAGENTS_HOME`），真实选手一律用替身：
  - 核心测试：`npm test`，`node:test` 跑 `test/*.test.ts`。
  - 界面测试：`npm run test:ui`，Vitest + Testing Library，测组件。
  - 真实窗口冒烟测试：`npm run test:e2e`（`test/e2e/smoke.ts`），用 Playwright 真的启动 Electron 窗口点一遍。它要开桌面窗口，**在隔离里跑不了**，交给负责人验收，报告里写明没跑。
- 核心测试和界面测试在流水线的 Windows 机器上也跑。两种系统行为不同的地方（路径、进程、权限位、隔离）集中在 `src/core/platform.ts`，写代码和测试时不要假定是 macOS：路径用 `node:path` 和 `platform.ts` 里的比较函数，不写死 `/`、`/bin/sh`、`/tmp`；只属于 macOS 的用例在 Windows 上明确跳过并写原因，反过来也一样。
- 验收命令是 `npm run verify`：类型检查 → 核心测试 → 界面测试 → 构建 → 冒烟测试，全过才算通过。
- 在隔离里能跑的是 `npm run typecheck`、`npm test`、`npm run test:ui`；没跑的项不许说“已通过”。

## 安全底线（不许为了方便放宽）

- 选手的名单和模型集中在 `src/core/roster.ts`，那是唯一的一张表；解析选手、启动参数、额度、隔离、自检都从它派生，不在别处写死选手。
- 选手的启动参数和隔离模板（`src/core/workers.ts`、`sandbox/*.json`，Codex 的在 `src/core/sandbox.ts`）每一条都来自 2026-09-29 的实测，改动要附新的探针结果。Windows 上的启动参数（`sandbox.ts` 和 `workers.ts` 里 Windows 的分支）来自流水线三台 Windows 机器上的实测，见 [docs/design-windows.md](docs/design-windows.md) 第 12 节，改动同样要附新的探针结果；探针脚本和流水线在 `scripts/probe/`、`.github/workflows/windows-probe.yml`。
- **Windows 上只开 Codex 这一路**（Codex 的各个模型和借它跑的 DeepSeek），别的选手派活时直接拒绝；哪种系统开放哪几种隔离只写在 `selfcheck.ts` 的 `platformIsolations` 一处。**Windows 上只有 Codex 自带的保护，没有自检、没有加固**（主人 2026-10-18 定：用户都在自己的电脑上用）：选手只能改这件活自己的副本，写不进家目录，但读得到钥匙文件，外网和本机端口不拦，联网总开关在 Windows 上管不住。原来可选的“加固”（专用账户、禁读名单、回环拦截规则、57 项自检）已整套移除，见 [docs/design-windows.md](docs/design-windows.md) 第 14 节。macOS 上不变：自检没过不派活。
- 推理强度只开中档、高档、超高档，不开最高档；Cursor 里只用 Claude、GPT、Grok 的模型（`roster.ts` 的底线）。
- 主人在设置里允许哪些选手、哪些强度、要不要快速版（`src/core/policy.ts`），平台在派活时强制执行，`--force` 也跳不过；设置只能在底线之内收窄，不能放宽。
- 选手联网只有一个总开关，缺省关，只有主人能在桌面应用里打开；打开后网络完全不限（含本机端口），文件和密钥规则不变。
- 关着时不给选手开本机端口（例外只有 srt 自家的过滤代理口；看管进程出错时必须先停选手），不让选手写副本以外的地方（例外只有每件活自己的临时目录和各家必需的一处状态目录，公用的 `/tmp`、`/var/folders` 也不行，见 [docs/design.md](docs/design.md) 第 7 节；各家全局配置一律只读），不让选手读密钥和登录文件。
- 桌面应用自己不开端口、不读密钥和登录文件；只为检查和下载更新联网：清单只连固定自有域名和备用主机；下载只使用验签成功的清单中明确列出的 URL，额外跳转仍受固定主机名单限制，只认签名对得上的清单和大小、哈希、应用签名核对无误的安装包，不带任何本机信息；主人可以在设置里关掉自动检查。窗口仍然不能联网，只能通过桥上白名单里的函数做事，参数先检查。
- 干活的一方不提交、不 push、不用 `git stash`；提交和合并只由负责人做。

## 界面

- 界面规矩以 [docs/ui-spec.md](docs/ui-spec.md)（统一规范）和桌面应用为准。改界面先改规范，再改代码。
- 只用统一部件（`app/renderer/ui/`）和规范里的变量，不另写一份图标、弹窗、按钮、颜色。
- 改完截图检查：浅色、深色、窄窗口，外加弹窗。
- 选手的动作、主人的留言等内容一律当纯文字显示，不当网页代码插入。
- 各家图标在安装时从本机已装的应用里导出，不进仓库。
- 旧的网页进度页已下线（2026-09-29），界面只有桌面应用一个。各家图标在 `~/.xagents/icons`。

## 开发新功能 / 架构变更后：文档同步更新规矩（强制）

> 仓库只留「活文档」，每次变更必须在**同一个 PR 内**同步更新；需求讨论、待办表、每日进度和临时草稿一律留在 GitHub Issue / PR，严禁在仓库里建 `TODO.md` 或过程日记。既有 `docs/design*.md` 与 `docs/research/` 作为背景设计档案与探针实测记录只查不囤过程草稿。

| 本次改动内容 | 同 PR 必须更新的文档 | 更新要求 |
|---|---|---|
| 增改启动 / 构建 / 测试 / 发版命令、依赖或新增项目红线 | `AGENTS.md`（`CLAUDE.md` 软链自动同步） | 保留真实可跑通命令，删掉失效命令 |
| 新增核心模块、改变模块调用边界、核心数据流或 `~/.xagents/` 存储结构 | `docs/overview.md`（涉及对应子系统同步更新 `docs/modules/<模块>.md`） | 写清职责、单向依赖、真相源与真实 `文件路径:行号` 入口，不逐行翻译代码 |
| 调整界面规范、颜色/间距变量、统一部件 | `docs/ui-spec.md` | 先改规范再改代码，并确保 `test/ui-spec.test.ts` 通过 |
| 做出影响全局的不可逆架构、数据契约或安全边界决定 | 新增/更新 `docs/decisions/DEC-xxx.md` | 套用 `docs/decisions/TEMPLATE.md`，限 1 页内，写清背景、拍板方案、放弃方案与代价 |
| 普通故障修复、小文案/样式微调、模块内部重构 | 无需改仓库文档 | 结论与记录留在 GitHub Issue / PR 即可 |

红队审查 PR 时会对照上表核验文档是否同步更新；该更未更或与代码不一致直接算阻塞项。
