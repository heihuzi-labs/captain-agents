// 多台电脑（docs/design-machines.md）：开关、配对、身份、白名单、送代码、远程派活到取回补丁的整条路。
// 两台电脑用两个临时登记处和两个临时家目录模拟，中间的 ssh 换成替身（test/fixtures/fake-ssh.ts），不联网、不碰真实的 ~/.ssh。
// 第一版只做 Mac 指挥 Mac：Windows 上整份跳过。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { context, exec, root, until } from './helpers.ts';
import { fingerprint, localName, parseAddress, parsePairing, parsePublicKey, parseRemoteId, sshArgs, sshReason, makeBundle, MACHINES_OFF } from '../src/core/machines.ts';
import { parseScutilProxy, systemProxy, remoteCommand, pairCommander, readRequest } from '../src/core/remote.ts';
import { Readable } from 'node:stream';
import { setMachinesAllowed, readMachinesAllowed, writeSettings, MACHINES_WINDOWS } from '../src/core/settings.ts';
import { ensureSelfcheckCached, refreshSelfcheck, SELFCHECK_REFRESH_MS } from '../src/core/selfcheck.ts';
import type { SelfcheckState } from '../src/core/selfcheck.ts';

const skip = process.platform === 'win32' ? '多台电脑第一版只支持 Mac 指挥 Mac' : false;

// 一把格式正确的 ed25519 公开钥匙（随机内容，只用来认身份，不用来签名）。
function edKey(): string {
  const type = Buffer.from('ssh-ed25519');
  const len = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  return `ssh-ed25519 ${Buffer.concat([len(type.length), type, len(32), randomBytes(32)]).toString('base64')}`;
}
// 在独立进程里调核心函数（各用各的登记处和家目录），结果或报错原样带回。
async function core(env: NodeJS.ProcessEnv, module: string, fn: string, ...args: unknown[]): Promise<{ value?: unknown; error?: string }> {
  const code = `import * as m from './src/core/${module}.ts'; try { console.log(JSON.stringify({ value: (await m.${fn}(...${JSON.stringify(args)})) ?? null })); } catch (e) { console.log(JSON.stringify({ error: e.message })); }`;
  const r = await exec(process.execPath, ['--input-type=module', '-e', code], root, env);
  assert.equal(r.code, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').at(-1)!);
}
// 直接调被指挥方的远程入口（等于 ssh 进来以后 command= 跑的那条），标准输入给参数。
function remote(env: NodeJS.ProcessEnv, from: string, action: string, input: string | Buffer) {
  const child = spawn(process.execPath, [join(root, 'bin/xagents'), 'remote', '--from', from], { cwd: root, env: { ...env, SSH_ORIGINAL_COMMAND: action }, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', b => stdout += b); child.stderr.on('data', b => stderr += b);
  child.stdin.end(input);
  return new Promise<{ code: number | null; reply: { ok: boolean; data?: unknown; error?: string }; stderr: string }>((done, fail) => {
    child.on('error', fail);
    child.on('close', code => { try { done({ code, reply: JSON.parse(stdout.trim().split('\n').at(-1)!), stderr }); } catch (e) { fail(new Error(`${(e as Error).message}\n${stdout}\n${stderr}`)); } });
  });
}

// 两台：a 是指挥方（这台），b 是被指挥方（mini）。
async function twoMachines(t: test.TestContext) {
  const a = await context(t), b = await context(t, false);
  const aHome = join(a.temp, 'user-home'), bHome = join(b.temp, 'user-home');
  const ssh = join(a.temp, 'ssh'), hostsFile = join(a.temp, 'ssh-hosts.json');
  await writeFile(ssh, `#!/bin/sh\nexec '${process.execPath}' '${join(root, 'test/fixtures/fake-ssh.ts')}' "$@"\n`, { mode: 0o755 });
  const pass = ['XAGENTS_TRASH', 'CODEX_HOME', 'XAGENTS_CAFFEINATE', 'XAGENTS_FAKE_WORKER', 'XAGENTS_APPLICATIONS', 'XAGENTS_MAX_RUNNING', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL'];
  const remoteEnv = { ...Object.fromEntries(pass.map(k => [k, b.env[k]!])), XA_TEST_MODE: 'change' };
  let hostKey = edKey();
  const writeHosts = () => writeFile(hostsFile, JSON.stringify({ 'me@mini.local': { home: bHome, hostKey, env: remoteEnv } }));
  await writeHosts();
  const aEnv = { ...a.env, HOME: aHome, XAGENTS_SSH: ssh, XAGENTS_FAKE_SSH_HOSTS: hostsFile };
  const bEnv = { ...b.env, HOME: bHome, ...remoteEnv };
  const changeHostKey = async (key: string) => { hostKey = key; await writeHosts(); };
  return { a, b, aHome, bHome, aEnv, bEnv, hostKey: () => hostKey, changeHostKey, acli: (args: string[]) => a.cli(args, { HOME: aHome, XAGENTS_SSH: ssh, XAGENTS_FAKE_SSH_HOSTS: hostsFile }) };
}

test('多台电脑总开关：缺省关、普通补丁改不了、Windows 打不开；关着时帮助里没有痕迹', { skip }, async t => {
  const c = await context(t, false);
  const help = await c.cli(['--help']);
  assert.equal(help.code, 0);
  for (const word of ['--on', 'machine list', 'xagents fetch']) assert.ok(!help.stdout.includes(word), word);
  const list = await c.cli(['machine', 'list']);
  assert.equal(list.code, 1); assert.equal(list.stdout.trim(), MACHINES_OFF);
  assert.match((await core(c.env, 'settings', 'writeSettings', { machinesAllowed: true })).error!, /多台电脑不能通过普通设置补丁修改/);
  assert.equal((await core(c.env, 'settings', 'readMachinesAllowed')).value, false);
  // 指挥方的桥函数在开关关着时也拒绝。
  assert.equal((await core(c.env, 'machines', 'addMachine', 'mini', 'me@mini.local')).error, MACHINES_OFF);
  assert.equal((await core(c.env, 'remote', 'pairCommander', `xagents-pair 1 mac ${edKey()}`)).error, MACHINES_OFF);
  assert.equal((await core(c.env, 'settings', 'setMachinesAllowed', true)).value, null);
  const on = await c.cli(['--help']);
  assert.ok(on.stdout.includes('--on <电脑名>') && on.stdout.includes('xagents machine list'));
  assert.equal((await c.cli(['machine', 'list'])).stdout.trim(), '还没有配对的电脑。主人在设置 → 多台电脑里添加。');
});

test('Windows 上打不开总开关、不能配对；读出来一律按关', { skip }, async t => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'xagents-machines-')));
  const saved = process.env.XAGENTS_HOME;
  process.env.XAGENTS_HOME = temp;
  t.after(async () => { if (saved === undefined) delete process.env.XAGENTS_HOME; else process.env.XAGENTS_HOME = saved; await rm(temp, { recursive: true, force: true }); });
  await assert.rejects(setMachinesAllowed(true, true), { message: MACHINES_WINDOWS });
  await assert.rejects(setMachinesAllowed('yes'), /只能是开或关/);
  await setMachinesAllowed(true, false);
  assert.equal(await readMachinesAllowed(false), true);
  assert.equal(await readMachinesAllowed(true), false);
  await assert.rejects(pairCommander(`xagents-pair 1 mac ${edKey()}`, true), { message: MACHINES_WINDOWS });
  await assert.rejects(writeSettings({ machinesAllowed: false } as never), /多台电脑不能通过普通设置补丁修改/);
});

