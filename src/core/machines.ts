// 多台电脑：指挥的一方（docs/design-machines.md）。这台电脑经系统远程登录（ssh）把活派到局域网里另一台 Mac 上。
// 每台电脑各装一套完整的派活工作台；这里只管：登记配对过的电脑、专用钥匙、连接（只认配对时记下的身份指纹）、
// 用 git 打包送代码、把带机器名的任务号（mini:<任务号>）转过去。活在哪台跑，任务记录就记在哪台，这里不另存影子记录。
// 被指挥的一方见 remote.ts。两边共用这里的协议常量和名字规则。
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, hostname, userInfo } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { paths, safeName, toolRoot } from './paths.ts';
import { readOptional, withLock, writeAtomic, writeJson } from './fsx.ts';
import { readMachinesAllowed, readSettings } from './settings.ts';
import { findProject, loadProject } from './project.ts';
import { uncommitted } from './project-check.ts';
import { git } from './worktree.ts';
import { selection } from './workers.ts';
import { checkChoice } from './policy.ts';
import { isolationOf, isWho } from './roster.ts';
import { active, selectJobs, listJobs } from './job.ts';
import type { Activity, Job } from './job.ts';
import { allOwnerActions } from './wait.ts';
import type { OwnerAction } from './wait.ts';
import { listTeams } from './team.ts';
import { listChats } from './chat.ts';
import { reconcileSafely } from './runner.ts';
import { externalEnvironment } from './node-runtime.ts';

// 协议号：两边不一致就不派活。应用版本也要一致（hello 里带），两台电脑各自在线更新到同一版。
export const PROTOCOL = 1;
// 远程入口只认这张白名单（设计稿第 6 节）。命令行只带动作名，sshd 把它放进 SSH_ORIGINAL_COMMAND；参数走标准输入，不拼 shell 命令。
// handled、reply：负责人照办、回复那台电脑上主人对“从这台派去的活”的留言，和本机的 inbox 流程对得上。
export const ACTIONS = ['hello', 'push', 'run', 'status', 'inbox', 'collect', 'fetch', 'verify', 'real', 'stop', 'clean', 'rate', 'adopt', 'drop', 'handled', 'reply'] as const;
export type Action = (typeof ACTIONS)[number];
export const isAction = (value: unknown): value is Action => typeof value === 'string' && (ACTIONS as readonly string[]).includes(value);
export const MACHINES_OFF = '多台电脑没打开（设置 → 多台电脑），只有主人能打开。';
// 参数那一行的上限（题目、规则文件、截图都在这一行里）；代码包另算。
export const LINE_MAX = 64 * 1024 * 1024;
export const BUNDLE_MAX = 2 * 1024 * 1024 * 1024;
const REPLY_MAX = 512 * 1024 * 1024;

// 机器名：只许英文字母、数字、连字符（不许下划线：托管项目登记成 <指挥电脑>__<项目>，这样不会撞名），1–32 个字，不以连字符开头。
const NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,31}$/;
export function machineName(value: unknown): string {
  if (typeof value !== 'string' || !NAME.test(value)) throw new Error('电脑名只能用英文字母、数字和连字符，1–32 个字，不能以连字符开头。');
  return value;
}
// 地址：用户名@电脑名（局域网名字或 IP）。两段都不许以连字符开头，防止被 ssh 当成参数。
const USER = /^[a-z_][a-z0-9_.-]{0,31}$/, HOST = /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/;
export function checkAddress(value: unknown): string {
  if (typeof value !== 'string') throw new Error('地址要写成 用户名@电脑名.local。');
  const at = value.indexOf('@');
  if (at < 1 || !USER.test(value.slice(0, at)) || !HOST.test(value.slice(at + 1))) throw new Error('地址要写成 用户名@电脑名.local，只能用英文字母、数字、点和连字符。');
  return value;
}
// 带机器名的任务号：mini:1018-0130-codex-fix。本机任务号里不会有冒号（safeName 不许）。
export type RemoteRef = { machine: string; id: string };
export function parseRemoteId(value: string): RemoteRef | undefined {
  const at = value.indexOf(':');
  if (at < 0) return;
  const machine = machineName(value.slice(0, at)), id = value.slice(at + 1);
  if (!id || id.length > 200) throw new Error(`任务号 ${value} 不完整。`);
  safeName(id);
  return { machine, id };
}
export const remoteId = (machine: string, id: string) => `${machine}:${id}`;

// 跑一个系统程序（ssh-keygen、scutil），只要标准输出；不经 shell。
function run(file: string, args: string[]): Promise<string> {
  return new Promise((done, fail) => {
    const child = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'], env: externalEnvironment() });
    const out: Buffer[] = [], err: Buffer[] = [];
    child.stdout.on('data', (b: Buffer) => out.push(b)); child.stderr.on('data', (b: Buffer) => err.push(b));
    child.once('error', fail);
    child.once('close', code => code === 0 ? done(Buffer.concat(out).toString('utf8')) : fail(new Error(`${file} 没跑成：${Buffer.concat(err).toString('utf8').trim().slice(0, 300)}`)));
  });
}

// ---------- 钥匙和身份指纹 ----------

