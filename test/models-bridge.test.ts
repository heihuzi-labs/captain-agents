import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { modelsRefresher, modelsRefreshHandler, modelsKeepHandler, modelsAddHandler, modelsScheduler, MODELS_EVERY_MS } from '../app/main/models.ts';
import { channels } from '../app/shared/ipc.ts';
import { root } from './helpers.ts';
import type { ModelsCache } from '../src/core/roster.ts';

const settle = () => new Promise<void>(resolve => setImmediate(resolve));
const good = {} as IpcMainInvokeEvent;
const trusted = (event: IpcMainInvokeEvent) => event === good;

test('模型刷新桥：在异步 readCache 期间占住并发锁，冷却命中不误写冷却时间；调度器按活跃通道独立时间判定', async () => {
  let calls = 0, time = 100_000, releaseCache!: (v: ModelsCache | null) => void;
  const pending = modelsRefresher({
    now: () => time,
    readCache: () => new Promise(resolve => { releaseCache = resolve; }),
    query: async () => { calls++; },
  }, async () => {});
  const first = pending.refresh(['codex']);
  // readCache 尚未返回时，第二次手动点击与 auto 都必须立即被并发锁拦下。
  await assert.rejects(pending.refresh(['grok']), /正在刷新/);
  await pending.auto(() => { throw new Error('不应该报错'); });
  // 命中硬盘 1 分钟内缓存冷却：拒绝本次，但不应写入 finished 造成 60 秒后仍冷却。
  releaseCache({ at: new Date(time - 30_000).toISOString(), channels: { codex: { at: new Date(time - 30_000).toISOString(), models: [] } } });
  await assert.rejects(first, /刚刷新过/);
  assert.equal(calls, 0);
  time += 35_000;
  const second = pending.refresh(['codex']);
  releaseCache({ at: new Date(time - 65_000).toISOString(), channels: { codex: { at: new Date(time - 65_000).toISOString(), models: [] } } });
  await second;
  assert.equal(calls, 1);

  // modelsScheduler 传入 activeChannels 时，哪怕全局 cache.at 很新或某家刚手动刷过，只要另一家活跃通道缺或满 24 小时就触发自动发现。
  let autoRuns = 0;
  const cache: ModelsCache = {
    at: new Date(time).toISOString(),
    channels: { codex: { at: new Date(time).toISOString(), models: [] } },
  };
  const scheduler = modelsScheduler({
    readCache: async () => cache,
    activeChannels: async () => ['codex', 'grok'],
    now: () => time,
  }, { auto: async () => { autoRuns++; } }, () => {});
  scheduler.start();
  await settle();
  scheduler.stop();
  assert.equal(autoRuns, 1);
});

test('模型刷新桥：验证来源与可选单通道参数，正在刷新和一分钟冷却不重复问，失败也冷却', async () => {
  let calls: (string | undefined)[] = [], updates = 0, time = 0, release!: () => void, failure = false;
  const refresh = modelsRefresher({ now: () => time, query: async channel => { calls.push(channel); await new Promise<void>(resolve => { release = resolve; }); if (failure) throw new Error('磁盘不可写'); } }, async () => { updates++; });
  const handler = modelsRefreshHandler(refresh, trusted);
  await assert.rejects(handler({} as IpcMainInvokeEvent), /来源/);
  for (const args of [[1], [undefined], ['deepseek'], ['bad'], ['codex', 'grok'], [[], {}]]) await assert.rejects(handler(good, ...args), /参数|通道/);
  assert.equal(calls.length, 0);
  const first = handler(good); await settle(); assert.deepEqual(calls, [undefined]);
  await assert.rejects(handler(good), /正在刷新/); release(); await first; assert.equal(updates, 1);
  time = 59_999; await assert.rejects(handler(good), /刚刷新/);
  await assert.rejects(handler(good, 'codex'), /刚刷新/);
  time = 60_000; const second = handler(good, 'codex'); await settle(); release(); await second; assert.deepEqual(calls, [undefined, 'codex']);
  // 单通道冷却互不挡住另一个通道，同通道 1 分钟内拒绝，失败也冷却。
  const third = handler(good, 'grok'); await settle(); release(); await third; assert.deepEqual(calls, [undefined, 'codex', 'grok']);
  failure = true; time += 60_000; const fourth = handler(good, 'cursor'); const rejected = assert.rejects(fourth, /磁盘/); await settle(); release(); await rejected;
  await assert.rejects(handler(good, 'cursor'), /刚刷新/); assert.equal(updates, 3);
});

