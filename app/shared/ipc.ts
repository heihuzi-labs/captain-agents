import type { View } from '../../src/core/view-types.ts';
import type { VendorsPolicy, WorkersPolicy } from '../../src/core/policy.ts';
import type { Appearance, Limits, Storage } from '../../src/core/settings.ts';
import type { ConnectAi, ConnectStatus } from '../../src/core/intro.ts';
import type { Effort, Isolation } from '../../src/core/roster.ts';

// 唯一的 IPC 白名单；没有通用文件、命令或任意 IPC 入口。
export const channels = {
  cliStatus: 'xa:cli-status', cliInstall: 'xa:cli-install', places: 'xa:places', openPlace: 'xa:open-place',
  appInfo: 'xa:app-info', onUpdate: 'xa:update', updateCheck: 'xa:update-check',
  updateDownload: 'xa:update-download', updateRestart: 'xa:update-restart', setAutoUpdateCheck: 'xa:auto-update-check',
  getView: 'xa:get-view', view: 'xa:view', open: 'xa:open',
  decide: 'xa:decide', redo: 'xa:redo', stop: 'xa:stop', comment: 'xa:comment',
  teamSay: 'xa:team-say', teamStop: 'xa:team-stop',
  chatCreate: 'xa:chat-create', chatSay: 'xa:chat-say', chatStop: 'xa:chat-stop', chatRename: 'xa:chat-rename',
  settingsGet: 'xa:settings-get', settingsSet: 'xa:settings-set',
  quotaRefresh: 'xa:quota-refresh', copyIntro: 'xa:copy-intro',
  connectStatus: 'xa:connect-status', connect: 'xa:connect', disconnect: 'xa:disconnect',
  networkAllowed: 'xa:network-allowed',
  machinesAllowed: 'xa:machines-allowed', machinesList: 'xa:machines-list', machinesPairingText: 'xa:machines-pairing-text', machinesCopy: 'xa:machines-copy',
  machinesAdd: 'xa:machines-add', machinesCheck: 'xa:machines-check', machinesRemove: 'xa:machines-remove', machinesAccept: 'xa:machines-accept', machinesRevoke: 'xa:machines-revoke',
  modelsRefresh: 'xa:models-refresh', modelsKeep: 'xa:models-keep', modelsAdd: 'xa:models-add',
} as const;
export type UpdateState =
  | { phase: 'off'; reason: string }
  | { phase: 'idle'; checked: string | null }
  | { phase: 'checking' }
  | { phase: 'available'; version: string; notes: string; size: number }
  | { phase: 'downloading'; version: string; received: number; size: number }
  | { phase: 'ready'; version: string }
  | { phase: 'error'; message: string };