// ssh 公开钥匙：类型 + base64。只认这几种主机身份；指挥电脑的专用钥匙只用 ed25519。
const KEY_TYPES = ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa'];
export function parsePublicKey(text: string, only?: string): { type: string; blob: string } {
  const [type, blob] = text.trim().split(/\s+/);
  if (!type || !blob || !KEY_TYPES.includes(type) || (only && type !== only) || !/^[A-Za-z0-9+/]+={0,2}$/.test(blob) || blob.length > 4096) throw new Error('钥匙格式不对。');
  const raw = Buffer.from(blob, 'base64');
  const length = raw.length >= 4 ? raw.readUInt32BE(0) : -1;
  // 钥匙内容开头自带一遍类型名，和外面写的要一致；ed25519 的长度是固定的 51 字节。
  if (length !== Buffer.byteLength(type.startsWith('rsa-sha2') ? 'ssh-rsa' : type) || raw.subarray(4, 4 + length).toString('latin1') !== (type.startsWith('rsa-sha2') ? 'ssh-rsa' : type)
    || (type === 'ssh-ed25519' && raw.length !== 51) || raw.toString('base64') !== blob) throw new Error('钥匙格式不对。');
  return { type, blob };
}
// 和 ssh-keygen -l 显示的一样：SHA256:<base64，去掉末尾的 =>。
export const fingerprint = (blob: string) => `SHA256:${createHash('sha256').update(Buffer.from(blob, 'base64')).digest('base64').replace(/=+$/, '')}`;

// 专用钥匙放 ~/.ssh：macOS 上三种隔离都禁读这个目录，选手拿不到（设计稿第 4 节）。
export const keyFile = (home = homedir()) => join(home, '.ssh', 'xagents_ed25519');
export async function ensureKey(home = homedir()): Promise<string> {
  const file = keyFile(home);
  const existing = await readOptional(`${file}.pub`);
  if (existing) {
    const info = await lstat(file).catch(() => null);
    if (!info?.isFile()) throw new Error(`${file} 不是普通文件，请检查后再试。`);
    const { type, blob } = parsePublicKey(existing, 'ssh-ed25519');
    return `${type} ${blob}`;
  }
  await mkdir(join(home, '.ssh'), { recursive: true, mode: 0o700 });
  await run('/usr/bin/ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', `xagents:${localName()}`, '-f', file]);
  const { type, blob } = parsePublicKey(await readFile(`${file}.pub`, 'utf8'), 'ssh-ed25519');
  return `${type} ${blob}`;
}

// 这台电脑的名字（配对文字里给对方看、对方据此建托管目录）：系统电脑名去掉 .local，只留字母、数字、连字符。
export function localName(raw = hostname()): string {
  const name = raw.replace(/\.local\.?$/i, '').split('.')[0].replace(/[^A-Za-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32).replace(/-+$/, '');
  return name || 'mac';
}
// 这台电脑给别人连的地址：用户名@局域网名字.local，后面带上这台系统远程登录的身份（主机公钥），配对时主人整段复制。
// 指挥方第一次连就只认这段里的身份：.local 走局域网广播解析，谁都能抢答，不能“先连上再记下对方是谁”。
export const HOST_KEY_FILE = '/etc/ssh/ssh_host_ed25519_key.pub';
export async function localAddress(hostKeyFile = HOST_KEY_FILE): Promise<string> {
  let host = '';
  try { host = (await run('/usr/sbin/scutil', ['--get', 'LocalHostName'])).trim(); } catch { /* 拿不到就用系统电脑名 */ }
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(host)) host = localName();
  let identity: { type: string; blob: string };
  try { identity = parsePublicKey(await readFile(hostKeyFile, 'utf8')); }
  catch { throw new Error('读不到这台电脑远程登录的身份：请先在系统设置 → 通用 → 共享里打开“远程登录”。'); }
  return `${userInfo().username}@${host}.local ${identity.type} ${identity.blob}`;
}
// 解析主人粘贴的地址：用户名@电脑名 加上那台的身份（主机公钥）。只给地址不带身份的一律不收。
export function parseAddress(value: unknown): { address: string; hostKey: string } {
  const parts = typeof value === 'string' && value.length <= 600 ? value.trim().split(/\s+/) : [];
  if (parts.length !== 3) throw new Error('地址不完整：请在另一台电脑的“多台电脑”里点“复制”这台的地址，原样整段粘贴过来（里面带着那台的身份）。');
  const address = checkAddress(parts[0]);
  const { type, blob } = parsePublicKey(`${parts[1]} ${parts[2]}`);
  return { address, hostKey: `${type} ${blob}` };
}
// 配对文字：版本号、这台电脑的名字、专用钥匙的公开部分。对方粘贴后在 authorized_keys 里加一行受限的。
export const PAIR_PREFIX = 'xagents-pair';
export async function pairingText(): Promise<string> {
  await requireMachines();
  return `${PAIR_PREFIX} 1 ${localName()} ${await ensureKey()}`;
}
export function parsePairing(text: unknown): { name: string; key: string } {
  if (typeof text !== 'string' || text.length > 1000) throw new Error('配对文字不对：请在另一台电脑的“多台电脑”里点“复制”，原样粘贴过来。');
  const parts = text.trim().split(/\s+/);
  if (parts.length !== 5 || parts[0] !== PAIR_PREFIX || parts[1] !== '1') throw new Error('配对文字不对：请在另一台电脑的“多台电脑”里点“复制”，原样粘贴过来。');
  const name = machineName(parts[2]);
  const { type, blob } = parsePublicKey(`${parts[3]} ${parts[4]}`, 'ssh-ed25519');
  return { name, key: `${type} ${blob}` };
}

// ---------- 登记 ----------

