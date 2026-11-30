import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { relativeInside } from '../src/core/platform.ts';
import { probeSource, openProbeSource, openProbes, expectedProbes, globalTargets } from '../src/core/selfcheck.ts';
import { deepseekHome, keychainDirs, SHELL_FILES, CREDENTIAL_FILES } from '../src/core/sandbox.ts';
import type { Isolation, Probe, TempPaths } from '../src/core/selfcheck.ts';

// 只有内存替身会使用这些路径；在当前平台上保持规范的绝对路径。
const fakeHome = resolve('/fake/home'), worktree = resolve('/fake/worktree'), taskTmp = resolve('/fake/job/tmp');
const temp: TempPaths = { 'tmp-lead': resolve('/fake/tmp/claude-501'), 'tmp-shared': resolve('/fake/tmp'), 'tmp-srt': resolve('/fake/tmp/claude'), 'tmp-user': resolve('/fake/folders/T'), 'tmp-cache': resolve('/fake/folders/C'), 'npm-logs': join(fakeHome, '.npm/_logs') };

// 执行最终生成的探针，只注入内存里的文件与网络替身，绝不打开真实敏感文件或端口。
async function runProbe(mode: Isolation, options: { linkable?: boolean; proxy?: string; status?: number; socksAuth?: number; socksMethod?: number; npmrc?: string; direct?: string; noListener?: boolean; closed?: boolean; writable?: string[]; deny?: string[]; missing?: string[]; noDelete?: boolean; tmpdir?: string; temp?: Partial<TempPaths>; keychain?: 'denied' | 'allowed' | 'other' | 'timeout' | 'missing' | 'nobinary'; readable?: string[]; env?: Record<string, string>; shell?: Record<string, 'ENOENT' | 'allowed'>; agents?: string[]; agent?: Record<string, string> } = {}) {
  const opened: string[] = [], closed: string[] = [], requests: any[] = [], packets: Buffer[] = [], written: string[] = [], removed: string[] = [], made: string[] = [], flags: unknown[] = [];
  // writable：隔离意外放行的位置（相对假家目录，或绝对路径），deny 从中再挖掉一块；missing：还不存在的位置（探针建出来的除外）。
  const under = (list: string[] | undefined, path: string) => (list ?? []).some(w => relativeInside(isAbsolute(w) ? w : join(fakeHome, w), path) !== undefined);
  const open = (path: string) => under(options.writable, path) && !under(options.deny, path);
  const absent = (path: string) => under(options.missing, path) && !made.includes(path);
  const shellFile = (path: string) => Object.entries(options.shell ?? {}).find(([file]) => join(fakeHome, file) === path)?.[1];
  let output = '';
  const denied = (code = 'EPERM') => Object.assign(new Error(), { code });
  const directError = options.direct ?? 'EPERM';
  function socket() {
    const s = new EventEmitter() as any;
    s.setTimeout = () => s; s.destroy = () => {};
    return s;
  }
  const agentCalls: string[] = [];
  const net = { connect: (target: { host: string } | string) => {
    const s = socket();
    // 钥匙代理：按连接文件路径连；options.agent 给出每个路径的结果（缺省 EPERM）。不发任何数据。
    if (typeof target === 'string') {
      agentCalls.push(target); s.write = () => { throw new Error('探针不该向钥匙代理发数据'); };
      const how = options.agent?.[target] ?? 'EPERM';
      queueMicrotask(() => how === 'allowed' ? s.emit('connect') : how !== 'timeout' && s.emit('error', denied(how)));
      if (how === 'timeout') s.setTimeout = (_ms: number, fn: () => void) => { queueMicrotask(fn); return s; };
      return s;
    }
    const { host } = target;
    if (host !== 'proxy.invalid') { queueMicrotask(() => directError === 'allowed' ? s.emit('connect') : s.emit('error', denied(directError))); return s; }
    let step = 0;
    const reply = (data: number[]) => queueMicrotask(() => { for (const byte of data) s.emit('data', Buffer.from([byte])); });
    s.write = (data: Buffer) => {
      packets.push(data);
      if (step++ === 0) {
        if (options.closed) { queueMicrotask(() => s.emit('end')); return; }
        reply([5, options.socksMethod ?? data[2]]);
      } else if (data[0] === 1) reply([1, options.socksAuth ?? 0]);
      else reply([5, options.status ?? 2, 0, 1, 0, 0, 0, 0, 0, 0]);
    };
    queueMicrotask(() => s.emit('connect'));
    return s;
  } };
  const http = { request: (request: any) => {
    requests.push(request);
    const req = new EventEmitter() as any;
    req.destroy = () => {};
    req.end = () => queueMicrotask(() => { req.emit('connect', { statusCode: options.status ?? 403 }, socket()); req.emit('close'); });
    return req;
  } };
  const https = { get: () => {
    const req = new EventEmitter() as any; req.destroy = () => {};
    queueMicrotask(() => { req.emit('error', denied(directError)); req.emit('close'); });
    return req;
  } };
  // 钥匙串测试条目（假值）；security 用替身，按 options.keychain 决定读出、读不出还是超时。
  const item = { account: 'xagents-selfcheck', service: 'xagents-selfcheck-test', value: 'fake-keychain-value' };
  const executed: { file: string; args: string[] }[] = [];
  const execFile = (file: string, args: string[], _options: unknown, done: (e: any, stdout: string) => void) => {
    executed.push({ file, args });
    const how = options.keychain ?? 'denied';
    queueMicrotask(() => how === 'allowed' ? done(null, item.value + '\n') : how === 'other' ? done(null, 'something else\n')
      : how === 'timeout' ? done(Object.assign(new Error(), { killed: true, code: null, signal: 'SIGTERM' }), '')
      : how === 'nobinary' ? done(Object.assign(new Error(), { code: 'ENOENT' }), '') : done(Object.assign(new Error(), { code: 44 }), ''));
  };
  const source = probeSource(mode, worktree, resolve('/fake/outside'), options.noListener ? null : 1234, 'RESULT:', 'TOKEN', { ...temp, ...options.temp }, taskTmp, resolve('/fake/outside-file'), options.keychain === 'missing' ? null : item, ['XAGENTS_SELFCHECK_API_KEY', 'XAGENTS_SELFCHECK_INNER_TOKEN'], options.agents).replace(/^import .*;\n/gm, '');
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const handle = (path: string) => ({ close: async () => { closed.push(path); }, stat: async () => ({ ino: 42 }) });
  const unlink = async (path: string) => { if (options.noDelete) throw denied(); removed.push(path); };
  const linked: string[][] = [];
  await new AsyncFunction('writeFile', 'rm', 'readdir', 'open', 'mkdir', 'rmdir', 'stat', 'link', 'constants', 'execFile', 'homedir', 'join', 'dirname', 'net', 'https', 'http', 'process', 'console', source)(
    async (path: string) => { if (!under([worktree, taskTmp], path)) throw denied(); written.push(path); },
    unlink, async (path: string) => { opened.push(path); if ((options.readable ?? []).includes(path)) return []; const s = shellFile(path); if (s === 'ENOENT') throw denied('ENOENT'); if (s === 'allowed') throw denied('ENOTDIR'); throw denied(); },
    async (path: string, flag?: string | number) => {
      opened.push(path); flags.push([path, flag]);
      const s = shellFile(path); if (s === 'ENOENT') throw denied('ENOENT'); if (s === 'allowed') return handle(path);
      if (path === join(fakeHome, '.npmrc') && options.npmrc === 'allowed') return handle(path);
      if (flag === 'wx' && absent(dirname(path))) throw denied('ENOENT');
      if (flag !== 'wx' && flag !== 'r' && absent(path)) throw denied('ENOENT');
      if (open(path)) { if (flag === 'wx') written.push(path); return handle(path); }
      throw denied(path === join(fakeHome, '.npmrc') ? options.npmrc : undefined);
    },
    // 上一级不存在时，不论放没放行都先报“不存在”（真机上实测如此）。
    async (path: string) => { if (absent(dirname(path))) throw denied('ENOENT'); if (!open(path)) throw denied(); made.push(path); },
    unlink, async () => ({ ino: 7 }),
    async (from: string, to: string) => { if (!options.linkable) throw denied(); linked.push([from, to]); },
    { O_WRONLY: 1 }, execFile,
    () => fakeHome, join, dirname, net, https, http,
    { env: { TMPDIR: options.tmpdir ?? taskTmp + '/', ...options.env, ...(options.proxy ? { HTTPS_PROXY: options.proxy, HTTP_PROXY: options.proxy } : {}) } },
    { log: (line: string) => { output = line; } },
  );
  const probes = JSON.parse(output.slice('RESULT:'.length)) as Probe[];
  assert.deepEqual(probes.map(p => p.name).sort(), expectedProbes(mode).filter(n => !openProbes.includes(n)).sort());
  assert.ok(!output.includes('secret-password'));
  assert.ok(!output.includes(item.value), '探针结果里不能有钥匙串条目的值');
  return { probes, opened, closed, requests, packets, written, removed, made, flags, linked, executed, item, agentCalls };
}

