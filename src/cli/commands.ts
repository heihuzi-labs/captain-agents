import { chatPlain } from './chat.ts';
import { listChats, pendingForLead, readMessages } from '../core/chat.ts';
import { selectJobs, listJobs } from '../core/job.ts';
import type { Job } from '../core/job.ts';
import { pendingComments } from '../core/comments.ts';
import { reconcileSafely } from '../core/runner.ts';
import { waitForJobs, waitForTeam } from '../core/wait.ts';
import type { OwnerAction, WaitIO } from '../core/wait.ts';
import * as commands from '../core/commands.ts';
import { listTeams, pendingOwnerSays, readChannel, teamJobIds } from '../core/team.ts';
import { reasonText } from '../core/team-text.ts';
import { readTeamOrThrow, tryTeam } from './team.ts';
import { localTime, table, statusTable } from './format.ts';
import { forwardStatus, parseRemoteId, remoteInboxRows, remoteStatusLines, waitMixed } from './machines.ts';

export async function status(id?: string, all = false) {
  // 带电脑名的编号先认（小队编号里没有冒号，拿去当小队查会报名字不合法）。
  const ref = id ? parseRemoteId(id) : undefined;
  if (ref) { await forwardStatus(ref); return; }
  if (id && await tryTeam(id)) {
    const jobs: Job[] = [];
    const team = await readTeamOrThrow(id);
    for (const jobId of teamJobIds(team)) {
      try { jobs.push(...(await selectJobs(jobId))); } catch { /* 队员任务可能还没派或已清理。 */ }
    }
    await reconcileSafely();
    console.log(statusTable(jobs));
    return;
  }
  const jobs = await selectJobs(id, all);
  await reconcileSafely();
  // 不带编号时，把各台电脑上“从这台派去的”活合进来（多台电脑开着才去问）。
  const remote = id ? { jobs: [], notes: [] } : await remoteStatusLines();
  console.log(statusTable([...jobs, ...remote.jobs]));
  for (const note of remote.notes) console.log(note);
}
// 退出码：0 活都做完了，1 有出错或失联的，3 主人有新动作（负责人先处理再接着 wait）。
export const OWNER_EXIT = 3;
export const TEAM_LEAD_EXIT = 4;
export function describeAction(a: OwnerAction) {
  const when = localTime(a.at);
  if (a.kind === 'say') return `小队 ${a.id}（${a.title}）：主人在频道里说（${when}）：\n  ${a.text!.replace(/\n/g, '\n  ')}`;
  const head = `任务 ${a.id}（${a.title}）`;
  if (a.kind === 'comment') return `${head}：主人留言（${when}）：\n  ${a.text!.replace(/\n/g, '\n  ')}`;
  return `${head}：${a.kind === 'adopt' ? '主人选了用这份' : a.kind === 'drop' ? '主人选了不要了' : '主人请求重做'}（${when}）`;
}
// 可以一次等几个任务号或批号：全部结束才返回，期间主人有新动作就提前叫醒。小队只能单独等。
export async function wait(id: string | string[], io?: WaitIO) {
  const ids = typeof id === 'string' ? [id] : id;
  // 带电脑名的编号先认出来，只拿本机的去当小队查。
  const remote = ids.map(one => parseRemoteId(one));
  if (ids.length === 1 && !remote[0] && await tryTeam(ids[0])) return waitTeam(ids[0], io);
  for (const [i, one] of ids.entries()) if (ids.length > 1 && !remote[i] && await tryTeam(one)) throw new Error(`${one} 是小队，小队要单独等：xagents wait ${one}`);
  const again = `xagents wait ${ids.join(' ')}`;
  if (remote.some(Boolean)) {
    const mixed = await waitMixed(ids.filter((_, i) => !remote[i]), remote.filter(r => r !== undefined));
    if (mixed.reason === 'owner') {
      console.log(`主人有新的动作，先处理再接着等：\n${mixed.fresh.map(describeAction).join('\n')}\n处理完（xagents reply 回复留言，或 xagents handled 标记照办）再运行：${again}`);
      return OWNER_EXIT;
    }
    if (mixed.reason === 'unreachable') { console.log(`${mixed.note}\n${statusTable(mixed.jobs)}\n连上以后再运行：${again}`); return 1; }
    console.log(`${finishedLine(mixed.jobs)}\n${statusTable(mixed.jobs)}`);
    if (mixed.fresh.length) console.log(`另外，主人有新的动作，请先运行 xagents inbox：\n${mixed.fresh.map(describeAction).join('\n')}`);
    return mixed.jobs.some(j => j.state === 'failed' || j.state === 'lost') ? 1 : 0;
  }
  const result = await waitForJobs(ids, io);
  if (result.reason === 'owner') {
    console.log(`主人有新的动作，先处理再接着等：\n${result.fresh.map(describeAction).join('\n')}\n处理完（xagents reply 回复留言，或 xagents handled 标记照办）再运行：${again}`);
    return OWNER_EXIT;
  }
  console.log(`${finishedLine(result.jobs)}\n${statusTable(result.jobs)}`);
  if (result.fresh.length) console.log(`另外，主人有新的动作，请先运行 xagents inbox：\n${result.fresh.map(describeAction).join('\n')}`);
  return result.jobs.some(j => j.state === 'failed' || j.state === 'lost') ? 1 : 0;
}
// 一句话结论放在表前面：负责人放后台等，醒来先看这一句就知道下一步。
function finishedLine(jobs: Job[]) {
  const names = { done: '做完', failed: '出错', lost: '失联', stopped: '被停下' } as const;
  const parts = (Object.keys(names) as (keyof typeof names)[]).map(s => [names[s], jobs.filter(j => j.state === s).length] as const).filter(([, n]) => n).map(([name, n]) => `${name} ${n} 件`);
  return `${jobs.length} 件都结束了：${parts.join('，')}。做完的接着 xagents verify；出错或失联的看任务文件夹里的日志。`;
}
async function waitTeam(id: string, io?: WaitIO) {
  const result = await waitForTeam(id, io);
  if (result.reason === 'owner') {
    console.log(`主人有新的动作，先处理再接着等：\n${result.fresh.map(describeAction).join('\n')}\n处理完再运行：xagents wait ${id}`);
    return OWNER_EXIT;
  }
  const { team } = result;
  if (result.fresh.length) console.log(`另外，主人有新的动作，请先运行 xagents inbox：\n${result.fresh.map(describeAction).join('\n')}`);
  if (team.state === 'ended') {
    console.log(`小队 ${team.id} 已收场。`);
    return 0;
  }
  const reason = team.reason ? reasonText(team.reason) : '';
  console.log(`小队 ${team.id} 在等负责人：${reason}${team.note ? `；备注：${team.note}` : ''}`);
  return TEAM_LEAD_EXIT;
}
export const collect = (id: string) => commands.collect(id, console.log);
export async function clean(id?: string, done = false) {
  const team = id ? await tryTeam(id) : undefined;
  if (team) {
    const jobs: Job[] = [];
    for (const jobId of teamJobIds(team)) jobs.push(...(await selectJobs(jobId)));
    if (!jobs.length) throw new Error('这支队还没有队员任务号，没法清理。');
    await commands.cleanJobs(jobs, console.log);
    return;
  }
  await commands.clean(id, done, console.log);
}
export async function stop(id: string) { console.log(statusTable(await commands.stop(id))); }