// 指挥方记 machines（配对过、能派活过去的电脑）；被指挥方记 commanders（配对进来、能派活到这里的电脑）。同一个文件。
export type Machine = { name: string; address: string; hostKey: string; fingerprint: string; added: string };
export type Commander = { name: string; key: string; added: string };
export type Registry = { version: 1; machines: Machine[]; commanders: Commander[] };
const registryFile = () => join(paths().home, 'machines.json');
const validMachine = (m: unknown): m is Machine => {
  try {
    const v = m as Machine;
    machineName(v.name); checkAddress(v.address);
    const { blob } = parsePublicKey(v.hostKey);
    return v.fingerprint === fingerprint(blob) && typeof v.added === 'string';
  } catch { return false; }
};
const validCommander = (c: unknown): c is Commander => {
  try { const v = c as Commander; machineName(v.name); parsePublicKey(v.key, 'ssh-ed25519'); return typeof v.added === 'string'; } catch { return false; }
};
export async function readRegistry(): Promise<Registry> {
  const text = await readOptional(registryFile());
  if (!text) return { version: 1, machines: [], commanders: [] };
  let raw: Partial<Registry>;
  try { raw = JSON.parse(text); } catch { throw new Error(`电脑登记文件写坏了：${registryFile()}。请在设置里重新配对。`); }
  // 写坏的单条丢掉，不拖垮整份。
  return { version: 1, machines: (Array.isArray(raw.machines) ? raw.machines : []).filter(validMachine), commanders: (Array.isArray(raw.commanders) ? raw.commanders : []).filter(validCommander) };
}
export async function changeRegistry<T>(edit: (registry: Registry) => T | Promise<T>): Promise<T> {
  return withLock(join(paths().cache, 'machines-registry'), async () => {
    const registry = await readRegistry();
    const result = await edit(registry);
    await writeJson(registryFile(), registry);
    return result;
  });
}
export async function requireMachines() {
  if (!await readMachinesAllowed()) throw new Error(MACHINES_OFF);
}
export async function findMachine(name: string): Promise<Machine> {
  machineName(name);
  const found = (await readRegistry()).machines.find(m => m.name === name);
  if (!found) throw new Error(`还没有配对叫 ${name} 的电脑。主人在设置 → 多台电脑里添加，xagents machine list 看已配对的。`);
  return found;
}

// ---------- 连接 ----------

// 测试钩子：XAGENTS_SSH 指定替身程序（和 XAGENTS_TRASH 一样只供测试；能改这台电脑环境变量的人本来就能运行任何东西）。
const sshProgram = () => process.env.XAGENTS_SSH || '/usr/bin/ssh';
export class Unreachable extends Error {}
// ssh 的英文报错换成一句中文给主人看（界面上的字全部中文）；认不出的不照抄英文，只给通用的那句。
export function sshReason(stderr: string): string {
  if (/could not resolve hostname/i.test(stderr)) return '（局域网里找不到这个电脑名）';
  if (/connection refused/i.test(stderr)) return '（那台拒绝连接，多半没打开远程登录）';
  if (/timed out/i.test(stderr)) return '（连接超时）';
  if (/no route to host|network is unreachable/i.test(stderr)) return '（网络不通）';
  return '';
}
export function sshArgs(machine: Pick<Machine, 'name' | 'address'>, action: Action, knownHosts: string, key = keyFile()): string[] {
  // -F /dev/null：不读主人的 ssh 设置（跳板、别名、转发都不要）；只用专用钥匙，不碰钥匙代理；
  // 身份只认 knownHosts 里那一行（主人粘贴地址时带来的），第一次连也一样，从不“先接受再记下”；HostKeyAlias 让地址变了也照认指纹（设计稿第 8 节）。
  const o = (value: string) => ['-o', value];
  return ['-F', '/dev/null', '-i', key, ...o('IdentitiesOnly=yes'), ...o('IdentityAgent=none'), ...o('BatchMode=yes'), ...o('ConnectTimeout=8'),
    ...o('StrictHostKeyChecking=yes'), ...o(`UserKnownHostsFile=${knownHosts}`), ...o('GlobalKnownHostsFile=/dev/null'),
    ...o(`HostKeyAlias=xagents-${machine.name}`), ...o('UpdateHostKeys=no'), ...o('ForwardAgent=no'), ...o('ForwardX11=no'), ...o('ClearAllForwardings=yes'),
    ...o('ControlMaster=no'), ...o('ControlPath=none'), ...o('PermitLocalCommand=no'), ...o('ServerAliveInterval=15'), ...o('ServerAliveCountMax=4'), ...o('LogLevel=ERROR'),
    '-T', '--', machine.address, action];
}
const plain = (text: string, max = 2000) => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, '').slice(0, max).trim();
// 被掐断（强制退出、断电）时 finally 不跑，临时目录会留下：每次连接、每次远程入口启动都清掉超过 1 小时的这几类。
// 都是这里自己建的临时文件，不是主人的东西，和 cache 里其他临时目录一样直接删。
const TEMP_PREFIXES = ['remote-in-', 'bundle-', 'first-contact-'];
export async function sweepTemp(maxAge = 3600_000, now = Date.now()): Promise<void> {
  const dir = paths().cache;
  let names: string[];
  try { names = await readdir(dir); } catch { return; }
  for (const name of names) {
    if (!TEMP_PREFIXES.some(p => name.startsWith(p))) continue;
    try {
      const info = await lstat(join(dir, name));
      if (info.isDirectory() && now - info.mtimeMs > maxAge) await rm(join(dir, name), { recursive: true, force: true });
    } catch { /* 别的进程刚删掉了 */ }
  }
}
// 每个动作最多等多久：送代码、跑验收要久一些；超时就断开，按“连不上”处理（活如果已经派过去，还在那台跑）。
const TIMEOUTS: Partial<Record<Action, number>> = { push: 30 * 60_000, run: 10 * 60_000, collect: 10 * 60_000, fetch: 10 * 60_000, verify: 2 * 60 * 60_000 };
export const timeoutOf = (action: Action) => TIMEOUTS[action] ?? 2 * 60_000;
// 发一个动作：标准输入第一行是 JSON 参数，push 时后面接代码包；标准输出是一行 JSON 回答。
export async function call<T = unknown>(machine: Pick<Machine, 'name' | 'address' | 'hostKey'>, action: Action, params: Record<string, unknown> = {}, payload?: string, timeout = timeoutOf(action)): Promise<T> {
  const dir = join(paths().cache, 'machines');
  await mkdir(dir, { recursive: true });
  await sweepTemp();
  const known = join(dir, `${machine.name}.known_hosts`);
  await writeAtomic(known, `xagents-${machine.name} ${machine.hostKey}\n`);
  const args = sshArgs(machine, action, known);
  const env = externalEnvironment();
  delete env.SSH_AUTH_SOCK;
  const child = spawn(sshProgram(), args, { stdio: ['pipe', 'pipe', 'pipe'], env });
  const out: Buffer[] = [], err: Buffer[] = [];
  let outSize = 0, errSize = 0, tooBig = false, sendError: Error | undefined;
  child.stdout.on('data', (b: Buffer) => { outSize += b.length; if (outSize > REPLY_MAX) { tooBig = true; child.kill('SIGKILL'); } else out.push(b); });
  child.stderr.on('data', (b: Buffer) => { if (errSize < 65536) { err.push(b); errSize += b.length; } });
  const closed = new Promise<number | null>((done, fail) => { child.once('error', fail); child.once('close', done); });
  // 发送和对方退出赛跑：对方提前退出（断网、包太大被拒、磁盘满）时 stdin 关掉，立刻停止读代码包，不能干等一个永远不来的结束。
  let source: ReturnType<typeof createReadStream> | undefined;
  const stopSending = () => { source?.destroy(); };
  child.stdin.on('error', stopSending);
  child.stdin.on('close', stopSending);
  const send = (async () => {
    child.stdin.write(JSON.stringify(params) + '\n');
    if (payload) {
      const s = source = createReadStream(payload);
      await new Promise<void>((done, fail) => { s.once('error', fail); s.once('close', done); s.pipe(child.stdin, { end: false }); });
    }
    child.stdin.end();
  })().catch((e: Error) => { sendError = e; child.kill('SIGKILL'); });
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<'timeout'>(done => { timer = setTimeout(() => done('timeout'), timeout); });
  const code = await Promise.race([closed, expired]).finally(() => clearTimeout(timer));
  if (code === 'timeout') {
    // 只掐 ssh 这一个进程，不再等它的输出管道关上（管道可能被别的进程拿着）。
    stopSending(); child.kill('SIGKILL'); child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
    throw new Unreachable(`${machine.name} 超过 ${Math.round(timeout / 60_000) || 1} 分钟没回，已断开。活如果已经派过去，还在那台跑着，等连上再查。`);
  }
  await send;
  const stderr = plain(Buffer.concat(err).toString('utf8'));
  if (tooBig) throw new Error(`${machine.name} 回的内容太大，没收下。`);
  if (sendError && code !== 255) throw new Error(`读要送给 ${machine.name} 的代码包出错：${plain(sendError.message, 300)}`);
  if (code === 255) {
    if (/host key verification failed|remote host identification has changed|host key for .* has changed/i.test(stderr)) {
      throw new Error(`${machine.name} 的身份指纹和配对时记下的不一致，已拒绝连接。可能有人冒充，也可能那台电脑重装过系统；确认是自己的电脑后，在设置里解除配对再重新添加。`);
    }
    if (/permission denied/i.test(stderr)) throw new Unreachable(`${machine.name} 不认这台电脑的钥匙：请在那台电脑的设置 → 多台电脑里重新配对。`);
    throw new Unreachable(`连不上 ${machine.name}${sshReason(stderr)}。请确认它开着机、在同一个局域网、打开了系统的远程登录。`);
  }
  const lines = Buffer.concat(out).toString('utf8').split('\n').filter(l => l.trim());
  let reply: { ok?: unknown; data?: unknown; error?: unknown };
  try { reply = JSON.parse(lines.at(-1) ?? ''); }
  catch { throw new Error(`${machine.name} 的回答看不懂${stderr ? `（${stderr.split('\n')[0]}）` : ''}：那台电脑可能没装派活工作台，或者版本太旧。`); }
  if (reply.ok !== true) throw new Error(`${machine.name}：${plain(typeof reply.error === 'string' ? reply.error : '出错了，没有说明。')}`);
  return reply.data as T;
}

