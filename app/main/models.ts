import type { IpcMainInvokeEvent } from 'electron';
import { manualModelInput, modelSelection } from '../../src/core/settings.ts';
import { isolations } from '../../src/core/roster.ts';
import type { Effort, Isolation, ModelsCache, Vendor } from '../../src/core/roster.ts';
import { QUOTA_GAP_MS } from './actions.ts';

export const MODELS_EVERY_MS = 24 * 60 * 60_000;
export function modelsRefresher(core: { query(channel?: Isolation): Promise<unknown>; now?(): number; readCache?(): Promise<ModelsCache | null> }, updated: () => Promise<void>) {
  const now = core.now ?? Date.now;
  let running = false;
  const finished = new Map<string, number>();
  const cooling = (key: string) => (finished.get(key) ?? -Infinity) + QUOTA_GAP_MS - now();
  const refresh = async (args: unknown[]) => {
    if (args.length > 1) throw new Error('刷新模型最多只能指定一个通道。');
    let channel: Isolation | undefined;
    if (args.length === 1) {
      if (typeof args[0] !== 'string' || !isolations.includes(args[0] as Isolation)) {
        throw new Error('刷新模型参数不对，可不传参数或指定 Codex、Grok、Cursor。');
      }
      channel = args[0] as Isolation;
    }
    const key = channel ?? 'all';
    if (running) throw new Error('正在刷新模型，请稍等。');
    if (cooling(key) > 0 || cooling('all') > 0) throw new Error('刚刷新过，请稍后再试。');
    running = true;
    let queried = false;
    try {
      const cache = await core.readCache?.();
      const cachedAt = channel ? cache?.channels[channel]?.at : cache?.at;
      if (cachedAt && now() - Date.parse(cachedAt) < QUOTA_GAP_MS) throw new Error('刚刷新过，请稍后再试。');
      queried = true;
      await core.query(channel);
    } finally {
      running = false;
      if (queried) finished.set(key, now());
    }
    await updated();
  };
  const auto = async (onError: (error: unknown) => void) => {
    if (running || cooling('all') > 0) return;
    try { await refresh([]); } catch (error) { onError(error); }
  };
  return { refresh, auto };
}
export function modelsRefreshHandler(refresher: Pick<ReturnType<typeof modelsRefresher>, 'refresh'>, trusted: (event: IpcMainInvokeEvent) => boolean) {
  return async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    if (!trusted(event)) throw new Error('不允许的请求来源。');
    await refresher.refresh(args);
  };
}
export function modelsKeepHandler(core: { keep(channel: Vendor, models: string[], dropManual?: string[]): Promise<void> }, updated: () => Promise<void>, trusted: (event: IpcMainInvokeEvent) => boolean) {
  let pending = false;
  return async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    if (!trusted(event)) throw new Error('不允许的请求来源。');
    if (args.length !== 2 && args.length !== 3) throw new Error('保留模型需要通道和模型名列表，可另传明确不保留的手动模型列表。');
    const { channel, models, dropManual } = modelSelection(args[0], args[1], args[2]);
    if (pending) throw new Error('模型正在保存，请稍等。');
    pending = true;
    try { await core.keep(channel, models, dropManual); await updated(); }
    finally { pending = false; }
  };
}
export function modelsAddHandler(core: { add(channel: 'codex', model: string, efforts: Effort[]): Promise<void> }, updated: () => Promise<void>, trusted: (event: IpcMainInvokeEvent) => boolean) {
  let pending = false;
  return async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    if (!trusted(event)) throw new Error('不允许的请求来源。');
    if (args.length !== 3) throw new Error('手动添加模型需要通道、模型名和允许的强度三个参数。');
    const { channel, model, efforts } = manualModelInput(args[0], args[1], args[2]);
    if (pending) throw new Error('模型正在保存，请稍等。');
    pending = true;
    try { await core.add(channel, model, efforts); await updated(); }
    finally { pending = false; }
  };
}
// 先开窗口，再在后台检查缓存；定时器与手动刷新共用一分钟防重复的刷新器。
export function modelsScheduler(core: { readCache(): Promise<ModelsCache | null>; activeChannels?(): Promise<Isolation[]>; now?(): number }, refresher: Pick<ReturnType<typeof modelsRefresher>, 'auto'>, onError: (e: unknown) => void) {
  let stopped = true, timer: ReturnType<typeof setInterval> | undefined;
  const tick = async () => {
    try {
      const cache = await core.readCache();
      if (stopped) return;
      const now = core.now?.() ?? Date.now();
      let stale = !cache || now - Date.parse(cache.at) >= MODELS_EVERY_MS;
      if (core.activeChannels) {
        const active = await core.activeChannels();
        if (!active.length) return;
        stale = !cache || active.some(channel => {
          const at = cache.channels[channel]?.at;
          return !at || now - Date.parse(at) >= MODELS_EVERY_MS;
        });
      }
      if (!stopped && stale) await refresher.auto(onError);
    } catch (error) { onError(error); }
  };
  return {
    start() { if (!stopped) return; stopped = false; timer = setInterval(() => { void tick(); }, MODELS_EVERY_MS); void tick(); },
    stop() { stopped = true; if (timer) clearInterval(timer); timer = undefined; },
  };
}
