# 子系统：派活、运行包防降级、看管与双平台安全隔离

> 对应总览：[docs/overview.md](../overview.md)。本模块负责「选人底线 → 派活把关 → 快照固化 → 隔离执行与看管 → 额度与进程回收」。

## 1. 选手清单、策略收窄与自定义端点

- **全仓唯一选手表**（[src/core/roster.ts:54-97](../../src/core/roster.ts#L54-L97)）：`builtinRoster` 定义 8 位内置选手（`codex`、`codex-luna`、`grok`、`cursor-grok`、`cursor-opus`、`cursor-sonnet`、`deepseek`、`deepseek-flash`），架构测试禁止在别处写死选手名。
- **不可放宽底线**（[src/core/roster.ts:75](../../src/core/roster.ts#L75)）：推理强度只开 `medium / high / xhigh`（DeepSeek 仅 `high`），Cursor 只允许 `claude / gpt / grok` 家族，无快速版由 `noFast` 明示。
- **策略收窄与受保护开关**：
  - `effectiveWorkers()` / `effectiveVendors()` / `checkChoice()`（[src/core/policy.ts:14-86](../../src/core/policy.ts#L14-L86)）：支持「AI 级总开关（`vendors`）」与「逐模型开关（`workers`）」双层收窄，均只能在 `roster.ts` 底线内收窄，派活/续接/群聊/小队/跨机全入口强制执行，`--force` 也绕不过；关掉某家 AI 时保留其各模型原设置，且不许关掉或取消保留最后一位可用选手。
  - `writeSettings()`（[src/core/settings.ts:97-120](../../src/core/settings.ts#L97-L120)）：`networkAllowed`、`machinesAllowed`、`autoUpdateCheck` 禁止通过普通补丁修改，只能走桌面端专用开关；`addModel()` / `keepModels()`（[src/core/settings.ts:206-289](../../src/core/settings.ts#L206-L289)）管理保留与手动添加的模型，其中 `refreshModels()`（[src/core/models.ts:97-118](../../src/core/models.ts#L97-L118)）按 `activeModelChannels()` 自动跳过未列出、已关 AI 及无启用模型的通道，并支持单通道刷新（保留他家缓存与原有全局时间戳）。
- **Codex 自定义端点**（[src/core/endpoint.ts:77-142](../../src/core/endpoint.ts#L77-L142)）：`parseEndpoint()` 解析 `~/.codex/config.toml`（不引入外部 TOML 库），提取点名注入的环境变量名，同时拒绝 URL 中硬编码密钥。

## 2. 派活把关与运行包防降级

- **派活主入口** `dispatch()`（[src/core/dispatch.ts:45-162](../../src/core/dispatch.ts#L45-L162)）：
  - 依次核验 `--summary`、策略、项目归档、`worktreePath` 安全、主目录未提交改动（`--dirty-ok` 可豁免）、额度停派线（`--force` 仅跳过额度且远程派活禁用 `--force`）、平台支持与自检结果；
  - 在 `cache/dispatch` 锁内原子登记任务，并在隔离外检查/刷新登录（Grok、DeepSeek、Cursor），再建 `git worktree` 并跑 `setup`。
- **运行包防降级** `prepareRun()`（[src/core/run-package.ts:120-171](../../src/core/run-package.ts#L120-L171)）：
  - 将 `src/`、`sandbox/`、`rules.md`、`package.json` 复制到 `jobs/<id>/runtime/r<round>-<uuid>/`，防止跑活期间仓库代码被改导致规则飘移；
  - 续接轮必须通过 `noWeaker()`（[src/core/run-package.ts:87](../../src/core/run-package.ts#L87)）和 `checkEnvironment()`（[src/core/run-package.ts:106](../../src/core/run-package.ts#L106)）逐项核对允许路径、禁用读路径、`shell_environment_policy` 等，确保不弱于上一轮；`prunePackages()`（[src/core/run-package.ts:193-199](../../src/core/run-package.ts#L193-L199)）仅保留最近 2 轮运行包。

## 3. 看管进程、环境过滤与动作采集

- **环境变量双层过滤**（[src/core/env.ts:14-57](../../src/core/env.ts#L14-L57)）：
  - `workerEnv()` 按 `SECRET_WORDS`（`KEY/TOKEN/SECRET/PASS/CREDENTIAL/AUTH/COOKIE/PRIVATE`）与平台内部变量清洗继承环境；
  - `passEnv()` 仅按需补回 Codex 自定义端点点名变量，并通过 `codexEnvPolicy()` 写入 `shell_environment_policy.exclude` 防止泄给子命令；Cursor 现取钥匙串令牌注入内存态环境变量。
- **看管进程** `runWorker()`（[src/core/runner.ts:45-200](../../src/core/runner.ts#L45-L200)）：
  - 每 2 秒采样系统休眠区间并检查 `stopRequested`；
  - 由 `StreamParser`（[src/core/activity.ts:33-198](../../src/core/activity.ts#L33-L198)）增量解析 JSONL 动作流，按 `worktree` 形态动态选择 `win32`/`posix` 路径比较，去重叠并扣休眠计算 `timing`；
  - 遇未捕获异常或 `SIGTERM`/`SIGINT` 先同步杀选手进程组/进程树（`killGroup()`），再落失败状态。

## 4. 双平台安全隔离与自检差异

- **macOS（三套隔离全开，自检 `v10` 有效 1 天）**：
  - **Codex / DeepSeek**：`codex exec --ignore-user-config`，由 `codexPermissions()`（[src/core/sandbox.ts:67-92](../../src/core/sandbox.ts#L67-L92)）动态拼出 `permissions.xa` 权限表（禁读 `.ssh`、`.npmrc`、两处 Keychains、`SHELL_FILES`、`CREDENTIAL_FILES`、`denyReadHome`、项目 `denyReadExtra`；`:slash_tmp` 与 `:tmpdir` 降只读，只放开任务专属 `jobTmpDir`）。
  - **Grok / Cursor**：关网走 `srt` + [sandbox/grok.json](../../sandbox/grok.json) / [sandbox/cursor.json](../../sandbox/cursor.json)；Cursor 状态目录移至 `~/.xagents/cursor/<hash12>`，且 `checkCursorState()` 校验 `data.length <= 84`（[src/core/sandbox.ts:101-109](../../src/core/sandbox.ts#L101-L109)）防止被静默回退到公用 `/tmp/.cursor`。
  - **开网仍阻断本机 Unix Socket**：Codex 使用 `CODEX_OPEN_NETWORK`（[src/core/sandbox.ts:64](../../src/core/sandbox.ts#L64)）；Grok/Cursor 走 `wrapOpenCommand()`（[src/core/srt-open.ts:10-36](../../src/core/srt-open.ts#L10-L36)）并在 `(allow network*)` 后精确注入 `LOCAL_SOCKET_RULES`，拦截直连本机 `ssh-agent`（仅留 `mDNSResponder`）。
  - **自检**（[src/core/selfcheck.ts:45-205](../../src/core/selfcheck.ts#L45-L205)、[522-555](../../src/core/selfcheck.ts#L522-L555)）：覆盖 `globalTargets`、`tempTargets`、硬链接、网络/端口/Chrome 9222、钥匙串测试条目与双模式 `ssh-agent` 探针；未安装或 `vendors` 已彻底关闭的 AI 所属隔离自动标 `skipped`（`codex` 与 `deepseek` 共用 `codex` 隔离，由 `enabledIsolations()` 判定，任一开启即保留检查）。
- **Windows（仅开 Codex 一路，零后台 PowerShell）**：
  - `platformIsolations(true)`（[src/core/selfcheck.ts:54-57](../../src/core/selfcheck.ts#L54-L57)）仅允许 `codex`（含 DeepSeek），Grok/Cursor 直接拒绝；固定走 `WINDOWS_PLAIN`（`windows.sandbox="unelevated"`，见 [src/core/workers.ts:135](../../src/core/workers.ts#L135)），无自检、无管理员加固（写不进家目录、但读得到钥匙文件且不管联网，环境变量过滤照常）。
  - `native-windows.ts`（[src/core/native-windows.ts:36-125](../../src/core/native-windows.ts#L36-L125)）通过 `koffi` 直接调用 4 组原生 API（防休眠、进程快照、回收站、查询 MSIX 应用包路径），配合 `platform.ts`（[src/core/platform.ts:49-133](../../src/core/platform.ts#L49-L133)）的 `processSince`/`leftBy` 严防 Windows PID 复用误杀。

## 5. 三家额度采集

- `quota.ts`（[src/core/quota.ts:129-364](../../src/core/quota.ts#L129-L364)）：Codex 读最近 20 个 `.codex/sessions/*.jsonl`（自定义端点跳过）；Grok 调 `grok agent --no-leader stdio` JSON-RPC `_x.ai/billing`；Cursor 查前先在隔离外调 `cursorToken(..., 0)` 校验钥匙串 JWT 是否过期（过期直接报错，不启伪终端），经 Python3 伪终端桥 [src/core/pty-bridge.py](../../src/core/pty-bridge.py)（60×140 窗口，退出 `SIGTERM` 宽限 1.5s）交互查 `/usage` 时固定注入 `NO_OPEN_BROWSER=1` 并对登录提示输出立即中止。
- `queryQuota()` / `ensureQuota()` / `quotaNeedsRefresh()`（[src/core/quota.ts:198-323](../../src/core/quota.ts#L198-L323)）共用 `cache` 目录锁去重（锁内重采时间戳防止竞态穿透），经 `activeQuotaProviders()` 跳过已关 AI 与全模型停用的通道；派活/唤醒/开队按 `quotaProvidersFor()` 只确保本批实际用到的厂商额度（DeepSeek 不查三家额度），各家独立记录 `checkedAt`，`boardQuota()` 为缺席厂商补「尚未查询」占位并由 `view.ts` 统一按可用性过滤。
