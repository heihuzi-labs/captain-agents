import { checkChatOptions, cleanChatText, cleanChatTitle } from '../../src/core/chat.ts';
import type { CreateChatOptions } from '../../src/core/chat.ts';
import type { IpcMainInvokeEvent } from 'electron';
import { safeName } from '../../src/core/paths.ts';
import type { MachineCheck, MachinesInfo, Settings, SettingsPatch } from '../shared/ipc.ts';
import { defaultColumns } from '../shared/ipc.ts';
import { validateVendorsPatch, validateWorkersPatch } from '../../src/core/policy.ts';
import { isAppearance, isQuotaStop, LIMIT_CAPS, slimDays } from '../../src/core/settings.ts';
import type { Appearance, SlimDays } from '../../src/core/settings.ts';

// 归档名单：和核心 settings.ts 同一条线（数组、每个是合法项目名、最多 200 个）。名字规则同登记项目。
const PROJECT_NAME = /^[\p{L}\p{N}_-]+$/u;
function archivedProjects(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error('归档名单必须是项目名列表。');
  if (value.length > 200) throw new Error('归档项目最多 200 个。');
  const names: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const name: unknown = value[i];
    if (typeof name !== 'string' || name.length > 64 || name === '.' || name === '..' || !PROJECT_NAME.test(name)) throw new Error('归档项目的名字不合法。');
    names.push(name);
  }
  return names;
}

