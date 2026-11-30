import { activeModelChannels, refreshModelsWithBaseline, readModelsCache } from '../../src/core/models.ts';
import { listedProviders } from '../../src/core/listed.ts';
import { modelsRefresher, modelsRefreshHandler, modelsKeepHandler, modelsAddHandler, modelsScheduler } from './models.ts';
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, Notification, nativeTheme, protocol, screen, session, shell } from 'electron';
import { connect, connectArgument, connectStatus, disconnect } from '../../src/core/connect.ts';
import { INTRO_TEXT } from '../../src/core/intro.ts';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { desktopPath, paths } from '../../src/core/paths.ts';
import { buildView } from '../../src/core/view.ts';
import { channels } from '../shared/ipc.ts';
import { readJob } from '../../src/core/job.ts';
import { decide, requestRedo } from '../../src/core/decide.ts';
import { stop } from '../../src/core/commands.ts';
import { addComment, cleanComment } from '../../src/core/comments.ts';
import { createChat, renameChat, sayInChat } from '../../src/core/chat.ts';
import { stopChat } from '../../src/core/chat-engine.ts';
import { sayInTeam, stopTeam } from '../../src/core/team.ts';
import { readSettings, writeSettings, setNetworkAllowed, setMachinesAllowed, readMachinesAllowed, keepModels, addModel, loadConfiguredRoster } from '../../src/core/settings.ts';
import { addMachine, allRemoteStatus, checkMachine, localAddress, pairingText, parsePairing, readRegistry, removeMachine } from '../../src/core/machines.ts';
import { pairCommander, unpairCommander } from '../../src/core/remote.ts';
import { queryQuota, quotaNeedsRefresh } from '../../src/core/quota.ts';
import type { View } from '../../src/core/view-types.ts';
import type { Destination, CliStatus } from '../shared/ipc.ts';
import { applyAppearance, syncBackground, titleBarOverlay, windowBackground } from './appearance.ts';
import { jobActions, quotaRefreshHandler, quotaRefresher, settingsActions, teamActions, chatActions, machinesActions } from './actions.ts';
import { noticeTitle, notificationTracker } from './notifications.ts';
import type { Notice } from './notifications.ts';
import { createTray } from './tray.ts';
import { readIcon } from './icons.ts';
import { migrateIcons } from '../../src/core/icons.ts';
import { httpsLink, securePreferences, secureSession, trustedSender, windowPartition } from './security.ts';
import { loadBounds, saveBounds } from './window-state.ts';
import { watchRegistry } from './watch.ts';
import { startDesktop } from './startup.ts';
import { slimScheduler, SLIM_FIRST_MS } from './slim.ts';
import { refreshSelfcheck } from '../../src/core/selfcheck.ts';
import { slimOld } from '../../src/core/slim.ts';
import { remotePoller } from './remote-poll.ts';
// Electron 自带的“原始文件函数”：不把路径里的 .asar 当虚拟目录（更新包里有 app.asar，见 update-install.ts）。
import originalFs from 'original-fs';
import { desktopUpdater } from './update-runtime.ts';
import { cliLauncherStatus, installCliLauncher, refreshCliLauncher } from './cli-launcher.ts';
import { updateActions } from './updater.ts';
import type { Updater } from './updater.ts';