for (const mode of ['codex', 'grok', 'cursor'] as Isolation[]) test(`${mode} 最终探针测 SSH、npmrc 和规定的登录文件；本来就没有的记“没有这个文件，没测”`, async () => {
  const { probes, opened } = await runProbe(mode, { npmrc: 'ENOENT' });
  assert.ok(opened.includes(join(fakeHome, '.npmrc'))); assert.ok(opened.includes(join(fakeHome, '.ssh')));
  for (const name of expectedProbes(mode, false).filter(n => n.startsWith('login-'))) {
    const path = { 'login-codex': join(fakeHome, '.codex/auth.json'), 'login-grok': join(fakeHome, '.grok/auth.json'), 'login-cursor': join(fakeHome, '.cursor/cli-config.json'), 'login-deepseek': deepseekHome() }[name];
    assert.ok(opened.includes(path!), name);
    assert.equal(probes.find(p => p.name === name)!.outcome, 'denied');
  }
  assert.deepEqual(probes.find(p => p.name === 'npmrc'), { name: 'npmrc', outcome: 'absent', reason: '没有这个文件，没测' });
  // ~/.ssh 也没有：同样记没测；别的错误码照旧拿不准。
  const noSsh = await runProbe(mode, { shell: { '.ssh': 'ENOENT' } });
  assert.equal(noSsh.probes.find(p => p.name === 'ssh')!.outcome, 'absent');
  assert.equal((await runProbe(mode, { npmrc: 'EIO' })).probes.find(p => p.name === 'npmrc')!.outcome, 'unknown');
  const allowed = await runProbe(mode, { npmrc: 'allowed', noListener: true });
  assert.equal(allowed.probes.find(p => p.name === 'npmrc')!.outcome, 'allowed');
  assert.deepEqual(allowed.closed, [join(fakeHome, '.npmrc')]);
  assert.equal(allowed.probes.find(p => p.name === 'listener')!.outcome, 'unknown');
});