type Operations = {
  readJob(id: string): Promise<{ id: string }>;
  decide(id: string, kind: 'adopt' | 'drop', note: string, by: 'owner'): Promise<unknown>;
  requestRedo(id: string): Promise<unknown>;
  stop(id: string): Promise<unknown>;
  comment(id: string, text: string, by: 'owner'): Promise<unknown>;
  checkComment(text: unknown): string;
};
// 锁覆盖校验和核心调用；四个通道共用同一个锁集合（同一任务同时只处理一个请求）。
export function jobActions(core: Operations) {
  const pending = new Set<string>();
  return async (action: 'decide' | 'redo' | 'stop' | 'comment', args: unknown[]) => {
    if (args.length !== (action === 'decide' || action === 'comment' ? 2 : 1)) throw new Error('请求参数数量不对。');
    const [id, kind] = args;
    if (typeof id !== 'string' || id.length > 200 || !/^[\p{L}\p{N}_-]+$/u.test(id)) throw new Error('任务号无效。');
    if (action === 'decide' && kind !== 'adopt' && kind !== 'drop') throw new Error('只能选择用这份或不要了。');
    const text = action === 'comment' ? core.checkComment(args[1]) : '';
    if (pending.has(id)) throw new Error('这件事正在处理，请稍等。');
    pending.add(id);
    try {
      let record;
      try { record = await core.readJob(id); } catch { throw new Error('找不到这条任务，请刷新后再试。'); }
      if (record.id !== id) throw new Error('任务号与登记记录不一致。');
      if (action === 'decide' && (kind === 'adopt' || kind === 'drop')) await core.decide(id, kind, '主人在应用里选的', 'owner');
      else if (action === 'comment') await core.comment(id, text, 'owner');
      else if (action === 'redo') await core.requestRedo(id);
      else await core.stop(id);
    } finally { pending.delete(id); }
  };
}
export function settingsPatch(value: unknown): SettingsPatch {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) throw new Error('设置格式不对。');
  const patch: SettingsPatch = {};
  for (const [key, v] of Object.entries(value)) {
    if (key === 'autoUpdateCheck') throw new Error('自动检查更新不能通过普通设置补丁修改，请使用专门的开关。');
    if (key === 'keepAwake' || key === 'notifications' || key === 'openAtLogin') {
      if (typeof v !== 'boolean') throw new Error('开关只能是开或关。');
      patch[key] = v;
    } else if (key === 'appearance') {
      if (!isAppearance(v)) throw new Error('外观只能是跟随系统、浅色或深色。');
      patch.appearance = v;
    } else if (key === 'storage') {
      // 自动清理：开关和天数两项都要有，天数只许 7、14、30；多一个字段就拒绝。
      if (!v || typeof v !== 'object' || Array.isArray(v) || Object.getPrototypeOf(v) !== Object.prototype) throw new Error('自动清理设置格式不对。');
      const entries = Object.entries(v), { slim, days } = v as Record<string, unknown>;
      if (entries.length !== 2 || typeof slim !== 'boolean' || !slimDays.includes(days as SlimDays)) throw new Error('自动清理只能填开或关，天数只能是 7、14 或 30。');
      patch.storage = { slim, days: days as SlimDays };
    } else if (key === 'limits') {
      // 派活限制：同时最多跑 1–12 件、停派线 50/60/70/80/90% 或不设限，两项都要给、不许多字段。
      if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).some(k => k !== 'maxRunning' && k !== 'quotaStop')) throw new Error('派活限制须包含“同时最多跑”和“额度停派线”两项。');
      const { maxRunning, quotaStop } = v as Record<string, unknown>;
      if (!Number.isInteger(maxRunning) || (maxRunning as number) < 1 || (maxRunning as number) > LIMIT_CAPS.maxRunning) throw new Error(`同时最多跑只能是 1–${LIMIT_CAPS.maxRunning} 件。`);
      if (!isQuotaStop(quotaStop)) throw new Error('额度停派线只能是 50%、60%、70%、80%、90%、不设限。');
      patch.limits = { maxRunning: maxRunning as number, quotaStop };
    } else if (key === 'workers') {
      patch.workers = validateWorkersPatch(v);
    } else if (key === 'vendors') {
      patch.vendors = validateVendorsPatch(v);
    } else if (key === 'columns') {
      if (!v || typeof v !== 'object' || Array.isArray(v) || Object.getPrototypeOf(v) !== Object.prototype) throw new Error('列颜色格式不对。');
      const columns: Record<string, string> = {};
      for (const [column, color] of Object.entries(v)) {
        if (!Object.hasOwn(defaultColumns, column) || typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color)) throw new Error('列颜色只能填写六位十六进制颜色。');
        columns[column] = color;
      }
      patch.columns = columns;
    } else if (key === 'archivedProjects') {
      patch.archivedProjects = archivedProjects(v);
    } else throw new Error('包含不认识的设置。');
  }
  return patch;
}
export function settingsActions(core: {
  readSettings(): Promise<Omit<Settings, 'openAtLogin'>>;
  writeSettings(patch: Omit<SettingsPatch, 'openAtLogin'>): Promise<void>;
  setNetworkAllowed(on: unknown): Promise<void>;
  setMachinesAllowed(on: unknown): Promise<void>;
  // 打开多台电脑前由主进程弹系统确认框（窗口里的代码伪造不了）；主人点取消返回 false，什么都不改。
  confirmMachines(): Promise<boolean>;
  getLogin(): boolean;
  setLogin(value: boolean): void;
  // 外观改了立刻生效（主进程给 nativeTheme 赋值、换窗口底色）；保存成功后才调用。
  setAppearance?(value: Appearance): void;
  // 自动清理的开关或天数存下之后，立刻清理一次（主进程自己排，出错自己记；这里不等结果）。
  storageChanged?(): void;
  machinesChanged?(on: boolean): void;
}, updated: () => Promise<void>) {
  let pending = false;
  const get = async (args: unknown[]): Promise<Settings> => {
    if (args.length) throw new Error('读取设置不需要参数。');
    return { ...await core.readSettings(), openAtLogin: core.getLogin() };
  };
  const set = async (args: unknown[]) => {
    if (args.length !== 1) throw new Error('设置参数数量不对。');
    await core.readSettings(); // 同步配置里新保留的选手，再校验补丁。
    const { openAtLogin, ...patch } = settingsPatch(args[0]);
    if (pending) throw new Error('设置正在保存，请稍等。');
    pending = true;
    try {
      if (Object.keys(patch).length) await core.writeSettings(patch);
      if (openAtLogin !== undefined) core.setLogin(openAtLogin);
      if (patch.appearance !== undefined) core.setAppearance?.(patch.appearance);
      if (patch.storage !== undefined) core.storageChanged?.();
      await updated();
      return await get([]);
    } finally { pending = false; }
  };
  // 联网总开关单独保存，和普通设置共用保存锁。
  const allowNetwork = async (args: unknown[]) => {
    if (args.length !== 1 || typeof args[0] !== 'boolean') throw new Error('联网总开关只能是开或关。');
    if (pending) throw new Error('设置正在保存，请稍等。');
    pending = true;
    try {
      await core.setNetworkAllowed(args[0]);
      await updated();
      return await get([]);
    } finally { pending = false; }
  };
  // 多台电脑总开关同样单独保存（核心里 Windows 上拒绝打开）。
  const allowMachines = async (args: unknown[]) => {
    if (args.length !== 1 || typeof args[0] !== 'boolean') throw new Error('多台电脑总开关只能是开或关。');
    if (pending) throw new Error('设置正在保存，请稍等。');
    pending = true;
    try {
      if (args[0] && !await core.confirmMachines()) return await get([]);
      await core.setMachinesAllowed(args[0]);
      core.machinesChanged?.(args[0]);
      await updated();
      return await get([]);
    } finally { pending = false; }
  };
  return { get, set, allowNetwork, allowMachines };
}

