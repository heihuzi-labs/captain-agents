// 多台电脑的命令行部分（docs/design-machines.md 第 5 节）：run --on、machine list|check、fetch、带机器名的任务号转发。
// 规则都在核心（src/core/machines.ts）；这里只解析参数、排版输出。
import { readMachinesAllowed } from '../core/settings.ts';
import { MACHINES_OFF, allRemoteStatus, checkMachine, forward, readRegistry, readShots, remoteAdopt, remoteFetch, remoteId, remoteInbox, remoteRun, remoteStatus, requireMachines, waitMixed, parseRemoteId } from '../core/machines.ts';
import type { RemoteRef, RemoteRunOptions } from '../core/machines.ts';
import type { Job } from '../core/job.ts';
import type { Verification } from '../core/verify.ts';
import type { OwnerAction } from '../core/wait.ts';
import { checkFor } from '../core/verify.ts';
import { localTime, statusTable, table } from './format.ts';

// 开关开着时才出现在 --help 里（关着时单机用户看不到任何和机器有关的东西）。
export const MACHINES_HELP = `  xagents run <题目文件> --on <电脑名> --summary "…" --who codex:强度 [其余参数同上]
    派到配对过的另一台电脑上跑（第一版只派 Codex 那一路）；任务号带电脑名，比如 mini:1018-0130-codex-fix，之后照常用 status、wait、collect、verify、adopt 等命令
  xagents machine list   # 配对过的电脑
  xagents machine check [电脑名]   # 试连：版本、开关、那台的隔离自检
  xagents fetch <电脑名:任务号>   # 只取回报告和补丁，不在那台重新整理
  跨电脑采用：先在这台打补丁、合并，再 xagents adopt <电脑名:任务号> --merged <合并提交号>（只读的活没有补丁，不用带 --merged）`;
export async function machinesHelp() { return await readMachinesAllowed() ? `\n${MACHINES_HELP}` : ''; }

export async function runOn(machine: string, file: string, options: RemoteRunOptions): Promise<number> {
  const result = await remoteRun(machine, file, options);
  console.log(table(['任务号', '选手', '状态'], result.jobs.map(j => [j.id, j.who, j.state === 'failed' ? '出错' : '已派出'])));
  for (const j of result.jobs) if (j.network === true && j.state !== 'failed') console.log(`${j.id}：这件能联网（${machine} 的联网总开关开着）`);
  console.log(`批号：${result.batch}\n用 xagents status 或 xagents wait ${result.batch} 查看进度。`);
  for (const j of result.jobs) if (j.error) console.error(`${j.id}：${j.error}`);
  return result.jobs.some(j => j.state === 'failed') ? 1 : 0;
}

export async function machineCommand(rest: string[]): Promise<number> {
  if (!await readMachinesAllowed()) { console.log(MACHINES_OFF); return 1; }
  const [sub, ...names] = rest;
  const machines = (await readRegistry()).machines;
  if (sub === 'list' && !names.length) {
    console.log(machines.length ? table(['电脑名', '地址', '身份指纹', '配对时间'], machines.map(m => [m.name, m.address, m.fingerprint, localTime(m.added)])) : '还没有配对的电脑。主人在设置 → 多台电脑里添加。');
    return 0;
  }
  if (sub === 'check' && names.length <= 1) {
    const targets = names.length ? names : machines.map(m => m.name);
    if (!targets.length) { console.log('还没有配对的电脑。主人在设置 → 多台电脑里添加。'); return 1; }
    let ok = true;
    for (const name of targets) {
      try {
        const hello = await checkMachine(name);
        const check = hello.selfcheck.ok === true ? '隔离自检通过' : `隔离自检没过：${hello.selfcheck.note}`;
        console.log(`${name}：连上了，版本 ${hello.version}，${hello.machinesOn ? '多台电脑开着' : '多台电脑没打开'}，${check}`);
        if (!hello.machinesOn || hello.selfcheck.ok !== true) ok = false;
      } catch (e) { ok = false; console.log(`${name}：${(e as Error).message}`); }
    }
    return ok ? 0 : 1;
  }
  throw new Error('machine 命令只支持 list 和 check [电脑名]。添加电脑是主人在应用里做的事。');
}