test('模型刷新桥：一分钟内已有 CLI/前次启动写的缓存也不重复问', async () => {
  let calls = 0, time = 59_999;
  const refresh = modelsRefresher({ now: () => time, readCache: async () => ({ at: new Date(0).toISOString(), channels: {} }), query: async () => { calls++; } }, async () => {});
  await assert.rejects(refresh.refresh([]), /刚刷新/); assert.equal(calls, 0);
  time += 60_000; await refresh.refresh([]); assert.equal(calls, 1);
});

test('保留桥：先检查来源、参数个数、通道、列表内容，非法请求不写；并发保存拒绝', async () => {
  const calls: unknown[] = []; let updates = 0, release!: () => void;
  const handler = modelsKeepHandler({ keep: async (channel, models) => { calls.push([channel, models]); await new Promise<void>(resolve => { release = resolve; }); } }, async () => { updates++; }, trusted);
  await assert.rejects(handler({} as IpcMainInvokeEvent, 'codex', []), /来源/);
  for (const args of [[], ['codex'], ['codex', [], true], [null, []], ['constructor', []], ['bad', []], ['codex', null], ['codex', 'gpt-6'],
    ['codex', [3]], ['codex', new Array(1)], ['codex', ['../secret']], ['codex', ['gpt-6', 'gpt-6']], ['codex', Array(501).fill('gpt-6')]]) await assert.rejects(handler(good, ...args));
  assert.deepEqual(calls, []);
  const first = handler(good, 'codex', ['gpt-6.1-sol']); await settle();
  await assert.rejects(handler(good, 'grok', []), /正在保存/); release(); await first;
  assert.deepEqual(calls, [['codex', ['gpt-6.1-sol']]]); assert.equal(updates, 1);
  const second = handler(good, 'grok', []); await settle(); release(); await second; assert.equal(updates, 2);
});

test('后台模型刷新：不阻塞 start，有新缓存跳过，24 小时过期才问，stop 后不再执行', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let now = 100_000, calls = 0;
  let cached: ModelsCache | null = { at: new Date(now).toISOString(), channels: {} };
  const errors: unknown[] = [];
  const scheduler = modelsScheduler({ readCache: async () => cached, now: () => now }, { auto: async () => { calls++; cached = { at: new Date(now).toISOString(), channels: {} }; } }, e => errors.push(e));
  assert.equal(scheduler.start(), undefined); scheduler.start(); await settle(); assert.equal(calls, 0);
  now += MODELS_EVERY_MS; t.mock.timers.tick(MODELS_EVERY_MS); await settle(); assert.equal(calls, 1);
  now += MODELS_EVERY_MS; t.mock.timers.tick(MODELS_EVERY_MS); await settle(); assert.equal(calls, 2);
  scheduler.stop(); now += MODELS_EVERY_MS; t.mock.timers.tick(MODELS_EVERY_MS); await settle(); assert.equal(calls, 2); assert.deepEqual(errors, []);
  cached = null; scheduler.start(); await settle(); assert.equal(calls, 3); scheduler.stop();
});

