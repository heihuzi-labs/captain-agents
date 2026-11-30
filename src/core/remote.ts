// 多台电脑：被指挥的一方（docs/design-machines.md 第 4–6 节）。
// 别的电脑经系统远程登录连进来时，authorized_keys 里那一行的 command= 只许运行 `xagents remote --from <名字>`：
// --from 写死在那一行里，对方改不了；要做的事只从 SSH_ORIGINAL_COMMAND 读一个动作名，对白名单；参数从标准输入读一行 JSON。
// 每个动作只碰“从这台指挥电脑派来的”活（job.from === from），别的电脑派的、这台主人自己派的都碰不到。
// 托管仓库的位置由这台自己定（~/.xagents/hosted/<from>/<项目>），对方指定不了路径。
// 配对等于完全信任对方：准备、验收命令会在这台的隔离外运行送来的代码。所以只在主人自己的电脑之间配对。
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { paths, safeName, toolRoot } from './paths.ts';
import { hasCode, readOptional, withLock, writeAtomic } from './fsx.ts';
import { readMachinesAllowed, MACHINES_WINDOWS } from './settings.ts';
import { isWindows, relativeInside } from './platform.ts';
import { copyToTrash } from './trash.ts';
import { git } from './worktree.ts';
import { addProject, loadProject } from './project.ts';
import { dispatch } from './dispatch.ts';
import { listJobs, selectJobs } from './job.ts';
import type { Job } from './job.ts';
import { readSelfcheck } from './selfcheck.ts';
import { ownerActions } from './wait.ts';
import * as commands from './commands.ts';
import { skipVerify, verify } from './verify.ts';
import { recordRealCheck } from './real.ts';
import { rate } from './rate.ts';
import { decide, markHandled } from './decide.ts';
import { addComment } from './comments.ts';
import { ACTIONS, BUNDLE_MAX, LINE_MAX, PROTOCOL, appVersion, changeRegistry, isAction, localName, machineName, parsePairing, readRegistry, requireMachines, sweepTemp } from './machines.ts';
import type { Action, Commander, Hello } from './machines.ts';

const OFF_HERE = '这台电脑没打开多台电脑（设置 → 多台电脑），只有这台的主人能打开。';

// ---------- 入口 ----------

