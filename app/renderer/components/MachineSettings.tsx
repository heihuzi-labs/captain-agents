import { useEffect, useRef, useState } from 'react';
import type { MachineCheck, MachinesInfo } from '../../shared/ipc.ts';
import { errorReason } from '../lib/errors.ts';
import { Button, Chip, ConfirmDialog, Modal, SettingGroup, SettingRow, Switch } from '../ui/index.ts';
import type { Tone } from '../ui/index.ts';
import { TRASH } from '../ui/platform.ts';

// 设置 → 多台电脑（docs/ui-spec.md 第 10 节，设计见 docs/design-machines.md）。只在 macOS 上有这一页。
// 打开开关、配对前的系统确认框由主进程弹，这里只调桥；名字、地址、配对文字的格式由核心查，界面照原样显示原因。
export const MACHINES_NOTE = '打开后能把活派到配对过的另一台 Mac，也能让它派活到这台；关掉只拦新派的活';

type Result = { tone: Tone; label: string; note: string };
export function checkResult(check: MachineCheck): Result {
  if (!check.machinesOn) return { tone: 'warn', label: '要看一眼', note: '连上了，但那台没打开多台电脑' };
  if (check.selfcheck.ok !== true) return { tone: 'warn', label: '要看一眼', note: '连上了，但那台的隔离自检没过：' + check.selfcheck.note };
  return { tone: 'ok', label: '连得上', note: `版本 ${check.version}；那台开关开着，隔离自检通过` };
}
// 地址里的电脑名（用户名@电脑名.local …）换成能用的名字：只留字母、数字、连字符，最多 32 个字。主人可以再改短。
export function nameFromAddress(address: string): string {
  const host = address.trim().split(/\s+/)[0]?.split('@')[1] ?? '';
  return host.replace(/\.local\.?$/i, '').split('.')[0].replace(/[^A-Za-z0-9-]+/g, '-').replace(/^-+/, '').slice(0, 32).replace(/-+$/, '');
}
const day = (iso: string) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? '' : `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

export function MachineSettings({ allowed, saving, setAllowed }: { allowed: boolean; saving: boolean; setAllowed(on: boolean): void }) {
  return <>
    <SettingGroup>
      <SettingRow title="多台电脑" note={MACHINES_NOTE}>
        <Switch label="多台电脑" checked={allowed} disabled={saving} onChange={setAllowed} />
      </SettingRow>
    </SettingGroup>
    {allowed && <Paired />}
  </>;
}

type Asking = { side: 'machine' | 'commander'; name: string };
function Paired() {
  const [info, setInfo] = useState<MachinesInfo | null>(null), [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState(''), [error, setError] = useState('');
  const [results, setResults] = useState<Record<string, Result>>({});
  const [modal, setModal] = useState<'add' | 'accept' | null>(null), [asking, setAsking] = useState<Asking | null>(null);
  const [copied, setCopied] = useState(false);
  const live = useRef(true);
  const load = () => window.xa.machinesList().then(v => { if (live.current) { setInfo(v); setLoadError(''); } }).catch(e => { if (live.current) setLoadError(errorReason(e)); });
  useEffect(() => { live.current = true; void load(); return () => { live.current = false; }; }, []);
  useEffect(() => { if (!copied) return; const timer = setTimeout(() => setCopied(false), 2500); return () => clearTimeout(timer); }, [copied]);
  // 同一时间只做一件：做的时候这一页其他按钮都不可点。
  const doing = async (key: string, fn: () => Promise<void>) => {
    setBusy(key); setError('');
    try { await fn(); } finally { if (live.current) setBusy(''); }
  };
  const check = (name: string) => void doing('check:' + name, async () => {
    try { const r = checkResult(await window.xa.machinesCheck(name)); if (live.current) setResults(s => ({ ...s, [name]: r })); }
    catch (e) { if (live.current) setResults(s => ({ ...s, [name]: { tone: 'bad', label: '连不上', note: errorReason(e) } })); }
  });
  const unpair = ({ side, name }: Asking) => { setAsking(null); void doing('unpair:' + name, async () => {
    try {
      await (side === 'machine' ? window.xa.machinesRemove(name) : window.xa.machinesRevoke(name));
      if (side === 'machine' && live.current) setResults(({ [name]: _gone, ...rest }) => rest);
      await load();
    } catch (e) { if (live.current) setError('没能解除配对：' + errorReason(e)); }
  }); };
  const copyAddress = () => void doing('copy', async () => {
    try { await window.xa.machinesCopy('address'); if (live.current) setCopied(true); }
    catch (e) { if (live.current) setError('没能复制：' + errorReason(e)); }
  });
  const added = (name: string, result: MachineCheck) => { setModal(null); setResults(s => ({ ...s, [name]: checkResult(result) })); void load(); };
  const accepted = () => { setModal(null); void load(); };
  const off = busy !== '';

  if (loadError) return <SettingGroup head="多台电脑"><p className="setting-row muted">读不出配对过的电脑：{loadError}</p></SettingGroup>;
  if (!info) return <SettingGroup head="多台电脑"><p className="setting-row faint">正在读取…</p></SettingGroup>;
  return <>
    {error && <p className="notice notice-bad" role="alert">{error}</p>}
    <SettingGroup label="派活到别的电脑" head={<><span>派活到别的电脑</span><Button size="sm" className="machine-head-action" disabled={off} onClick={() => setModal('add')}>添加电脑</Button></>}>
      {info.machines.length ? info.machines.map(m => {
        const result = results[m.name], checking = busy === 'check:' + m.name;
        return <SettingRow key={m.name} group title={m.name} note={result?.note ?? m.address}>
          <span className="connect-end">
            {result && !checking && <Chip tone={result.tone}>{result.label}</Chip>}
            <Button size="sm" disabled={off} onClick={() => check(m.name)}>{checking ? '在连…' : '试连'}</Button>
            <Button size="sm" disabled={off} onClick={() => setAsking({ side: 'machine', name: m.name })}>解除配对</Button>
          </span>
        </SettingRow>;
      }) : <p className="setting-row setting-foot">还没有添加电脑。</p>}
    </SettingGroup>
    <SettingGroup label="让别的电脑派活到这里" head={<><span>让别的电脑派活到这里</span><Button size="sm" className="machine-head-action" disabled={off} onClick={() => setModal('accept')}>粘贴配对文字</Button></>}>
      <SettingRow group title="这台的地址" note={info.address ? '在另一台点“添加电脑”时粘贴，里面带着这台的身份' : '先在系统设置 → 通用 → 共享里打开“远程登录”'}>
        {info.address && <span className="connect-end">
          {copied && <span className="faint">已复制</span>}
          <Button size="sm" disabled={off} onClick={copyAddress}>复制</Button>
        </span>}
      </SettingRow>
      {info.commanders.map(c => <SettingRow key={c.name} group title={c.name} note={day(c.added) ? day(c.added) + ' 配对' : '已配对'}>
        <span className="connect-end"><Button size="sm" disabled={off} onClick={() => setAsking({ side: 'commander', name: c.name })}>解除配对</Button></span>
      </SettingRow>)}
    </SettingGroup>
    {modal === 'add' && <AddMachine onDone={added} onClose={() => setModal(null)} />}
    {modal === 'accept' && <AcceptPairing onDone={accepted} onClose={() => setModal(null)} />}
    {asking && <ConfirmDialog confirmLabel="解除配对" message={`解除和 ${asking.name} 的配对？`}
      detail={<p className="muted">{asking.side === 'machine' ? `之后不能再派活到 ${asking.name}；已经派过去的活还在那台。`
        : `删掉 ${asking.name} 在 ~/.ssh/authorized_keys 里的那一行（原文件先备份到${TRASH}），之后它连不进来。`}</p>}
      onConfirm={() => unpair(asking)} onCancel={() => setAsking(null)} />}
  </>;
}

// 添加电脑：先把这台的配对文字贴到那台，再把那台的地址（带着它的身份）贴回来，试连通过才记下。
function AddMachine({ onDone, onClose }: { onDone(name: string, result: MachineCheck): void; onClose(): void }) {
  const [pairing, setPairing] = useState(''), [pairingError, setPairingError] = useState('');
  const [address, setAddress] = useState(''), [name, setName] = useState(''), [named, setNamed] = useState(false);
  const [copied, setCopied] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    window.xa.machinesPairingText().then(v => { if (live) setPairing(v); }).catch(e => { if (live) setPairingError(errorReason(e)); });
    return () => { live = false; };
  }, []);
  useEffect(() => { if (!copied) return; const timer = setTimeout(() => setCopied(false), 2500); return () => clearTimeout(timer); }, [copied]);
  const copy = () => { window.xa.machinesCopy('pairing').then(() => setCopied(true)).catch(e => setError('没能复制：' + errorReason(e))); };
  const paste = (value: string) => { setAddress(value); if (!named) setName(nameFromAddress(value)); };
  const submit = () => {
    setBusy(true); setError('');
    window.xa.machinesAdd(name.trim(), address.trim()).then(result => onDone(name.trim(), result)).catch(e => { setError(errorReason(e)); setBusy(false); });
  };
  const ready = address.trim() !== '' && name.trim() !== '' && !busy;
  return <Modal size="sm" label="添加电脑" title="添加电脑" onClose={busy ? () => {} : onClose}
    footer={<><span /><span className="step"><Button size="sm" disabled={busy} onClick={onClose}>取消</Button><Button size="sm" variant="primary" disabled={!ready} onClick={submit}>{busy ? '在连…' : '试连并添加'}</Button></span></>}>
    {error && <p className="notice notice-bad" role="alert">{error}</p>}
    <div className="machine-step">
      <div className="machine-step-head"><span className="muted">1. 在那台电脑上点“粘贴配对文字”，贴进这段</span>
        <span className="connect-end">{copied && <span className="faint">已复制</span>}<Button size="sm" disabled={!pairing} onClick={copy}>复制</Button></span></div>
      {pairingError ? <p className="muted">读不出配对文字：{pairingError}</p> : <pre className="connect-rule machine-pairing">{pairing || '正在生成…'}</pre>}
    </div>
    <div className="machine-step">
      <label className="muted" htmlFor="machine-address">2. 把那台显示的地址复制过来</label>
      <textarea id="machine-address" className="field" rows={3} spellCheck={false} placeholder="用户名@电脑名.local ssh-ed25519 …" value={address} onChange={e => paste(e.target.value)} />
      <label className="muted" htmlFor="machine-name">叫它什么</label>
      <input id="machine-name" className="field" spellCheck={false} placeholder="比如 mini" value={name} onChange={e => { setName(e.target.value); setNamed(true); }} />
    </div>
  </Modal>;
}

// 粘贴配对文字：主进程先弹系统确认框；主人取消时什么都不改，留在这个弹窗。
function AcceptPairing({ onDone, onClose }: { onDone(): void; onClose(): void }) {
  const [text, setText] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const submit = () => {
    setBusy(true); setError('');
    window.xa.machinesAccept(text.trim()).then(result => { if (result) onDone(); else setBusy(false); }).catch(e => { setError(errorReason(e)); setBusy(false); });
  };
  return <Modal size="sm" label="让别的电脑派活到这里" title="让别的电脑派活到这里" onClose={busy ? () => {} : onClose}
    footer={<><span /><span className="step"><Button size="sm" disabled={busy} onClick={onClose}>取消</Button><Button size="sm" variant="primary" disabled={!text.trim() || busy} onClick={submit}>配对</Button></span></>}>
    {error && <p className="notice notice-bad" role="alert">{error}</p>}
    <div className="machine-step">
      <p className="muted">配对后，那台电脑能把活派到这里，它送来的准备、验收命令会在这台的隔离外面跑。只和自己的电脑配对。</p>
      <textarea className="field" aria-label="配对文字" rows={3} spellCheck={false} placeholder="xagents-pair …" value={text} onChange={e => setText(e.target.value)} />
    </div>
  </Modal>;
}
