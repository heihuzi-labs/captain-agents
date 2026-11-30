# 选手联网

主人于 2026-10-09 决定：只保留“能联网 / 不能联网”两种，一个总开关管所有项目，打开后网络完全不限，包括本机端口。

2026-10-18 补一条例外：打开后也**连不上本机的 unix 套接字**（只留系统查域名用的 `/private/var/run/mDNSResponder`）。原因是选手能连 `/private/tmp/com.apple.launchd.*/Listeners` 这类钥匙代理，读不到钥匙文件也能借主人的钥匙签名、登录服务器；禁读挡不住连接，两家也都没有单独禁某个连接的设置。查证和实测见 [ssh-agent-2026-10-18.md](research/ssh-agent-2026-10-18.md)。

设置放在 `config.json` 的布尔字段 `networkAllowed`，缺省或写坏都按 `false`。只有主人能在桌面应用“设置 → 联网”中修改，桥上走 `setNetworkAllowed`；普通设置补丁、命令行、负责人和选手都不能改。旧的项目 `network` 设置读取时忽略，保存时丢弃。

派活时读取总开关，开着就在任务里记 `network: true`，题目前附联网说明；关着不写该字段。改设置只影响之后派的活。原有隔离自检保留，继续验证关网时的隔离；联网开着的权限只专门测一项：三种隔离都连不上本机钥匙代理（和关网时那一项一起，本机找不到代理时记“没有可测的代理”，不算失败）。

- **Codex**（macOS）：开着时走 Codex 自带的联网代理：权限表加 `network={enabled=true,domains={"*"="allow"},allow_local_binding=true}`，启动加 `--enable network_proxy`（自检的 `codex sandbox` 同样加）。不开代理时 Codex 把所有外连连同 unix 套接字一起放开（[2026-10-09 实测](research/worker-network-2026-10-09.md) 第 3.1 节），权限表没有办法再收回；代理模式下 unix 套接字一律不放，外网经代理（命令环境里设好 `HTTP_PROXY`、`ALL_PROXY` 等），本机端口照旧能连。代价：不认代理环境变量、直接连外网的程序（如 `ssh` 连远端）连不上。续接时认得出 10-18 以前的老写法，换成新写法。
- **Codex**（Windows）：仍只加 `network={enabled=true}`，不加启动参数（Windows 只用 Codex 自带的保护，见 [design-windows.md](design-windows.md) 第 14 节）。
- **Grok / Cursor**：关着时仍用原来的 srt 命令行和模板。开着时由小启动脚本 `srt-open.ts` 调 srt 0.0.77 的库接口 `wrapWithSandbox`，传入 `sandbox()` 生成的文件设置，省略网络设置；不调用会起代理的 `initialize`。库按 `allowedDomains` 是否存在决定网络限制，macOS 因此生成 `(allow network*)`，文件规则照旧。启动脚本紧跟在这一句后面补上 `(deny network-outbound (remote unix-socket))` 和只放行 mDNSResponder 的一句；找不到正好一处 `(allow network*)` 就不启动。依赖位置按已有 `srtPath()` 解析，启动脚本随任务运行时代码一起快照。

文件读写、密钥、登录文件、钥匙串、环境变量规则一条不变；看管进程出错先停止选手的兜底保留。网络开关不改变各家运行必需的登录方式。

风险：打开后选手能连本机服务（TCP 端口）和外网，主人已知情。
