import type { View } from '../../../src/core/view-types.ts';
import type { Settings as Values } from '../../shared/ipc.ts';
import { vendors as vendorOrder } from '../../../src/core/roster.ts';
import type { Vendor } from '../../../src/core/roster.ts';
import { effortText } from '../lib/board.ts';
import { useState } from 'react';
import { CheckDot, Chip, SettingGroup, Switch, WorkerIcon } from '../ui/index.ts';
import { ModelPicker } from './ModelPicker.tsx';
import { quotaTip, topBar } from '../lib/quota.ts';
import type { Quota } from '../lib/quota.ts';

type Roster = View['roster'][number];
type Policy = Values['workers'][Roster['who']];
type Effort = Roster['efforts'][number];
type Change = Partial<Policy>;

export const LAST_WORKER = '至少要留一位选手';
export const LAST_EFFORT = '至少要留一种强度';
export const FAST_HINT = '同一个模型，跑在更快的机器上，额度按两倍扣';
const ORDER: Effort[] = ['medium', 'high', 'xhigh'];
const POOL: Record<string, string> = { 周额度: '本周', 本期额度: '本期', '5 小时额度': '近 5 小时', 自家模型池: '自家池', 其他模型池: '其他池' };

// 某位选手现在的设置；核心总会给全，缺了就按“全开”显示（和核心的缺省一致）。
export function policyOf(entry: Roster, stored: Values['workers'] | undefined): Policy {
  const saved = stored?.[entry.who];
  return { enabled: saved?.enabled ?? true, efforts: saved?.efforts ?? entry.efforts, fast: entry.fastSupported && (saved?.fast ?? true) };
}
// 组头里厂家名后面的淡色小字：套餐，加上用得最多的那个池（查不到就不写）。
const quotaLine = (q: Quota | undefined) => {
  if (!q) return '';
  const top = topBar(q);
  const used = top?.used == null ? '' : `${POOL[top.label] ?? top.label}用了${top.approx ? '不到 ' : ' '}${top.used}%`;
  return [q.plan, used].filter(Boolean).join(' · ');
};

