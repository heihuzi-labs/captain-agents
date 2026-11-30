# 子系统：桌面应用安全架构、单向视图流、在线更新与打包

> 对应总览：[docs/overview.md](../overview.md)。本模块负责 Electron 渲染隔离、只读视图推送、签名更新双源容灾与打包 AST 守卫。

## 1. Electron 进程安全边界与动作分发

- **窗口与会话隔离**（[app/main/security.ts:5-43](../../app/main/security.ts#L5-L43)）：
  - `securePreferences` 强制 `contextIsolation: true`、`sandbox: true`、`nodeIntegration: false`、`webSecurity: true`（见 [app/main/security.ts:6](../../app/main/security.ts#L6)），绑定独立分区 `persist:xa-desktop`；
  - 生产 CSP `connect-src 'none'`，拒绝全部权限请求与未知页面导航，仅允许经 `httpsLink()` 校验后的外链交给系统浏览器打开；
  - 本地图标走自定义只读协议 `xa-icon://`（[app/main/index.ts:208](../../app/main/index.ts#L208)），严格限定在 `~/.xagents/icons/` 内且禁用符号链接逃逸。
- **Preload 冻结白名单与主进程校验**（[app/preload/index.ts:65](../../app/preload/index.ts#L65)、[app/shared/ipc.ts:8](../../app/shared/ipc.ts#L8)、[app/main/actions.ts:34-295](../../app/main/actions.ts#L34-L295)）：
  - 渲染进程只拿到冻结对象 `window.xa`；所有 IPC 先过 `trustedSender()`（[app/main/security.ts:10-27](../../app/main/security.ts#L10-L27)，含 Windows 短路径 `samePage()` 兼容），再由 `actions.ts` 做参数清洗、同任务并发锁与刷新冷却限制；
  - 仅在**打开**「多台电脑」总开关（[app/main/index.ts:223](../../app/main/index.ts#L223)、[app/main/actions.ts:144](../../app/main/actions.ts#L144)，关闭不弹）与**接受指挥端配对** `machinesAccept`（[app/main/index.ts:308](../../app/main/index.ts#L308)、[app/main/actions.ts:200-203](../../app/main/actions.ts#L200-L203)）时由主进程弹出原生 `dialog.showMessageBox`（[app/main/index.ts:217-219](../../app/main/index.ts#L217-L219)）确认；取消配对 `machinesRevoke`（[app/main/actions.ts:204](../../app/main/actions.ts#L204)）与移除电脑 `machinesRemove`（[app/main/actions.ts:198](../../app/main/actions.ts#L198)）直接执行。

## 2. 单向视图流与 UI 规范守卫

- **单向数据流**：`watchRegistry()`（[app/main/watch.ts:11-48](../../app/main/watch.ts#L11-L48)）监听 `~/.xagents/` 变更后调用纯只读 `buildView()`（[src/core/view.ts:29-229](../../src/core/view.ts#L29-L229)）推送整份 `View`；渲染入口 [app/renderer/App.tsx:19](../../app/renderer/App.tsx#L19) 通过 `shareView()` 结构共享并驱动看板 / 协作 / 历史 / 表现 4 个页面及详情与设置弹窗（Windows 自动隐藏多台电脑设置页）。
- **纯文字排版与规范机械守卫**：
  - 选手汇报、留言、群聊发言一律走零依赖组件 `RichText`（[app/renderer/ui/RichText.tsx:53](../../app/renderer/ui/RichText.tsx#L53)），只识别标题/列表/围栏代码/行内代码/加粗，其余 HTML、链接与图片标记均作为纯文本节点渲染。
  - [test/ui-spec.test.ts:1-192](../../test/ui-spec.test.ts#L1-L192) 在 `npm test` 强制检验：浅/深色 `tokens.css` 对比度 `>= 4.5:1`，页面禁止原生 `<img>`/`<dialog>`/`type="checkbox"`/`confirm`/`alert` 及硬编码颜色与非 token 像素值，所有 `app/renderer/ui/index.ts` 导出与 CSS 变量必须登记在 [docs/ui-spec.md](../ui-spec.md)。

## 3. 签名在线更新与双源容灾

- **配置与信任模型**（[release/config.json:1-22](../../release/config.json#L1-L22)、[app/main/update-feed.ts:61-87](../../app/main/update-feed.ts#L61-L87)）：
  - 更新清单优先请求 `https://download.heihuzi.ai/captain-agents/stable/latest-v2.json`，备用 GitHub Releases；`verifyFeed()` 使用内置公钥对清单原始 UTF-8 字节做 Ed25519 验签（限制清单 `<= 128 KiB`、安装包 `<= 1 GiB`、`minimumVersion` 检查）。
- **下载容灾与边界**（[app/main/update-download.ts:11-175](../../app/main/update-download.ts#L11-L175)、[app/main/updater.ts:5-108](../../app/main/updater.ts#L5-L108)）：
  - 清单验签通过后将清单声明的包地址写入 `signedAssets`（动态授权新存储源，无需重编译客户端），重定向跳转仍受 `updateHosts()` 固定主机白名单约束；
  - 下载按 **阿里云北京桶 → GitHub Releases** 顺序容灾（60s 无进展或 20s 后预计超 10 分钟自动切源，全失败回退首个慢源再试）；注意 `httpsFetch` 直连 `node:https`（`agent: false`），尚无系统代理适配逻辑。
- **双平台校验与安装**：
  - **macOS**（[app/main/update-install.ts:18-146](../../app/main/update-install.ts#L18-L146)）：用 `original-fs` 避开 Electron `app.asar` 透明拦截，验 `codesign --verify --deep --strict` 与版本号后，退出应用时由独立 `restart.sh` 将旧包送废纸篓并替换。
  - **Windows**（[app/main/update-windows.ts:16-76](../../app/main/update-windows.ts#L16-L76)、[build/installer.nsh:3-37](../../build/installer.nsh#L3-L37)）：校验 PE `RT_VERSION` 与 SHA-256 后静默拉起 NSIS 安装器；重启前主进程先跑 `windowsUpdateBlocker()`（[app/main/update-runtime.ts:24-32](../../app/main/update-runtime.ts#L24-L32)、[app/main/update-runtime.ts:55](../../app/main/update-runtime.ts#L55)）拦截活跃 `jobs`/`chats`/`teams`，不会直接退出拉起安装器；[build/installer.nsh:3-37](../../build/installer.nsh#L3-L37) 的 `customCheckAppRunning` 宏再用原生 `nsProcess` 插件替换默认 PowerShell 进程检查且绝不强杀。
  - **发版上传**：[scripts/release/publish-store.mjs:13-156](../../scripts/release/publish-store.mjs#L13-L156) 上传包和签名清单到北京 OSS 桶。

## 4. 打包流水线与 AST 静态守卫

- `scripts/pack.mjs`（[scripts/pack.mjs:8-35](../../scripts/pack.mjs#L8-L35)）串行执行：`electron-vite build` → `prepare-platform.mjs`（展开 pnpm 平台运行时到外部资源并拒绝符号链接）→ `check-desktop-bundle.mjs`（用 Rollup `parseAst` 扫 `out/main` 与 `out/preload`，只放行 `src/core/native-windows.ts:28` 的 `koffi` 动态加载）→ `electron-builder` + `after-pack.cjs` 核对 `Resources/platform/` 完整性（由 [test/package.test.ts:71-170](../../test/package.test.ts#L71-L170) 守护）。
