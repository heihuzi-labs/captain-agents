import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Settings } from '../../app/renderer/components/Settings.tsx';
import { MACHINES_NOTE, checkResult, nameFromAddress } from '../../app/renderer/components/MachineSettings.tsx';
import type { MachinesInfo, Settings as Values } from '../../app/shared/ipc.ts';
import { fixtureBridge, fixtureView } from './fixtures.tsx';

afterEach(() => { cleanup(); localStorage.clear(); vi.restoreAllMocks(); });
const hello = { name: 'studio', version: '0.3.2', machinesOn: true, selfcheck: { ok: true, note: '自检通过' } };
function setup(on: boolean, info: MachinesInfo = { address: 'me@mac.local ssh-ed25519 AAAA', machines: [], commanders: [] }, extra: Partial<typeof window.xa> = {}) {
  localStorage.setItem('xa.settings-page', 'machines');
  let current: Values = { keepAwake: true, notifications: true, appearance: 'system', openAtLogin: false, storage: { slim: true, days: 14 }, limits: { maxRunning: 12, quotaStop: 80 }, workers: fixtureView().settings.workers, vendors: fixtureView().settings.vendors, networkAllowed: false, machinesAllowed: on };
  const setMachinesAllowed = vi.fn(async (next: boolean) => { current = { ...current, machinesAllowed: next }; return structuredClone(current); });
  const machinesList = vi.fn(async () => structuredClone(info));
  const bridge = fixtureBridge({ getSettings: vi.fn(async () => structuredClone(current)), setMachinesAllowed, machinesList, ...extra });
  window.xa = bridge;
  const result = render(<Settings close={() => {}} view={fixtureView()} />);
  return { ...result, bridge, setMachinesAllowed, machinesList, info };
}

test('关着时只有一行开关；打开走专用入口；主人在系统确认框里取消，开关退回关、不报错', async () => {
  const { baseElement, setMachinesAllowed, machinesList } = setup(false);
  const control = await screen.findByRole('switch', { name: '多台电脑' });
  expect(screen.getByRole('tab', { name: '多台电脑' })).toBeTruthy();
  expect(control.getAttribute('aria-checked')).toBe('false');
  expect(screen.getByText(MACHINES_NOTE)).toBeTruthy();
  expect(baseElement.querySelectorAll('.setting-group')).toHaveLength(1);
  expect(machinesList).not.toHaveBeenCalled();
  // 主进程弹框后主人点了取消：后台照旧回“关”。
  setMachinesAllowed.mockImplementationOnce(async () => (await window.xa.getSettings()));
  fireEvent.click(control);
  await waitFor(() => expect(setMachinesAllowed).toHaveBeenLastCalledWith(true));
  await waitFor(() => expect(control.getAttribute('aria-checked')).toBe('false'));
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.click(control);
  await waitFor(() => expect(control.getAttribute('aria-checked')).toBe('true'));
  expect(await screen.findByText('还没有添加电脑。')).toBeTruthy();
  expect(baseElement.querySelectorAll('.setting-group')).toHaveLength(3);
});

test('开着时两组：这台的地址能复制；没打开远程登录时提示去哪打开、没有复制按钮', async () => {
  const { bridge } = setup(true);
  const own = await screen.findByRole('group', { name: '这台的地址' });
  fireEvent.click(within(own).getByRole('button', { name: '复制' }));
  await waitFor(() => expect(bridge.machinesCopy).toHaveBeenCalledWith('address'));
  expect(await within(own).findByText('已复制')).toBeTruthy();
  cleanup();
  setup(true, { address: '', machines: [], commanders: [] });
  const none = await screen.findByRole('group', { name: '这台的地址' });
  expect(within(none).getByText('先在系统设置 → 通用 → 共享里打开“远程登录”')).toBeTruthy();
  expect(within(none).queryByRole('button')).toBeNull();
});

test('添加电脑：先复制配对文字，再贴地址（名字自动取电脑名），试连通过才关弹窗并显示结果；失败原因写在弹窗里', async () => {
  const info: MachinesInfo = { address: 'me@mac.local ssh-ed25519 AAAA', machines: [], commanders: [] };
  const machinesAdd = vi.fn().mockRejectedValueOnce(new Error('连上的 me@studio.local 和粘贴的身份对不上，已拒绝连接。'))
    .mockImplementationOnce(async () => { info.machines.push({ name: 'studio', address: 'me@studio.local', fingerprint: 'SHA256:x', added: '2026-10-18T00:00:00Z' }); return hello; });
  const { bridge } = setup(true, info, { machinesAdd });
  fireEvent.click(await screen.findByRole('button', { name: '添加电脑' }));
  const dialog = await screen.findByRole('dialog', { name: '添加电脑' });
  expect(await within(dialog).findByText('xagents-pair 1 mac ssh-ed25519 AAAA')).toBeTruthy();
  fireEvent.click(within(dialog).getByRole('button', { name: '复制' }));
  await waitFor(() => expect(bridge.machinesCopy).toHaveBeenCalledWith('pairing'));
  const submit = within(dialog).getByRole('button', { name: '试连并添加' }) as HTMLButtonElement;
  expect(submit.disabled).toBe(true);
  fireEvent.change(within(dialog).getByLabelText('2. 把那台显示的地址复制过来'), { target: { value: ' me@studio.local ssh-ed25519 BBBB ' } });
  expect((within(dialog).getByLabelText('叫它什么') as HTMLInputElement).value).toBe('studio');
  fireEvent.click(submit);
  expect(await within(dialog).findByRole('alert')).toHaveProperty('textContent', '连上的 me@studio.local 和粘贴的身份对不上，已拒绝连接。');
  expect(machinesAdd).toHaveBeenLastCalledWith('studio', 'me@studio.local ssh-ed25519 BBBB');
  fireEvent.click(within(dialog).getByRole('button', { name: '试连并添加' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '添加电脑' })).toBeNull());
  const row = await screen.findByRole('group', { name: 'studio' });
  expect(within(row).getByText('连得上')).toBeTruthy();
  expect(within(row).getByText('版本 0.3.2；那台开关开着，隔离自检通过')).toBeTruthy();
});