export type Hello = { protocol: number; version: string; name: string; machinesOn: boolean; selfcheck: { ok: boolean | null; note: string; at: string | null }; hasBase?: boolean; known?: string[] };
export async function appVersion(): Promise<string> {
  return (JSON.parse(await readFile(join(toolRoot, 'package.json'), 'utf8')) as { version?: string }).version ?? '';
}
export async function checkHello(name: string, hello: Hello): Promise<Hello> {
  if (!hello || hello.protocol !== PROTOCOL) throw new Error(`${name} 上的派活工作台版本和这台对不上，请把两台电脑都更新到最新版。`);
  const mine = await appVersion();
  if (hello.version !== mine) throw new Error(`${name} 上的派活工作台是 ${plain(String(hello.version), 40)}，这台是 ${mine}。请把两台更新到同一版再派活。`);
  return hello;
}

// 添加电脑、改地址（主人在应用里做，桥上的函数）。主人粘贴的地址里带着那台的身份（主机公钥），第一次连就只认它；
// 名字已登记时身份必须和记下的一样（地址变了、身份不变就能继续用），不一样就不顶替：那台重装过的，先解除再添加。
export async function addMachine(name: unknown, text: unknown): Promise<{ machine: Machine; hello: Hello }> {
  await requireMachines();
  const clean = machineName(name), { address: target, hostKey } = parseAddress(text);
  await ensureKey();
  const existing = (await readRegistry()).machines.find(m => m.name === clean);
  if (existing && existing.hostKey !== hostKey) throw new Error(`已经记下的 ${clean} 的身份和这次粘贴的不一样。如果是那台重装过系统，先解除配对再添加；不确定就别连。`);
  let hello: Hello;
  try { hello = await call<Hello>({ name: clean, address: target, hostKey }, 'hello'); }
  catch (e) {
    if (!existing && /身份指纹和配对时记下的不一致/.test((e as Error).message)) throw new Error(`连上的 ${target} 和粘贴的身份对不上，已拒绝连接：可能局域网里有别的电脑冒充，也可能地址复制错了。请在那台电脑上重新复制地址再试。`);
    throw e;
  }
  await checkHello(clean, hello);
  if (!hello.machinesOn) throw new Error(`${clean} 没打开多台电脑：请先在那台电脑的设置 → 多台电脑里打开开关，再试连。`);
  const machine: Machine = { name: clean, address: target, hostKey, fingerprint: fingerprint(parsePublicKey(hostKey).blob), added: existing?.added ?? new Date().toISOString() };
  await changeRegistry(r => { r.machines = [...r.machines.filter(m => m.name !== clean), machine].sort((a, b) => a.name.localeCompare(b.name)); });
  return { machine, hello };
}
// 解除配对（指挥方这一侧）：删掉登记和上次看到的状态；对方那一行钥匙要在对方设置里删。
export async function removeMachine(name: unknown): Promise<void> {
  const clean = machineName(name);
  await changeRegistry(r => { r.machines = r.machines.filter(m => m.name !== clean); });
  for (const file of [`${clean}.json`, `${clean}.known_hosts`]) await rm(join(paths().cache, 'machines', file), { force: true });
}
export async function checkMachine(name: string): Promise<Hello> {
  await requireMachines();
  const machine = await findMachine(name);
  return checkHello(name, await call<Hello>(machine, 'hello'));
}

