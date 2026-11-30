// 多台电脑测试用的 ssh 替身（test/machines.test.ts 经 XAGENTS_SSH 指过来）：不联网、不碰真实的 sshd。
// 照真 ssh 的样子做三件事：按 known_hosts 认对方身份（只核对，不记新的）；
// 在“对方”家目录的 authorized_keys 里找 -i 那把钥匙对应的行（sshd 认第一条对上的）；
// 照那一行的 command= 运行，动作名放进 SSH_ORIGINAL_COMMAND，标准输入输出直通。
// 主机表：XAGENTS_FAKE_SSH_HOSTS 指向的 JSON，{ "<用户@地址>": { home, hostKey, env } }。
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

const args = process.argv.slice(2);
const options = new Map<string, string>();
let key = '', i = 0;
for (; i < args.length; i++) {
  const a = args[i];
  if (a === '--') { i++; break; }
  if (a === '-F') i++;
  else if (a === '-i') key = args[++i];
  else if (a === '-o') { const [k, ...v] = args[++i].split('='); options.set(k, v.join('=')); }
  else if (a !== '-T') { console.error(`替身 ssh 不认识参数 ${a}`); process.exit(2); }
}
const [target, action, ...extra] = args.slice(i);
if (!target || !action || extra.length) { console.error('替身 ssh：要一个目标和一个动作'); process.exit(2); }
const hosts = JSON.parse(readFileSync(process.env.XAGENTS_FAKE_SSH_HOSTS!, 'utf8')) as Record<string, { home: string; hostKey: string; env?: Record<string, string> }>;
const host = hosts[target];
if (!host) { console.error(`ssh: Could not resolve hostname ${target}`); process.exit(255); }

// 认对方身份。
// 平台从不“先接受再记下”：只要不是 StrictHostKeyChecking=yes 就当成用错了参数。
if (options.get('StrictHostKeyChecking') !== 'yes') { console.error('替身 ssh：只接受 StrictHostKeyChecking=yes'); process.exit(2); }
const alias = options.get('HostKeyAlias') ?? target, known = options.get('UserKnownHostsFile')!;
const lines = existsSync(known) ? readFileSync(known, 'utf8').split('\n').map(l => l.trim().split(/\s+/)) : [];
const recorded = lines.find(p => p[0] === alias);
if (recorded) {
  if (`${recorded[1]} ${recorded[2]}` !== host.hostKey) { console.error('@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\nHost key verification failed.'); process.exit(255); }
} else { console.error('No ED25519 host key is known for this host.\nHost key verification failed.'); process.exit(255); }

// 认钥匙：第一条带这把钥匙的行。
const blob = readFileSync(`${key}.pub`, 'utf8').trim().split(/\s+/)[1];
const authorized = join(host.home, '.ssh', 'authorized_keys');
const line = existsSync(authorized) ? readFileSync(authorized, 'utf8').split('\n').find(l => l.split(/\s+/).includes(blob)) : undefined;
if (!line) { console.error('me@host: Permission denied (publickey).'); process.exit(255); }
const command = /(?:^|,)command="((?:[^"\\]|\\.)*)"/.exec(line)?.[1]?.replace(/\\(.)/g, '$1');
if (!command) { console.error('替身 ssh 只模拟带 command= 的受限行'); process.exit(2); }
const child = spawn('/bin/sh', ['-c', command], { stdio: 'inherit', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...host.env, HOME: host.home, SSH_ORIGINAL_COMMAND: action } });
child.on('close', code => process.exit(code ?? 1));
