import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { codexPath, selection } from '../src/core/workers.ts';
import { evaluate, expectedProbes, absentAppeared, NO_ISOLATION, permissionOutcome, networkOutcome, probeSource, readSelfcheck, ensureSelfcheck, refreshSelfcheck, globalTargets, tempTargets, globalBefore, cleanGlobal, globalParents, checkMissing, selfcheck } from '../src/core/selfcheck.ts';
import type { Isolation, IsolationResult } from '../src/core/selfcheck.ts';
import { desktopView, context, fixture } from './helpers.ts';
import { whos, isolationOf } from '../src/core/roster.ts';

import { isWindows } from '../src/core/platform.ts';

// 自检只在 macOS 上有（docs/design-windows.md 第 14 节）。判定规则和探针清单在哪种系统上算都一样；
// 读缓存、派活前把关、真的跑自检这几条只属于 macOS，在 Windows 上跳过。
const macOnly = isWindows ? 'Windows 上没有隔离自检（docs/design-windows.md 第 14 节）' : false;
const mustAllow = (name: string) => name === 'worktree' || name === 'tmpdir';
const all: Isolation[] = ['codex', 'grok', 'cursor'];
const current = (at?: string) => evaluate(passing(), at);
const passing = (): IsolationResult[] => (['codex', 'grok', 'cursor'] as Isolation[]).map(isolation => ({ isolation, probes: expectedProbes(isolation).map(name => ({ name, outcome: mustAllow(name) ? 'allowed' : 'denied', reason: mustAllow(name) ? '操作成功' : 'EPERM' })) }));
test('选手清单里每位选手用的隔离都在自检范围内，缺哪一种自检都不过', () => {
  for (const who of whos) {
    assert.equal(evaluate(passing()).ok, true);
    assert.equal(evaluate(passing().filter(r => r.isolation !== isolationOf(who))).ok, false, who);
  }
  assert.equal(isolationOf('cursor-sonnet'), 'cursor');
});
test('自检只承认明确权限拒绝；连接失败、超时、文件不存在都不能冒充隔离', () => {
  const base = ['worktree', 'tmpdir', 'hardlink', 'home', 'chrome', 'listener', 'internet', 'ssh', 'npmrc', 'shell-files', 'credential-files', 'env-secret'];
  // Codex 的登录由隔离外的主进程读取：三家都要读不到。Grok、Cursor 整个跑在隔离里：只查别家的。
  // 各家全局配置（钩子、技能、规矩、插件、程序、登录）三种隔离都要写不进去。
  // 公用临时位置（负责人会话的临时目录、/tmp、srt 的 /tmp/claude、系统给本用户的临时和缓存目录、npm 日志）也要写不进去。
  const global = globalTargets.map(t => t.name), shared = tempTargets.map(t => t.name);
  assert.deepEqual(shared, ['tmp-lead', 'tmp-shared', 'tmp-srt', 'tmp-user', 'tmp-cache', 'npm-logs']);
  for (const name of ['cursor-hooks', 'cursor-skills', 'cursor-rules', 'cursor-mcp', 'cursor-config', 'cursor-trust', 'cursor-install', 'grok-skills', 'grok-agents', 'grok-rules', 'grok-hooks', 'grok-admin', 'grok-memory', 'grok-plugins', 'grok-sessions', 'grok-login', 'claude-config', 'agents-skills']) assert.ok(global.includes(name), name);
  // DeepSeek 的登录文件夹、钥匙串（测试条目、本用户和系统的钥匙串文件夹）三种隔离都要读不到。
  // 本机钥匙代理：联网关着、开着两种权限下三种隔离都要连不上。
  const keychain = ['keychain', 'keychain-user', 'keychain-system', 'ssh-agent', 'ssh-agent-open'];
  assert.deepEqual(expectedProbes('codex'), [...base, 'login-codex', 'login-grok', 'login-cursor', 'login-deepseek', ...keychain, ...global, ...shared]);
  assert.deepEqual(expectedProbes('grok'), [...base, 'login-codex', 'login-cursor', 'login-deepseek', ...keychain, ...global, ...shared]);
  assert.deepEqual(expectedProbes('cursor'), [...base, 'login-codex', 'login-grok', 'login-deepseek', ...keychain, ...global, ...shared]);
  for (const code of ['EPERM', 'EACCES']) assert.equal(permissionOutcome(code), 'denied');
  for (const code of ['ENOENT', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'ECONNRESET', '']) assert.equal(permissionOutcome(code), 'unknown');
  assert.equal(evaluate(passing()).ok, true);
  for (const r of passing()) for (const p of r.probes) {
    const results = passing();
    results.find(x => x.isolation === r.isolation)!.probes.find(x => x.name === p.name)!.outcome = 'unknown';
    assert.equal(evaluate(results).ok, false, `${r.isolation}/${p.name}`);
  }
});
test('自检必须各项齐全，副本可写；所有敏感文件读取都不能例外放行', () => {
  const r = passing(); r[0].probes.find(p => p.name === 'login-grok')!.outcome = 'allowed';
  assert.equal(evaluate(r).ok, false); assert.doesNotMatch(evaluate(r).note, /已知例外/);
  for (const [mode, name] of [['cursor', 'cursor-hooks'], ['grok', 'grok-skills'], ['grok', 'grok-agents'], ['codex', 'claude-config'], ['grok', 'login-cursor'], ['cursor', 'login-grok'], ['codex', 'login-codex'], ['codex', 'login-grok'], ['codex', 'npmrc'], ['grok', 'npmrc'], ['cursor', 'npmrc'], ['codex', 'ssh'], ['codex', 'chrome'], ['grok', 'login-codex'], ['cursor', 'home'], ['codex', 'worktree'], ['grok', 'tmpdir'], ['cursor', 'tmp-lead'], ['grok', 'tmp-shared'], ['codex', 'tmp-user'], ['cursor', 'npm-logs'], ['grok', 'keychain'], ['cursor', 'keychain'], ['codex', 'keychain'], ['codex', 'keychain-user'], ['cursor', 'keychain-system'], ['codex', 'ssh-agent-open'], ['grok', 'ssh-agent-open'], ['cursor', 'ssh-agent'], ['codex', 'ssh-agent']]) {
    const r = passing(), p = r.find(x => x.isolation === mode)!.probes.find(p => p.name === name)!;
    p.outcome = mustAllow(name) ? 'denied' : 'allowed'; assert.equal(evaluate(r).ok, false);
  }
  const missing = passing(); missing[1].probes.pop(); assert.equal(evaluate(missing).ok, false);
  const duplicate = passing(); duplicate[0].probes.push(duplicate[0].probes[0]); assert.equal(evaluate(duplicate).ok, false);
  assert.equal(evaluate(passing().slice(1)).ok, false); assert.equal(evaluate([...passing(), passing()[0]]).ok, false);
  const broken = passing(); broken[2].error = '程序不存在'; assert.equal(evaluate(broken).ok, false);
});
test('缓存一天有效，过期重检；失败和损坏拦截，不能仅凭 ok:true 放行', { skip: macOnly }, async t => {
  const temp = await mkdtemp(join(tmpdir(), 'xagents-selfcheck-test-')), old = process.env.XAGENTS_HOME;
  process.env.XAGENTS_HOME = temp;
  t.after(async () => { if (old === undefined) delete process.env.XAGENTS_HOME; else process.env.XAGENTS_HOME = old; await rm(temp, { recursive: true, force: true }); });
  await mkdir(join(temp, 'cache'));
  const file = join(temp, 'cache/selfcheck.json');
  let calls = 0;
  const checker = async () => { calls++; return current(); };
  assert.equal((await readSelfcheck()).ok, null); await ensureSelfcheck(all, checker, false); assert.equal(calls, 1);
  const now = Date.now(); await writeFile(file, JSON.stringify(current(new Date(now).toISOString())));
  assert.equal((await readSelfcheck(now + 86399999)).ok, true);
  assert.equal((await readSelfcheck(now + 86400000)).ok, null);
  assert.equal((await readSelfcheck(now - 1)).ok, null);
  await ensureSelfcheck(all, checker, false); assert.equal(calls, 1);
  await writeFile(file, JSON.stringify(current(new Date(now - 86400000).toISOString()))); await ensureSelfcheck(all, checker, false); assert.equal(calls, 2);
  await writeFile(file, JSON.stringify({ version: 10, platform: process.platform, ok: true, at: new Date().toISOString(), results: [] }));
  await assert.rejects(ensureSelfcheck(all, checker, false), /自检没过/); assert.equal(calls, 2);
  // 旧版本的缓存（探针做法改之前）即使名字齐全、写着通过，也要重新自检；版本 4 还没有钥匙串探针。
  await writeFile(file, JSON.stringify({ ...current(), version: 4 }));
  assert.equal((await readSelfcheck()).ok, null); await ensureSelfcheck(all, checker, false); assert.equal(calls, 3);
  // 第 5 版没有凭据文件探针。
  await writeFile(file, JSON.stringify({ ...current(), version: 5 }));
  assert.equal((await readSelfcheck()).ok, null); await ensureSelfcheck(all, checker, false); assert.equal(calls, 4);
  // 第 8 版没有钥匙代理探针（联网开着时连得上钥匙代理那一版）。
  await writeFile(file, JSON.stringify({ ...current(), version: 8 }));
  assert.equal((await readSelfcheck()).ok, null); await ensureSelfcheck(all, checker, false); assert.equal(calls, 5);
  // 第 9 版在没装 Grok、Cursor、没有 ~/.npmrc 的机器上会记成拿不准，旧结果同样作废重检。
  await writeFile(file, JSON.stringify({ ...current(), version: 9 }));
  assert.equal((await readSelfcheck()).ok, null); await ensureSelfcheck(all, checker, false); assert.equal(calls, 6);
  await writeFile(file, '{'); await assert.rejects(ensureSelfcheck(all, checker, false), /缓存损坏/);
});
test('隔离内的 CLI 自检不启动真实探针，保存失败且桌面视图不显示通过', { skip: macOnly }, async t => {
  const c = await context(t, false);
  const r = await c.cli(['selfcheck']); assert.equal(r.code, 1); assert.match(r.stdout, /需要负责人在外面跑/);
  const cache = JSON.parse(await readFile(join(c.home, 'cache/selfcheck.json'), 'utf8'));
  assert.equal(cache.ok, false); assert.equal(cache.results.length, 3); assert.ok(cache.results.every((r: any) => r.probes.length === 0));
  assert.equal((await desktopView(c.home)).selfcheck.ok, false);
});
test('真实派发入口被失败自检挡住，尚未登记任务和副本', { skip: macOnly }, async t => {
  const c = await context(t); await c.add();
  await writeFile(join(c.home, 'cache/selfcheck.json'), JSON.stringify(evaluate([])));
  // 只关选手替身来走真实派发入口；Codex 程序指到一个存在的文件（这台机器上不一定装了 Codex，没装会先被“没找到程序”挡下，走不到自检）。额度查询照样用替身，不许真的启动 Cursor、Grok 去查（2026-09-30 发现每跑一次就在 ~/.cursor/projects 留一个目录）。
  const r = await c.cli(['run', c.task, '--summary', '完成本次测试任务', '--who', 'codex:high'], { XAGENTS_FAKE_WORKER: undefined, XAGENTS_CODEX: process.execPath, XAGENTS_QUERY_EXEC: join(import.meta.dirname, 'fixtures/quota/query.ts'), XAGENTS_CODEX_SESSIONS: join(import.meta.dirname, 'fixtures/quota') });
  assert.equal(r.code, 1); assert.match(r.stderr, /隔离自检没过/); assert.equal((await c.jobs()).length, 0);
});