test('本机短名字：去掉域名、替换无效字符、截短并为空名兜底', { skip }, () => {
  assert.equal(localName('Studio-2'), 'Studio-2');
  assert.equal(localName('Studio-2.local'), 'Studio-2');
  assert.equal(localName('Studio-2.LoCaL'), 'Studio-2');
  assert.equal(localName('Studio-2.local.'), 'Studio-2');
  assert.equal(localName('Studio-2.LoCaL.'), 'Studio-2');
  assert.equal(localName('mini.lan.example'), 'mini');
  assert.equal(localName('-- Studio __中文 2 --'), 'Studio-2');
  assert.equal(localName('a'.repeat(33)), 'a'.repeat(32));
  assert.equal(localName(`${'a'.repeat(31)}-b`), 'a'.repeat(31));
  assert.equal(localName('中文'), 'mac');
  assert.equal(localName(''), 'mac');
});

test('配对文字、钥匙、任务号、ssh 参数、command= 的检查', { skip }, () => {
  const key = edKey();
  assert.deepEqual(parsePairing(`xagents-pair 1 mac-mini ${key}`), { name: 'mac-mini', key });
  for (const bad of ['xagents-pair 2 mac ' + key, `xagents-pair 1 -mac ${key}`, `xagents-pair 1 mac_x ${key}`, `xagents-pair 1 mac ssh-rsa ${key.split(' ')[1]}`, `xagents-pair 1 mac ${key} extra`, 'x'.repeat(2000)]) {
    assert.throws(() => parsePairing(bad), /配对文字不对|电脑名|钥匙格式/, bad);
  }
  assert.throws(() => parsePublicKey('ssh-ed25519 AAAA'), /钥匙格式/);
  assert.equal(fingerprint(key.split(' ')[1]).startsWith('SHA256:'), true);
  assert.deepEqual(parseRemoteId('mini:1018-0130-codex-fix'), { machine: 'mini', id: '1018-0130-codex-fix' });
  assert.equal(parseRemoteId('1018-0130-codex-fix'), undefined);
  assert.throws(() => parseRemoteId('-x:1'), /电脑名/);
  assert.throws(() => parseRemoteId('mini:../x'));

  const args = sshArgs({ name: 'mini', address: 'me@mini.local' }, 'hello', '/k/known', '/k/key');
  for (const o of ['IdentitiesOnly=yes', 'IdentityAgent=none', 'BatchMode=yes', 'StrictHostKeyChecking=yes', 'UserKnownHostsFile=/k/known', 'HostKeyAlias=xagents-mini', 'ClearAllForwardings=yes', 'ForwardAgent=no']) assert.ok(args.includes(o), o);
  assert.deepEqual(args.slice(0, 4), ['-F', '/dev/null', '-i', '/k/key']);
  assert.deepEqual(args.slice(-4), ['-T', '--', 'me@mini.local', 'hello']);
  assert.ok(!args.some(a => a.includes('accept-new')));
  // 地址要带对方的身份：只给地址的不收；带了就拆成地址和身份。
  const host = edKey();
  assert.deepEqual(parseAddress(`me@mini.local ${host}`), { address: 'me@mini.local', hostKey: host });
  for (const bad of ['me@mini.local', `me@mini.local ${host} x`, `-me@mini.local ${host}`, `me@mini.local ssh-ed25519 AAAA`]) assert.throws(() => parseAddress(bad), /地址|钥匙格式/, bad);

  const dev = remoteCommand('mac', { execPath: '/opt/node/bin/node', versions: {} }, '/Apps/x', '/Users/me/.xagents');
  assert.equal(dev, "/usr/bin/env XAGENTS_HOME='/Users/me/.xagents' '/opt/node/bin/node' '/Apps/x/bin/xagents' remote --from mac");
  const app = remoteCommand('mac', { execPath: "/Applications/It's.app/x", versions: { electron: '38' } }, '/r', '/h');
  assert.equal(app, "/usr/bin/env ELECTRON_RUN_AS_NODE=1 XAGENTS_HOME='/h' '/Applications/It'\\''s.app/x' '/r/bin/xagents' remote --from mac");
  for (const bad of ['/a"b', '/a\\b', '/a\nb']) assert.throws(() => remoteCommand('mac', { execPath: bad, versions: {} }, '/r', '/h'), /没法配对/);
  assert.throws(() => remoteCommand('mac;rm', { execPath: '/n', versions: {} }, '/r', '/h'), /电脑名/);
});

