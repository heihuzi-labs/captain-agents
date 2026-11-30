// 别的电脑上的活（docs/ui-spec.md 第 14 节“别的电脑上的活”）：混在三列里、带电脑名标签、只读；连不上时写上次看到的时间。
import { afterEach, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { App } from '../../app/renderer/App.tsx';
import type { View, ViewJob } from '../../src/core/view-types.ts';
import { fmtTime } from '../../app/renderer/lib/board.ts';
import { fixtureBridge, fixtureJob, fixtureView } from './fixtures.tsx';
afterEach(() => { cleanup(); localStorage.clear(); vi.restoreAllMocks(); });

const seen = new Date(Date.now() - 5 * 60_000).toISOString();
const remote = (id: string, extra: Partial<ViewJob> = {}, offline: string | null = null) =>
  fixtureJob(`mini:${id}`, { batch: `mini:${id}`, remote: { machine: 'Mac-mini', seen, offline }, ...extra });
function app(jobs: ViewJob[], extra: Partial<View> = {}) {
  const view = fixtureView(); view.jobs = jobs; Object.assign(view, extra);
  window.xa = fixtureBridge({ getView: vi.fn(async () => view), onView: () => () => {} });
  return render(<App />);
}

test('别的电脑上的活和这台的混在同样的三列里，任何时候都带电脑名标签，悬停写在哪台做', async () => {
  const { container } = app([fixtureJob('here', { state: 'running', seconds: null, title: '这台的' }),
    remote('run', { state: 'running', seconds: null, title: '那台在跑' }), remote('q', { state: 'queued', seconds: null, title: '那台排队' }),
    remote('done', { title: '那台做完' }), remote('adopted', { title: '那台用了', decision: { kind: 'adopt', by: 'lead', at: seen } })]);
  await screen.findByText('那台在跑');
  const running = container.querySelector('.c-running')!;
  for (const id of ['mini:run', 'mini:q']) {
    const chip = within(running.querySelector(`[data-job="${id}"]`) as HTMLElement).getByText('Mac-mini');
    expect(chip.className).toBe('chip chip-neutral'); expect(chip.getAttribute('title')).toBe('在 Mac-mini 上做');
  }
  expect(within(running.querySelector('[data-job="here"]') as HTMLElement).queryByText('Mac-mini')).toBeNull();
  expect(within(container.querySelector('.c-attention') as HTMLElement).getByText('Mac-mini')).toBeTruthy();
  // 验收中的卡点开也插不了手，底部只写“负责人会处理”。
  expect(within(container.querySelector('.c-attention') as HTMLElement).getByText('负责人会处理')).toBeTruthy();
  expect(document.body.textContent).not.toContain('你也可以点开插手');
  fireEvent.click(within(container.querySelector('.c-done') as HTMLElement).getAllByRole('button', { expanded: false })[0]);
  expect(within(container.querySelector('.c-done') as HTMLElement).getByText('Mac-mini')).toBeTruthy();
  // 正常的那台照常写“正在 …”。
  expect(within(running.querySelector('[data-job="mini:run"]') as HTMLElement).getByText('正在')).toBeTruthy();
});

test('连不上时：标签换提醒色并写上次看到的时间，在跑、排队的卡把“正在 …”换成“连不上 · 上次看到 …”，悬停写原因', async () => {
  const reason = '连不上 Mac-mini（连接超时）。';
  const { container } = app([remote('run', { state: 'running', seconds: null, title: '那台在跑' }, reason), remote('q', { state: 'queued', seconds: null, title: '那台排队' }, reason)]);
  await screen.findByText('那台在跑');
  for (const id of ['mini:run', 'mini:q']) {
    const card = container.querySelector(`[data-job="${id}"]`) as HTMLElement;
    const chip = within(card).getByText('Mac-mini');
    expect(chip.className).toBe('chip chip-warn');
    expect(chip.getAttribute('title')).toBe(`连不上 Mac-mini，上次看到 ${fmtTime(seen, true)}`);
    const line = within(card).getByText(`连不上 · 上次看到 ${fmtTime(seen, true)}`);
    expect(line.getAttribute('title')).toBe(reason);
    expect(within(card).queryByText('正在')).toBeNull();
  }
});

test('详情只读：写明在哪台做，没有任何按钮和留言框；连不上时写明下面是什么时候看到的', async () => {
  const bridge = fixtureBridge();
  const view = fixtureView(); view.jobs = [remote('done', { title: '那台做完', state: 'done' }), remote('run', { title: '那台在跑', state: 'running', seconds: null }, '连不上 Mac-mini。')];
  window.xa = { ...bridge, getView: vi.fn(async () => view), onView: () => () => {} };
  const { container } = render(<App />);
  await screen.findByText('那台做完');
  await act(async () => { fireEvent.click(within(container.querySelector('.c-attention') as HTMLElement).getByText('那台做完')); });
  const dialog = await screen.findByRole('dialog');
  expect(within(dialog).getByText('在哪台')).toBeTruthy();
  expect(within(dialog).getByText('这件活在 Mac-mini 上做，这里只能看。')).toBeTruthy();
  for (const label of ['用这份', '不要了', '停下', '重做']) expect(within(dialog).queryByRole('button', { name: label })).toBeNull();
  expect(within(dialog).queryByRole('textbox')).toBeNull();
  expect(within(dialog).queryByText(/负责人会处理；你想直接定/)).toBeNull();
  fireEvent.keyDown(document, { key: 'ArrowLeft' });
  await screen.findByText(`这件活在 Mac-mini 上做，这里只能看。现在连不上，下面是 ${fmtTime(seen, true)} 看到的样子。`);
  expect(within(screen.getByRole('dialog')).queryByRole('button', { name: '停下' })).toBeNull();
});

test('别的电脑上同一批的几家照样成组，批的标题旁带电脑名；打开这一批没有“用这份”“都不要”', async () => {
  const two = [remote('a', { batch: 'mini:two', title: '一批' }), remote('b', { batch: 'mini:two', title: '一批', who: 'codex' })];
  const { container } = app(two, { batches: [{ id: 'mini:two', kind: '实现', title: '一批', summary: '一批', started: seen, base: 'b', jobs: ['mini:a', 'mini:b'] }] });
  await screen.findAllByText('一批');
  const card = container.querySelector('.c-attention .card') as HTMLElement;
  expect(within(card).getByText('Mac-mini')).toBeTruthy();
  await act(async () => { fireEvent.click(card); });
  const dialog = await screen.findByRole('dialog');
  expect(within(dialog).getByText('这件活在 Mac-mini 上做，这里只能看。')).toBeTruthy();
  expect(within(dialog).queryByRole('button', { name: '用这份' })).toBeNull();
  expect(within(dialog).queryByRole('button', { name: '都不要' })).toBeNull();
});