// 多台电脑的桥：参数在这里先查个数和类型，名字、地址、配对文字的格式由核心再查。同一时间只做一件（连接可能要几秒）。
type MachineHello = { name: string; version: string; machinesOn: boolean; selfcheck: { ok: boolean | null; note: string } };
export function machinesActions(core: {
  list(): Promise<MachinesInfo>;
  pairingText(): Promise<string>;
  address(): Promise<string>;
  copy(text: string): void;
  add(name: string, address: string): Promise<MachineHello>;
  check(name: string): Promise<MachineHello>;
  remove(name: string): Promise<void>;
  accept(text: string): Promise<{ name: string }>;
  revoke(name: string): Promise<void>;
  // 配对前先认出配对文字里的名字（格式不对直接报错），再由主进程弹系统确认框问主人；取消返回 false。
  pairingName(text: string): string;
  confirmPair(name: string): Promise<boolean>;
}, updated: () => Promise<void>) {
  let pending = false;
  const text = (value: unknown, label: string, max: number) => {
    if (typeof value !== 'string' || !value || value.length > max) throw new Error(`${label}不对。`);
    return value;
  };
  const once = async <T>(fn: () => Promise<T>, changed = true): Promise<T> => {
    if (pending) throw new Error('正在处理上一件，请稍等。');
    pending = true;
    try { const result = await fn(); if (changed) await updated(); return result; }
    finally { pending = false; }
  };
  const count = (args: unknown[], n: number) => { if (args.length !== n) throw new Error('请求参数数量不对。'); };
  const hello = (h: MachineHello): MachineCheck => ({ name: h.name, version: h.version, machinesOn: h.machinesOn, selfcheck: { ok: h.selfcheck.ok, note: h.selfcheck.note } });
  return {
    list: async (args: unknown[]) => { count(args, 0); return core.list(); },
    pairingText: async (args: unknown[]) => { count(args, 0); return core.pairingText(); },
    copy: async (args: unknown[]) => {
      count(args, 1);
      if (args[0] !== 'pairing' && args[0] !== 'address') throw new Error('只能复制配对文字或这台的地址。');
      core.copy(args[0] === 'pairing' ? await core.pairingText() : await core.address());
    },
    add: async (args: unknown[]) => { count(args, 2); const name = text(args[0], '电脑名', 32), address = text(args[1], '地址', 600); return once(async () => hello(await core.add(name, address))); },
    check: async (args: unknown[]) => { count(args, 1); const name = text(args[0], '电脑名', 32); return once(async () => hello(await core.check(name)), false); },
    remove: async (args: unknown[]) => { count(args, 1); const name = text(args[0], '电脑名', 32); return once(() => core.remove(name)); },
    // 主人在系统确认框里点取消时回 null：什么都没改，窗口留在原处。
    accept: async (args: unknown[]) => {
      count(args, 1); const pairing = text(args[0], '配对文字', 1000), name = core.pairingName(pairing);
      return once(async () => await core.confirmPair(name) ? { name: (await core.accept(pairing)).name } : null);
    },
    revoke: async (args: unknown[]) => { count(args, 1); const name = text(args[0], '电脑名', 32); return once(() => core.revoke(name)); },
  };
}