test('系统代理：会话里有代理变量就不动，没有就从 scutil 读', { skip }, async () => {
  const text = `<dictionary> {\n  HTTPEnable : 1\n  HTTPPort : 7890\n  HTTPProxy : 127.0.0.1\n  HTTPSEnable : 1\n  HTTPSPort : 7890\n  HTTPSProxy : 127.0.0.1\n  SOCKSEnable : 1\n  SOCKSPort : 7891\n  SOCKSProxy : 127.0.0.1\n}`;
  assert.deepEqual(parseScutilProxy(text), { HTTPS_PROXY: 'http://127.0.0.1:7890', HTTP_PROXY: 'http://127.0.0.1:7890', ALL_PROXY: 'socks5h://127.0.0.1:7891' });
  assert.deepEqual(parseScutilProxy('HTTPEnable : 0\nHTTPProxy : a\nHTTPPort : 1'), {});
  assert.deepEqual(parseScutilProxy('HTTPSEnable : 1\nHTTPSProxy : -evil\nHTTPSPort : 1'), {});
  assert.deepEqual(parseScutilProxy('HTTPSEnable : 1\nHTTPSProxy : proxy.lan\nHTTPSPort : 99999'), {});
  assert.deepEqual(await systemProxy({ https_proxy: 'http://x:1' }, async () => text), {});
  assert.deepEqual(await systemProxy({}, async () => text), parseScutilProxy(text));
  assert.deepEqual(await systemProxy({}, async () => { throw new Error('没有 scutil'); }), {});
});

test('远程派活只读自检缓存：缺、没装、多了文件、没过都拒绝', { skip }, async () => {
  const state = (s: Partial<SelfcheckState>) => async () => ({ ok: true, at: new Date().toISOString(), note: '自检通过', status: { codex: 'passed' }, ...s }) as SelfcheckState;
  const never = async () => false;
  await ensureSelfcheckCached(['codex'], never, state({}));
  await assert.rejects(ensureSelfcheckCached(['codex'], never, state({ ok: null, note: '还没做过自检', status: undefined })), /那台电脑还没做过自检。请打开那台电脑上的派活工作台/);
  await assert.rejects(ensureSelfcheckCached(['codex'], never, state({ status: { codex: 'skipped' } as SelfcheckState['status'] })), /还没装用到的选手/);
  await assert.rejects(ensureSelfcheckCached(['codex'], async () => true, state({})), /多了要测的文件/);
  await assert.rejects(ensureSelfcheckCached(['codex'], never, state({ ok: false, note: '某项没过', status: { codex: 'failed' } as SelfcheckState['status'] })), /隔离自检没过/);
});