export type CliStatus = 'installed' | 'missing' | 'other' | 'unavailable';
// 程序装在哪、数据（登记处）放在哪：只供设置页显示和“打开文件夹”。
export type Places = { app: string; data: string };
export type AppInfo = { version: string; update: UpdateState; autoCheck: boolean };
// team：通知点开时跳到小队。只把目标交给窗口，界面怎么打开由看板那件活接。
export type Destination = { kind: 'job' | 'batch' | 'team' | 'chat'; id: string } | { kind: 'settings' };
export const defaultColumns = { running: '#2f6bd8', attention: '#64748b', done: '#2c8a55' };
export type Settings = { keepAwake: boolean; notifications: boolean; appearance: Appearance; storage: Storage; limits: Limits; columns?: Record<string, string>; openAtLogin: boolean; workers: WorkersPolicy; vendors: VendorsPolicy; networkAllowed: boolean; machinesAllowed: boolean };
// archivedProjects：整份归档名单替换。界面从 View.projects[].archived 算出名单再交过来，不从设置里读这份名单。
// 联网、多台电脑两个总开关不走补丁，只能用下面专门的函数。
export type SettingsPatch = Partial<Omit<Settings, 'workers' | 'vendors' | 'networkAllowed' | 'machinesAllowed'>> & { workers?: WorkersPolicy; vendors?: Partial<VendorsPolicy>; archivedProjects?: string[] };
// 多台电脑（docs/design-machines.md）：address 是这台给别人连的地址，后面带着这台远程登录的身份（主机公钥），空的表示还没打开系统远程登录；machines 是这台能派活过去的，commanders 是能派活到这台的。
export type MachinesInfo = { address: string; machines: { name: string; address: string; fingerprint: string; added: string }[]; commanders: { name: string; added: string }[] };
export type MachineCheck = { name: string; version: string; machinesOn: boolean; selfcheck: { ok: boolean | null; note: string } };
export type XaBridge = {
  // 命令行（docs/design-update.md 第 3 节）：终端里的 xagents 是不是这个应用装的那一份。
  // unavailable：开发版，不提供安装；other：~/.local/bin/xagents 已经有别的（比如开发者自己链到源码目录的）。
  cliStatus(): Promise<CliStatus>;
  // 安装启动脚本；已有别的 xagents 时必须带 replace: true 才替换（界面先让人确认）。返回装完后的状态。
  cliInstall(replace: boolean): Promise<CliStatus>;
  // 位置（docs/ui-spec.md 第 10 节）：两处固定的位置；打开时只收 'app' 或 'data'，窗口传不进路径。
  places(): Promise<Places>;
  openPlace(which: keyof Places): Promise<void>;
  appInfo(): Promise<AppInfo>;
  onUpdate(callback: (state: UpdateState) => void): () => void;
  updateCheck(): Promise<UpdateState>;
  updateDownload(): Promise<void>;
  updateRestart(): Promise<void>;
  setAutoUpdateCheck(on: boolean): Promise<AppInfo>;
  decide(id: string, kind: 'adopt' | 'drop'): Promise<void>;
  redo(id: string): Promise<void>;
  stop(id: string): Promise<void>;
  comment(id: string, text: string): Promise<void>;
  // 主人在小队频道说一句（1–500 字，规则同留言）；收场调用核心的 stopTeam。
  teamSay(id: string, text: string): Promise<void>;
  teamStop(id: string): Promise<void>;
  // 项目群聊（docs/design-team.md 第 16 节）：建群（返回群号）、以主人身份说话、停下正在动手的。
  chatCreate(options: { project: string; title?: string; members: string[] }): Promise<string>;
  chatSay(id: string, text: string): Promise<void>;
  chatStop(id: string): Promise<void>;
  // 改群名（1–100 字，不能含控制字符）。
  chatRename(id: string, title: string): Promise<void>;
  getSettings(): Promise<Settings>;
  setSettings(patch: SettingsPatch): Promise<Settings>;
  // 选手联网（docs/design-network.md）：只有总开关，返回整份新设置；核心校验，不合格报中文原因。
  setNetworkAllowed(on: boolean): Promise<Settings>;
  // 多台电脑总开关（docs/design-machines.md 第 3 节）：只有主人在应用里能开关，Windows 上打不开；打开前主进程弹系统确认框，主人取消时照旧关着；返回整份新设置。
  setMachinesAllowed(on: boolean): Promise<Settings>;
  // 配对：读登记；生成（第一次时）专用钥匙并给出配对文字；把配对文字或这台的地址放进剪贴板（窗口自己没有剪贴板权限）。
  machinesList(): Promise<MachinesInfo>;
  machinesPairingText(): Promise<string>;
  machinesCopy(which: 'pairing' | 'address'): Promise<void>;
  // 指挥的一方：添加电脑或改地址（address 是对方复制来的整段，带着它的身份；第一次连就只认这个身份，试连通过才记下）、再试连、解除配对。
  machinesAdd(name: string, address: string): Promise<MachineCheck>;
  machinesCheck(name: string): Promise<MachineCheck>;
  machinesRemove(name: string): Promise<void>;
  // 被指挥的一方：粘贴对方的配对文字（主进程先弹系统确认框，主人取消回 null；同意后在 authorized_keys 末尾加一行受限的，先备份）、解除配对（删那一行）。
  machinesAccept(text: string): Promise<{ name: string } | null>;
  machinesRevoke(name: string): Promise<void>;
  onOpen(callback: (destination: Destination) => void): () => void;
  // 重新查一遍各家额度；不收参数。刚刷新过或正在刷新时会报错，说明原因。
  refreshQuota(): Promise<void>;
  // 把给其他 AI 的对接提示词（src/core/intro.ts 那一份）放进剪贴板；不收参数，窗口复制不了别的内容。
  copyIntro(): Promise<void>;
  // 接入 AI（docs/design-connect.md）：读各家状态；接入或撤下一家，参数只认 CONNECT_AIS 里的名字，返回各家的新状态。
  connectStatus(): Promise<ConnectStatus[]>;
  connect(ai: ConnectAi): Promise<ConnectStatus[]>;
  disconnect(ai: ConnectAi): Promise<ConnectStatus[]>;
  // 选手模型（docs/design-models.md）：重新问各家有哪些模型；这一家保留哪些模型（整份替换，只认名单里的或已有的）。
  modelsRefresh(channel?: Isolation): Promise<void>;
  // 整份替换时遗漏手动模型会保持原状态；dropManual 明确取消保留，仍保留历史记录。
  modelsKeep(channel: string, models: string[], dropManual?: string[]): Promise<void>;
  // 只有 Codex 通道能手动添加；不问接口，不提供快速版。
  modelsAdd(channel: string, model: string, efforts: Effort[]): Promise<void>;
  getView(): Promise<View>;
  onView(callback: (view: View) => void): () => void;
};
