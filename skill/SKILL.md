---
name: xagents
description: 用派活工作台（xagents）把目标清楚的实现、修复、审查初筛或代码调研派给本机 Codex、Grok、Cursor 命令行（以及借 Codex 跑的 DeepSeek）去做，负责人只管拆活、审查、验收和记录决定。派活、查进度、查额度、隔离自检、验收、打分、采用或放弃时用。
---

## 什么时候用

- 有目标清楚的实现、修复、审查初筛、代码调研，可以交给本机的 Codex、Grok 命令行、Cursor 命令行、借 Codex 跑的 DeepSeek 去做，自己只管拆活、审查、验收。
- 要查派活工作台里的进度、额度、各家档案，或处理主人在派活工作台应用里的留言和拍板。

## 第一步：先运行 `xagents guide`，读完再动手

`xagents guide` 打印指挥手册精简版（每次都要守的规矩和章节目录），末尾附这台机器现在的情况：主人允许的选手和强度、各家额度、各家档案、手头的活和待办。做到哪一步再用 `xagents guide <节号或标题里的字>` 取那一节，全文用 `xagents guide --all`。怎么派、怎么审、怎么打分、出了故障怎么办，全在手册里，这里不重复。

派出后用后台方式运行一条 `xagents wait <号> [<号> …]` 等到底，返回时会通知你；等的期间不要反复 `status` 查进度。

## 常用命令一览

完整的命令和参数以 `xagents --help` 为准。

- 了解情况：`xagents guide`、`status`、`inbox`、`workers`、`quota`、`report`、`profiles`、`stats`
- 项目管理与体检：`xagents project add|label|archive|unarchive|list|check`
- 派活与跨机：`xagents run`（Mac 上打开「多台电脑」开关后可用 `--on <电脑名>` 跨机派单任务，配套 `xagents machine list|check`、`xagents fetch`）
- 盯进度：`xagents wait`（放后台，一条等到底）、`status`（主人问起时才查）、`stop`、`collect`
- 项目群聊（主力协作）：`xagents chat new|list|log|say|stop|close|clean|wait`
- 搭档审改小队（保留命令行流程）：`xagents team start|status|log|say|round|stop`
- 验收和记录：`xagents verify`、`real`、`adopt`、`drop`、`rate`、`clean`、`slim`
- 主人的留言和拍板：`xagents inbox`、`reply`、`handled`
- 隔离、模型与接入：`xagents selfcheck`、`models [refresh]`、`intro`、`connect`、`login deepseek`

## 平台与策略提示

- Windows 仅支持 Codex 与借 Codex 跑的 DeepSeek（无隔离自检，使用 Codex 自带保护）；macOS 全通道可用且须通过每日隔离自检。
- 主人可在桌面端「设置 → 选手与模型」按 AI 级总开关彻底停用某家 AI（同步跳过其后台查额度与自动查模型）或收窄模型/档位，`--force` 只跳过额度，无法绕过策略与总开关。