// 设置里的“选手与模型”：按厂家分组（Codex、Grok、Cursor、DeepSeek），组头右侧只有与下方“启用”列对齐的 AI 总开关；
// 开着时每组为模型表 + 组底一行可点的“管理模型”入口，关掉后整组折叠只留组头，原各模型配置保留；重开即恢复。
export function WorkerSettings({ view, values, vendors, error, change, changeVendor }: {
  view: Pick<View, 'roster' | 'workers' | 'quota' | 'models' | 'unlisted'>; values: Values['workers'] | undefined; vendors?: Values['vendors']; error: string;
  change: (who: Roster['who'], patch: Change) => void; changeVendor?: (vendor: Vendor, on: boolean) => void;
}) {
  const rows = view.roster.map(entry => ({ entry, policy: policyOf(entry, values) }));
  const vendorOn = (vendor: Vendor) => vendors?.[vendor] !== false;
  const activeCount = rows.filter(r => vendorOn(r.entry.vendor) && r.policy.enabled).length;
  const groups: { vendor: Vendor; icon: string; name: string; rows: typeof rows }[] = [];
  for (const row of rows) {
    const shown = view.workers[row.entry.who];
    const vendor = row.entry.vendor;
    let group = groups.find(g => g.vendor === vendor);
    if (!group) groups.push(group = { vendor, icon: shown.icon, name: shown.name.split('·')[0].trim(), rows: [] });
    group.rows.push(row);
  }
  const channels = view.models?.channels ?? [], channelOf = (vendor: Vendor) => channels.find(c => c.channel === vendor);
  for (const c of channels) {
    if (c.listed !== true || groups.some(g => g.vendor === c.channel)) continue;
    groups.push({ vendor: c.channel, icon: c.icon, name: c.name, rows: [] });
  }
  groups.sort((a, b) => vendorOrder.indexOf(a.vendor) - vendorOrder.indexOf(b.vendor));
  // 管理模型：每个开着且有通道的厂家卡片底部整行入口；有新发现的模型时带“新 N”。已下线的模型在表里那一行标出来。
  const [picking, setPicking] = useState<string | null>(null);
  const gone = new Set(channels.flatMap(c => c.models.filter(m => m.gone && m.kept).map(m => m.who)));
  const fresh = channels.filter(c => (c.listed ?? groups.some(g => g.vendor === c.channel)) && vendorOn(c.channel)).reduce((n, c) => n + c.models.filter(m => m.fresh).length, 0);
  const picked = channels.find(c => c.channel === picking);
  const showCols = groups.some(g => vendorOn(g.vendor) && g.rows.length > 0);
  return <div className="wk">
    {error && <p role="alert" className="notice notice-bad">{error}</p>}
    {groups.length > 0 && <p className="wk-hint">关掉的不会被派活；派活时只在勾选的强度里选。最高档不开放。{fresh > 0 && `发现了 ${fresh} 个新模型，在“管理模型”里选要不要保留。`}</p>}
    {showCols && <div className="wk-cols"><span>模型</span><span>中档</span><span>高档</span><span>超高档</span><span title={FAST_HINT}>快速版</span><span>启用</span></div>}
    {groups.map(group => {
      const on = vendorOn(group.vendor), off = !on;
      const quota = view.quota.find(q => q.icon === group.icon);
      const channel = channelOf(group.vendor), news = channel?.models.filter(m => m.fresh).length ?? 0;
      const groupActive = group.rows.filter(r => r.policy.enabled).length;
      const lastVendor = on && groupActive > 0 && groupActive === activeCount;
      return <SettingGroup key={group.vendor} label={group.name} className={off ? 'wk-group-off' : undefined} head={<>
        <WorkerIcon name={group.icon} size="sm" /><span>{group.name}</span>
        <span className="wk-quota ellip" title={!off && quota ? quotaTip(quota) : undefined}>{off ? '已关闭' : quotaLine(quota)}</span>
        <span className="wk-head-switch"><Switch label={`启用 ${group.name}`} checked={on} locked={lastVendor ? LAST_WORKER : undefined} onChange={next => changeVendor?.(group.vendor, next)} /></span>
      </>}>{off ? null : <>
        {group.rows.map(({ entry, policy }) => {
          const { who } = entry, shown = view.workers[who], rowOff = !policy.enabled, last = policy.enabled && activeCount === 1, chosen = policy.efforts.length;
          return <div className="wk-row" role="group" aria-label={`${shown.name} · ${shown.model}`} data-who={who} data-off={rowOff || undefined} key={who}>
            <span className="wk-model" title={shown.model}>{shown.badge && <WorkerIcon name={shown.badge} size="sm" />}<span className="ellip">{shown.model}</span>{gone.has(who) && <Chip tone="warn" title="最近一次检查，这一家的名单里已经没有它；派活会被拦下">已下线</Chip>}</span>
            {ORDER.map(effort => {
              if (!entry.efforts.includes(effort)) return <span key={effort} />;
              const checked = policy.efforts.includes(effort);
              return <CheckDot key={effort} label={effortText(effort)} checked={checked} disabled={rowOff} locked={checked && chosen === 1 ? LAST_EFFORT : undefined}
                onChange={() => change(who, { efforts: ORDER.filter(e => e === effort ? !checked : policy.efforts.includes(e)) })} />;
            })}
            {entry.fastSupported ? <CheckDot label="快速版" checked={policy.fast} disabled={rowOff} onChange={next => change(who, { fast: next })} /> : <span />}
            <Switch label="启用" checked={policy.enabled} locked={last ? LAST_WORKER : undefined} onChange={next => change(who, { enabled: next })} />
          </div>;
        })}
        {channel && <button type="button" className="wk-manage-row" onClick={() => setPicking(channel.channel)}>
          <span className="wk-manage-info">
            <span>{group.rows.length ? `已保留 ${group.rows.length} 个模型` : '没有保留的模型，点“管理模型”选择。'}</span>
            {news > 0 && <span className="wk-new">新 {news}</span>}
          </span>
          <span className="wk-manage-go">管理模型<span aria-hidden="true">›</span></span>
        </button>}
      </>}</SettingGroup>;
    })}
    {/* 没列出来的厂家（这台电脑上没找到程序，或这种系统上平台还关不住它）：一行淡色小字写原因（docs/ui-spec.md 第 10 节）。 */}
    {view.unlisted.length > 0 && <p className="wk-unlisted">{view.unlisted.map(u => u.reason).join('；')}。</p>}
    {picked && <ModelPicker key={picked.channel} channel={picked} close={() => setPicking(null)} />}
  </div>;
}