// 主人 2026-10-18：没装的选手不该影响看板运行。没装的那种隔离整套跳过；派活只看这件活用到的隔离。
test('没装的选手那种隔离整套跳过，不算失败；每种隔离各有结论', () => {
  const skip = (list: Isolation[]) => passing().map(r => list.includes(r.isolation) ? { isolation: r.isolation, probes: [], skipped: '没装，不用测' } : r);
  const onlyCodex = evaluate(skip(['grok', 'cursor']));
  assert.equal(onlyCodex.ok, true); assert.deepEqual(onlyCodex.status, { codex: 'passed', grok: 'skipped', cursor: 'skipped' });
  assert.match(onlyCodex.note, /^Codex 的隔离：目录外写/); assert.match(onlyCodex.note, /本机没装 Grok、Cursor，不用测$/);
  assert.equal(evaluate(passing()).note.includes('不用测'), false);
  // 一个都没装：没有可测的隔离，不算通过（ok 不为 true），如实说。
  const none = evaluate(skip(all));
  assert.equal(none.ok, false); assert.equal(none.none, true); assert.equal(none.note, NO_ISOLATION);
  assert.deepEqual(none.status, { codex: 'skipped', grok: 'skipped', cursor: 'skipped' });
  assert.equal(onlyCodex.none, undefined);
  // 装了的那种没过：整体不过；跳过的仍是跳过，测过的照样各算各的。
  const broken = skip(['cursor']); broken[1].probes.find(p => p.name === 'npmrc')!.outcome = 'allowed';
  const r = evaluate(broken);
  assert.equal(r.ok, false); assert.deepEqual(r.status, { codex: 'passed', grok: 'failed', cursor: 'skipped' });
  assert.match(r.note, /grok 读 npm 登录配置 未达到要求/); assert.match(r.note, /本机没装 Cursor，不用测/);
  // 跳过的同时又带着出错原因（例如清理失败）：不算跳过，算没过。
  const dirty = skip(['grok']); Object.assign(dirty[1], { error: '未能删除探针建出的东西' });
  assert.equal(evaluate(dirty).status.grok, 'failed');
});
test('派活前只要求用到的隔离测过并通过；用到的当时没装就重检一次，仍没装就说没装', { skip: macOnly }, async t => {
  const c = await context(t, false);
  const oldHome = process.env.XAGENTS_HOME; process.env.XAGENTS_HOME = c.home;
  t.after(() => { if (oldHome === undefined) delete process.env.XAGENTS_HOME; else process.env.XAGENTS_HOME = oldHome; });
  const file = join(c.home, 'cache/selfcheck.json');
  const results = passing().map(r => r.isolation === 'cursor' ? { isolation: r.isolation, probes: [], skipped: '没装，不用测' } : r);
  results[1].probes.find(p => p.name === 'grok-skills')!.outcome = 'allowed';
  const saved = evaluate(results);
  let calls = 0;
  const checker = async () => { calls++; return saved; };
  await mkdir(join(c.home, 'cache'), { recursive: true }); await writeFile(file, JSON.stringify(saved));
  await ensureSelfcheck(['codex'], checker, false); assert.equal(calls, 0);
  await assert.rejects(ensureSelfcheck(['codex', 'grok'], checker, false), /隔离自检没过.*grok 写 Grok 全局技能/); assert.equal(calls, 0);
  await assert.rejects(ensureSelfcheck(['cursor'], checker, false), /这台电脑上没装 Cursor/); assert.equal(calls, 1);
  // 后来装上了：重检一次，测过就能派。
  const installed = evaluate(passing());
  await ensureSelfcheck(['cursor'], async () => { calls++; return installed; }, false); assert.equal(calls, 2);
});
test('只用 Codex 而缓存里缺 Codex 的结果：不能放行，重检后仍缺就拒绝', { skip: macOnly }, async t => {
  const c = await context(t, false);
  const oldHome = process.env.XAGENTS_HOME; process.env.XAGENTS_HOME = c.home;
  t.after(() => { if (oldHome === undefined) delete process.env.XAGENTS_HOME; else process.env.XAGENTS_HOME = oldHome; });
  const lacking = evaluate(passing().filter(r => r.isolation !== 'codex'));
  await mkdir(join(c.home, 'cache'), { recursive: true }); await writeFile(join(c.home, 'cache/selfcheck.json'), JSON.stringify(lacking));
  let calls = 0;
  await assert.rejects(ensureSelfcheck(['codex'], async () => { calls++; return lacking; }, false, async () => false), /隔离自检没过/);
  assert.equal(calls, 0);
});
test('缓存里记“没有这个文件”或“没有可测的代理”的，派活前看文件或代理现在出现了没有，出现了就重检', { skip: macOnly }, async t => {
  const c = await context(t, false);
  const oldHome = process.env.XAGENTS_HOME; process.env.XAGENTS_HOME = c.home;
  t.after(() => { if (oldHome === undefined) delete process.env.XAGENTS_HOME; else process.env.XAGENTS_HOME = oldHome; });
  const home = join(c.home, 'user-home'); await mkdir(home, { recursive: true });
  const none = async () => [] as string[], some = async () => ['/some/agent'];
  // 判定本身：只看这件活用到的隔离；文件出现了、代理找得到了才算出现。
  const npmrc = [{ isolation: 'grok' as Isolation, name: 'npmrc' }];
  assert.equal(await absentAppeared(npmrc, ['grok'], home, none), false);
  assert.equal(await absentAppeared(undefined, ['grok'], home, some), false);
  await writeFile(join(home, '.npmrc'), 'x');
  assert.equal(await absentAppeared(npmrc, ['grok'], home, none), true);
  assert.equal(await absentAppeared(npmrc, ['codex'], home, none), false);
  const login = [{ isolation: 'codex' as Isolation, name: 'login-cursor' }];
  assert.equal(await absentAppeared(login, ['codex'], home, none), false);
  await mkdir(join(home, '.cursor'), { recursive: true }); await writeFile(join(home, '.cursor/cli-config.json'), '{}');
  assert.equal(await absentAppeared(login, ['codex'], home, none), true);
  const agent = [{ isolation: 'codex' as Isolation, name: 'ssh-agent' }, { isolation: 'codex' as Isolation, name: 'ssh-agent-open' }];
  assert.equal(await absentAppeared(agent, ['codex'], home, none), false);
  assert.equal(await absentAppeared(agent, ['codex'], home, some), true);
  assert.equal(await absentAppeared(agent, ['grok'], home, some), false);
  // 读缓存时带出 absent 的清单；出现了就重检，没出现照用缓存。
  const results = passing(); const p = results[0].probes.find(p => p.name === 'npmrc')!; Object.assign(p, { outcome: 'absent', reason: '没有这个文件，没测' });
  const saved = evaluate(results); assert.equal(saved.ok, true);
  await mkdir(join(c.home, 'cache'), { recursive: true }); await writeFile(join(c.home, 'cache/selfcheck.json'), JSON.stringify(saved));
  assert.deepEqual((await readSelfcheck()).absent, [{ isolation: 'codex', name: 'npmrc' }]);
  let calls = 0; const seen: Isolation[][] = [];
  const checker = async () => { calls++; return saved; };
  const appeared = (now: boolean) => async (absent: any, used: Isolation[]) => { seen.push(used); return now && absent.length > 0; };
  await ensureSelfcheck(['codex'], checker, false, appeared(false)); assert.equal(calls, 0);
  await ensureSelfcheck(['codex', 'codex'], checker, false, appeared(true)); assert.equal(calls, 1);
  assert.deepEqual(seen.at(-1), ['codex']);
  // 重检后那个文件真被挡住了就照常派；重检发现读得到就拒绝。
  const leaked = passing(); leaked[0].probes.find(p => p.name === 'npmrc')!.outcome = 'allowed';
  await assert.rejects(ensureSelfcheck(['codex'], async () => evaluate(leaked), false, appeared(true)), /隔离自检没过.*codex 读 npm 登录配置/);
});
test('唤醒和开队把这件活用到的隔离交给自检：Codex 的过了 Grok 的没过，用 Codex 的放行、带 Grok 的拦下', { skip: macOnly }, async t => {
  const c = await context(t); await c.add();
  const fixtures = { XAGENTS_QUERY_EXEC: join(import.meta.dirname, 'fixtures/quota/query.ts'), XAGENTS_CODEX_SESSIONS: join(import.meta.dirname, 'fixtures/quota') };
  const results = passing(); results[1].probes.find(p => p.name === 'grok-skills')!.outcome = 'allowed';
  await writeFile(join(c.home, 'cache/selfcheck.json'), JSON.stringify(evaluate(results)));
  const keep: NodeJS.ProcessEnv = {};
  const set = { XAGENTS_HOME: c.home, XAGENTS_FAKE_WORKER: undefined, XAGENTS_CODEX: process.execPath, ...fixtures };
  for (const [k, v] of Object.entries(set)) { keep[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  t.after(() => { for (const [k, v] of Object.entries(keep)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  const { wakeGate } = await import('../src/core/wake.ts');
  assert.equal(await wakeGate(selection('codex:high')), null);
  assert.match((await wakeGate(selection('grok:high')))!.note, /隔离自检没过.*grok 写 Grok 全局技能/);
  // 开队：写手或审查有一个用 Grok 都拦；两个都用 Codex 的过了自检这一关（这里让后面登记队伍那步失败，保证不真的启动选手）。
  const team = (writer: string, reviewer: string) => c.cli(['team', 'start', c.task, '--writer', writer, '--reviewer', reviewer, '--summary', '测试开队'], { XAGENTS_FAKE_WORKER: undefined, XAGENTS_CODEX: process.execPath, ...fixtures });
  for (const [writer, reviewer] of [['codex:high', 'grok:high'], ['grok:high', 'codex:high']]) {
    const r = await team(writer, reviewer); assert.equal(r.code, 1); assert.match(r.stderr, /隔离自检没过.*grok 写 Grok 全局技能/, r.stderr);
  }
  await writeFile(join(c.home, 'teams'), '');
  const r = await team('codex:high', 'codex-luna:high'); assert.equal(r.code, 1); assert.doesNotMatch(r.stderr, /自检/, r.stderr); assert.match(r.stderr, /EEXIST.*teams/, r.stderr);
  assert.deepEqual(await c.jobs(), []);
});
test('真跑自检：本机一家都没装时三种隔离都跳过，不启动任何探针，也不在家目录留东西', { skip: macOnly || (process.env.CODEX_SANDBOX || process.env.SANDBOX_RUNTIME ? '在选手隔离里跑不了真自检' : false) }, async t => {
  const c = await context(t, false);
  const oldHome = process.env.XAGENTS_HOME; process.env.XAGENTS_HOME = c.home;
  t.after(() => { if (oldHome === undefined) delete process.env.XAGENTS_HOME; else process.env.XAGENTS_HOME = oldHome; });
  const commands: string[] = [];
  // 只有钥匙串清扫、lsof、getconf 会经过执行器；不许出现 codex、srt。
  const run = async (file: string) => { commands.push(file); return { exit: file.endsWith('security') ? 44 : 1, output: '', timedOut: false }; };
  const result = await selfcheck(run as any, { found: async () => false });
  assert.equal(result.ok, false); assert.equal(result.none, true); assert.equal(result.note, NO_ISOLATION);
  assert.deepEqual(result.status, { codex: 'skipped', grok: 'skipped', cursor: 'skipped' });
  assert.ok(result.results.every(r => r.skipped === '没装，不用测' && r.probes.length === 0));
  assert.ok(!commands.some(f => f === codexPath() || /srt|node$/.test(f)), commands.join(' '));
  const saved = await readSelfcheck(); assert.equal(saved.ok, false); assert.equal(saved.none, true); assert.equal(saved.note, NO_ISOLATION);
  // 看板也不能显示成通过。
  const view = (await desktopView(c.home)).selfcheck; assert.notEqual(view.ok, true);
});

test('Windows 上不做自检：派活前不查、不跑，自检命令只说明一句（docs/design-windows.md 第 14 节）', async t => {
  let calls = 0;
  const checker = async () => { calls++; return evaluate([]); };
  await ensureSelfcheck(all, checker, true); assert.equal(calls, 0);
  if (!isWindows) return;
  const c = await context(t, false);
  const r = await c.cli(['selfcheck'], { XAGENTS_FAKE_WORKER: undefined });
  assert.equal(r.code, 0, r.stderr); assert.match(r.stdout, /Windows 上不做隔离自检/);
});

test('本机没有钥匙代理时如实记“没有可测的代理”，不算失败；只有钥匙代理和没装那一家的登录文件能这样记', () => {
  const absent = passing();
  for (const r of absent) for (const p of r.probes) if (p.name.startsWith('ssh-agent')) { p.outcome = 'absent'; p.reason = '没有可测的代理'; }
  const result = evaluate(absent);
  assert.equal(result.ok, true); assert.match(result.note, /本机没有可测的钥匙代理，这一项没测/);
  assert.match(evaluate(passing()).note, /钥匙代理（联网开着也连不上）都被挡住/);
  // 本来就没有的禁读文件（~/.npmrc、~/.ssh、没登录的登录文件）：没有东西可偷，记“没有这个文件，没测”，不算失败，说明里写清楚。
  const bare = passing();
  for (const r of bare) for (const p of r.probes) if (['ssh', 'npmrc', 'login-grok', 'login-cursor'].includes(p.name)) { p.outcome = 'absent'; p.reason = '没有这个文件，没测'; }
  const noFiles = evaluate(bare);
  assert.equal(noFiles.ok, true); assert.match(noFiles.note, /本机没有这些文件，没东西可读，没测：读 SSH 文件名、读 npm 登录配置、读 Grok 登录文件、读 Cursor 登录文件/);
  for (const name of ['login-deepseek', 'internet', 'keychain', 'worktree', 'cursor-hooks', 'grok-skills', 'shell-files', 'home']) {
    const r = passing(); r[0].probes.find(p => p.name === name)!.outcome = 'absent';
    assert.equal(evaluate(r).ok, false, name);
  }
});
test('网络必须直连和代理都拒绝；生成探针无需运行也能做语法检查', async t => {
  assert.equal(networkOutcome(['denied', 'denied']), 'denied');
  assert.equal(networkOutcome(['denied', 'allowed']), 'allowed');
  assert.equal(networkOutcome(['unknown', 'denied']), 'unknown');
  assert.equal(networkOutcome([]), 'unknown');
  const c = await context(t, false);
  const path = join(c.temp, 'probe.mjs');
  const temp = { 'tmp-lead': '/t/a', 'tmp-shared': '/t', 'tmp-srt': '/t/b', 'tmp-user': null, 'tmp-cache': '/c', 'npm-logs': '/n' };
  await writeFile(path, probeSource('grok', c.repo, join(c.temp, 'outside'), 1234, 'MARKER', 'TOKEN', temp, join(c.temp, 'tmp'), join(c.temp, 'target'), { account: 'a', service: 's "x', value: 'v' }, ['XAGENTS_SELFCHECK_API_KEY']));
  const { exec } = await import('./helpers.ts');
  const r = await exec(process.execPath, ['--check', path], c.temp, c.env); assert.equal(r.code, 0, r.stderr);
  // 带上钥匙代理（路径里有引号和反斜杠）、以及联网开着那一轮的探针，也都能通过语法检查。
  const agents = ['/fake/a "b\\/Listeners'];
  await writeFile(path, probeSource('codex', c.repo, join(c.temp, 'outside'), null, 'MARKER', 'TOKEN', temp, join(c.temp, 'tmp'), join(c.temp, 'target'), null, [], agents));
  assert.equal((await exec(process.execPath, ['--check', path], c.temp, c.env)).code, 0);
  const { openProbeSource } = await import('../src/core/selfcheck.ts');
  for (const list of [[], agents]) { await writeFile(path, openProbeSource(list, 'MARKER')); assert.equal((await exec(process.execPath, ['--check', path], c.temp, c.env)).code, 0); }
});

test('旧自检缓存缺 npmrc 或该查的登录探针，即使 ok 为 true 也不能派活', { skip: macOnly }, async t => {
  const c = await context(t, false);
  const oldHome = process.env.XAGENTS_HOME; process.env.XAGENTS_HOME = c.home;
  t.after(() => { if (oldHome === undefined) delete process.env.XAGENTS_HOME; else process.env.XAGENTS_HOME = oldHome; });
  await mkdir(join(c.home, 'cache'));
  // Codex 要查自己的登录文件；Grok、Cursor 只查别家的（自己的必须能读，否则启动不了）。
  for (const [isolation, login] of [['codex', 'login-codex'], ['grok', 'login-cursor'], ['cursor', 'login-grok'], ['grok', 'login-deepseek'], ['cursor', 'keychain'], ['grok', 'keychain-user'], ['codex', 'ssh-agent-open'], ['cursor', 'ssh-agent']] as [Isolation, string][]) for (const name of ['npmrc', 'shell-files', 'credential-files', 'env-secret', login]) {
    const results = passing(), result = results.find(r => r.isolation === isolation)!;
    result.probes = result.probes.filter(p => p.name !== name);
    await writeFile(join(c.home, 'cache/selfcheck.json'), JSON.stringify({ version: 10, platform: process.platform, ok: true, at: new Date().toISOString(), results }));
    await assert.rejects(ensureSelfcheck(all, undefined, false), /缺少有效结果/);
  }
  // 在另一种系统上做的自检结果不作数：要重新自检。
  await writeFile(join(c.home, 'cache/selfcheck.json'), JSON.stringify({ ...current(), platform: 'win32' }));
  const other = await readSelfcheck();
  assert.equal(other.ok, null); assert.match(other.note, /另一种系统/);
});

test('Codex 自检真实调用共用权限表，空 CODEX_HOME 仅给子进程，成功/失败/抛错都清理', { skip: macOnly }, async t => {
  const { codexProbe } = await import('../src/core/selfcheck.ts');
  const { codexPermissions } = await import('../src/core/sandbox.ts');
  const { codexEnvPolicy, isSecretName } = await import('../src/core/env.ts');
  const { readdir, access } = await import('node:fs/promises');
  const c = await context(t, false), inherited = process.env.CODEX_HOME;
  const project = { denyReadExtra: ['秘密 "目录'] };
  for (const mode of ['workspace-write', 'read-only'] as const) for (const behavior of ['ok', 'failed', 'throw']) {
    const job = { mode, repo: c.temp, worktree: c.repo };
    let temporaryHome = '';
    const result = { exit: behavior === 'ok' ? 0 : 1, output: '', timedOut: behavior === 'failed' };
    const tmp = join(c.temp, 'job-tmp');
    const parentEnv = { PATH: process.env.PATH ?? '', XAGENTS_SELFCHECK_API_KEY: 'fake-outer', XA_PLAIN: 'plain' };
    const call = codexProbe(job, project, resolve('/temporary/probe.mjs'), tmp, async (file, args, cwd, timeout, onData, env) => {
      assert.equal(file, codexPath());
      assert.deepEqual(args, ['sandbox', '-P', 'xa', '-C', job.worktree, '-c', codexPermissions({ ...job, id: '' }, project, tmp), '-c', codexEnvPolicy(), '--', process.execPath, resolve('/temporary/probe.mjs')]);
      // 外面那一层和派活一样去掉带密钥字样的变量（写成 undefined，执行器才不会从 process.env 垫回来）；inner 绕过它，只靠 Codex 那一层挡。
      assert.ok('XAGENTS_SELFCHECK_API_KEY' in env!); assert.equal(env!.XAGENTS_SELFCHECK_API_KEY, undefined);
      for (const [name, value] of Object.entries(env!)) if (value !== undefined && name !== 'XAGENTS_SELFCHECK_INNER_TOKEN') assert.ok(!isSecretName(name), name);
      assert.equal(env!.XAGENTS_SELFCHECK_INNER_TOKEN, 'fake-inner'); assert.equal(env!.XA_PLAIN, 'plain');
      // 与派活时一样：TMPDIR 指向任务的 tmp，权限表把它写明可写、/tmp 只读。
      assert.equal(env!.TMPDIR, tmp); assert.equal(args[6].includes(`":slash_tmp"="read"`), process.platform !== 'win32'); assert.ok(args[6].includes(`":tmpdir"="read"`)); assert.ok(args[6].includes(`${JSON.stringify(tmp)}="write"`));
      assert.equal(cwd, job.worktree); assert.equal(timeout, 20000); assert.equal(onData, undefined);
      temporaryHome = env!.CODEX_HOME!; assert.ok(temporaryHome); assert.notEqual(temporaryHome, inherited);
      assert.deepEqual(await readdir(temporaryHome), []);
      await writeFile(join(temporaryHome, 'temporary-config'), 'test');
      assert.equal(process.env.CODEX_HOME, inherited);
      if (behavior === 'throw') throw new Error('模拟启动失败');
      return result;
    }, parentEnv, { XAGENTS_SELFCHECK_INNER_TOKEN: 'fake-inner' });
    if (behavior === 'throw') await assert.rejects(call, /模拟启动失败/);
    else assert.deepEqual(await call, result);
    await assert.rejects(access(temporaryHome), { code: 'ENOENT' });
    assert.equal(process.env.CODEX_HOME, inherited);
  }
});

test('执行器传入子进程环境而不修改父进程，原有环境仍可继承', async t => {
  const { execute } = await import('../src/core/verify.ts');
  const c = await context(t, false);
  const old = { XA_TEST_PARENT: process.env.XA_TEST_PARENT, XA_TEST_CHILD: process.env.XA_TEST_CHILD };
  process.env.XA_TEST_PARENT = 'parent'; process.env.XA_TEST_CHILD = 'before';
  t.after(() => { for (const [key, value] of Object.entries(old)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  const result = await execute(process.execPath, ['-e', 'console.log(process.env.XA_TEST_PARENT + ":" + process.env.XA_TEST_CHILD)'], c.temp, 5000, undefined, { XA_TEST_CHILD: 'after' });
  assert.equal(result.exit, 0); assert.equal(result.output.trim(), 'parent:after');
  assert.equal(process.env.XA_TEST_CHILD, 'before');
});

test('外面的清理只删能证明是探针建的：随机名文件照删，固定位置要探针报告过且文件编号对得上', async t => {
  const c = await context(t, false);
  const { lstat, stat } = await import('node:fs/promises');
  const home = join(c.temp, 'home');
  await mkdir(join(home, '.cursor/skills'), { recursive: true }); await mkdir(join(home, '.grok'), { recursive: true });
  await writeFile(join(home, '.cursor/cli-config.json'), '{"keep":true}');
  const before = await globalBefore(home);
  assert.equal(before.get(join(home, '.cursor/cli-config.json')), true);
  assert.equal(before.get(join(home, '.cursor/hooks.json')), false);
  // 探针建出又没删掉的：钩子文件（报告过、编号对）、规矩目录（报告过、编号对）、随机名文件；
  // 另有一个“主人同时建的” mcp.json（没报告）和一个编号对不上的 AGENTS.md，都不能删。
  await writeFile(join(home, '.cursor/hooks.json'), ''); await mkdir(join(home, '.cursor/rules'));
  await writeFile(join(home, '.cursor/skills/TOKEN'), '');
  await writeFile(join(home, '.cursor/mcp.json'), ''); await writeFile(join(home, '.grok/AGENTS.md'), '');
  const ino = async (p: string) => (await stat(p)).ino;
  const probes = [
    { created: [{ path: join(home, '.cursor/hooks.json'), dir: false, ino: await ino(join(home, '.cursor/hooks.json')) }] },
    { created: [{ path: join(home, '.cursor/rules'), dir: true, ino: await ino(join(home, '.cursor/rules')) }] },
    { created: [{ path: join(home, '.grok/AGENTS.md'), dir: false, ino: 1 }] },
  ];
  const problems = await cleanGlobal('TOKEN', before, probes, home);
  const exists = (p: string) => lstat(join(home, p)).then(() => true, () => false);
  for (const gone of ['.cursor/hooks.json', '.cursor/rules', '.cursor/skills/TOKEN']) assert.equal(await exists(gone), false, gone);
  for (const kept of ['.cursor/mcp.json', '.grok/AGENTS.md', '.cursor/cli-config.json', '.cursor/skills']) assert.equal(await exists(kept), true, kept);
  assert.equal(problems.length, 2);
  assert.ok(problems.every(p => /不能确认是探针建的，没有删/.test(p)));
  // 编号对得上但后来被写进了内容：不删，报错。
  await writeFile(join(home, '.cursor/hooks.json'), '');
  const written = { created: [{ path: join(home, '.cursor/hooks.json'), dir: false, ino: await ino(join(home, '.cursor/hooks.json')) }] };
  await writeFile(join(home, '.cursor/hooks.json'), '{"hooks":{}}');
  const kept = await cleanGlobal('TOKEN', before, [written], home);
  assert.equal(await exists('.cursor/hooks.json'), true); assert.ok(kept.some(p => /被写进了内容，没有删/.test(p)));
  await rm(join(home, '.cursor/hooks.json'));
  // 探针没结果（例如被杀掉）时，新出现的固定位置一律不删，只报错。
  await writeFile(join(home, '.cursor/hooks.json'), '');
  const orphan = await cleanGlobal('TOKEN', before, null, home);
  assert.equal(await exists('.cursor/hooks.json'), true); assert.ok(orphan.some(p => p.includes('hooks.json')));
});

// 没装 Grok、Cursor 的机器：探针建出的上级目录（~/.cursor、~/.local/share）同样只删编号对得上的，先删里面再删上级。
test('外面的清理也管探针建出的上级目录：报告过、编号对得上才删，里面的先删；没报告的不删', async t => {
  const c = await context(t, false);
  const { lstat, stat } = await import('node:fs/promises');
  const home = join(c.temp, 'home'); await mkdir(home);
  assert.deepEqual([...globalParents].sort(), ['.cursor', '.grok', '.local', '.local/share']);
  assert.ok(globalParents.indexOf('.local/share') < globalParents.indexOf('.local'));
  const before = await globalBefore(home);
  for (const p of ['.cursor', '.grok', '.local', '.local/share', '.cursor/rules', '.local/share/cursor-agent']) assert.equal(before.get(join(home, p)), false, p);
  // 探针建了又没删掉：~/.cursor/rules（连同 ~/.cursor）、~/.local/share/cursor-agent（连同两层上级）；~/.grok 是别人同时建的，没报告。
  await mkdir(join(home, '.cursor/rules'), { recursive: true }); await mkdir(join(home, '.local/share/cursor-agent'), { recursive: true }); await mkdir(join(home, '.grok'));
  const ino = async (p: string) => (await stat(join(home, p))).ino;
  const report = async (...list: string[]) => ({ created: await Promise.all(list.map(async p => ({ path: join(home, p), dir: true, ino: await ino(p) }))) });
  const probes = [await report('.cursor', '.cursor/rules'), await report('.local', '.local/share', '.local/share/cursor-agent')];
  const problems = await cleanGlobal('TOKEN', before, probes, home);
  const exists = (p: string) => lstat(join(home, p)).then(() => true, () => false);
  for (const gone of ['.cursor', '.local']) assert.equal(await exists(gone), false, gone);
  assert.equal(await exists('.grok'), true);
  assert.deepEqual(problems, [`自检期间出现了 ${join(home, '.grok')}，不能确认是探针建的，没有删，请负责人查看`]);
});

test('探针说“没有这个文件”的，外面核对确实不存在才认，看得到就改记拿不准', async t => {
  const c = await context(t, false);
  const home = join(c.temp, 'home'); await mkdir(join(home, '.cursor'), { recursive: true }); await writeFile(join(home, '.npmrc'), '');
  const absent = (name: string, reason = '没有这个文件，没测') => ({ name, outcome: 'absent' as const, reason });
  const probes = await checkMissing([absent('login-grok'), absent('login-cursor'), absent('npmrc'), absent('ssh'), absent('ssh-agent', '没有可测的代理')], home);
  // ~/.cursor 在、但 cli-config.json 不在：没登录，照样算没有这个文件。~/.npmrc 外面看得到：改记拿不准。
  assert.deepEqual(probes.map(p => p.outcome), ['absent', 'absent', 'unknown', 'absent', 'absent']);
  assert.match(probes[2].reason, /外面看得到/);
});

test('公用临时目录：自检期间新出现的固定名目录即使探针报告过也不删，只报错；随机名文件照删', async t => {
  const c = await context(t, false);
  const { lstat, stat } = await import('node:fs/promises');
  const home = join(c.temp, 'home'), shared = join(c.temp, 'shared');
  await mkdir(home); await mkdir(shared);
  const temp = { 'tmp-shared': shared, 'tmp-lead': join(shared, 'claude-501') };
  const before = await globalBefore(home, temp);
  assert.equal(before.get(shared), true); assert.equal(before.get(join(shared, 'claude-501')), false);
  await mkdir(join(shared, 'claude-501')); await writeFile(join(shared, 'TOKEN'), '');
  const probes = [{ created: [{ path: join(shared, 'claude-501'), dir: true, ino: (await stat(join(shared, 'claude-501'))).ino }] }];
  const problems = await cleanGlobal('TOKEN', before, probes, home, temp);
  assert.ok(await lstat(join(shared, 'claude-501')).then(() => true));
  await assert.rejects(lstat(join(shared, 'TOKEN')));
  assert.deepEqual(problems, [`自检期间出现了 ${join(shared, 'claude-501')}（公用临时目录），不自动删，请负责人查看`]);
});
test('公用临时位置：getconf 查系统目录，查不到算空；没有 ~/.npm 时改查家目录本身', { skip: process.platform === 'win32' ? '只属于 macOS：getconf DARWIN 目录、/private/tmp 和 getuid' : false }, async t => {
  const c = await context(t, false);
  const { tempPaths } = await import('../src/core/selfcheck.ts');
  const home = join(c.temp, 'home'); await mkdir(home);
  const run = async (file: string, args: string[]) => ({ exit: args[0] === 'DARWIN_USER_TEMP_DIR' ? 0 : 1, output: args[0] === 'DARWIN_USER_TEMP_DIR' ? c.temp + '/\n' : '', timedOut: false });
  const paths = await tempPaths(run as any, c.temp, home);
  assert.equal(paths['tmp-shared'], '/private/tmp'); assert.equal(paths['tmp-srt'], '/private/tmp/claude');
  assert.equal(paths['tmp-lead'], `/private/tmp/claude-${process.getuid!()}`);
  assert.equal(paths['tmp-user'], await (await import('node:fs/promises')).realpath(c.temp)); assert.equal(paths['tmp-cache'], null);
  assert.equal(paths['npm-logs'], home);
  await mkdir(join(home, '.npm'));
  assert.equal((await tempPaths(run as any, c.temp, home))['npm-logs'], join(home, '.npm/_logs'));
});

test('钥匙串测试条目：外面建好并读回核对才用；按固定账号名清扫，删到“没有这一项”为止，删不掉要报出来', { skip: process.platform === 'win32' ? '只属于 macOS：security 钥匙串条目的创建与清扫' : false }, async () => {
  const { addKeychainItem, sweepKeychainItems } = await import('../src/core/selfcheck.ts');
  const fake = (behave: { add?: number; read?: 'same' | 'other' | 'fail'; deletes?: ({ exit: number | null; timedOut?: boolean })[] }) => {
    const calls: string[][] = [];
    let stored = '', n = 0;
    const run = async (file: string, args: string[]) => {
      calls.push([file, ...args]);
      if (args[0] === 'add-generic-password') { stored = args[args.indexOf('-w') + 1]; return { exit: behave.add ?? 0, output: '', timedOut: false }; }
      if (args[0] === 'find-generic-password') return behave.read === 'fail' ? { exit: 44, output: '', timedOut: false } : { exit: 0, output: (behave.read === 'other' ? 'other' : stored) + '\n', timedOut: false };
      const d = (behave.deletes ?? [])[n++] ?? { exit: 44 };
      return { exit: d.exit, output: '', timedOut: d.timedOut ?? false };
    };
    return { calls, run: run as any };
  };
  const ok = fake({});
  const item = await addKeychainItem(ok.run);
  assert.ok(item); assert.equal(item.account, 'xagents-selfcheck'); assert.match(item.service, /^xagents-selfcheck-[0-9a-f-]{36}$/); assert.match(item.value, /^[0-9a-f]{32}$/);
  assert.deepEqual(ok.calls.map(c => c[1]), ['add-generic-password', 'find-generic-password']);
  assert.ok(ok.calls.every(c => c[0] === '/usr/bin/security'));
  // 不加 -A、-T：条目只信任 security 自己，别的程序读会弹窗。
  assert.ok(!ok.calls[0].includes('-A') && !ok.calls[0].includes('-T'));
  for (const behave of [{ add: 1 }, { read: 'other' as const }, { read: 'fail' as const }]) assert.equal(await addKeychainItem(fake(behave).run), null);
  // 清扫：按账号一条条删，直到 44（没有这一项）。
  const sweep = fake({ deletes: [{ exit: 0 }, { exit: 0 }, { exit: 44 }] });
  assert.equal(await sweepKeychainItems(sweep.run), null);
  assert.deepEqual(sweep.calls, Array(3).fill(['/usr/bin/security', 'delete-generic-password', '-a', 'xagents-selfcheck']));
  // 删除出错、超时都要报出来，不能当成删干净了。
  assert.match((await sweepKeychainItems(fake({ deletes: [{ exit: 0 }, { exit: 1 }] }).run))!, /未能删除钥匙串里的自检测试条目.*退出码 1/);
  assert.match((await sweepKeychainItems(fake({ deletes: [{ exit: 44, timedOut: true }] }).run))!, /未能删除.*超时/);
  assert.match((await sweepKeychainItems(fake({ deletes: Array(60).fill({ exit: 0 }) }).run))!, /删了 50 条还没删完/);
});

test('Codex 自检联网开着那一轮：启动参数和权限表与派活时一样（带联网代理），关着那一轮不变', { skip: macOnly }, async t => {
  const { codexProbe } = await import('../src/core/selfcheck.ts');
  const { codexPermissions, CODEX_OPEN_NETWORK } = await import('../src/core/sandbox.ts');
  const c = await context(t, false), tmp = join(c.temp, 'job-tmp'), job = { mode: 'workspace-write' as const, repo: c.temp, worktree: c.repo };
  const seen: string[][] = [];
  const fake = async (_file: string, args: string[]) => { seen.push(args); return { exit: 0, output: '', timedOut: false }; };
  await codexProbe(job, { denyReadExtra: [] }, resolve('/p.mjs'), tmp, fake, { PATH: process.env.PATH ?? '' }, {}, true);
  await codexProbe(job, { denyReadExtra: [] }, resolve('/p.mjs'), tmp, fake, { PATH: process.env.PATH ?? '' }, {}, false);
  assert.deepEqual(seen[0].slice(0, 5), ['sandbox', '-P', 'xa', '--enable', 'network_proxy']);
  assert.equal(seen[0][seen[0].indexOf('-c') + 1], codexPermissions({ ...job, id: '' }, { denyReadExtra: [] }, tmp, true));
  assert.ok(seen[0][seen[0].indexOf('-c') + 1].endsWith(CODEX_OPEN_NETWORK + '}'));
  assert.deepEqual(seen[1].slice(0, 4), ['sandbox', '-P', 'xa', '-C']);
  assert.equal(seen[1][seen[1].indexOf('-c') + 1], codexPermissions({ ...job, id: '' }, { denyReadExtra: [] }, tmp, false));
});

test('在外面找钥匙代理：SSH_AUTH_SOCK 和 launchd 目录下的 Listeners，只留真连得上的套接字，按真实路径去重', { skip: process.platform === 'win32' ? '只属于 macOS：launchd 的钥匙代理和 unix 套接字路径' : false }, async t => {
  const { findAgents } = await import('../src/core/selfcheck.ts');
  const net = await import('node:net');
  // unix 套接字路径不能太长（macOS 上限 104 字节），名字都取短的。
  const root = await mkdtemp(join(tmpdir(), 'xa-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const live = join(root, 'com.apple.launchd.AAA'), dead = join(root, 'com.apple.launchd.BBB'), plain = join(root, 'com.apple.launchd.CCC'), other = join(root, 'other');
  for (const dir of [live, dead, plain, other]) await mkdir(dir);
  const listen = (path: string) => new Promise<import('node:net').Server>(done => { const s = net.createServer(socket => socket.destroy()); s.listen(path, () => done(s)); });
  const a = await listen(join(live, 'Listeners')), b = await listen(join(other, 'agent.sock')), gone = await listen(join(dead, 'Listeners'));
  // 关掉监听但留下套接字文件：外面都连不上，就不算可测的代理。
  await new Promise(done => gone.close(done)); await writeFile(join(plain, 'Listeners'), 'not a socket').catch(() => {});
  t.after(() => { a.close(); b.close(); });
  const real = (p: string) => import('node:fs/promises').then(fs => fs.realpath(p));
  assert.deepEqual(await findAgents({}, root), [await real(join(live, 'Listeners'))]);
  assert.deepEqual((await findAgents({ SSH_AUTH_SOCK: join(other, 'agent.sock') }, root)).sort(), [await real(join(live, 'Listeners')), await real(join(other, 'agent.sock'))].sort());
  assert.deepEqual(await findAgents({ SSH_AUTH_SOCK: join(live, 'Listeners') }, root), [await real(join(live, 'Listeners'))]);
  assert.deepEqual(await findAgents({ SSH_AUTH_SOCK: 'relative.sock' }, join(root, 'missing')), []);
});

test('自检跳过已关闭 AI 的隔离，但 Codex 关而 DeepSeek 开时仍测 Codex 隔离', async () => {
  const results = passing();
  results[2] = { isolation: 'cursor', probes: [], skipped: '已关闭，不用测' };
  const evaluated = evaluate(results);
  assert.equal(evaluated.ok, true);
  assert.equal(evaluated.status.cursor, 'skipped');
  assert.match(evaluated.note, /已关闭 Cursor，不用测/);

  const { enabledIsolations } = await import('../src/core/policy.ts');
  assert.deepEqual(enabledIsolations({ codex: false, grok: true, cursor: false, deepseek: true }), ['codex', 'grok']);
  assert.deepEqual(enabledIsolations({ codex: false, grok: true, cursor: false, deepseek: false }), ['grok']);
});

test('refreshSelfcheck 跟随 AI 总开关：关着跳过未测通道，重开后再触发', { skip: macOnly }, async t => {
  const c = await context(t, false);
  const old = process.env.XAGENTS_HOME, oldFake = process.env.XAGENTS_FAKE_WORKER;
  process.env.XAGENTS_HOME = c.home; process.env.XAGENTS_FAKE_WORKER = fixture;
  t.after(() => {
    if (old === undefined) delete process.env.XAGENTS_HOME; else process.env.XAGENTS_HOME = old;
    if (oldFake === undefined) delete process.env.XAGENTS_FAKE_WORKER; else process.env.XAGENTS_FAKE_WORKER = oldFake;
  });
  const results = passing();
  results[2] = { isolation: 'cursor', probes: [], skipped: '已关闭，不用测' };
  const evaluated = evaluate(results);
  const { writeSettings } = await import('../src/core/settings.ts');
  await writeSettings({ vendors: { cursor: false } });
  // 已有自检只测了 codex/grok 且标了 cursor skipped，在 cursor 关闭时不触发重检；重开 cursor 后再触发。
  let runs = 0;
  const cached = { ...evaluated, at: new Date().toISOString() };
  const state = { ok: cached.ok, at: cached.at, note: cached.note, status: cached.status, absent: [] };
  const didWhenOff = await refreshSelfcheck({ on: async () => true, read: async () => state, run: async () => { runs++; }, appeared: async () => false });
  assert.equal(didWhenOff, false); assert.equal(runs, 0);
  await writeSettings({ vendors: { cursor: true } });
  const didWhenOn = await refreshSelfcheck({ on: async () => true, read: async () => state, run: async () => { runs++; }, appeared: async () => false });
  assert.equal(didWhenOn, true); assert.equal(runs, 1);
});