test('开着多台电脑时桌面应用补做自检：没结果、过了半天、新装了选手、多了文件才做，关着不做', { skip }, async () => {
  const now = Date.parse('2026-10-18T12:00:00Z'), fresh = new Date(now - 3600_000).toISOString();
  let runs = 0;
  const go = (s: Partial<SelfcheckState>, more: { on?: boolean; installed?: string[]; appeared?: boolean } = {}) => refreshSelfcheck({
    now, on: async () => more.on ?? true, run: async () => { runs++; },
    read: async () => ({ ok: true, at: fresh, note: '自检通过', status: { codex: 'passed', claude: 'skipped' }, ...s }) as SelfcheckState,
    installed: async () => (more.installed ?? ['codex']) as never, appeared: async () => more.appeared ?? false });
  assert.equal(await go({}), false);
  assert.equal(await go({ ok: null, at: null }, { on: false }), false);
  assert.equal(runs, 0);
  assert.equal(await go({ ok: null, at: null, status: undefined }), true);
  assert.equal(await go({ at: new Date(now - SELFCHECK_REFRESH_MS).toISOString() }), true);
  assert.equal(await go({}, { installed: ['codex', 'claude'] }), true);
  assert.equal(await go({}, { appeared: true }), true);
  assert.equal(runs, 4);
});

test('收参数和代码包：写包出错只报错，不让进程崩掉', { skip }, async t => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'xagents-request-')));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const input = () => Readable.from([Buffer.from('{"project":"p"}\nPACK'), Buffer.alloc(1024 * 1024, 1), Buffer.from('end')]);
  assert.deepEqual(await readRequest(input(), join(temp, 'in.bundle')), { project: 'p' });
  assert.equal((await readFile(join(temp, 'in.bundle'))).length, 4 + 1024 * 1024 + 3);
  // 写不进去（这里用不存在的目录模拟磁盘出错）：变成一句报错。
  await assert.rejects(readRequest(input(), join(temp, 'missing', 'in.bundle')), /ENOENT/);
  await assert.rejects(readRequest(Readable.from([Buffer.from('{}\n')]), join(temp, 'empty.bundle')), /没有收到代码包/);
});

