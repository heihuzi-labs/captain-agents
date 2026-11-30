// 负责人截图检查“设置 → 多台电脑”（docs/ui-spec.md 第 10 节）：启动真实窗口，登记处是临时的，配对过的电脑是假的。
// 用法：npm run build && node test/e2e/machines-shots.ts <输出目录>
// 系统确认框是主进程弹的原生框，页面截图拍不到，这里不拍。
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, copyFile, readdir } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { _electron } from 'playwright-core';
import { writeJson } from '../../src/core/fsx.ts';
import { fingerprint, parsePublicKey } from '../../src/core/machines.ts';

const output = resolve(process.argv[2] ?? 'test/e2e/artifacts');
const temp = await mkdtemp(join(tmpdir(), 'xagents-machines-shots-'));
const home = join(temp, 'registry'), source = join(homedir(), '.xagents');
for (const dir of ['jobs', 'batches', 'cache', 'icons', 'projects']) await mkdir(join(home, dir), { recursive: true });
for (const name of await readdir(join(source, 'icons')).catch(() => [] as string[])) if (name.endsWith('.png')) await copyFile(join(source, 'icons', name), join(home, 'icons', name));
await mkdir(output, { recursive: true });
// 假的两把钥匙：一把当“那台的身份”，一把当“派活来的那台”的钥匙。
const key = async (name: string) => {
  execFileSync('/usr/bin/ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', '', '-f', join(temp, name)]);
  return parsePublicKey(await readFile(join(temp, name + '.pub'), 'utf8'));
};
const host = await key('host'), guest = await key('guest');
await writeJson(join(home, 'config.json'), { machinesAllowed: false });
await writeJson(join(home, 'machines.json'), { version: 1,
  machines: [{ name: 'mini', address: 'me@studio-mini.local', hostKey: `${host.type} ${host.blob}`, fingerprint: fingerprint(host.blob), added: '2026-10-18T02:00:00Z' }],
  commanders: [{ name: 'book', key: `${guest.type} ${guest.blob}`, added: '2026-10-18T03:00:00Z' }] });
const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === 'string'));
delete env.ELECTRON_RUN_AS_NODE; delete env.ELECTRON_RENDERER_URL;
const app = await _electron.launch({ args: [resolve('out/main/index.js')], env: { ...env, XAGENTS_HOME: home, XAGENTS_USER_DATA: join(temp, 'electron'), XAGENTS_E2E: '1' } });
try {
  const page = await app.firstWindow();
  await page.waitForSelector('[data-testid="running"]');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1180, 900));
  const shot = async (name: string) => { await page.waitForTimeout(300); await page.screenshot({ animations: 'disabled', path: join(output, `${name}.png`) }); };
  await page.getByRole('button', { name: '设置' }).click();
  await page.getByRole('tab', { name: '多台电脑' }).click();
  for (const theme of ['light', 'dark'] as const) { await page.emulateMedia({ colorScheme: theme }); await shot(`machines-${theme}-off`); }
  // 打开要过主进程的系统确认框：截图时直接改登记处里的开关，再重开设置读一遍。
  await writeJson(join(home, 'config.json'), { machinesAllowed: true });
  await page.keyboard.press('Escape'); await page.waitForTimeout(200);
  await page.getByRole('button', { name: '设置' }).click();
  await page.getByText('还没有添加电脑。').or(page.getByRole('group', { name: 'mini' })).waitFor();
  // 试连一台假的电脑：连不上，看“连不上”的样子。
  await page.getByRole('group', { name: 'mini' }).getByRole('button', { name: '试连' }).click();
  await page.getByRole('group', { name: 'mini' }).getByText('连不上', { exact: true }).waitFor({ timeout: 20_000 });
  for (const theme of ['light', 'dark'] as const) { await page.emulateMedia({ colorScheme: theme }); await shot(`machines-${theme}-on`); }
  await page.emulateMedia({ colorScheme: 'light' });
  await page.getByRole('button', { name: '添加电脑' }).click();
  const add = page.getByRole('dialog', { name: '添加电脑' });
  await add.getByText(/^xagents-pair /).waitFor();
  await add.getByLabel('2. 把那台显示的地址复制过来').fill(`me@zhangs-Mac-mini.local ${host.type} ${host.blob}`);
  await shot('machines-light-add');
  await page.emulateMedia({ colorScheme: 'dark' }); await shot('machines-dark-add');
  await add.getByRole('button', { name: '取消' }).click();
  await page.getByRole('button', { name: '粘贴配对文字' }).click();
  await shot('machines-dark-accept');
  await page.emulateMedia({ colorScheme: 'light' }); await shot('machines-light-accept');
  await page.getByRole('dialog', { name: '让别的电脑派活到这里' }).getByRole('button', { name: '取消' }).click();
  await page.getByRole('group', { name: 'book' }).getByRole('button', { name: '解除配对' }).click();
  await shot('machines-light-unpair');
  await page.getByRole('alertdialog').getByRole('button', { name: '先不改' }).click();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(760, 720));
  await shot('machines-narrow-on');
  await page.getByRole('button', { name: '添加电脑' }).click(); await shot('machines-narrow-add');
  console.log('截图在', output);
} finally { await app.close(); await rm(temp, { recursive: true, force: true }); }