test('手动添加桥先验证来源、参数和底线，并发拒绝，失败后解除保存状态', async () => {
  const calls: unknown[] = []; let updates = 0, release!: () => void, failure = false;
  const handler = modelsAddHandler({ add: async (channel, model, efforts) => {
    calls.push([channel, model, efforts]); await new Promise<void>(resolve => { release = resolve; });
    if (failure) throw new Error('写入失败');
  } }, async () => { updates++; }, trusted);
  await assert.rejects(handler({} as IpcMainInvokeEvent, 'codex', 'custom-model', ['high']), /来源/);
  for (const args of [[], ['codex', 'custom-model'], ['codex', 'custom-model', ['high'], true], ['grok', 'grok-5', ['high']],
    ['cursor', 'gpt-8', ['high']], ['deepseek', 'deepseek-new', ['high']], ['bad', 'm', ['high']],
    ['codex', '../secret', ['high']], ['codex', null, ['high']], ['codex', 'm', []], ['codex', 'm', ['max']],
    ['codex', 'm', ['high', 'max']], ['codex', 'm', ['high', 'high']], ['codex', 'm', new Array(1)]]) await assert.rejects(handler(good, ...args));
  assert.deepEqual(calls, []);
  const efforts = ['xhigh', 'high'], first = handler(good, 'codex', 'custom-model', efforts); await settle();
  efforts.push('max');
  await assert.rejects(handler(good, 'codex', 'other', ['high']), /正在保存/);
  release(); await first; assert.deepEqual(calls, [['codex', 'custom-model', ['high', 'xhigh']]]); assert.equal(updates, 1);
  failure = true;
  const second = handler(good, 'codex', 'other', ['high']), rejected = assert.rejects(second, /写入失败/);
  await settle(); release(); await rejected; assert.equal(updates, 1);
  failure = false;
  const third = handler(good, 'codex', 'other', ['high']); await settle(); release(); await third;
  assert.equal(calls.length, 3); assert.equal(updates, 2);
});

test('保留桥接受明确取消手动模型，非法和额外参数不进入核心', async () => {
  const calls: unknown[] = [];
  const handler = modelsKeepHandler({ keep: async (...args) => { calls.push(args); } }, async () => {}, trusted);
  for (const args of [['codex', [], ['custom-model'], true], ['codex', [], new Array(1)], ['codex', ['custom-model'], ['custom-model']],
    ['codex', [], ['custom-model', 'custom-model']], ['grok', [], ['custom-model']]]) await assert.rejects(handler(good, ...args));
  assert.deepEqual(calls, []);
  await handler(good, 'codex', [], ['custom-model']); assert.deepEqual(calls, [['codex', [], ['custom-model']]]);
});

test('后台模型刷新：等待磁盘时退出不启动查询，错误只交给日志回调', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let release!: (v: ModelsCache | null) => void, calls = 0;
  const scheduler = modelsScheduler({ readCache: () => new Promise(resolve => { release = resolve; }) }, { auto: async () => { calls++; } }, () => {});
  scheduler.start(); scheduler.stop(); release(null); await settle(); assert.equal(calls, 0);
  const errors: unknown[] = [];
  const broken = modelsScheduler({ readCache: async () => { throw new Error('读取失败'); } }, { auto: async () => { calls++; } }, error => errors.push(error));
  broken.start(); await settle(); broken.stop(); assert.equal(errors.length, 1); assert.equal(calls, 0);
});

test('桥两层白名单与真实窗口冒烟清单一致，主进程关闭时停定时器', async () => {
  const main = await readFile(join(root, 'app/main/index.ts'), 'utf8');
  const preload = await readFile(join(root, 'app/preload/index.ts'), 'utf8');
  const smoke = await readFile(join(root, 'test/e2e/smoke.ts'), 'utf8');
  for (const key of ['modelsKeep', 'modelsRefresh', 'modelsAdd'] as const) {
    assert.ok(channels[key]); assert.ok(main.includes(`ipcMain.handle(channels.${key}`)); assert.ok(preload.includes(`ipcRenderer.invoke(channels.${key}`)); assert.ok(smoke.includes(`'${key}'`));
  }
  assert.match(main, /modelsRefreshHandler\(models, event => trustedSender/);
  assert.match(main, /modelsAddHandler\(\{ add: addModel \}.*event => trustedSender/);
  assert.match(main, /modelSchedule\?\.stop\(\)/); assert.match(main, /if \(!e2eHidden\) \{\s+modelSchedule = modelsScheduler/);
});