test('试连失败写原因；解除配对先确认，确认后才删', async () => {
  const info: MachinesInfo = { address: 'me@mac.local ssh-ed25519 AAAA', machines: [{ name: 'mini', address: 'me@mini.local', fingerprint: 'SHA256:x', added: '2026-10-18T00:00:00Z' }], commanders: [{ name: 'book', added: '2026-10-18T03:00:00Z' }] };
  const machinesCheck = vi.fn(async () => { throw new Error('连不上 mini。请确认它开着机。'); });
  const machinesRevoke = vi.fn(async () => { info.commanders = []; });
  setup(true, info, { machinesCheck, machinesRevoke });
  const row = await screen.findByRole('group', { name: 'mini' });
  expect(within(row).getByText('me@mini.local')).toBeTruthy();
  fireEvent.click(within(row).getByRole('button', { name: '试连' }));
  expect(await within(row).findByText('连不上')).toBeTruthy();
  expect(within(row).getByText('连不上 mini。请确认它开着机。')).toBeTruthy();
  const commander = screen.getByRole('group', { name: 'book' });
  fireEvent.click(within(commander).getByRole('button', { name: '解除配对' }));
  const confirm = await screen.findByRole('alertdialog');
  expect(within(confirm).getByText('解除和 book 的配对？')).toBeTruthy();
  expect(machinesRevoke).not.toHaveBeenCalled();
  fireEvent.click(within(confirm).getByRole('button', { name: '解除配对' }));
  await waitFor(() => expect(machinesRevoke).toHaveBeenCalledWith('book'));
  await waitFor(() => expect(screen.queryByRole('group', { name: 'book' })).toBeNull());
});

test('粘贴配对文字：系统确认框里取消就留在弹窗、什么都不改；同意后关掉并列出来', async () => {
  const info: MachinesInfo = { address: 'me@mac.local ssh-ed25519 AAAA', machines: [], commanders: [] };
  const machinesAccept = vi.fn().mockResolvedValueOnce(null).mockImplementationOnce(async () => { info.commanders.push({ name: 'book', added: '2026-10-18T03:00:00Z' }); return { name: 'book' }; });
  setup(true, info, { machinesAccept });
  fireEvent.click(await screen.findByRole('button', { name: '粘贴配对文字' }));
  const dialog = await screen.findByRole('dialog', { name: '让别的电脑派活到这里' });
  const submit = within(dialog).getByRole('button', { name: '配对' }) as HTMLButtonElement;
  expect(submit.disabled).toBe(true);
  fireEvent.change(within(dialog).getByLabelText('配对文字'), { target: { value: 'xagents-pair 1 book ssh-ed25519 CCCC\n' } });
  fireEvent.click(submit);
  await waitFor(() => expect(machinesAccept).toHaveBeenCalledWith('xagents-pair 1 book ssh-ed25519 CCCC'));
  await waitFor(() => expect(submit.disabled).toBe(false));
  expect(screen.getByRole('dialog', { name: '让别的电脑派活到这里' })).toBeTruthy();
  expect(within(dialog).queryByRole('alert')).toBeNull();
  fireEvent.click(submit);
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '让别的电脑派活到这里' })).toBeNull());
  expect(await screen.findByRole('group', { name: 'book' })).toBeTruthy();
});

test('试连结果的一句话和地址里取名字', () => {
  expect(checkResult(hello)).toEqual({ tone: 'ok', label: '连得上', note: '版本 0.3.2；那台开关开着，隔离自检通过' });
  expect(checkResult({ ...hello, machinesOn: false }).note).toBe('连上了，但那台没打开多台电脑');
  expect(checkResult({ ...hello, selfcheck: { ok: false, note: '过期了' } })).toEqual({ tone: 'warn', label: '要看一眼', note: '连上了，但那台的隔离自检没过：过期了' });
  expect(nameFromAddress('me@zhang_s Mac-mini.local ssh-ed25519 AAAA')).toBe('zhang-s');
  expect(nameFromAddress('me@Studio-2.local ssh-ed25519 AAAA')).toBe('Studio-2');
  expect(nameFromAddress('没有艾特')).toBe('');
});