test('连接不会卡死：对方中途退出时上传立刻停下；整个调用有总超时；被掐断留下的临时目录下次清掉', { skip, timeout: 60_000 }, async t => {
  const c = await context(t);
  const dir = join(c.temp, 'fake');
  await mkdir(dir);
  const machine = { name: 'mini', address: 'me@mini.local', hostKey: edKey() };
  // 对方只读 10 个字节就走（断网、包太大被拒、磁盘满都是这样）；送一个 200 MB 的包。
  const quits = join(dir, 'quits'), sleeps = join(dir, 'sleeps'), big = join(dir, 'big.bundle');
  await writeFile(quits, '#!/bin/sh\nhead -c 10 >/dev/null\nexit 1\n', { mode: 0o755 });
  await writeFile(sleeps, '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });
  await writeFile(big, Buffer.alloc(200 * 1024 * 1024));
  let started = Date.now();
  const quit = await core({ ...c.env, XAGENTS_SSH: quits }, 'machines', 'call', machine, 'push', { project: 'p', commit: 'a'.repeat(40) }, big, 20_000);
  assert.match(quit.error!, /回答看不懂/);
  assert.ok(Date.now() - started < 15_000, `用了 ${Date.now() - started} 毫秒`);
  started = Date.now();
  const slow = await core({ ...c.env, XAGENTS_SSH: sleeps }, 'machines', 'call', machine, 'status', {}, null, 1000);
  assert.match(slow.error!, /没回，已断开/);
  assert.ok(Date.now() - started < 15_000, `用了 ${Date.now() - started} 毫秒`);
  // 临时目录：超过 1 小时的这几类删掉，新的和别的不动。
  const cache = join(c.home, 'cache');
  await mkdir(cache, { recursive: true });
  for (const name of ['remote-in-old', 'bundle-old', 'first-contact-old', 'remote-in-new', 'other-old']) await mkdir(join(cache, name));
  const old = new Date(Date.now() - 2 * 3600_000);
  for (const name of ['remote-in-old', 'bundle-old', 'first-contact-old', 'other-old']) await utimes(join(cache, name), old, old);
  assert.equal((await core(c.env, 'machines', 'sweepTemp')).error, undefined);
  const left = (await readdir(cache)).filter(n => n.endsWith('-old') || n.endsWith('-new')).sort();
  assert.deepEqual(left, ['other-old', 'remote-in-new']);
});

test('送代码只打对方还没有的部分', { skip }, async t => {
  const c = await context(t);
  const saved = process.env.XAGENTS_HOME;
  process.env.XAGENTS_HOME = c.home;
  t.after(() => { if (saved === undefined) delete process.env.XAGENTS_HOME; else process.env.XAGENTS_HOME = saved; });
  await writeFile(join(c.repo, 'more.txt'), '第二个提交\n');
  await c.git(['add', 'more.txt']); await c.git(['commit', '-q', '-m', '第二个']);
  const second = await c.git(['rev-parse', 'HEAD']);
  const header = async (known: string[]) => {
    const bundle = await makeBundle(c.repo, second, known);
    try { return (await readFile(bundle.file)).toString('latin1').split('\n\n')[0]; } finally { await bundle.dispose(); }
  };
  const full = await header([]), part = await header([c.base, 'f'.repeat(40)]);
  assert.ok(!full.includes(`-${c.base}`) && full.includes(`${second} refs/xagents/send`));
  // 对方已有起点：包里把起点当前提，不再带起点的内容；对方报的、这台没有的提交不当边界。
  assert.ok(part.includes(`-${c.base}`) && !part.includes('ffffffff'));
  // 主人仓库里没多出任何引用。
  assert.equal(await c.git(['for-each-ref', 'refs/xagents']), '');
});

test('配对只加删自己那一行并先备份；同一把钥匙在不受限的行里就拒绝', { skip }, async t => {
  const m = await twoMachines(t);
  await core(m.bEnv, 'settings', 'setMachinesAllowed', true);
  const ssh = join(m.bHome, '.ssh'), file = join(ssh, 'authorized_keys');
  await mkdir(ssh, { recursive: true });
  const loose = edKey(), other = `${edKey()} someone@elsewhere`;
  await writeFile(file, `${other}\n${loose} me@laptop\n`);
  assert.match((await core(m.bEnv, 'remote', 'pairCommander', `xagents-pair 1 laptop ${loose}`)).error!, /别的行里（不带限制）/);
  assert.equal(await readFile(file, 'utf8'), `${other}\n${loose} me@laptop\n`);
  // sshd 认任意空白分隔：制表符、两个空格、带别的选项的写法都要认出来。
  const [type, blob] = loose.split(' ');
  for (const variant of [`${type}\t${blob}`, `${type}  ${blob} me@laptop`, `from="10.0.0.0/8" ${type} ${blob}`]) {
    await writeFile(file, `${other}\n${variant}\n`);
    assert.match((await core(m.bEnv, 'remote', 'pairCommander', `xagents-pair 1 laptop ${loose}`)).error!, /别的行里（不带限制）/, variant);
  }
  await writeFile(file, `${other}\n`);
  const key = edKey();
  assert.equal((await core(m.bEnv, 'remote', 'pairCommander', `xagents-pair 1 laptop ${key}`)).error, undefined);
  const lines = (await readFile(file, 'utf8')).trimEnd().split('\n');
  assert.equal(lines.length, 2); assert.equal(lines[0], other);
  assert.match(lines[1], /^restrict,command="\/usr\/bin\/env XAGENTS_HOME='[^']+' '[^']+' '[^']+\/bin\/xagents' remote --from laptop" ssh-ed25519 \S+ xagents:laptop$/);
  // 原文件进了废纸篓（测试里是 XAGENTS_TRASH）。
  const trash = await readdir(m.b.env.XAGENTS_TRASH!);
  assert.equal(trash.length, 1);
  assert.equal(await readFile(join(m.b.env.XAGENTS_TRASH!, trash[0], 'authorized_keys'), 'utf8'), `${other}\n`);
  // 同一把钥匙改名配对要先解除；重配同名只换自己那一行。
  assert.match((await core(m.bEnv, 'remote', 'pairCommander', `xagents-pair 1 laptop2 ${key}`)).error!, /已经配对成 laptop/);
  // 同名不同钥匙不顶替（可能是另一台同名的电脑）。
  assert.match((await core(m.bEnv, 'remote', 'pairCommander', `xagents-pair 1 laptop ${edKey()}`)).error!, /已经有一台叫 laptop 的电脑配对过/);
  assert.equal((await core(m.bEnv, 'remote', 'pairCommander', `xagents-pair 1 laptop ${key}`)).error, undefined);
  assert.equal((await readFile(file, 'utf8')).trimEnd().split('\n').length, 2);
  assert.equal((await core(m.bEnv, 'remote', 'unpairCommander', 'laptop')).error, undefined);
  assert.equal(await readFile(file, 'utf8'), `${other}\n`);
  assert.deepEqual((await core(m.bEnv, 'remote', 'listCommanders')).value, []);
  // 两次同时配对：两行都在，名单和文件对得上。
  const both = await Promise.all(['one', 'two'].map(n => core(m.bEnv, 'remote', 'pairCommander', `xagents-pair 1 ${n} ${edKey()}`)));
  assert.deepEqual(both.map(r => r.error), [undefined, undefined]);
  const after = (await readFile(file, 'utf8')).trimEnd().split('\n');
  assert.equal(after[0], other);
  assert.deepEqual(after.slice(1).map(l => l.split(' ').at(-1)).sort(), ['xagents:one', 'xagents:two']);
  assert.deepEqual(((await core(m.bEnv, 'remote', 'listCommanders')).value as { name: string }[]).map(c => c.name), ['one', 'two']);
  for (const n of ['one', 'two']) await core(m.bEnv, 'remote', 'unpairCommander', n);
  // 别的行按字节原样保留：不是 UTF-8 的字节、Windows 换行都不变。
  const odd = Buffer.concat([Buffer.from(`${other} caf`), Buffer.from([0xe9, 0xff]), Buffer.from('\r\n# 注释\n')]);
  await writeFile(file, odd);
  assert.equal((await core(m.bEnv, 'remote', 'pairCommander', `xagents-pair 1 laptop ${key}`)).error, undefined);
  const paired = await readFile(file);
  assert.ok(paired.subarray(0, odd.length).equals(odd));
  assert.match(paired.subarray(odd.length).toString('utf8'), /^restrict,command=".*xagents:laptop\n$/);
  assert.equal((await core(m.bEnv, 'remote', 'unpairCommander', 'laptop')).error, undefined);
  assert.ok((await readFile(file)).equals(odd));
  // authorized_keys 是符号链接就不动。
  await rm(file); await writeFile(join(m.b.temp, 'elsewhere'), ''); await symlink(join(m.b.temp, 'elsewhere'), file);
  assert.match((await core(m.bEnv, 'remote', 'pairCommander', `xagents-pair 1 laptop ${key}`)).error!, /符号链接/);
});

test('远程入口：没配对的、白名单外的动作、坏参数、别的指挥电脑的活都拒绝', { skip }, async t => {
  const m = await twoMachines(t);
  await core(m.bEnv, 'settings', 'setMachinesAllowed', true);
  assert.match((await remote(m.bEnv, 'laptop', 'hello', '{}\n')).reply.error!, /没有和 laptop 配对/);
  assert.match((await remote(m.bEnv, 'bad name', 'hello', '{}\n')).reply.error!, /远程入口只能|电脑名/);
  await core(m.bEnv, 'remote', 'pairCommander', `xagents-pair 1 laptop ${edKey()}`);
  const hello = await remote(m.bEnv, 'laptop', 'hello', '{}\n');
  assert.equal(hello.code, 0); assert.equal((hello.reply.data as { machinesOn: boolean }).machinesOn, true);
  for (const action of ['sh', 'hello; rm -rf ~', '', 'pair']) assert.match((await remote(m.bEnv, 'laptop', action, '{}\n')).reply.error!, /不认识的动作/, action);
  assert.match((await remote(m.bEnv, 'laptop', 'status', 'not json\n')).reply.error!, /参数不是 JSON/);
  assert.match((await remote(m.bEnv, 'laptop', 'status', '[]\n')).reply.error!, /参数必须是一个对象/);
  assert.match((await remote(m.bEnv, 'laptop', 'status', '{}\nextra')).reply.error!, /只收一行参数/);
  assert.match((await remote(m.bEnv, 'laptop', 'push', '{"project":"p","commit":"' + 'a'.repeat(40) + '"}\n')).reply.error!, /没有收到代码包/);
  assert.match((await remote(m.bEnv, 'laptop', 'run', JSON.stringify({ project: '../x', base: 'a'.repeat(40) }) + '\n')).reply.error!, /名字只能/);
  assert.match((await remote(m.bEnv, 'laptop', 'collect', '{"id":"../../etc"}\n')).reply.error!, /名字只能|找不到/);
  // 这台主人自己派的活，从远程看不到、碰不到。
  const own = await m.b.cli(['project', 'add', '自己', m.a.repo]);
  assert.equal(own.code, 0, own.stderr);
  const run = await m.b.cli(['run', m.a.task, '--project', '自己', '--summary', '本机的活', '--who', 'codex:high']);
  assert.equal(run.code, 0, run.stderr);
  const [job] = await until(m.b.jobs, jobs => jobs.length === 1 && !['queued', 'running'].includes(jobs[0].state));
  assert.deepEqual((await remote(m.bEnv, 'laptop', 'status', JSON.stringify({ ids: [job.id] }) + '\n')).reply.data, []);
  assert.deepEqual((await remote(m.bEnv, 'laptop', 'status', '{}\n')).reply.data, []);
  for (const action of ['collect', 'stop', 'clean', 'drop']) assert.match((await remote(m.bEnv, 'laptop', action, JSON.stringify({ id: job.id }) + '\n')).reply.error!, new RegExp(`找不到任务或批号 ${job.id}`), action);
});

test('派到另一台电脑：配对、试连、送代码、派活、查进度、取回补丁；只读的活采用不带合并提交号；对方关开关只拦新活；身份不对就拒绝', { skip }, async t => {
  const m = await twoMachines(t);
  await core(m.aEnv, 'settings', 'setMachinesAllowed', true);
  await core(m.bEnv, 'settings', 'setMachinesAllowed', true);
  // 配对：这台复制配对文字，那台粘贴；再在这台添加那台。
  const text = (await core(m.aEnv, 'machines', 'pairingText')).value as string;
  assert.match(text, /^xagents-pair 1 [A-Za-z0-9-]+ ssh-ed25519 \S+$/);
  assert.ok((await readFile(join(m.aHome, '.ssh', 'xagents_ed25519.pub'), 'utf8')).startsWith('ssh-ed25519 '));
  const name = text.split(' ')[2];
  // 那台复制给这台的地址带着它的身份（读系统远程登录的主机公钥）。
  const hostKeyFile = join(m.b.temp, 'ssh_host_ed25519_key.pub');
  await writeFile(hostKeyFile, `${m.hostKey()} root@mini\n`);
  const address = (await core(m.bEnv, 'machines', 'localAddress', hostKeyFile)).value as string;
  assert.match(address, new RegExp(`^\\S+@\\S+\\.local ${m.hostKey().replace(/[+/]/g, '\\$&')}$`));
  assert.match((await core(m.bEnv, 'machines', 'localAddress', join(m.b.temp, 'missing.pub'))).error!, /打开“远程登录”/);
  const pasted = `me@mini.local ${m.hostKey()}`;
  // 没在那台配对之前，那台不认这把钥匙。
  assert.match((await core(m.aEnv, 'machines', 'addMachine', 'mini', pasted)).error!, /不认这台电脑的钥匙/);
  assert.equal((await core(m.bEnv, 'remote', 'pairCommander', text)).error, undefined);
  // 只给地址不带身份的不收；身份和连上的那台对不上（冒充抢答）就拒绝，什么都不记。
  assert.match((await core(m.aEnv, 'machines', 'addMachine', 'mini', 'me@mini.local')).error!, /地址不完整/);
  assert.match((await core(m.aEnv, 'machines', 'addMachine', 'mini', `me@mini.local ${edKey()}`)).error!, /和粘贴的身份对不上/);
  assert.match((await m.acli(['machine', 'list'])).stdout, /还没有配对的电脑/);
  const added = await core(m.aEnv, 'machines', 'addMachine', 'mini', pasted);
  assert.equal(added.error, undefined);
  const machine = (added.value as { machine: { fingerprint: string; hostKey: string } }).machine;
  assert.equal(machine.hostKey, m.hostKey());
  assert.equal(machine.fingerprint, fingerprint(m.hostKey().split(' ')[1]));
  const list = await m.acli(['machine', 'list']);
  assert.ok(list.stdout.includes('mini') && list.stdout.includes(machine.fingerprint), list.stdout);
  const check = await m.acli(['machine', 'check', 'mini']);
  // 测试里那台没做过自检：试连照实说，只报不挡（派活时那台按缓存把关）。
  assert.match(check.stdout, /mini：连上了，版本 [\d.]+，多台电脑开着，隔离自检没过：还没做过自检/);

  // 派活：只派 Codex 那一路；带电脑名的任务号。
  assert.equal((await m.a.add()).code, 0);
  const grok = await m.acli(['run', m.a.task, '--on', 'mini', '--summary', '远程的活', '--who', 'cursor-opus:high']);
  assert.notEqual(grok.code, 0); assert.match(grok.stderr, /只派 Codex 那一路|不允许|没有开放/);
  // 这台放宽不了那台的额度停派线：命令行不认 --force，远程入口也不认。
  const forced = await m.acli(['run', m.a.task, '--on', 'mini', '--summary', '远程的活', '--who', 'codex:high', '--force']);
  assert.notEqual(forced.code, 0); assert.match(forced.stderr, /不能用 --force/);
  const run = await m.acli(['run', m.a.task, '--on', 'mini', '--summary', '远程的活', '--who', 'codex:high']);
  assert.equal(run.code, 0, run.stderr);
  const [job] = await until(m.b.jobs, jobs => jobs.length === 1 && !['queued', 'running'].includes(jobs[0].state), 20000);
  assert.equal(job.state, 'done', job.error);
  assert.equal(job.from, name); assert.equal(job.project, `${name}__测试`); assert.equal(job.base, m.a.base);
  assert.ok(run.stdout.includes(`mini:${job.id}`), run.stdout);
  // 托管仓库在那台登记处里，这台的仓库没多出引用。
  const hosted = join(m.b.home, 'hosted', name, '测试');
  assert.equal((await exec('git', ['rev-parse', `refs/xagents/got/${m.a.base}`], hosted)).stdout.trim(), m.a.base);
  assert.equal(await m.a.git(['for-each-ref', 'refs/xagents']), '');

  const one = await m.acli(['status', `mini:${job.id}`]);
  assert.equal(one.code, 0, one.stderr); assert.ok(one.stdout.includes(`mini:${job.id}`), one.stdout);
  const all = await m.acli(['status']);
  assert.ok(all.stdout.includes(`mini:${job.id}`), all.stdout);
  // 看板只读 status 存下的样子：这件活带电脑名、按这台的项目名归。
  type Card = { id: string; project: string; remote?: { machine: string; offline: string | null } };
  const card = async () => ((await core(m.aEnv, 'view', 'buildView')).value as { jobs: Card[] }).jobs.find(j => j.id === `mini:${job.id}`);
  const shown = await card();
  assert.equal(shown?.project, '测试'); assert.equal(shown?.remote?.machine, 'mini'); assert.equal(shown?.remote?.offline, null);
  const waited = await m.acli(['wait', `mini:${job.id}`]);
  assert.equal(waited.code, 0, waited.stdout + waited.stderr);
  const inbox = await m.acli(['inbox']);
  assert.equal(inbox.code, 0, inbox.stderr);
  const collect = await m.acli(['collect', `mini:${job.id}`]);
  assert.equal(collect.code, 0, collect.stderr);
  const dir = join(m.a.home, 'remote', 'mini', job.id);
  assert.match(await readFile(join(dir, 'diff.patch'), 'utf8'), /改过的起点/);
  assert.match(await readFile(join(dir, 'report.md'), 'utf8'), /测试替身完成/);
  const fetched = await m.acli(['fetch', `mini:${job.id}`]);
  assert.equal(fetched.code, 0, fetched.stderr);
  // 能改文件的活跨电脑采用要带合并提交号；绕过这台直接叫那台的远程入口也一样。
  const adopt = await m.acli(['adopt', `mini:${job.id}`]);
  assert.notEqual(adopt.code, 0); assert.match(adopt.stderr, /要带 --merged/);
  assert.match((await remote(m.bEnv, name, 'adopt', JSON.stringify({ id: job.id }) + '\n')).reply.error!, /合并提交号 不合法/);
  assert.equal((await m.b.jobs())[0].decision, undefined);

  // 那台关掉开关：新活被拒，已经派去的照样能查。
  await core(m.bEnv, 'settings', 'setMachinesAllowed', false);
  await writeFile(join(m.a.repo, 'next.txt'), '新的提交\n');
  await m.a.git(['add', 'next.txt']); await m.a.git(['commit', '-q', '-m', '新的']);
  const refused = await m.acli(['run', m.a.task, '--on', 'mini', '--summary', '远程的活', '--who', 'codex:high']);
  assert.notEqual(refused.code, 0); assert.match(refused.stderr, /没打开多台电脑/);
  assert.equal((await m.b.jobs()).length, 1);
  assert.equal((await m.acli(['status', `mini:${job.id}`])).code, 0);
  // 开关关着：先拒绝，不读参数和代码包（坏参数也报“没打开”，不报“不是 JSON”）。
  for (const action of ['push', 'run']) assert.match((await remote(m.bEnv, name, action, 'not json\nPACK')).reply.error!, /没打开多台电脑/, action);
  await core(m.bEnv, 'settings', 'setMachinesAllowed', true);
  const remoteForce = await remote(m.bEnv, name, 'run', JSON.stringify({ project: '测试', base: m.a.base, file: 't.md', prompt: 'x', who: ['codex:high'], setup: [], verify: [], denyReadExtra: [], summary: 's', real: false, force: true }) + '\n');
  assert.match(remoteForce.reply.error!, /不能跳过这台的额度停派线/);
  assert.equal((await m.b.jobs()).length, 1);
  // 只读的活（审查、调研）没有补丁可合：跨电脑采用和本机一样不用带合并提交号。
  const ro = await m.acli(['run', m.a.task, '--on', 'mini', '--summary', '只读的活', '--who', 'codex:high', '--ro']);
  assert.equal(ro.code, 0, ro.stderr);
  const roJob = (await until(m.b.jobs, jobs => jobs.length === 2 && jobs.every(j => !['queued', 'running'].includes(j.state)), 20000)).find(j => j.id !== job.id)!;
  assert.equal(roJob.mode, 'read-only'); assert.equal(roJob.state, 'done', roJob.error);
  const roAdopt = await m.acli(['adopt', `mini:${roJob.id}`, '--note', '审查结论已收']);
  assert.equal(roAdopt.code, 0, roAdopt.stderr);
  assert.match(roAdopt.stdout, new RegExp(`已采用 mini:${roJob.id}：审查结论已收`)); assert.doesNotMatch(roAdopt.stdout, /合并提交/);
  const roDecided = (await m.b.jobs()).find(j => j.id === roJob.id)!;
  assert.equal(roDecided.decision?.kind, 'adopt'); assert.equal(roDecided.decision?.merged, undefined);
  // 能改文件的那件照旧没有结论。
  assert.equal((await m.b.jobs()).find(j => j.id === job.id)!.decision, undefined);
  await core(m.bEnv, 'settings', 'setMachinesAllowed', false);

  // 那台身份变了（重装或冒充）：拒绝连接。
  await m.changeHostKey(edKey());
  const spoofed = await m.acli(['machine', 'check', 'mini']);
  assert.notEqual(spoofed.code, 0); assert.match(spoofed.stdout, /身份指纹和配对时记下的不一致/);
  // 问不到时看板保留上次的样子，并标明原因。
  await core(m.aEnv, 'machines', 'allRemoteStatus');
  assert.match((await card())?.remote?.offline ?? '', /身份指纹和配对时记下的不一致/);
  await m.changeHostKey(machine.hostKey);
  // 那台解除配对后，这台的钥匙不再被认。
  await core(m.bEnv, 'remote', 'unpairCommander', name);
  assert.match((await m.acli(['machine', 'check', 'mini'])).stdout, /不认这台电脑的钥匙/);
});

test('ssh 的英文报错换成中文；认不出的不照抄英文', () => {
  assert.equal(sshReason('ssh: Could not resolve hostname mini.local: nodename nor servname provided, or not known'), '（局域网里找不到这个电脑名）');
  assert.equal(sshReason('ssh: connect to host mini.local port 22: Connection refused'), '（那台拒绝连接，多半没打开远程登录）');
  assert.equal(sshReason('ssh: connect to host mini.local port 22: Operation timed out'), '（连接超时）');
  assert.equal(sshReason('kex_exchange_identification: read: Connection reset by peer'), '');
});