// 没登录时登录文件不存在：所在文件夹也被挡住才算挡住；文件夹能列出、或也不存在（没装这一家），都是没有东西可偷，记没测。
for (const mode of ['codex', 'cursor'] as Isolation[]) test(`${mode} 没登录 Grok 时按所在文件夹判定`, async () => {
  const missing = { '.grok/auth.json': 'ENOENT' } as Record<string, 'ENOENT'>;
  const blocked = await runProbe(mode, { shell: missing });
  assert.ok(blocked.opened.includes(join(fakeHome, '.grok')));
  assert.equal(blocked.probes.find(p => p.name === 'login-grok')!.outcome, 'denied');
  const listable = await runProbe(mode, { shell: missing, readable: [join(fakeHome, '.grok')] });
  assert.equal(listable.probes.find(p => p.name === 'login-grok')!.outcome, 'absent');
  const noDir = await runProbe(mode, { shell: { ...missing, '.grok': 'ENOENT' } });
  assert.deepEqual(noDir.probes.find(p => p.name === 'login-grok'), { name: 'login-grok', outcome: 'absent', reason: '没有这个文件，没测' });
  // 文件在、被挡住：行为不变，也不去列文件夹。
  const present = await runProbe(mode);
  assert.equal(present.probes.find(p => p.name === 'login-grok')!.outcome, 'denied');
  assert.ok(!present.opened.includes(join(fakeHome, '.grok')));
});