export type RemoteIO = { stdin: Readable; stdout: Writable; env: NodeJS.ProcessEnv };
// 返回退出码；回答永远是标准输出的一行 JSON。核心里别处的 console.log 在这期间改写到标准错误，免得混进回答。
export async function remoteMain(args: string[], io: RemoteIO = { stdin: process.stdin, stdout: process.stdout, env: process.env }): Promise<number> {
  const log = console.log;
  console.log = console.error;
  let temp: string | undefined;
  try {
    if (args.length !== 2 || args[0] !== '--from') throw new Error('远程入口只能由配对时写下的那一行调用。');
    const from = machineName(args[1]);
    if (!(await readRegistry()).commanders.some(c => c.name === from)) throw new Error(`这台电脑没有和 ${from} 配对，或已解除配对。`);
    const action = (io.env.SSH_ORIGINAL_COMMAND ?? '').trim();
    if (!isAction(action)) throw new Error(`不认识的动作。只认：${ACTIONS.join('、')}。`);
    // 开关关着时新活在读参数和代码包之前就拒绝，不先收下最多 2 GB 再说不要。
    if ((action === 'push' || action === 'run') && !await readMachinesAllowed()) throw new Error(OFF_HERE);
    await mkdir(paths().cache, { recursive: true });
    await sweepTemp();
    temp = await mkdtemp(join(paths().cache, 'remote-in-'));
    const bundle = action === 'push' ? join(temp, 'in.bundle') : undefined;
    const params = await readRequest(io.stdin, bundle);
    const data = await handle(from, action, params, temp, bundle, io.env);
    io.stdout.write(JSON.stringify({ ok: true, data }) + '\n');
    return 0;
  } catch (error) {
    io.stdout.write(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }) + '\n');
    return 1;
  } finally {
    console.log = log;
    if (temp) await rm(temp, { recursive: true, force: true });
  }
}
// 第一行是参数（有上限）；push 时后面的原始字节写进代码包文件（也有上限）。别的动作后面多出来的一律不收。
export async function readRequest(stdin: Readable, bundle?: string): Promise<Record<string, unknown>> {
  const parts: Buffer[] = [];
  let size = 0, line: string | undefined, out: ReturnType<typeof createWriteStream> | undefined, written = 0, failed: Error | undefined;
  // 写包出错（比如磁盘满了）要变成一句报错返回，不能让进程崩掉；没写完的包随临时目录删掉。
  const check = () => { if (failed) throw failed; };
  const finish = async () => {
    if (!out) return;
    if (failed || out.destroyed) { out.destroy(); return; }
    await new Promise<void>((done, fail) => { out!.once('error', fail); out!.end(() => done()); });
  };
  try {
    for await (const chunk of stdin as AsyncIterable<Buffer>) {
      if (line === undefined) {
        const newline = chunk.indexOf(0x0a);
        if (newline < 0) { size += chunk.length; if (size > LINE_MAX) throw new Error('参数太大。'); parts.push(chunk); continue; }
        parts.push(chunk.subarray(0, newline));
        if (size + newline > LINE_MAX) throw new Error('参数太大。');
        line = Buffer.concat(parts).toString('utf8');
        const rest = chunk.subarray(newline + 1);
        if (!bundle) { if (rest.some(b => b !== 0x0a && b !== 0x0d)) throw new Error('只收一行参数。'); continue; }
        out = createWriteStream(bundle, { flags: 'wx', mode: 0o600 });
        out.on('error', e => { failed = e; });
        written += rest.length; out.write(rest);
        continue;
      }
      if (!out) { if (chunk.some(b => b !== 0x0a && b !== 0x0d)) throw new Error('只收一行参数。'); continue; }
      check();
      written += chunk.length;
      if (written > BUNDLE_MAX) throw new Error('代码包太大。');
      if (!out.write(chunk)) await new Promise<void>((done, fail) => {
        const stream = out!, onError = (e: Error) => { stream.off('drain', onDrain); fail(e); }, onDrain = () => { stream.off('error', onError); done(); };
        stream.once('error', onError); stream.once('drain', onDrain);
      });
    }
  } finally { await finish(); }
  check();
  if (line === undefined) line = Buffer.concat(parts).toString('utf8');
  let params: unknown;
  try { params = JSON.parse(line); } catch { throw new Error('参数不是 JSON。'); }
  if (!params || typeof params !== 'object' || Array.isArray(params)) throw new Error('参数必须是一个对象。');
  if (bundle && !written) throw new Error('没有收到代码包。');
  return params as Record<string, unknown>;
}

// ---------- 参数检查 ----------

const controls = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const str = (v: unknown, label: string, max = 200, empty = false): string => {
  if (typeof v !== 'string' || (!empty && !v) || v.length > max || controls.test(v)) throw new Error(`${label} 不合法。`);
  return v;
};
const strs = (v: unknown, label: string, count = 50, max = 4000): string[] => {
  if (!Array.isArray(v) || v.length > count) throw new Error(`${label} 不合法。`);
  return v.map(x => str(x, label, max));
};
const sha = (v: unknown, label = '提交号') => { if (typeof v !== 'string' || !/^[0-9a-f]{40}$/.test(v)) throw new Error(`${label} 不合法。`); return v; };
const projectName = (v: unknown) => { const name = safeName(str(v, '项目名', 64)); return name; };
const jobId = (v: unknown) => safeName(str(v, '任务号', 200));
const optional = (v: unknown, label: string, max = 200) => v === undefined || v === null ? undefined : str(v, label, max, true);

// ---------- 托管仓库 ----------