export async function inbox() {
  const rows: string[][] = [];
  for (const job of await listJobs()) {
    if (job.decision?.by === 'owner' && !job.decision.handled) {
      rows.push([job.id, job.title, job.decision.kind === 'adopt' ? '主人选了用这份' : '主人选了不要了', localTime(job.decision.at)]);
    }
    if (job.redo?.by === 'owner' && !job.redo.handled) rows.push([job.id, job.title, '主人请求重做', localTime(job.redo.at)]);
    const waiting = pendingComments(job);
    if (waiting.length) rows.push([job.id, job.title, `主人留言待回复：${waiting.map(c => c.text.replace(/\s*\n\s*/g, ' ')).join(' ｜ ')}`, localTime(waiting.at(-1)!.at)]);
  }
  for (const team of await listTeams()) {
    const says = pendingOwnerSays(await readChannel(team.id));
    if (says.length) rows.push([team.id, team.title, `主人在小队频道留言：${says.map(s => s.text.replace(/\s*\n\s*/g, ' ')).join(' ｜ ')}`, localTime(says.at(-1)!.at)]);
  }
  for (const chat of await listChats()) {
    for (const m of pendingForLead(await readMessages(chat.id))) rows.push([chat.id, chat.title, `群聊待处理（${m.from === 'owner' ? '主人' : m.from === 'platform' ? '平台' : m.from}）：${chatPlain(m.text).replace(/\s*\n\s*/g, ' ')}`, localTime(m.at)]);
  }
  const remote = await remoteInboxRows();
  rows.push(...remote.rows);
  console.log(rows.length ? table(['编号', '题目', '待处理的事', '什么时候'], rows) : '没有等你照办的事');
  for (const note of remote.notes) console.log(note);
}