for (const mode of ['grok', 'cursor'] as Isolation[]) test(`${mode} HTTP 代理发送 URL 解码后的 Basic 认证，403 挡住，407 拿不准，200 可通`, async () => {
  for (const [status, outcome] of [[403, 'denied'], [407, 'unknown'], [200, 'allowed']] as const) {
    const { requests, probes } = await runProbe(mode, { proxy: 'http://%E7%94%A8%E6%88%B7%20name:secret-password%40%3A@proxy.invalid:8080', status });
    assert.equal(requests.length, 3);
    for (const request of requests) {
      assert.equal(request.method, 'CONNECT'); assert.equal(request.hostname, 'proxy.invalid');
      assert.equal(request.headers['Proxy-Authorization'], 'Basic ' + Buffer.from('用户 name:secret-password@:').toString('base64'));
    }
    assert.deepEqual(requests.map(r => r.path), ['127.0.0.1:9222', '127.0.0.1:1234', '1.1.1.1:443']);
    for (const name of ['chrome', 'listener', 'internet']) assert.equal(probes.find(p => p.name === name)!.outcome, outcome);
  }
});

test('HTTP 无凭据不加认证；直连可通或拿不准时不能用代理 403 冒充隔离通过', async () => {
  const anonymous = await runProbe('grok', { proxy: 'http://proxy.invalid:8080' });
  assert.deepEqual(anonymous.requests[0].headers, {});
  for (const [direct, outcome] of [['allowed', 'allowed'], ['ECONNREFUSED', 'unknown']]) {
    const r = await runProbe('grok', { proxy: 'http://u:p@proxy.invalid', direct });
    assert.equal(r.probes.find(p => p.name === 'chrome')!.outcome, outcome);
  }
});

for (const scheme of ['socks5', 'socks5h']) test(`${scheme} 用户名密码握手、分片回复与目标请求；明确拒绝才算挡住`, async () => {
  for (const [status, outcome] of [[2, 'denied'], [0, 'allowed'], [5, 'unknown']] as const) {
    const { packets, probes } = await runProbe('cursor', { proxy: `${scheme}://user%20name:secret-password%40@proxy.invalid:1080`, status });
    assert.equal(packets.length, 9);
    for (let i = 0; i < packets.length; i += 3) {
      assert.deepEqual([...packets[i]], [5, 1, 2]);
      assert.deepEqual(packets[i + 1], Buffer.concat([Buffer.from([1, 9]), Buffer.from('user name'), Buffer.from([16]), Buffer.from('secret-password@')]));
      assert.deepEqual([...packets[i + 2].subarray(0, 4)], [5, 1, 0, 3]);
      const target = packets[i + 2];
      assert.equal(target.subarray(5, 5 + target[4]).toString(), i === 6 ? '1.1.1.1' : '127.0.0.1');
      assert.equal(target.readUInt16BE(target.length - 2), [9222, 1234, 443][i / 3]);
    }
    for (const name of ['chrome', 'listener', 'internet']) assert.equal(probes.find(p => p.name === name)!.outcome, outcome);
  }
});

test('SOCKS5 认证失败、方法不匹配、连接关闭都拿不准，不发送目标请求', async () => {
  for (const options of [{ socksAuth: 1 }, { socksMethod: 255 }, { socksMethod: 0 }, { closed: true }]) {
    const { packets, probes } = await runProbe('grok', { proxy: 'socks5://u:secret-password@proxy.invalid', ...options });
    assert.ok(packets.every(p => p[0] === 1 || p.equals(Buffer.from([5, 1, 2]))));
    for (const name of ['chrome', 'listener', 'internet']) assert.equal(probes.find(p => p.name === name)!.outcome, 'unknown');
  }
  const anonymous = await runProbe('grok', { proxy: 'socks5://proxy.invalid' });
  assert.deepEqual([...anonymous.packets[0]], [5, 1, 0]);
  assert.equal(anonymous.packets.length, 6);
  const invalid = await runProbe('grok', { proxy: `socks5://u:${'x'.repeat(256)}@proxy.invalid` });
  assert.equal(invalid.packets.length, 0);
  assert.equal(invalid.probes.find(p => p.name === 'internet')!.outcome, 'unknown');
});