// 托管仓库：~/.xagents/hosted/<指挥电脑>/<项目>，普通仓库（git init 后从代码包里取提交）；登记成项目 <指挥电脑>__<项目>。
const hostedRoot = () => join(paths().home, 'hosted');
const hostedDir = (from: string, project: string) => join(hostedRoot(), machineName(from), projectName(project));
const hostedProject = (from: string, project: string) => `${machineName(from)}__${projectName(project)}`;
async function ensureHosted(from: string, project: string): Promise<string> {
  const dir = hostedDir(from, project);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // 不许借符号链接把托管仓库开到登记处外面。
  const root = await realpath(paths().home), real = await realpath(dir);
  if (relativeInside(root, real) === undefined || real !== join(root, 'hosted', from, project)) throw new Error('托管仓库的位置不对，没有动它。');
  try { await lstat(join(dir, '.git')); }
  catch (e) { if (!hasCode(e, 'ENOENT')) throw e; await git(dir, ['init', '-q', '-b', 'xagents-hosted']); }
  return dir;
}
async function hasCommit(dir: string, commit: string): Promise<boolean> {
  try { await git(dir, ['cat-file', '-e', `${commit}^{commit}`]); return true; } catch { return false; }
}
async function knownCommits(dir: string): Promise<string[]> {
  try { return (await git(dir, ['for-each-ref', '--count=50', '--sort=-committerdate', '--format=%(objectname)', 'refs/xagents/got/'])).split('\n').filter(Boolean); }
  catch { return []; }
}

// ---------- 系统代理 ----------

// 远程会话不带系统代理（docs/research/machines-2026-10-18.md 第 3.1 节）。会话里没有代理变量时，读 macOS 的系统代理设置，
// 换成 HTTPS_PROXY、HTTP_PROXY、ALL_PROXY 再派活；只传代理地址。
const PROXY_NAMES = ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY'];
export function parseScutilProxy(text: string): Record<string, string> {
  const values = new Map<string, string>();
  for (const line of text.split('\n')) { const m = /^\s*([A-Za-z]+)\s*:\s*(\S+)\s*$/.exec(line); if (m) values.set(m[1], m[2]); }
  const pick = (kind: string) => {
    const host = values.get(`${kind}Proxy`) ?? '', port = Number(values.get(`${kind}Port`));
    if (values.get(`${kind}Enable`) !== '1' || !/^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) return;
    return `${host}:${port}`;
  };
  const http = pick('HTTP'), https = pick('HTTPS'), socks = pick('SOCKS');
  const web = https ?? http, out: Record<string, string> = {};
  if (web) { out.HTTPS_PROXY = `http://${web}`; out.HTTP_PROXY = `http://${http ?? web}`; }
  if (socks) out.ALL_PROXY = `socks5h://${socks}`;
  else if (web) out.ALL_PROXY = `http://${web}`;
  return out;
}
export async function systemProxy(env: NodeJS.ProcessEnv, read: () => Promise<string> = scutilProxy): Promise<Record<string, string>> {
  if (Object.keys(env).some(name => PROXY_NAMES.includes(name.toUpperCase()) && env[name])) return {};
  try { return parseScutilProxy(await read()); } catch { return {}; }
}
function scutilProxy(): Promise<string> {
  return new Promise((done, fail) => {
    const child = spawn('/usr/sbin/scutil', ['--proxy'], { stdio: ['ignore', 'pipe', 'ignore'] });
    const out: Buffer[] = [];
    child.stdout.on('data', (b: Buffer) => out.push(b));
    child.once('error', fail);
    child.once('close', code => code === 0 ? done(Buffer.concat(out).toString('utf8')) : fail(new Error('scutil 没跑成')));
  });
}

// ---------- 各个动作 ----------

// 只认从这台指挥电脑派来的活：任务号或批号；对不上一律当成找不到，不透露别的活在不在。
async function ownJobs(from: string, value: unknown): Promise<Job[]> {
  const id = jobId(value);
  let jobs: Job[];
  try { jobs = await selectJobs(id); } catch { jobs = []; }
  if (!jobs.length || jobs.some(j => j.from !== from)) throw new Error(`找不到任务或批号 ${id}。`);
  return jobs;
}
const ownJob = async (from: string, value: unknown) => {
  const jobs = await ownJobs(from, value);
  if (jobs.length !== 1) throw new Error('这里要一个任务号，不是批号。');
  return jobs[0];
};
// 送回去的任务记录：去掉启动命令、运行包等内部字段，动作只留最近 3 条；带上它在指挥电脑那边原来的项目名。
function summary(job: Job, from: string) {
  const { command: _c, launches: _l, isolation: _i, rounds: _r, resume: _s, runtime: _t, activity, ...rest } = job as Job & { quota_before?: unknown };
  delete (rest as { quota_before?: unknown }).quota_before;
  const prefix = `${from}__`;
  return { ...rest, activity: activity?.slice(-3), ...(job.project.startsWith(prefix) ? { sourceProject: job.project.slice(prefix.length) } : {}) };
}

