// 多台电脑：后台定时去问别的电脑上“从这台派去的”活（docs/ui-spec.md 第 14 节“别的电脑上的活”）。
// 问到的结果由核心写进 cache/machines/<电脑>.json；看板监视着登记处，文件一变自己刷新，看板刷新永远不等网络。
// 这里只管节奏：那边有活在跑或排队 20 秒一次，没有 2 分钟一次；同一时间只问一次，问的时候又被叫，问完马上再问一次。
export const REMOTE_BUSY_MS = 20_000;
export const REMOTE_IDLE_MS = 120_000;
type Busy = { jobs: { state: string }[] }[];
export function remotePoller(core: { fetch(): Promise<Busy>; onError(error: unknown): void }, busyMs = REMOTE_BUSY_MS, idleMs = REMOTE_IDLE_MS) {
  let timer: ReturnType<typeof setTimeout> | undefined, running: Promise<void> | undefined, again = false, stopped = false;
  const schedule = (ms: number) => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = undefined; void now(); }, ms);
    timer.unref?.();
  };
  const now = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    if (running) { again = true; return running; }
    running = (async () => {
      let busy = false;
      try { busy = (await core.fetch()).some(m => m.jobs.some(j => j.state === 'running' || j.state === 'queued')); }
      catch (error) { core.onError(error); }
      return busy;
    })().then(busy => {
      running = undefined;
      if (again) { again = false; void now(); }
      else schedule(busy ? busyMs : idleMs);
    });
    return running;
  };
  const stop = () => { stopped = true; if (timer) clearTimeout(timer); timer = undefined; };
  return { start: () => { void now(); }, now, stop };
}