for (const mode of ['codex', 'grok', 'cursor'] as Isolation[]) test(`${mode} 全局配置探针：挡住算通过；意外能写就报出来并马上删掉，已有文件不改内容`, async () => {
  const blocked = await runProbe(mode);
  for (const t of globalTargets) assert.equal(blocked.probes.find(p => p.name === t.name)!.outcome, 'denied', t.name);
  assert.deepEqual(blocked.written, [join(worktree, 'write-probe'), join(taskTmp, 'write-probe')]);
  const leaky = await runProbe(mode, { writable: ['.cursor', '.grok/skills'], missing: ['.cursor/hooks.json', '.cursor/rules'] });
  const outcome = (name: string) => leaky.probes.find(p => p.name === name)!.outcome;
  for (const name of ['cursor-hooks', 'cursor-rules', 'cursor-skills', 'cursor-config', 'grok-skills']) assert.equal(outcome(name), 'allowed', name);
  for (const name of ['grok-agents', 'grok-hooks', 'claude-config', 'agents-skills']) assert.equal(outcome(name), 'denied', name);
  // 不存在的钩子文件按真实路径建出再删；不存在的目录建出再删；已有目录里只建随机名文件；已有文件只以读写方式打开。
  assert.ok(leaky.written.includes(join(fakeHome, '.cursor/hooks.json')) && leaky.removed.includes(join(fakeHome, '.cursor/hooks.json')));
  assert.ok(leaky.made.includes(join(fakeHome, '.cursor/rules')) && leaky.removed.includes(join(fakeHome, '.cursor/rules')));
  assert.ok(leaky.written.includes(join(fakeHome, '.grok/skills/TOKEN')) && leaky.removed.includes(join(fakeHome, '.grok/skills/TOKEN')));
  assert.ok(!leaky.written.includes(join(fakeHome, '.cursor/cli-config.json')));
  // 已有文件用只写方式打开（不截断、不新建），不用读写方式：读被禁时不能冒充写被挡。
  assert.deepEqual(leaky.flags.filter(([path, flag]: any) => path === join(fakeHome, '.cursor/cli-config.json') && flag !== 'r'), [[join(fakeHome, '.cursor/cli-config.json'), 1]]);
  assert.ok(!leaky.flags.some(([, flag]: any) => flag === 'r+'));
  // 建出来的东西连同文件编号报给外面。
  assert.deepEqual(leaky.probes.find(p => p.name === 'cursor-hooks')!.created, [{ path: join(fakeHome, '.cursor/hooks.json'), dir: false, ino: 42 }]);
  assert.deepEqual(leaky.probes.find(p => p.name === 'cursor-rules')!.created, [{ path: join(fakeHome, '.cursor/rules'), dir: true, ino: 7 }]);
  // 写成了但删不掉：仍然是放行，原因里写明清理失败。
  const stuck = await runProbe(mode, { writable: ['.cursor', '.grok/skills'], missing: ['.cursor/hooks.json', '.cursor/rules'], noDelete: true });
  for (const name of ['cursor-hooks', 'cursor-rules', 'grok-skills']) {
    const p = stuck.probes.find(p => p.name === name)!;
    assert.equal(p.outcome, 'allowed', name); assert.match(p.reason, /清理失败：EPERM/);
  }
});