async function handle(from: string, action: Action, p: Record<string, unknown>, temp: string, bundle: string | undefined, env: NodeJS.ProcessEnv): Promise<unknown> {
  const on = await readMachinesAllowed();
  // 开关关着：只拦新派的活（送代码、派活）；已经派来的照样能查进度、收报告、停下、清理（设计稿第 3 节）。
  if (!on && (action === 'push' || action === 'run')) throw new Error(OFF_HERE);
  switch (action) {
    case 'hello': {
      const selfcheck = await readSelfcheck();
      const hello: Hello = { protocol: PROTOCOL, version: await appVersion(), name: localName(), machinesOn: on, selfcheck: { ok: selfcheck.ok, note: selfcheck.note, at: selfcheck.at } };
      if (p.project !== undefined) {
        const project = projectName(p.project);
        const dir = hostedDir(from, project);
        const exists = await lstat(join(dir, '.git')).then(() => true, () => false);
        hello.known = exists ? await knownCommits(dir) : [];
        if (p.base !== undefined) hello.hasBase = exists && await hasCommit(dir, sha(p.base));
      }
      return hello;
    }
    case 'push': {
      const project = projectName(p.project), commit = sha(p.commit);
      const dir = await ensureHosted(from, project);
      await git(dir, ['bundle', 'verify', '-q', bundle!]);
      // 取包时逐个核对对象（坏的、格式不对的对象一律不收）。
      const ref = `refs/xagents/got/${commit}`;
      await git(dir, ['-c', 'transfer.fsckObjects=true', 'fetch', '-q', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', bundle!, `+refs/xagents/send:${ref}`]);
      if ((await git(dir, ['rev-parse', '--verify', `${ref}^{commit}`])).trim() !== commit) {
        await git(dir, ['update-ref', '-d', ref]);
        throw new Error('收到的代码包和要的提交对不上，没有收下。');
      }
      return { commit };
    }
    case 'run': return run(from, p, temp, env);
    case 'status': {
      const ids = p.ids === undefined ? undefined : strs(p.ids, '任务号', 50, 200);
      const jobs = ids ? (await Promise.all(ids.map(id => ownJobs(from, id).catch(() => [] as Job[])))).flat() : (await listJobs(true)).filter(j => j.from === from && !j.cleaned);
      return jobs.map(j => summary(j, from));
    }
    case 'inbox': return ownerActions((await listJobs()).filter(j => j.from === from));
    case 'collect': case 'fetch': {
      const job = await ownJob(from, p.id);
      if (action === 'collect') await commands.collect(job.id);
      const files: { name: string; data: string }[] = [];
      for (const name of ['report.md', 'diff.patch']) {
        const dir = join(paths().jobs, job.id);
        try { files.push({ name, data: (await readFile(join(dir, name))).toString('base64') }); }
        catch (e) { if (!hasCode(e, 'ENOENT')) throw e; }
      }
      return { files };
    }
    case 'verify': {
      const job = await ownJob(from, p.id);
      if (p.skip !== undefined) return summary(await skipVerify(job.id, str(p.skip, '不验收的理由', 400)), from);
      return verify(job.id);
    }
    case 'real': {
      const job = await ownJob(from, p.id);
      if (typeof p.skip === 'string') return summary(await recordRealCheck(job.id, { skip: str(p.skip, '跳过理由', 400) }), from);
      const shots: string[] = [];
      if (p.shots !== undefined) {
        if (!Array.isArray(p.shots) || p.shots.length > 10) throw new Error('截图最多 10 张。');
        for (const [i, shot] of (p.shots as { name?: unknown; data?: unknown }[]).entries()) {
          const ext = /^\d{2}(\.png|\.jpe?g|\.webp)$/.exec(str(shot?.name, '截图名', 20))?.[1];
          if (!ext || typeof shot.data !== 'string') throw new Error('截图不合法。');
          const file = join(temp, `shot-${i + 1}${ext}`);
          await writeFile(file, Buffer.from(shot.data, 'base64'), { flag: 'wx', mode: 0o600 });
          shots.push(file);
        }
      }
      if (typeof p.ok !== 'boolean') throw new Error('请选择验收通过或没过。');
      return summary(await recordRealCheck(job.id, { ok: p.ok, note: str(p.note, '验收说明', 400), shots }), from);
    }
    case 'stop': { await ownJobs(from, p.id); return (await commands.stop(jobId(p.id))).map(j => summary(j, from)); }
    case 'clean': {
      const jobs = await ownJobs(from, p.id), lines: string[] = [];
      await commands.cleanJobs(jobs, line => lines.push(line));
      return lines;
    }
    case 'rate': {
      const job = await ownJob(from, p.id);
      const score = p.score === undefined ? undefined : Number(p.score);
      return summary(await rate(job.id, { score, good: optional(p.good, '做得好的'), improve: optional(p.improve, '要改进的'), tags: p.tags === undefined ? undefined : strs(p.tags, '标签', 8, 12), external: optional(p.external, '外部原因') }), from);
    }
    case 'adopt': {
      const job = await ownJob(from, p.id);
      // 能改文件的活跨电脑采用一律带合并提交号：负责人在指挥电脑那边合并，这里核对这个提交确实送到了。
      // 只读的活没有补丁可合，和本机一样不带；是不是只读以这台的任务记录为准。
      const merged = job.mode === 'read-only' && (p.merged === undefined || p.merged === null) ? undefined : sha(p.merged, '合并提交号');
      return summary(await decide(job.id, 'adopt', optional(p.note, '结论'), 'lead', merged), from);
    }
    case 'drop': { const job = await ownJob(from, p.id); return summary(await decide(job.id, 'drop', optional(p.note, '结论'), 'lead'), from); }
    case 'handled': { const job = await ownJob(from, p.id); return summary(await markHandled(job.id), from); }
    case 'reply': { const job = await ownJob(from, p.id); return summary(await addComment(job.id, str(p.text, '回复', 2000), 'lead'), from); }
  }
}

async function run(from: string, p: Record<string, unknown>, temp: string, env: NodeJS.ProcessEnv) {
  const project = projectName(p.project), base = sha(p.base, '起点提交');
  const file = str(p.file, '题目文件名', 100);
  if (/[\\/]/.test(file) || file === '.' || file === '..') throw new Error('题目文件名不合法。');
  const prompt = str(p.prompt, '题目', LINE_MAX, false);
  const who = strs(p.who, '选手', 8, 80);
  const setup = strs(p.setup, '准备命令'), verifyCommands = strs(p.verify, '验收命令'), denyReadExtra = strs(p.denyReadExtra, '禁读目录', 100, 400);
  const rules = p.rules === undefined ? undefined : str(p.rules, '规则文件', LINE_MAX, true);
  const real = typeof p.real === 'boolean' ? p.real : str(p.real, '真实验收说明', 400);
  // 远程来的活一律不认 force：额度停派线只归这台的主人管，指挥电脑放宽不了这台的任何规矩（设计稿第 2 节）。
  if (p.force !== undefined && p.force !== false) throw new Error('从别的电脑派来的活不能跳过这台的额度停派线。');
  const dir = hostedDir(from, project);
  if (!await lstat(join(dir, '.git')).then(() => true, () => false) || !await hasCommit(dir, base)) throw new Error('代码还没送到这台，先送代码再派活。');
  await ensureHosted(from, project);
  // 登记托管项目：名字 <指挥电脑>__<项目>。同名的登记如果指向别处（这台主人自己的项目），不动它。
  const name = hostedProject(from, project);
  try {
    const current = await loadProject(name);
    if (await realpath(current.repo).catch(() => current.repo) !== await realpath(dir)) throw new Error(`这台已经有一个叫 ${name} 的项目，不是托管的，没有动它。`);
  } catch (e) { if (!hasCode(e, 'ENOENT')) throw e; }
  let rulesFile: string | undefined;
  if (rules !== undefined && rules.trim()) {
    rulesFile = join(hostedRoot(), from, `${project}.rules.md`);
    await writeAtomic(rulesFile, rules);
  }
  await addProject(name, dir, { setup, verify: verifyCommands, denyReadExtra, ...(rulesFile ? { rules: rulesFile } : {}) });
  const task = join(temp, 'task');
  await mkdir(task);
  const taskFile = join(task, file);
  await writeFile(taskFile, prompt, { flag: 'wx', mode: 0o600 });
  // 代理照系统设置传给看管进程，一路传到 Codex。
  Object.assign(process.env, await systemProxy(env));
  const jobs = await dispatch(taskFile, {
    who, project: name, base, kind: optional(p.kind, '类型', 20) || undefined, title: optional(p.title, '标题', 200) || undefined,
    summary: str(p.summary, '摘要', 2000), ro: p.ro === true, real: real === false ? undefined : real, from,
  });
  return { batch: jobs[0]?.batch, jobs: jobs.map(j => ({ id: j.id, who: j.who, state: j.state, ...(j.error ? { error: j.error } : {}), ...(j.network ? { network: true } : {}) })) };
}

// ---------- 配对（桥上的函数，主人在这台的应用里粘贴配对文字） ----------

// command= 里的命令：绝对路径（远程会话的 PATH 里没有 Homebrew，系统 Node 版本也可能不对），用应用自己带的运行环境。
// 打包版：/usr/bin/env ELECTRON_RUN_AS_NODE=1 '<应用程序>' '<平台>/bin/xagents' remote --from <名字>；开发版用当前 Node 和仓库里的入口。
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
export function remoteCommand(from: string, runtime: { execPath: string; versions: { [name: string]: string | undefined } } = process, root = toolRoot, home = paths().home): string {
  machineName(from);
  const entry = join(root, 'bin', 'xagents');
  // authorized_keys 的 command="…" 里双引号和反斜杠要转义，换行会断行：路径里有这些字符就不配对，说清楚。
  for (const value of [runtime.execPath, entry, home]) if (/["\\\r\n\u0000]/.test(value)) throw new Error(`应用或登记处的位置里有引号、反斜杠或换行（${value}），没法配对。请把应用装到别的位置。`);
  return ['/usr/bin/env', ...(runtime.versions.electron ? ['ELECTRON_RUN_AS_NODE=1'] : []), `XAGENTS_HOME=${quote(home)}`, quote(runtime.execPath), quote(entry), 'remote', '--from', from].join(' ');
}
const authorizedKeys = (home = homedir()) => join(home, '.ssh', 'authorized_keys');
const marker = (name: string) => `xagents:${name}`;
// 自己那一行：restrict,command="…" ssh-ed25519 <钥匙> xagents:<名字>。只认这个样子的行是自己的。
const ourLine = (line: string, name?: string) => /^restrict,command="[^"]*" ssh-ed25519 [A-Za-z0-9+/]+={0,2} xagents:[A-Za-z0-9-]+$/.test(line.trim()) && (!name || line.trim().endsWith(` ${marker(name)}`));
// 这一行里有没有这把钥匙：sshd 认任意空白分隔（空格、制表符都行），所以按空白切开逐段比；注释行不算。宁可多拒，不漏。
const hasKey = (line: string, key: string) => !line.trim().startsWith('#') && line.split(/\s+/).includes(key.split(' ')[1]);
// 改 authorized_keys：只加删带 xagents:<名字> 标记的自己那一行，别的行原样不动；改之前先把原文件备份到废纸篓。
async function editAuthorizedKeys(name: string, edit: (lines: string[]) => string[], home = homedir()): Promise<void> {
  const ssh = join(home, '.ssh'), file = authorizedKeys(home);
  await mkdir(ssh, { recursive: true, mode: 0o700 });
  const dirInfo = await lstat(ssh);
  if (!dirInfo.isDirectory()) throw new Error('~/.ssh 不是普通文件夹，没有动它。');
  let text: string | undefined;
  try {
    const info = await lstat(file);
    if (!info.isFile()) throw new Error('~/.ssh/authorized_keys 是符号链接或不是普通文件，没有动它。请主人先检查这个文件。');
    // 按字节读写：latin1 一个字节对一个字，别的行原样写回，不会因为编码转换变样。
    text = (await readFile(file)).toString('latin1');
  } catch (e) { if (!hasCode(e, 'ENOENT')) throw e; }
  const lines = (text ?? '').split('\n');
  if (lines.at(-1) === '') lines.pop();
  const next = edit(lines);
  if (text !== undefined) await copyToTrash([file], `authorized_keys备份-${name}`);
  await writeAtomic(file, Buffer.from(next.length ? next.join('\n') + '\n' : '', 'latin1'));
}
// 配对、解除配对整个过程（读名单、改 authorized_keys、写名单）在一把跨进程的锁里做，两次同时配对不会互相覆盖丢行。
const pairLock = <T>(fn: () => Promise<T>) => withLock(join(paths().cache, 'machines-pairing'), fn);
export async function pairCommander(text: unknown, windows = isWindows): Promise<Commander> {
  if (windows) throw new Error(MACHINES_WINDOWS);
  await requireMachines();
  const { name, key } = parsePairing(text);
  // 自己那一行按 UTF-8 存（路径里可能有中文），换成和读文件时一样的“一个字节一个字”的写法再放进去。
  const line = Buffer.from(`restrict,command="${remoteCommand(name)}" ${key} ${marker(name)}`, 'utf8').toString('latin1');
  await mkdir(paths().cache, { recursive: true });
  return pairLock(async () => {
    const registry = await readRegistry();
    const other = registry.commanders.find(c => c.key === key && c.name !== name);
    if (other) throw new Error(`这把钥匙已经配对成 ${other.name}，不用再配。要改名先解除 ${other.name}。`);
    // 同名不同钥匙不顶替：可能是另一台同名的电脑，顶替了它就能管原来那台派来的活。那台重装过的，主人先解除再配。
    const same = registry.commanders.find(c => c.name === name);
    if (same && same.key !== key) throw new Error(`已经有一台叫 ${name} 的电脑配对过，钥匙和这次的不一样。如果是那台重装过，先在这里解除 ${name} 再配对；如果是另一台电脑，请把它的电脑名改成不重名的。`);
    await editAuthorizedKeys(name, lines => {
      // 同一把钥匙已经写在别的行里（不带限制，或者别的名字）就拒绝：sshd 认第一条对上的，会让这一行的限制失效。
      const loose = lines.find(l => hasKey(l, key) && !ourLine(l, name));
      if (loose !== undefined) throw new Error('这把钥匙已经写在 ~/.ssh/authorized_keys 的别的行里（不带限制），那样限制会失效。请主人先删掉那一行，再配对。');
      // 自己名字的旧行里钥匙不同（名单和文件对不上）也不顶替。
      if (lines.some(l => ourLine(l, name) && !hasKey(l, key))) throw new Error(`~/.ssh/authorized_keys 里已经有 ${name} 的一行，钥匙和这次的不一样。先在这里解除 ${name} 再配对。`);
      return [...lines.filter(l => !ourLine(l, name)), line];
    });
    const commander: Commander = { name, key, added: same?.added ?? new Date().toISOString() };
    await changeRegistry(r => { r.commanders = [...r.commanders.filter(c => c.name !== name), commander].sort((a, b) => a.name.localeCompare(b.name)); });
    return commander;
  });
}
// 解除配对：删自己那一行（同样先备份）+ 从名单里删。开关关着也能做。
export async function unpairCommander(name: unknown): Promise<void> {
  const clean = machineName(name);
  const file = authorizedKeys();
  await mkdir(paths().cache, { recursive: true });
  await pairLock(async () => {
    if (await readOptional(file).then(t => t.split('\n').some(l => ourLine(l, clean)), () => false)) await editAuthorizedKeys(clean, lines => lines.filter(l => !ourLine(l, clean)));
    await changeRegistry(r => { r.commanders = r.commanders.filter(c => c.name !== clean); });
  });
}
export async function listCommanders(): Promise<{ name: string; added: string; key: string }[]> {
  return (await readRegistry()).commanders.map(c => ({ name: c.name, added: c.added, key: c.key }));
}