declare const __XA_DEVELOPMENT__: boolean;
declare const __XA_UPDATE_FEED__: string;
declare const __XA_UPDATE_PUBLIC_KEY__: string;
declare const __XA_UPDATE_HOSTS__: string[];
protocol.registerSchemesAsPrivileged([{ scheme: 'xa-icon', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
app.setName('派活工作台');
// Windows：系统通知要认得出是哪个应用才弹得出来，用和安装包一致的应用标识。
if (process.platform === 'win32') app.setAppUserModelId('app.xagents.desk');
process.env.PATH = desktopPath(process.env.PATH);
// 安装脚本请旧进程退出时，也走 before-quit 保存窗口位置、停止定时清理。
process.once('SIGTERM', () => app.quit());
// 冒烟测试的 Electron 用户数据也与真实应用隔离；生产不设置这个变量。
if (process.env.XAGENTS_USER_DATA) app.setPath('userData', process.env.XAGENTS_USER_DATA);
let window: BrowserWindow | null = null;
let opening: Promise<void> | undefined;
let closeWatch: (() => void) | undefined;
let modelSchedule: ReturnType<typeof modelsScheduler> | undefined;
let quotaTimer: ReturnType<typeof setInterval> | undefined;
const QUOTA_EVERY_MS = 15 * 60_000;
let slimmer: ReturnType<typeof slimScheduler> | undefined, selfchecker: ReturnType<typeof slimScheduler> | undefined;
let remoteJobs: ReturnType<typeof remotePoller> | undefined;
let updater: Updater | undefined;
let saving = Promise.resolve();
let exiting = false;
let tray: ReturnType<typeof createTray> | undefined;
let pendingOpen: Destination | undefined;
let track: Awaited<ReturnType<typeof notificationTracker>> | undefined;
let notificationWork = Promise.resolve();
const liveNotifications = new Set<Notification>();
const e2eNotices: Notice[] | undefined = process.env.XAGENTS_E2E === '1' ? [] : undefined;
// 冒烟测试在后台跑：窗口照常创建、绘制和截图，但不显示到屏幕上，程序坞里也不出图标，免得打扰正在用电脑的人。
const e2eHidden = process.env.XAGENTS_E2E === '1';
if (e2eHidden) app.dock?.hide();
function reveal(target?: Destination) {
  if (target) pendingOpen = target;
  void openWindow().then(() => {
    if (pendingOpen && window && !window.webContents.isLoadingMainFrame()) {
      window.webContents.send(channels.open, pendingOpen); pendingOpen = undefined;
    }
  }).catch(console.error);
}
const readDesktopView = buildView;
function publish(view: View) {
  tray?.update(view);
  if (window && !window.isDestroyed()) window.webContents.send(channels.view, view);
  if (track) notificationWork = track(view).catch(console.error);
}
function sendNotice(notice: Notice) {
  if (e2eNotices) { e2eNotices.push(notice); return; }
  if (!Notification.isSupported()) return;
  const notification = new Notification({ title: noticeTitle(notice), body: notice.body });
  liveNotifications.add(notification);
  notification.on('click', () => reveal(notice.target));
  notification.on('close', () => liveNotifications.delete(notification));
  notification.on('failed', () => liveNotifications.delete(notification));
  notification.show();
}
// 构建时折叠为 false，运行构建产物时也不能靠环境变量切回开发服务器。
const devUrl = __XA_DEVELOPMENT__ && !app.isPackaged ? process.env.ELECTRON_RENDERER_URL : undefined;
if (devUrl) {
  const url = new URL(devUrl);
  if (url.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('开发页面必须来自本机 Vite');
}
const pageFile = join(import.meta.dirname, '../renderer/index.html');
const pageUrl = devUrl ? new URL(devUrl).href : pathToFileURL(pageFile).href;

// 红黄绿按钮：随顶栏（48px，见 docs/ui-spec.md 第 11 节和 tokens.css 的 --topbar-h）垂直居中；y 是按钮组上沿，按钮约 14px 高。
const TRAFFIC_LIGHTS = { x: 18, y: 16 };

async function openWindow() {
  if (window && !window.isDestroyed()) {
    if (window.isMinimized()) window.restore();
    if (!e2eHidden) { window.show(); window.focus(); }
    return;
  }
  if (opening) return opening;
  opening = (async () => {
    const bounds = await loadBounds(app.getPath('userData'));
    if (bounds.x !== undefined && bounds.y !== undefined && !screen.getAllDisplays().some(display => {
      const area = display.workArea;
      return bounds.x! < area.x + area.width && bounds.x! + bounds.width > area.x && bounds.y! < area.y + area.height && bounds.y! + bounds.height > area.y;
    })) { delete bounds.x; delete bounds.y; }
    // 顶栏就是标题栏。macOS：左上角留红黄绿按钮；Windows：右上角三个窗口按钮由系统画在顶栏上，不显示菜单栏。
    const chrome = process.platform === 'win32'
      ? { titleBarStyle: 'hidden' as const, titleBarOverlay: titleBarOverlay(nativeTheme.shouldUseDarkColors), autoHideMenuBar: true }
      : { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: TRAFFIC_LIGHTS };
    const current = new BrowserWindow({ ...bounds, minWidth: 900, minHeight: 600, title: '派活工作台',
      ...chrome, show: false,
      backgroundColor: windowBackground(nativeTheme.shouldUseDarkColors),
      webPreferences: { ...securePreferences, preload: join(import.meta.dirname, '../preload/index.cjs'), partition: windowPartition } });
    window = current;
    // 留给页面处理，防止默认菜单的 Cmd+R（Windows 上是 Ctrl+R）先把整个窗口重载。
    current.webContents.on('before-input-event', (_event, input) => {
      const modifier = process.platform === 'win32' ? input.control : input.meta;
      current.webContents.setIgnoreMenuShortcuts(modifier && ['1', '2', '3', '4', 'r'].includes(input.key.toLowerCase()));
    });
    current.webContents.on('will-navigate', event => event.preventDefault());
    current.webContents.on('will-redirect', event => event.preventDefault());
    current.webContents.on('will-attach-webview', event => event.preventDefault());
    current.webContents.setWindowOpenHandler(({ url }) => {
      const external = httpsLink(url);
      if (external) void shell.openExternal(external).catch(console.error);
      return { action: 'deny' };
    });
    if (!e2eHidden) current.once('ready-to-show', () => current.show());
    current.on('close', event => {
      if (exiting) return;
      event.preventDefault(); current.hide();
      const normal = current.getNormalBounds();
      saving = saving.then(() => saveBounds(app.getPath('userData'), normal)).catch(console.error);
    });
    current.on('closed', () => { if (window === current) window = null; });
    if (devUrl) await current.loadURL(pageUrl); else await current.loadFile(pageFile);
  })().finally(() => { opening = undefined; });
  return opening;
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { void app.whenReady().then(openWindow).catch(console.error); });
  app.on('activate', () => { void openWindow().catch(console.error); });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  app.on('before-quit', event => {
    closeWatch?.();
    modelSchedule?.stop();
    if (quotaTimer) clearInterval(quotaTimer);
    slimmer?.stop();
    selfchecker?.stop();
    remoteJobs?.stop();
    updater?.stop();
    tray?.destroy(); tray = undefined;
    if (!exiting) {
      event.preventDefault(); exiting = true;
      if (window && !window.isDestroyed()) {
        const bounds = window.getNormalBounds();
        saving = saving.then(() => saveBounds(app.getPath('userData'), bounds)).catch(console.error);
      }
      void Promise.all([saving, notificationWork]).finally(() => app.quit());
    }
  });
  void app.whenReady().then(async () => {
    // 命令行启动脚本：没装的自动装上，应用换了位置的跟着改；出错只记日志，不影响启动。
    if (app.isPackaged) await refreshCliLauncher().catch(console.error);
    await loadConfiguredRoster();
    await migrateIcons().catch(console.error);
    applyAppearance(nativeTheme, (await readSettings()).appearance);
    nativeTheme.on('updated', () => syncBackground(nativeTheme, window));
    // 自动清理旧日志：冒烟测试（XAGENTS_E2E=1）里不跑。清理后账目变了，重新发一份看板数据；出错只写日志。
    if (!e2eHidden) {
      slimmer = slimScheduler({ run: async () => { if ((await slimOld()).jobs.length) publish(await readDesktopView()); }, onError: console.error });
      slimmer.start();
      // 开着多台电脑时补做隔离自检：别的电脑派活过来只读这台的自检缓存（一天有效），远程会话里自己跑不了。
      // 启动 1 分钟后看一次，之后每小时看一次，要重做时才做（refreshSelfcheck）；打开开关时立刻看一次。
      selfchecker = slimScheduler({ run: async () => { if (await refreshSelfcheck({ on: readMachinesAllowed })) publish(await readDesktopView()); }, onError: console.error }, SLIM_FIRST_MS, 3600_000);
      selfchecker.start();
      // 别的电脑上从这台派去的活：后台去问，结果写进登记处的缓存，看板跟着文件刷新（冒烟测试里不连）。
      remoteJobs = remotePoller({ fetch: allRemoteStatus, onError: console.error });
      remoteJobs.start();
    }
    const isolated = session.fromPartition(windowPartition);
    secureSession(isolated, devUrl);
    isolated.protocol.handle('xa-icon', async request => {
      if (request.method !== 'GET') return new Response(null, { status: 405 });
      try { return new Response(await readIcon(request.url, paths().home), { headers: { 'Content-Type': 'image/png', 'X-Content-Type-Options': 'nosniff' } }); }
      catch { return new Response(null, { status: 404 }); }
    });
    const actions = jobActions({ readJob, decide, requestRedo, stop, comment: addComment, checkComment: cleanComment });
    const chatBridge = chatActions({ create: createChat, say: sayInChat, stop: stopChat, rename: renameChat });
    const teamBridge = teamActions({ say: sayInTeam, stop: stopTeam, checkText: cleanComment });
    // 让别的电脑能碰这台的两处（打开多台电脑、配对）先由主进程弹系统确认框：窗口里的代码伪造不了，也跳不过（docs/ui-spec.md 第 10 节）。
    const confirmBox = async (message: string, detail: string, ok: string) => {
      const options = { type: 'warning' as const, message, detail, buttons: ['取消', ok], defaultId: 0, cancelId: 0, noLink: true };
      const { response } = window && !window.isDestroyed() ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
      return response === 1;
    };
    const settings = settingsActions({ readSettings, writeSettings, setNetworkAllowed, setMachinesAllowed,
      confirmMachines: () => confirmBox('打开多台电脑？', '打开后，这台能派活到配对过的电脑，配对过的电脑也能派活到这台。配对要你在两台电脑上各点一次。', '打开'),
      getLogin: () => app.getLoginItemSettings().openAtLogin,
      setLogin: value => app.setLoginItemSettings({ openAtLogin: value }),
      setAppearance: value => applyAppearance(nativeTheme, value, window),
      storageChanged: () => { void slimmer?.now(); },
      machinesChanged: on => { if (on) void selfchecker?.now(); void remoteJobs?.now(); },
    }, async () => publish(await readDesktopView()));
    const models = modelsRefresher({ query: channel => refreshModelsWithBaseline(undefined, channel ? { channel } : undefined), readCache: readModelsCache }, async () => publish(await readDesktopView()));
    const quota = quotaRefresher({ query: () => queryQuota() }, async () => publish(await readDesktopView()));
    const guard = (event: Electron.IpcMainInvokeEvent) => {
      if (!trustedSender(event, window, pageUrl)) throw new Error('不允许的请求来源。');
    };
    updater = await desktopUpdater({
      development: __XA_DEVELOPMENT__, packaged: app.isPackaged,
      feed: __XA_UPDATE_FEED__, publicKey: __XA_UPDATE_PUBLIC_KEY__, hosts: __XA_UPDATE_HOSTS__,
      version: app.getVersion(), platform: process.platform, arch: process.arch,
      executable: process.execPath, userData: app.getPath('userData'), quit: () => app.quit(),
      files: originalFs.promises,
      publish: state => { if (window && !window.isDestroyed()) window.webContents.send(channels.onUpdate, state); },
    });
    const updates = updateActions(updater);
    // 命令行启动脚本：开发版不提供；参数只认一个开关，路径都由后台自己定，窗口传不进来。
    const cliStatus = async (): Promise<CliStatus> => app.isPackaged ? cliLauncherStatus() : 'unavailable';
    ipcMain.handle(channels.cliStatus, (event, ...args: unknown[]) => { guard(event); if (args.length) throw new Error('读取命令行状态不需要参数。'); return cliStatus(); });
    // 位置：只有两处固定的位置（程序所在的文件夹、登记处），窗口传不进路径。
    const places = () => ({ app: dirname(process.execPath), data: paths().home });
    ipcMain.handle(channels.places, (event, ...args: unknown[]) => { guard(event); if (args.length) throw new Error('读取位置不需要参数。'); return places(); });
    ipcMain.handle(channels.openPlace, async (event, ...args: unknown[]) => {
      guard(event);
      if (args.length !== 1 || (args[0] !== 'app' && args[0] !== 'data')) throw new Error('只能打开程序或数据所在的文件夹。');
      const failed = await shell.openPath(places()[args[0]]);
      if (failed) throw new Error(failed);
    });
    ipcMain.handle(channels.cliInstall, async (event, ...args: unknown[]) => {
      guard(event);
      if (args.length !== 1 || typeof args[0] !== 'boolean') throw new Error('安装命令行只能接收一个开关。');
      if (!app.isPackaged) throw new Error('开发版不安装命令行。');
      await installCliLauncher({ replace: args[0] });
      return cliStatus();
    });
    for (const action of ['appInfo', 'updateCheck', 'updateDownload', 'updateRestart', 'setAutoUpdateCheck'] as const) {
      ipcMain.handle(channels[action], (event, ...args: unknown[]) => { guard(event); return updates[action](args); });
    }
    ipcMain.handle(channels.getView, async (event, ...args: unknown[]) => {
      guard(event);
      if (args.length) throw new Error('读取看板不需要参数。');
      const view = await readDesktopView();
      if (pendingOpen) {
        window?.webContents.send(channels.open, pendingOpen); pendingOpen = undefined;
      }
      return view;
    });
    for (const action of ['decide', 'redo', 'stop', 'comment'] as const) ipcMain.handle(channels[action], async (event, ...args: unknown[]) => {
      guard(event); await actions(action, args);
    });
    ipcMain.handle(channels.chatCreate, async (event, ...args: unknown[]) => { guard(event); return chatBridge('create', args); });
    ipcMain.handle(channels.chatSay, async (event, ...args: unknown[]) => { guard(event); await chatBridge('say', args); });
    ipcMain.handle(channels.chatStop, async (event, ...args: unknown[]) => { guard(event); await chatBridge('stop', args); });
    ipcMain.handle(channels.chatRename, async (event, ...args: unknown[]) => { guard(event); await chatBridge('rename', args); });
    ipcMain.handle(channels.teamSay, async (event, ...args: unknown[]) => { guard(event); await teamBridge('say', args); });
    ipcMain.handle(channels.teamStop, async (event, ...args: unknown[]) => { guard(event); await teamBridge('stop', args); });
    ipcMain.handle(channels.modelsRefresh, modelsRefreshHandler(models, event => trustedSender(event, window, pageUrl)));
    ipcMain.handle(channels.modelsKeep, modelsKeepHandler({ keep: keepModels }, async () => { await loadConfiguredRoster(); publish(await readDesktopView()); }, event => trustedSender(event, window, pageUrl)));
    ipcMain.handle(channels.modelsAdd, modelsAddHandler({ add: addModel }, async () => { await loadConfiguredRoster(); publish(await readDesktopView()); }, event => trustedSender(event, window, pageUrl)));
    ipcMain.handle(channels.quotaRefresh, quotaRefreshHandler(quota, event => trustedSender(event, window, pageUrl)));
    // 复制对接提示词：只写固定的那一份，不收参数；窗口自己没有剪贴板权限（security.ts 拒绝一切权限请求）。
    ipcMain.handle(channels.copyIntro, (event, ...args: unknown[]) => { guard(event); if (args.length) throw new Error('复制对接提示词不需要参数。'); clipboard.writeText(INTRO_TEXT); });
    ipcMain.handle(channels.connectStatus, (event, ...args: unknown[]) => { guard(event); if (args.length) throw new Error('读取接入状态不需要参数。'); return connectStatus(); });
    ipcMain.handle(channels.connect, (event, ...args: unknown[]) => { guard(event); return connect(connectArgument(args)); });
    ipcMain.handle(channels.disconnect, (event, ...args: unknown[]) => { guard(event); return disconnect(connectArgument(args)); });
    ipcMain.handle(channels.settingsGet, (event, ...args: unknown[]) => { guard(event); return settings.get(args); });
    ipcMain.handle(channels.settingsSet, (event, ...args: unknown[]) => { guard(event); return settings.set(args); });
    ipcMain.handle(channels.networkAllowed, (event, ...args: unknown[]) => { guard(event); return settings.allowNetwork(args); });
    ipcMain.handle(channels.machinesAllowed, (event, ...args: unknown[]) => { guard(event); return settings.allowMachines(args); });
    // 多台电脑：应用自己不开端口，只经系统远程登录连出去；钥匙放 ~/.ssh，窗口拿不到钥匙内容，只拿得到公开部分组成的配对文字。
    const machines = machinesActions({
      list: async () => {
        const registry = await readRegistry();
        // 没打开系统远程登录时读不到这台的身份，地址留空，界面据此提示主人先打开。
        return { address: await localAddress().catch(() => ''), machines: registry.machines.map(m => ({ name: m.name, address: m.address, fingerprint: m.fingerprint, added: m.added })), commanders: registry.commanders.map(c => ({ name: c.name, added: c.added })) };
      },
      pairingText, address: localAddress, copy: text => clipboard.writeText(text),
      add: async (name, address) => (await addMachine(name, address)).hello, check: checkMachine, remove: removeMachine,
      accept: pairCommander, revoke: unpairCommander,
      pairingName: text => parsePairing(text).name,
      confirmPair: name => confirmBox(`让 ${name} 派活到这台？`, `会在 ~/.ssh/authorized_keys 末尾加一行受限的钥匙，原文件先备份到废纸篓。${name} 送来的准备、验收命令会在这台的隔离外面跑，只和自己的电脑配对。`, '配对'),
    }, async () => { publish(await readDesktopView()); void remoteJobs?.now(); });
    for (const [channel, action] of [[channels.machinesList, machines.list], [channels.machinesPairingText, machines.pairingText], [channels.machinesCopy, machines.copy],
      [channels.machinesAdd, machines.add], [channels.machinesCheck, machines.check], [channels.machinesRemove, machines.remove],
      [channels.machinesAccept, machines.accept], [channels.machinesRevoke, machines.revoke]] as const) {
      ipcMain.handle(channel, (event, ...args: unknown[]) => { guard(event); return action(args); });
    }
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { label: '派活工作台', submenu: [{ label: '设置…', accelerator: 'CmdOrCtrl+,', click: () => reveal({ kind: 'settings' }) }, { type: 'separator' }, { label: '退出', role: 'quit' }] },
      { label: '编辑', submenu: [{ label: '撤销', role: 'undo' }, { label: '重做', role: 'redo' }, { type: 'separator' }, { label: '剪切', role: 'cut' }, { label: '复制', role: 'copy' }, { label: '粘贴', role: 'paste' }, { label: '全选', role: 'selectAll' }] },
      { label: '窗口', submenu: [{ label: '最小化', role: 'minimize' }, { label: '关闭窗口', role: 'close' }] },
    ]));
    tray = createTray(reveal, () => app.quit());
    if (e2eNotices) Object.defineProperty(globalThis, '__xaE2E', { value: { notices: e2eNotices, tray: () => tray?.inspect() }, configurable: true });
    await startDesktop({
      openWindow,
      startNotifications: async () => { track = await notificationTracker(app.getPath('userData'), sendNotice); },
      startWatching: async () => { closeWatch = await watchRegistry(() => !exiting, publish, console.error, readDesktopView, undefined, true); },
      refresh: async () => { publish(await readDesktopView()); await notificationWork; },
      onError: console.error,
    });
    updater.start();
    if (!e2eHidden) {
      modelSchedule = modelsScheduler({
        readCache: readModelsCache,
        activeChannels: async () => activeModelChannels(await listedProviders(), await readSettings()),
      }, models, console.error);
      modelSchedule.start();
    }
    // 应用开着时每 15 分钟查一次额度；启动时有活跃厂商缺缓存或超过 15 分钟也查一次（冒烟测试里不查）。
    quotaTimer = setInterval(() => { void quota.auto(console.error); }, QUOTA_EVERY_MS);
    if (!e2eNotices && await quotaNeedsRefresh(QUOTA_EVERY_MS)) void quota.auto(console.error);
  }).catch(error => { console.error(error); app.quit(); });
}