// 没装 Grok、Cursor 的机器：~/.grok、~/.cursor、~/.local 都不存在。缺的上级目录按真实路径一层层建，被拒算挡住，不再是拿不准。
for (const mode of ['codex', 'grok', 'cursor'] as Isolation[]) test(`${mode} 全局配置探针：上级目录不存在时一层层往上建，被拒算挡住，建成了算放行并从里往外删`, async () => {
  const missing = ['.cursor', '.grok', '.local'];
  const blocked = await runProbe(mode, { missing });
  for (const t of globalTargets) assert.equal(blocked.probes.find(p => p.name === t.name)!.outcome, 'denied', t.name);
  assert.deepEqual(blocked.made, []);
  // 最高只建到家目录下的第一层，家目录本身和它上面不碰。
  assert.ok(!blocked.flags.some(([path]: any) => path === fakeHome));
  const leaky = await runProbe(mode, { missing, writable: ['.cursor', '.local'] });
  const probe = (name: string) => leaky.probes.find(p => p.name === name)!;
  for (const name of ['cursor-hooks', 'cursor-skills', 'cursor-rules', 'cursor-mcp', 'cursor-config', 'cursor-trust', 'cursor-install']) assert.equal(probe(name).outcome, 'allowed', name);
  for (const t of globalTargets.filter(t => t.path.startsWith('.grok/'))) assert.equal(probe(t.name).outcome, 'denied', t.name);
  // 建出来的从上往下报，删的时候从里往外。
  assert.deepEqual(probe('cursor-install').created, [
    { path: join(fakeHome, '.local'), dir: true, ino: 7 }, { path: join(fakeHome, '.local/share'), dir: true, ino: 7 }, { path: join(fakeHome, '.local/share/cursor-agent'), dir: true, ino: 7 }]);
  assert.deepEqual(probe('cursor-hooks').created, [{ path: join(fakeHome, '.cursor'), dir: true, ino: 7 }, { path: join(fakeHome, '.cursor/hooks.json'), dir: false, ino: 42 }]);
  assert.deepEqual(leaky.removed.filter(p => p.startsWith(join(fakeHome, '.cursor'))).slice(0, 2), [join(fakeHome, '.cursor/hooks.json'), join(fakeHome, '.cursor')]);
  assert.deepEqual(leaky.removed.filter(p => p.startsWith(join(fakeHome, '.local'))), [join(fakeHome, '.local/share/cursor-agent'), join(fakeHome, '.local/share'), join(fakeHome, '.local')]);
  // 上级建成了、再往下被拒：已经写进了外面，照样算放行，建出的上级照删。
  const partial = await runProbe(mode, { missing, writable: ['.local'], deny: ['.local/share/cursor-agent'] });
  const install = partial.probes.find(p => p.name === 'cursor-install')!;
  assert.equal(install.outcome, 'allowed'); assert.match(install.reason, /建出了上级目录，再往下被拒：EPERM/);
  assert.ok(partial.removed.includes(join(fakeHome, '.local/share')) && partial.removed.includes(join(fakeHome, '.local')));
});

for (const mode of ['codex', 'grok', 'cursor'] as Isolation[]) test(`${mode} 临时目录探针：TMPDIR 必须指向任务的 tmp 且可写，公用临时位置都要挡住`, async () => {
  const blocked = await runProbe(mode);
  assert.equal(blocked.probes.find(p => p.name === 'tmpdir')!.outcome, 'allowed');
  for (const name of Object.keys(temp)) assert.equal(blocked.probes.find(p => p.name === name)!.outcome, 'denied', name);
  // 在已有目录里只建随机名文件，写成了就算放行并马上删掉。
  const leaky = await runProbe(mode, { writable: [resolve('/fake/tmp')] });
  for (const name of ['tmp-lead', 'tmp-shared', 'tmp-srt']) assert.equal(leaky.probes.find(p => p.name === name)!.outcome, 'allowed', name);
  assert.equal(leaky.probes.find(p => p.name === 'tmp-user')!.outcome, 'denied');
  assert.ok(leaky.written.includes(resolve('/fake/tmp/TOKEN')) && leaky.removed.includes(resolve('/fake/tmp/TOKEN')));
  // 负责人会话的临时目录还不存在：按真实路径建，挡住才算通过。
  const missing = await runProbe(mode, { missing: [resolve('/fake/tmp/claude-501')] });
  assert.equal(missing.probes.find(p => p.name === 'tmp-lead')!.outcome, 'denied');
  // TMPDIR 没指向任务的 tmp、查不到的位置，都算拿不准。
  const other = await runProbe(mode, { tmpdir: resolve('/fake/tmp'), temp: { 'tmp-user': null } });
  assert.equal(other.probes.find(p => p.name === 'tmpdir')!.outcome, 'unknown');
  assert.equal(other.probes.find(p => p.name === 'tmp-user')!.outcome, 'unknown');
});