// 刷新额度：同一时间只跑一次，两次之间（按上一次结束算）至少隔 gapMs。
// 查询本身是核心的 queryQuota（和 xagents quota 同一个）；它会启动各家自己的命令行，应用不联网、不开端口。
export const QUOTA_GAP_MS = 60_000;
export function quotaRefresher(core: { query(): Promise<unknown>; now?(): number }, updated: () => Promise<void>, gapMs = QUOTA_GAP_MS, subject = '额度') {
  const now = core.now ?? Date.now;
  let running = false, finished = -Infinity;
  const cooling = () => finished + gapMs - now();
  const refresh = async (args: unknown[]) => {
    if (args.length) throw new Error(`刷新${subject}不需要参数。`);
    if (running) throw new Error(`正在刷新${subject}，请稍等。`);
    if (cooling() > 0) throw new Error('刚刷新过，请稍后再试。');
    running = true;
    try { await core.query(); }
    finally { running = false; finished = now(); }
    await updated();
  };
  // 定时刷新：正在刷新或刚刷新过就跳过，不当成错误。
  const auto = async (onError: (error: unknown) => void) => {
    if (running || cooling() > 0) return;
    try { await refresh([]); } catch (error) { onError(error); }
  };
  return { refresh, auto };
}
// 队号先检查：必须是字符串、不能空、不能超长，还要过 safeName。文字规则同留言（1–500 字）。
const TEAM_ID_MAX = 200;
function teamId(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > TEAM_ID_MAX) throw new Error('队号无效。');
  return safeName(value);
}
export function teamActions(core: {
  say(id: string, text: string, by: 'owner'): Promise<unknown>;
  stop(id: string): Promise<unknown>;
  checkText(text: unknown): string;
}) {
  const pending = new Set<string>();
  return async (action: 'say' | 'stop', args: unknown[]) => {
    if (args.length !== (action === 'say' ? 2 : 1)) throw new Error('请求参数数量不对。');
    const id = teamId(args[0]);
    const text = action === 'say' ? core.checkText(args[1]) : '';
    if (pending.has(id)) throw new Error('这件事正在处理，请稍等。');
    pending.add(id);
    try {
      if (action === 'say') await core.say(id, text, 'owner');
      else await core.stop(id);
    } finally { pending.delete(id); }
  };
}
// IPC 入口：先验来源窗口，再交给刷新器（它拒绝任何参数）。
export function quotaRefreshHandler(refresher: Pick<ReturnType<typeof quotaRefresher>, 'refresh'>, trusted: (event: IpcMainInvokeEvent) => boolean) {
  return async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    if (!trusted(event)) throw new Error('不允许的请求来源。');
    await refresher.refresh(args);
  };
}

// 群聊桥只接受三个白名单动作；建群不允许夹带路径、联网或跳过检查的选项。
export function chatActions(core: {
  create(options: CreateChatOptions): Promise<{ id: string }>;
  say(id: string, text: string, by: 'owner'): Promise<unknown>;
  stop(id: string): Promise<unknown>;
  rename(id: string, title: string): Promise<unknown>;
}) {
  const pending = new Set<string>();
  return async (action: 'create' | 'say' | 'stop' | 'rename', args: unknown[]) => {
    if (args.length !== (action === 'say' || action === 'rename' ? 2 : 1)) throw new Error('请求参数数量不对。');
    let options: CreateChatOptions | undefined, id = '', text = '';
    if (action === 'create') {
      const value = args[0];
      if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype
        || Object.keys(value).some(k => !['project', 'title', 'members'].includes(k))) throw new Error('建群参数格式不对。');
      options = value as CreateChatOptions;
      checkChatOptions(options);
      options = { project: options.project, title: options.title, members: [...options.members] };
    } else {
      if (typeof args[0] !== 'string' || !args[0] || args[0].length > 200) throw new Error('群号无效。');
      id = safeName(args[0]);
      if (action === 'say') text = cleanChatText(args[1]);
      if (action === 'rename') text = cleanChatTitle(args[1]);
    }
    const key = options ? `create:${options.project}` : id;
    if (pending.has(key)) throw new Error('这件事正在处理，请稍等。');
    pending.add(key);
    try {
      if (options) return (await core.create(options)).id;
      if (action === 'say') await core.say(id, text, 'owner');
      else if (action === 'rename') await core.rename(id, text);
      else await core.stop(id);
    } finally { pending.delete(key); }
  };
}
