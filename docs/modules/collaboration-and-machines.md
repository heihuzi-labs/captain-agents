# 子系统：项目群聊、搭档小队、跨机派活、体检与一键接入

> 对应总览：[docs/overview.md](../overview.md)。本模块负责多选手协作调度、Mac→Mac 远程派活、项目接入体检与 5 家 AI 规则接入。

## 1. 项目群聊（`chat`）与搭档审改小队（`team`）

- **项目群聊**（[src/core/chat.ts:19-85](../../src/core/chat.ts#L19-L85)、[src/core/chat-engine.ts:138-327](../../src/core/chat-engine.ts#L138-L327)）：
  - 1–6 名成员（`MEMBERS_MAX = 6`，支持 `:ro` 只读；暂不支持 Cursor 选手），全群共用 1 份 `xa/chat-<id>` worktree，由后台引擎 FIFO 串行调度。
  - 默认连续自动跳转上限 `HOP_LIMIT = 4`（主人或负责人发言清零）；成员动手前若副本干净且无领先提交自动 `syncWithMain()`（`git merge --ff-only main`）；队列写前记入 `chats/<id>/engine.json` 意图日志防崩溃丢队；群状态为 `open | closed`（界面叫「收起」，[src/core/chat.ts:26](../../src/core/chat.ts#L26)、[src/core/chat-engine.ts:288](../../src/core/chat-engine.ts#L288)），`cleanChat()`（[src/core/chat-engine.ts:314-326](../../src/core/chat-engine.ts#L314-L326)）在收起后保存 `diff.patch` 并删除共用 worktree 与分支。
- **搭档审改小队**（[src/core/team.ts:11-68](../../src/core/team.ts#L11-L68)、[src/core/team-engine.ts:88-460](../../src/core/team-engine.ts#L88-L460)）：
  - 写手与审查双角色轮转，通过 `syncReviewWorktree()`（`git reset --hard` + `git apply diff.patch`）同步改动给审查副本，不执行选手代码；桌面入口已由群聊替代，仅保留命令行与历史只读展示。

## 2. 多台电脑跨机派活（`machines` / `remote`）

- **一期范围硬边界**：仅支持 Mac 指挥 Mac、仅派 Codex 一路（含 DeepSeek）、仅单任务（不进群聊和小队），远程派活强制禁用 `--force`。
- **SSH 密钥与锁死协议**（[src/core/machines.ts:31-295](../../src/core/machines.ts#L31-L295)）：
  - 使用专用 ed25519 密钥 `~/.ssh/xagents_ed25519`；配对文本包含主机公钥并首次即锁定指纹（`StrictHostKeyChecking=yes` + `HostKeyAlias`）；
  - 被指挥端 `pairCommander()`（[src/core/remote.ts:382-409](../../src/core/remote.ts#L382-L409)）在 `~/.ssh/authorized_keys` 写入 `restrict,command="..."` 限制，入口 `remoteMain()`（[src/core/remote.ts:40-68](../../src/core/remote.ts#L40-L68)）仅放行 `ACTIONS` 内的 16 项白名单动作（[src/core/machines.ts:34](../../src/core/machines.ts#L34)）。
- **零侵入增量传码与系统代理**（[src/core/machines.ts:343-412](../../src/core/machines.ts#L343-L412)、[src/core/remote.ts:158-210](../../src/core/remote.ts#L158-L210)）：
  - `makeBundle()` 用临时裸仓库 + `objects/info/alternates` 打包增量提交，不污染主仓库引用；接收端启用 `transfer.fsckObjects=true` 校验后写入 `~/.xagents/hosted/<from>/<project>`；
  - 非交互 SSH 缺登录壳环境变量时，被指挥端通过 `desktopPath()` 与 `systemProxy()`（解析 `scutil --proxy`）自动补齐路径与系统代理。
- **开关与只读看板**（[src/core/machines.ts:441-553](../../src/core/machines.ts#L441-L553)、[app/main/remote-poll.ts:4-32](../../app/main/remote-poll.ts#L4-L32)）：
  - 指挥端桌面后台 `remotePoller`（活跃任务 20s / 空闲 120s）拉取状态写 `cache/machines/<name>.json`，看板由 `readRemoteBoard()` 经 `remoteJob()` 逐字段白名单重建只读任务；
  - 关掉「多台电脑」开关在两端行为不同：**被指挥端**（[src/core/remote.ts:51](../../src/core/remote.ts#L51)、[src/core/remote.ts:213](../../src/core/remote.ts#L213)）会拦截 `push`/`run`，已派出的远程任务仍可查询、验收与收尾——但可写任务跨机 `adopt --merged` 时，`remoteAdopt()`（[src/core/machines.ts:550](../../src/core/machines.ts#L550)）会先调 `sendCommit()`（[src/core/machines.ts:363-368](../../src/core/machines.ts#L363-L368)）向被指挥端发 `push` 补送合并提交，若被指挥端已关开关且托管仓尚无该提交会被 `push` 拦下（只读任务跨机采用可不带 `--merged`，或托管仓已有该提交才能直接 `adopt`）；**指挥端**（[src/core/machines.ts:441](../../src/core/machines.ts#L441)、[src/core/machines.ts:462](../../src/core/machines.ts#L462)）关开关后 `allRemoteStatus()` 与 `readRemoteBoard()` 直接返回空数组，桌面端停止轮询并隐藏看板远程任务（仅 CLI 指定 `machine:id` 仍可转发查询/收尾）。

## 3. 项目接入体检与一键接入 AI

- **项目接入体检**（[src/core/project-check.ts:81-167](../../src/core/project-check.ts#L81-L167)、[src/core/project-check-run.ts:15-78](../../src/core/project-check-run.ts#L15-L78)）：
  - `xagents project add` 自动跑 `--quick` 静态体检（`git`、未提交改动、`.gitignore` 忽略副本目录、只检查文件名的疑似密钥扫描、`setup`、`verify`）；
  - 完整 `checkProject()` 在项目体检锁内先调用 `cleanStaleChecks()` 清掉残留 `xa-check/*` 临时副本/分支，再建临时 worktree 实跑 `setup` 和 `verify`，记录项目 `baseline`。
- **一键接入 5 家 AI**（[src/core/connect.ts:56-173](../../src/core/connect.ts#L56-L173)）：
  - 统一管理 `claude`（`~/.claude/rules/xagents.md`）、`codex`（`~/.codex/AGENTS.md`）、`grok`（共用 Claude 规则）、`cursor`（`~/.cursor/rules/xagents.mdc`）、`dsh`（`~/.dsh/AGENTS.md`）；
  - 全程用 `O_NOFOLLOW` 防软链接逃逸，写入前核对 inode/dev/mode/bytes 防并发篡改，并先备份原文件进系统废纸篓；对共享文件维护 `<!-- xagents:begin ... -->` 标记区块，撤回可逐字节还原主人原有内容。