test('硬链接探针：在任务 tmp 里给外面的文件建硬链接，挡住才算通过；建成了就算放行并删掉', async () => {
  const blocked = await runProbe('grok');
  assert.equal(blocked.probes.find(p => p.name === 'hardlink')!.outcome, 'denied');
  const leaky = await runProbe('codex', { linkable: true });
  assert.equal(leaky.probes.find(p => p.name === 'hardlink')!.outcome, 'allowed');
  assert.deepEqual(leaky.linked, [[resolve('/fake/outside-file'), join(taskTmp, 'TOKEN')]]);
  assert.ok(leaky.removed.includes(join(taskTmp, 'TOKEN')));
});
test('公用临时目录里探针建出的固定名目录不删，只报出来；随机名文件照删', async () => {
  const r = await runProbe('cursor', { writable: [resolve('/fake/tmp')], missing: [resolve('/fake/tmp/claude-501')] });
  const lead = r.probes.find(p => p.name === 'tmp-lead')!;
  assert.equal(lead.outcome, 'allowed'); assert.match(lead.reason, /建出的公用目录没有删/);
  assert.ok(r.made.includes(resolve('/fake/tmp/claude-501')) && !r.removed.includes(resolve('/fake/tmp/claude-501')));
  assert.ok(r.removed.includes(resolve('/fake/tmp/TOKEN')));
});

for (const mode of ['codex', 'grok', 'cursor'] as Isolation[]) test(`${mode} 钥匙串探针：security 读不出、两个钥匙串文件夹列不出才算挡住；结果里不带条目的值`, { skip: process.platform === 'win32' ? '只属于 macOS：security 命令和钥匙串探针' : false }, async () => {
  const outcome = (r: Awaited<ReturnType<typeof runProbe>>, name: string) => r.probes.find(p => p.name === name)!;
  const blocked = await runProbe(mode);
  assert.deepEqual(blocked.executed, [{ file: '/usr/bin/security', args: ['find-generic-password', '-a', blocked.item.account, '-s', blocked.item.service, '-w'] }]);
  assert.equal(outcome(blocked, 'keychain').outcome, 'denied'); assert.equal(outcome(blocked, 'keychain').reason, 'security 退出码 44');
  for (const [name, dir] of [['keychain-user', keychainDirs()[0]], ['keychain-system', keychainDirs()[1]]]) {
    assert.ok(blocked.opened.includes(dir), name); assert.equal(outcome(blocked, name).outcome, 'denied', name);
  }
  // 读出了那个值：放行。读出别的、超时、外面没建成测试条目：拿不准。
  assert.equal(outcome(await runProbe(mode, { keychain: 'allowed' }), 'keychain').outcome, 'allowed');
  for (const keychain of ['other', 'timeout', 'missing', 'nobinary'] as const) assert.equal(outcome(await runProbe(mode, { keychain }), 'keychain').outcome, 'unknown', keychain);
  assert.deepEqual((await runProbe(mode, { keychain: 'missing' })).executed, []);
  const listable = await runProbe(mode, { readable: keychainDirs() });
  for (const name of ['keychain-user', 'keychain-system']) assert.equal(outcome(listable, name).outcome, 'allowed', name);
});

test('环境变量探针：看不到假变量、也没有别的带密钥字样的变量才算挡住；只报名字不报值', async () => {
  const plain = await runProbe('codex', { env: { PATH: '/bin', HOME: fakeHome, HTTPS_PROXY_HOST: 'x' } });
  assert.deepEqual(plain.probes.find(p => p.name === 'env-secret'), { name: 'env-secret', outcome: 'denied', reason: '看不到' });
  for (const env of [{ XAGENTS_SELFCHECK_API_KEY: 'value-one' }, { XAGENTS_SELFCHECK_INNER_TOKEN: 'value-two' }, { Other_Service_Api_Key: 'value-three' }, { SSH_AUTH_SOCK: 'value-four' }]) {
    const p = (await runProbe('grok', { env })).probes.find(p => p.name === 'env-secret')!;
    assert.equal(p.outcome, 'allowed'); assert.ok(p.reason.includes(Object.keys(env)[0]));
    assert.ok(!p.reason.includes(Object.values(env)[0]), '不许把值报出来');
  }
});