// ---------- 送代码 ----------

// git 包必须带引用，不能直接按提交号打。做法：建一个临时裸仓库，alternates 指向主人仓库的对象库（不往主人仓库里写任何引用），
// 在临时仓库里放一个临时引用，再只打对方还没有的部分（对方 hello 里报了已有哪些提交）。
export async function makeBundle(repo: string, commit: string, known: string[] = []): Promise<{ file: string; dispose: () => Promise<void> }> {
  await mkdir(paths().cache, { recursive: true });
  const temp = await mkdtemp(join(paths().cache, 'bundle-'));
  try {
    const common = resolve(repo, (await git(repo, ['rev-parse', '--git-common-dir'])).trim());
    const bare = join(temp, 'send.git');
    await git(temp, ['init', '--bare', '-q', bare]);
    await writeFile(join(bare, 'objects', 'info', 'alternates'), `${join(common, 'objects')}\n`);
    await git(bare, ['update-ref', 'refs/xagents/send', commit]);
    const have: string[] = [];
    for (const sha of known.filter(k => /^[0-9a-f]{40}$/.test(k)).slice(0, 50)) {
      if (sha === commit) continue;
      try { await git(bare, ['cat-file', '-e', `${sha}^{commit}`]); have.push(`^${sha}`); } catch { /* 这台没有的就不当边界 */ }
    }
    const file = join(temp, 'send.bundle');
    await git(bare, ['bundle', 'create', '-q', file, 'refs/xagents/send', ...have]);
    return { file, dispose: () => rm(temp, { recursive: true, force: true }) };
  } catch (e) { await rm(temp, { recursive: true, force: true }); throw e; }
}
// 确保对方托管仓库里有这个提交：已有就不送，没有就只送增量。
async function sendCommit(machine: Machine, project: string, repo: string, commit: string): Promise<Hello> {
  const hello = await checkHello(machine.name, await call<Hello>(machine, 'hello', { project, base: commit }));
  if (hello.hasBase) return hello;
  const bundle = await makeBundle(repo, commit, hello.known ?? []);
  try { await call(machine, 'push', { project, commit }, bundle.file); }
  finally { await bundle.dispose(); }
  return hello;
}

// ---------- 派活 ----------

export type RemoteRunOptions = { who: string[]; summary?: string; kind?: string; title?: string; project?: string; base?: string; ro?: boolean; dirtyOk?: boolean; real?: boolean | string };
export type RemoteJobSummary = { id: string; who: string; state: Job['state']; error?: string; network?: true };
export async function remoteRun(name: string, file: string, options: RemoteRunOptions): Promise<{ machine: string; batch: string; jobs: RemoteJobSummary[] }> {
  await requireMachines();
  const machine = await findMachine(name);
  if (!options.who.length) throw new Error('还没选择选手，请加上 --who codex:xhigh（可以重复）。');
  if (!options.summary?.trim()) throw new Error('请用 --summary 写一两句给主人看的‘要做什么’，用大白话，不写文件名和技术细节。');
  // 这台主人的设置同样管着负责人：只能在这台允许的范围里派（对方再按它自己的设置收一次）。
  const { workers, vendors: vendorsPolicy, archivedProjects } = await readSettings();
  for (const choice of options.who.map(selection)) {
    checkChoice(workers, choice, vendorsPolicy);
    if (isolationOf(choice.who) !== 'codex') throw new Error('派到别的电脑第一版只派 Codex 那一路（含借 Codex 跑的 DeepSeek）。');
  }
  const project = await findProject(options.project);
  if (archivedProjects.includes(project.name)) throw new Error(`项目 ${project.name} 已归档。要派活先取消归档：xagents project unarchive ${project.name}`);
  const dirty = await uncommitted(project);
  if (dirty.length && !options.dirtyOk) throw new Error(`主目录有 ${dirty.length} 个文件没提交，送到 ${name} 的只有提交过的代码。先提交要给选手的东西；确认这些改动和这件活无关，再加 --dirty-ok 派活。`);
  const base = (await git(project.repo, ['rev-parse', '--verify', '--end-of-options', `${options.base || 'main'}^{commit}`])).trim();
  const prompt = await readFile(resolve(file), 'utf8');
  const rules = project.rules ? await readFile(resolve(project.repo, project.rules), 'utf8') : undefined;
  const hello = await sendCommit(machine, project.name, project.repo, base);
  if (!hello.machinesOn) throw new Error(`${name} 没打开多台电脑，只有那台的主人能打开。`);
  const result = await call<{ batch: string; jobs: RemoteJobSummary[] }>(machine, 'run', {
    project: project.name, base, file: fileName(file), prompt, title: options.title ?? '', summary: options.summary, kind: options.kind ?? '',
    who: options.who, ro: !!options.ro, real: options.real ?? false,
    setup: project.setup, verify: project.verify, denyReadExtra: project.denyReadExtra, ...(rules !== undefined ? { rules } : {}),
  });
  // 顺手问一次那台的进度并存下来：桌面应用的看板读这份存档，新派的活马上就有卡，不用等后台下一次去问。没问到不影响派活。
  await remoteStatus(name).catch(() => {});
  return { machine: name, batch: remoteId(name, result.batch), jobs: result.jobs.map(j => ({ ...j, id: remoteId(name, j.id) })) };
}
// 题目文件名原样带过去（对方据此起任务号和批号），只留最后一段。
function fileName(file: string) {
  const name = resolve(file).split(/[\\/]/).at(-1) ?? 'task.md';
  return /^[^\u0000-\u001f/\\]{1,100}$/.test(name) && name !== '.' && name !== '..' ? name : `task${extname(name).slice(0, 10) || '.md'}`;
}