// 带机器名的任务号转发。开关关着也转（照顾已经派出去的活），只是 --help 里不出现。
export { parseRemoteId };
export async function forwardStatus(ref: RemoteRef) { console.log(statusTable(await remoteStatus(ref.machine, [ref.id]))); }
export async function forwardCollect(ref: RemoteRef, collectFirst: boolean) {
  for (const file of await remoteFetch(ref, collectFirst)) console.log(file);
}
export async function forwardStop(ref: RemoteRef) {
  const jobs = await forward<Job[]>(ref, 'stop');
  console.log(statusTable(jobs.map(j => ({ ...j, id: remoteId(ref.machine, j.id) }))));
}
export async function forwardClean(ref: RemoteRef) {
  for (const line of await forward<string[]>(ref, 'clean')) console.log(`${ref.machine}：${line}`);
}
export async function forwardVerify(ref: RemoteRef): Promise<number> {
  const result = await forward<Verification>(ref, 'verify');
  console.log(`${checkFor(result)?.label ?? ''}（在 ${ref.machine} 上跑的）`);
  for (const step of result.steps) console.log(`${step.cmd}：${step.summary}`);
  return result.ok ? 0 : 1;
}
export async function forwardReal(ref: RemoteRef, input: { ok: boolean; note: string; shots?: string[] } | { skip: string }) {
  await forward(ref, 'real', 'skip' in input ? { skip: input.skip } : { ok: input.ok, note: input.note, shots: await readShots(input.shots) });
}
export async function forwardDecide(ref: RemoteRef, kind: 'adopt' | 'drop', note?: string, merged?: string) {
  if (kind === 'adopt') {
    const job = await remoteAdopt(ref, note, merged);
    console.log(`已采用 ${job.id}${note ? `：${note}` : ''}${job.decision?.merged ? `\n已在 ${ref.machine} 上记下合并提交 ${job.decision.merged.slice(0, 12)}。` : ''}`);
    return;
  }
  await forward(ref, 'drop', { note });
  console.log(`已放弃 ${remoteId(ref.machine, ref.id)}${note ? `：${note}` : ''}`);
}
export async function forwardRate(ref: RemoteRef, options: { score?: number; good?: string; improve?: string; tags?: string[]; external?: string }) {
  await forward(ref, 'rate', options);
}

// status 不带编号：本机的和各台“从这台派去的”合在一起；连不上的标明上次看到的时间。
export async function remoteStatusLines(): Promise<{ jobs: Job[]; notes: string[] }> {
  const views = await allRemoteStatus(), jobs: Job[] = [], notes: string[] = [];
  for (const view of views) {
    jobs.push(...view.jobs);
    if (view.unreachable) notes.push(`${view.unreachable}${view.seenAt ? ` 下面是上次看到时（${localTime(view.seenAt)}）的样子。` : ''}`);
  }
  return { jobs, notes };
}
// inbox：各台电脑上从这台派去的活里，那台主人留下的事。连不上的跳过并说一句。
export async function remoteInboxRows(): Promise<{ rows: string[][]; notes: string[] }> {
  const rows: string[][] = [], notes: string[] = [];
  if (!await readMachinesAllowed()) return { rows, notes };
  for (const machine of (await readRegistry()).machines) {
    try {
      for (const a of await remoteInbox(machine.name)) rows.push([a.id, a.title, actionText(a), localTime(a.at)]);
    } catch (e) { notes.push((e as Error).message); }
  }
  return { rows, notes };
}
const actionText = (a: OwnerAction) => a.kind === 'comment' ? `主人留言待回复：${(a.text ?? '').replace(/\s*\n\s*/g, ' ')}` : a.kind === 'adopt' ? '主人选了用这份' : a.kind === 'drop' ? '主人选了不要了' : a.kind === 'redo' ? '主人请求重做' : '主人留言';
export { requireMachines, waitMixed };