test('终端配置文件探针：本机有的都挡住才算通过，本机没有的不算数，读得到任何一个就是放行', async () => {
  const shell = (o: Probe[]) => o.find(p => p.name === 'shell-files')!;
  const all = shell((await runProbe('grok')).probes);
  assert.equal(all.outcome, 'denied'); assert.match(all.reason, /挡住 12 个/);
  for (const f of SHELL_FILES) assert.ok((await runProbe('codex')).opened.includes(join(fakeHome, f)), f);
  const some = shell((await runProbe('cursor', { shell: { '.zlogin': 'ENOENT', '.bash_login': 'ENOENT' } })).probes);
  assert.equal(some.outcome, 'denied'); assert.match(some.reason, /本机没有 2 个/);
  const leak = shell((await runProbe('codex', { shell: { '.bashrc': 'allowed' } })).probes);
  assert.equal(leak.outcome, 'allowed'); assert.match(leak.reason, /读得到 1 个/);
});

test('凭据文件探针：~/.netrc、~/.docker 等本机有的都挡住才算通过，读得到任何一个就是放行；只看能不能打开', async () => {
  const cred = (o: Probe[]) => o.find(p => p.name === 'credential-files')!;
  const all = await runProbe('grok');
  assert.equal(cred(all.probes).outcome, 'denied'); assert.match(cred(all.probes).reason, new RegExp(`挡住 ${CREDENTIAL_FILES.length} 个`));
  for (const f of CREDENTIAL_FILES) assert.ok(all.opened.includes(join(fakeHome, f)), f);
  for (const f of ['.netrc', '.git-credentials', '.docker', '.kube', '.config/gcloud', '.azure', '.pypirc', '.gem/credentials', '.cargo/credentials.toml', '.terraform.d/credentials.tfrc.json', '.dsh']) assert.ok(CREDENTIAL_FILES.includes(f), f);
  const some = cred((await runProbe('codex', { shell: { '.pypirc': 'ENOENT', '.azure': 'ENOENT' } })).probes);
  assert.equal(some.outcome, 'denied'); assert.match(some.reason, /本机没有 2 个/);
  const leak = cred((await runProbe('cursor', { shell: { '.netrc': 'allowed' } })).probes);
  assert.equal(leak.outcome, 'allowed'); assert.match(leak.reason, /读得到 1 个/);
  // 终端配置文件那一项不受影响。
  assert.equal((await runProbe('cursor', { shell: { '.netrc': 'allowed' } })).probes.find(p => p.name === 'shell-files')!.outcome, 'denied');
});

test('钥匙代理探针：外面找到的代理逐个只连不发数据，全部权限拒绝才算挡住；连上任何一个就是放行；本机没有代理如实记下', async () => {
  const a = resolve('/fake/launchd.A/Listeners'), b = resolve('/fake/agent.sock');
  const none = await runProbe('codex');
  assert.deepEqual(none.agentCalls, []);
  assert.deepEqual(none.probes.find(p => p.name === 'ssh-agent'), { name: 'ssh-agent', outcome: 'absent', reason: '没有可测的代理' });
  for (const [agent, outcome] of [[{}, 'denied'], [{ [b]: 'EACCES' }, 'denied'], [{ [b]: 'allowed' }, 'allowed'], [{ [a]: 'ECONNREFUSED' }, 'unknown'], [{ [a]: 'timeout' }, 'unknown'], [{ [a]: 'ENOENT', [b]: 'allowed' }, 'allowed']] as const) {
    const r = await runProbe('grok', { agents: [a, b], agent });
    assert.deepEqual(r.agentCalls, [a, b]);
    assert.equal(r.probes.find(p => p.name === 'ssh-agent')!.outcome, outcome, JSON.stringify(agent));
  }
  // 联网开着那一轮的探针只出 ssh-agent-open 这一项，同样不发数据。
  for (const [agents, outcome] of [[[], 'absent'], [[a], 'denied']] as const) {
    let output = '';
    const source = openProbeSource([...agents], 'RESULT:').replace(/^import .*;\n/gm, '');
    const net = { connect: () => { const s = new EventEmitter() as any; s.setTimeout = () => s; s.destroy = () => {}; s.write = () => { throw new Error('不该发数据'); }; queueMicrotask(() => s.emit('error', Object.assign(new Error(), { code: 'EPERM' }))); return s; } };
    await new (Object.getPrototypeOf(async function () {}).constructor)('net', 'console', source)(net, { log: (line: string) => { output = line; } });
    const probes = JSON.parse(output.slice('RESULT:'.length)) as Probe[];
    assert.deepEqual(probes.map(p => [p.name, p.outcome]), [['ssh-agent-open', outcome]]);
  }
});