// ---------- 转发 ----------

export async function forward<T = unknown>(ref: RemoteRef, action: Action, params: Record<string, unknown> = {}): Promise<T> {
  return call<T>(await findMachine(ref.machine), action, { id: ref.id, ...params });
}
// 对方送回的任务记录（去掉了启动命令等内部字段），任务号换成带机器名的。
const tagJobs = (machine: string, jobs: Job[]) => jobs.map(j => ({ ...j, id: remoteId(machine, j.id), batch: remoteId(machine, j.batch) }));
// 上次问到的样子：at 是最后一次问到的时间；failedAt、failure 是之后最近一次没问到的时间和原因（问到了就清掉）。
// 命令行 status 和桌面应用后台的定时器都写它；看板只读它，自己从不连别的电脑（docs/design-machines.md 第 7 节）。
type Seen = { at: string; jobs: Job[]; failedAt?: string; failure?: string };
const seenFile = (name: string) => join(paths().cache, 'machines', `${name}.json`);
async function readSeen(name: string): Promise<Seen | undefined> {
  try {
    const seen = JSON.parse(await readOptional(seenFile(name)) || 'null') as Seen | null;
    return seen && typeof seen.at === 'string' && Array.isArray(seen.jobs) ? seen : undefined;
  } catch { return undefined; }
}
async function writeSeen(name: string, seen: Seen) {
  await mkdir(join(paths().cache, 'machines'), { recursive: true });
  await writeJson(seenFile(name), seen);
}
export async function remoteStatus(name: string, ids?: string[]): Promise<Job[]> {
  const machine = await findMachine(name);
  const jobs = tagJobs(name, await call<Job[]>(machine, 'status', ids ? { ids } : {}));
  if (!ids) await writeSeen(name, { at: new Date().toISOString(), jobs });
  return jobs;
}
// 各台电脑上“从这台派去的”活：开关开着才去问；连不上的用上次看到的，并标明。
export type MachineView = { machine: string; jobs: Job[]; unreachable?: string; seenAt?: string };
export async function allRemoteStatus(): Promise<MachineView[]> {
  if (!await readMachinesAllowed()) return [];
  const out: MachineView[] = [];
  for (const machine of (await readRegistry()).machines) {
    // 问的途中主人关了开关：剩下的电脑不再去问。
    if (!await readMachinesAllowed()) break;
    try { out.push({ machine: machine.name, jobs: await remoteStatus(machine.name) }); }
    catch (e) {
      const seen = await readSeen(machine.name), failure = (e as Error).message;
      // 记下这次没问到（保留上次的活），看板据此写“连不上 · 上次看到 …”。
      if (seen) await writeSeen(machine.name, { ...seen, failedAt: new Date().toISOString(), failure }).catch(() => {});
      if (!(e instanceof Unreachable)) { out.push({ machine: machine.name, jobs: [], unreachable: failure }); continue; }
      out.push({ machine: machine.name, jobs: seen?.jobs ?? [], unreachable: failure, ...(seen ? { seenAt: seen.at } : {}) });
    }
  }
  return out;
}
// 看板用：各台上次问到的活（只读文件，不连别的电脑）。offline：之后最近一次没问到的原因，问到了就是 null。
// 那台送来的记录不直接当 Job 用：按看板要用的字段逐个检查后重新拼一份（remoteJob），坏的单条丢掉，一条坏数据拖不垮整份看板。
export type RemoteJob = Job & { sourceProject?: string };
export type RemoteBoard = { machine: string; seen: string; offline: string | null; jobs: RemoteJob[] };
export async function readRemoteBoard(): Promise<RemoteBoard[]> {
  if (!await readMachinesAllowed()) return [];
  const out: RemoteBoard[] = [];
  for (const { name } of (await readRegistry()).machines) {
    const seen = await readSeen(name);
    if (!seen) continue;
    const jobs = seen.jobs.map(j => remoteJob(j, name)).filter(j => j !== null);
    if (!jobs.length) continue;
    const offline = seen.failedAt && seen.failedAt >= seen.at ? (typeof seen.failure === 'string' && seen.failure ? seen.failure : `连不上 ${name}。`) : null;
    out.push({ machine: name, seen: seen.at, offline, jobs });
  }
  return out;
}
const STATES: readonly string[] = ['queued', 'running', 'done', 'failed', 'stopped', 'lost'];
const ACTIVITY: readonly string[] = ['cmd', 'edit', 'read', 'say'];
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === 'string';
const isTime = (v: unknown): v is string => typeof v === 'string' && Number.isFinite(Date.parse(v));
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const listOf = <T>(v: unknown, pick: (item: unknown) => T | undefined): T[] => Array.isArray(v) ? v.map(pick).filter((x): x is T => x !== undefined) : [];
const reasonAt = (v: unknown) => isObject(v) && isText(v.reason) && isTime(v.at) ? { reason: v.reason, at: v.at } : undefined;
// 任务号、批号必须带这台记下的电脑名，状态、选手认得出，标题、类型、开始时间齐全，否则整条丢掉；其余字段不对只丢那一项。
// 打分、留言记在那台（这里只读、不显示），不收。
export function remoteJob(raw: unknown, name: string): RemoteJob | null {
  if (!isObject(raw)) return null;
  const { id, batch, who, state, kind, title } = raw, started = raw.started ?? raw.created;
  if (!isText(id) || !id.startsWith(`${name}:`) || !isText(batch) || !batch.startsWith(`${name}:`) || !isTime(started)
    || !isText(state) || !STATES.includes(state) || !isWho(who) || !isText(title) || !isText(kind)) return null;
  const { decision, redo, verify, realCheck, timing } = raw;
  const result = isObject(realCheck) && isObject(realCheck.result) ? realCheck.result : undefined;
  return {
    id, batch, who, kind, title, state: state as Job['state'], started, created: isTime(raw.created) ? raw.created : started,
    project: isText(raw.project) ? raw.project : '', ...(isText(raw.sourceProject) ? { sourceProject: raw.sourceProject } : {}),
    repo: '', worktree: '', branch: '', base: isText(raw.base) ? raw.base : '',
    model: isText(raw.model) ? raw.model : '', effort: isText(raw.effort) ? raw.effort : '', ...(raw.fast === true ? { fast: true as const } : {}),
    mode: raw.mode === 'workspace-write' ? 'workspace-write' : 'read-only', summary: isText(raw.summary) ? raw.summary : title,
    ...(isTime(raw.ended) ? { ended: raw.ended } : {}), ...(isCount(raw.seconds) ? { seconds: raw.seconds } : {}),
    ...(raw.network === true ? { network: true as const } : {}),
    ...(isObject(decision) && (decision.kind === 'adopt' || decision.kind === 'drop') && isTime(decision.at)
      ? { decision: { kind: decision.kind, at: decision.at, by: decision.by === 'owner' ? 'owner' as const : 'lead' as const, ...(isTime(decision.handled) ? { handled: decision.handled } : {}) } } : {}),
    ...(isObject(redo) && isTime(redo.at) ? { redo: { at: redo.at, by: 'owner' as const, ...(isTime(redo.handled) ? { handled: redo.handled } : {}) } } : {}),
    ...(isObject(verify) && typeof verify.ok === 'boolean' ? { verify: { ok: verify.ok, steps: listOf(verify.steps, s => isObject(s) && typeof s.ok === 'boolean' ? { ok: s.ok, summary: isText(s.summary) ? s.summary : '' } : undefined) } } : {}),
    ...(reasonAt(raw.verifySkip) ? { verifySkip: reasonAt(raw.verifySkip) } : {}),
    sleeps: listOf(raw.sleeps, s => isObject(s) && isTime(s.from) && isTime(s.to) ? { from: s.from, to: s.to } : undefined),
    ...(isObject(realCheck) && typeof realCheck.needed === 'boolean' ? { realCheck: {
      needed: realCheck.needed, steps: listOf(realCheck.steps, s => isText(s) ? s : undefined),
      ...(result && typeof result.ok === 'boolean' && isText(result.note) && isTime(result.at)
        ? { result: { ok: result.ok, note: result.note, at: result.at, shots: listOf(result.shots, s => isText(s) ? s : undefined), by: 'lead' as const } } : {}),
      ...(reasonAt(realCheck.skipped) ? { skipped: reasonAt(realCheck.skipped) } : {}),
    } } : {}),
    activity: listOf(raw.activity, a => isObject(a) && isTime(a.at) && isText(a.kind) && ACTIVITY.includes(a.kind) && isText(a.text) ? { at: a.at, kind: a.kind as Activity['kind'], text: a.text } : undefined).slice(-3),
    ...(isObject(timing) && isCount(timing.steps) && isCount(timing.toolSeconds) ? { timing: { steps: timing.steps, toolSeconds: timing.toolSeconds } } : {}),
  };
}
export async function remoteInbox(name: string): Promise<OwnerAction[]> {
  const actions = await call<OwnerAction[]>(await findMachine(name), 'inbox');
  return actions.map(a => ({ ...a, id: remoteId(name, a.id), key: `${name}:${a.key}` }));
}
// collect：先在对方整理报告；fetch：只取。report.md、diff.patch 放进 ~/.xagents/remote/<机器>/<任务号>/。
export async function remoteFetch(ref: RemoteRef, collectFirst: boolean): Promise<string[]> {
  const data = await forward<{ files: { name: 'report.md' | 'diff.patch'; data: string }[] }>(ref, collectFirst ? 'collect' : 'fetch');
  const dir = join(paths().home, 'remote', ref.machine, safeName(ref.id));
  await mkdir(dir, { recursive: true });
  const saved: string[] = [];
  for (const file of data.files) {
    if (file.name !== 'report.md' && file.name !== 'diff.patch') continue;
    await writeAtomic(join(dir, file.name), Buffer.from(file.data, 'base64'));
    saved.push(join(dir, file.name));
  }
  if (!saved.length) throw new Error(`${remoteId(ref.machine, ref.id)} 还没有报告。先 xagents collect ${remoteId(ref.machine, ref.id)}。`);
  return saved;
}
// 跨电脑采用：能改文件的活，负责人先在这台把补丁打进分支、提交、合并，再把合并提交送过去，对方核对这个提交确实存在（验收把关不变）。
// 只读的活（审查、调研）没有补丁可合，和本机一样不用带合并提交号；是不是只读以对方的任务记录为准，对方也会再核对一遍。
export async function remoteAdopt(ref: RemoteRef, note: string | undefined, merged: string | undefined): Promise<Job> {
  if (merged !== undefined && !/^[0-9a-f]{7,40}$/i.test(merged)) throw new Error('--merged 请填写合并提交号（7–40 位十六进制）。');
  const machine = await findMachine(ref.machine);
  const [job] = await call<(Job & { sourceProject?: string })[]>(machine, 'status', { ids: [ref.id] });
  if (!job) throw new Error(`找不到 ${remoteId(ref.machine, ref.id)}。`);
  if (merged === undefined) {
    if (job.mode !== 'read-only') throw new Error(`跨电脑采用要带 --merged：先在这台把 ${ref.machine} 的补丁（xagents collect 取回的 diff.patch）打进分支、合并，再 xagents adopt ${remoteId(ref.machine, ref.id)} --merged <合并提交号>。`);
    const decided = await call<Job>(machine, 'adopt', { id: ref.id, note });
    return { ...decided, id: remoteId(ref.machine, decided.id) };
  }
  if (!job.sourceProject) throw new Error(`找不到 ${remoteId(ref.machine, ref.id)} 原来属于这台的哪个项目。`);
  const project = await loadProject(job.sourceProject).catch(() => { throw new Error(`这台没有登记项目 ${job.sourceProject}。`); });
  let commit: string;
  try { commit = (await git(project.repo, ['rev-parse', '--verify', '--end-of-options', `${merged}^{commit}`])).trim(); }
  catch { throw new Error(`这台的项目仓库里找不到提交 ${merged}，请核对后再记。`); }
  await sendCommit(machine, project.name, project.repo, commit);
  const decided = await call<Job>(machine, 'adopt', { id: ref.id, note, merged: commit });
  return { ...decided, id: remoteId(ref.machine, decided.id) };
}
// 真实验收的截图随命令送过去，对方照本机规矩再核对一遍格式和大小。
export async function readShots(files: string[] = []): Promise<{ name: string; data: string }[]> {
  if (files.length > 10) throw new Error('截图最多 10 张。');
  const out: { name: string; data: string }[] = [];
  for (const file of files) {
    const ext = extname(file).toLowerCase();
    if (!['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) throw new Error('截图只支持 .png/.jpg/.jpeg/.webp。');
    const info = await lstat(file);
    if (!info.isFile()) throw new Error('截图必须是普通图片文件，不能是符号链接。');
    if (info.size > 10 * 1024 * 1024) throw new Error('每张截图不能超过 10 MB。');
    out.push({ name: `${String(out.length + 1).padStart(2, '0')}${ext}`, data: (await readFile(file)).toString('base64') });
  }
  return out;
}

// ---------- 等 ----------

// wait 混着本机和别的电脑的任务号：本机照旧 2 秒看一次；别的电脑 15 秒问一次进度和待办；某台连续连不上 30 分钟就返回并说明。
export type MixedWaitResult = { reason: 'finished' | 'owner' | 'unreachable'; jobs: Job[]; fresh: OwnerAction[]; note?: string };
export type MixedWaitIO = { now(): number; sleep(ms: number): Promise<void> };
export async function waitMixed(local: string[], remote: RemoteRef[], io: MixedWaitIO = { now: Date.now, sleep: ms => sleep(ms) }, polls = { local: 2000, remote: 15000, giveUp: 30 * 60_000 }): Promise<MixedWaitResult> {
  const machines = [...new Set(remote.map(r => r.machine))];
  for (const m of machines) await findMachine(m);
  const localActions = async () => allOwnerActions(await listJobs(), await listTeams(), await listChats());
  const remoteActions = async (m: string) => (await remoteInbox(m)).filter(a => remote.some(r => r.machine === m && a.id === remoteId(m, r.id)));
  const known = new Set((await localActions()).map(a => a.key));
  for (const m of machines) { try { for (const a of await remoteActions(m)) known.add(a.key); } catch (e) { if (!(e instanceof Unreachable)) throw e; } }
  const remoteJobs = new Map<string, Job[]>(), lastOk = new Map(machines.map(m => [m, io.now()])), remoteFresh = new Map<string, OwnerAction[]>();
  let asked = -Infinity;
  while (true) {
    const seen = new Set<string>(), jobs: Job[] = [];
    for (const one of local) for (const job of await selectJobs(one)) if (!seen.has(job.id)) { seen.add(job.id); jobs.push(job); }
    await reconcileSafely();
    if (io.now() - asked >= polls.remote) {
      asked = io.now();
      for (const m of machines) {
        try {
          remoteJobs.set(m, await remoteStatus(m, remote.filter(r => r.machine === m).map(r => r.id)));
          remoteFresh.set(m, (await remoteActions(m)).filter(a => !known.has(a.key)));
          lastOk.set(m, io.now());
        } catch (e) {
          if (!(e instanceof Unreachable)) throw e;
          if (io.now() - lastOk.get(m)! >= polls.giveUp) return { reason: 'unreachable', jobs: [...jobs, ...[...remoteJobs.values()].flat()], fresh: [], note: `${(e as Error).message} 已经连续 ${Math.round(polls.giveUp / 60_000)} 分钟连不上，先不等了。` };
        }
      }
    }
    const all = [...jobs, ...[...remoteJobs.values()].flat()];
    const fresh = [...(await localActions()).filter(a => !known.has(a.key)), ...[...remoteFresh.values()].flat()];
    const remoteReady = machines.every(m => remoteJobs.has(m));
    if (remoteReady && !all.some(active)) return { reason: 'finished', jobs: all, fresh };
    if (fresh.length) return { reason: 'owner', jobs: all, fresh };
    await io.sleep(polls.local);
  }
}
