import { useEffect, useState, type CSSProperties } from 'react';
import { useStore, useTargets } from '../state/store';
import { ws } from '../state/ws';
import type { ItemSearchResult } from '../../shared/messages';
import type { ItemSpec, Target, TargetKind } from '../../shared/types';
import type { Condition } from '../../shared/task';

export function ItemPicker({ value, onChange, testid }: { value: ItemSpec | null; onChange: (v: ItemSpec) => void; testid?: string }) {
  const [q, setQ] = useState('');
  const [res, setRes] = useState<ItemSearchResult[]>([]);
  const [open, setOpen] = useState(false);
  const selected = useStore((s) => s.selected);
  useEffect(() => {
    if (!open) return;
    const t = setTimeout(() => ws.req<ItemSearchResult[]>({ type: 'items.search', instanceId: selected, query: q }).then(setRes).catch(() => setRes([])), 150);
    return () => clearTimeout(t);
  }, [q, open, selected]);
  return (
    <div className="col" style={{ gap: 4 }}>
      <div className="row">
        <span data-testid={testid ? `${testid}-value` : undefined}>{value ? `${value.label ?? '物品'} (${value.id}:${value.damage ?? '*'})` : '未选择'}</span>
        <button className="small" onClick={() => setOpen(!open)} data-testid={testid}>{open ? '收起' : '搜索物品'}</button>
      </div>
      {open && (
        <>
          <input placeholder="名称 / 注册名 / 数字ID" value={q} onChange={(e) => setQ(e.target.value)} autoFocus data-testid={testid ? `${testid}-q` : undefined} />
          <div className="picklist">
            {res.map((r, i) => (
              <div key={i} onClick={() => { if (r.id < 0) return; onChange({ id: r.id, damage: r.damage ?? 0, label: r.name }); setOpen(false); }} style={{ opacity: r.id < 0 ? 0.5 : 1 }}>
                <span>{r.name}</span><span className="muted">{r.registry} {r.id >= 0 ? `#${r.id}:${r.damage ?? '*'}` : ''}</span>
                <span className="badge">{{ vanilla: '原版数据', 'server-seen': '服务器出现过', 'forge-registry': 'Forge注册表', resource: '资源文件(无ID)' }[r.source]}</span>
                {r.availability === 'unknown' && <span className="badge" title="该物品不一定存在于当前服务器">可用性未知</span>}
              </div>
            ))}
            {!res.length && <div className="muted">无结果</div>}
          </div>
          {value && <label><input type="checkbox" checked={value.damage === null} onChange={(e) => onChange({ ...value, damage: e.target.checked ? null : 0 })} />忽略metadata（匹配任意损伤值/子类型）</label>}
        </>
      )}
    </div>
  );
}

export function TargetSelect({ value, kinds, onChange, testid }: { value: string; kinds: TargetKind[]; onChange: (v: string) => void; testid?: string }) {
  const targets = useTargets();
  const list = targets.filter((t) => kinds.includes(t.kind));
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} data-testid={testid}>
      <option value="">— 选择目标 —</option>
      {list.map((t) => <option key={t.id} value={t.id}>{t.group ? `${t.group} / ` : ''}{t.name}（{kindLabel(t.kind)}）</option>)}
      {value && !targets.find((t) => t.id === value) && <option value={value}>⚠ 目标不存在：{value}</option>}
    </select>
  );
}
export const kindLabel = (k: TargetKind) => ({ container: '容器', machine: '机器', position: '位置', route: '路线', area: '区域' })[k];

/** Slots are configured by clicking the real GUI of the target container. */
export function SlotsField({ value, onChange, target, testid }: { value: number[]; onChange: (v: number[]) => void; target: string; testid?: string }) {
  const selected = useStore((s) => s.selected)!;
  const t = useStore((s) => (s.selected ? s.targets[s.selected]?.find((x) => x.id === target) : undefined));
  const toast = useStore((s) => s.toast);
  const startPick = async () => {
    if (!t?.pos) { toast('warn', '请先选择目标容器/机器'); return; }
    try {
      const inst = useStore.getState().instances[selected];
      if (inst?.controlOwner !== ws.clientId) await ws.req({ type: 'control.claim', instanceId: selected });
      await ws.req({ type: 'inv.open', instanceId: selected, block: t.pos });
      const acc: number[] = [];
      useStore.setState({ invOpen: true, pick: { kind: 'slot', purpose: `为“${t.name}”选择槽位`, cb: (slot) => { if (!acc.includes(slot)) acc.push(slot); onChange([...acc]); } } });
    } catch (e) { toast('error', `打开目标失败：${(e as Error).message}（需要站在交互距离内，手动点选不会自动走过去）`); }
  };
  return (
    <div className="row">
      <input value={value.join(',')} onChange={(e) => onChange(e.target.value.split(',').map((s) => parseInt(s.trim(), 10)).filter((n) => Number.isInteger(n) && n >= 0))} style={{ width: 110 }} data-testid={testid} />
      <button className="small" onClick={startPick} data-testid={testid ? `${testid}-pick` : undefined}>在GUI中点选</button>
    </div>
  );
}

const CMPS = ['<', '<=', '==', '>=', '>'] as const;
type Cmp = (typeof CMPS)[number];
/** default of each condition kind (editor "type" switch) */
export function defaultCondition(k: Condition['kind']): Condition {
  switch (k) {
    case 'inv_count': return { kind: k, item: { id: 1, damage: 0, label: 'Stone' }, cmp: '>=', value: 1 };
    case 'item_space': return { kind: k, item: { id: 1, damage: 0, label: 'Stone' }, cmp: '==', value: 0 };
    case 'slot_count': return { kind: k, target: '', slots: [0], item: null, cmp: '>=', value: 1 };
    case 'damaged': return { kind: k, withinSec: 5, cmp: '>', value: 0 };
    case 'chat': return { kind: k, text: '关键字', withinSec: 60 };
    case 'time_between': return { kind: k, from: '22:00', to: '06:00' };
    case 'game_time': return { kind: k, from: 13000, to: 23000 };
    case 'mob_near': return { kind: k, radius: 8, mobs: [], cmp: '>=', value: 1 };
    case 'player_near': return { kind: k, radius: 16, cmp: '>=', value: 1 };
    case 'food': return { kind: k, cmp: '<=', value: 6 };
    case 'dimension': return { kind: k, dim: 0 };
    case 'free_slots': return { kind: k, cmp: '<=', value: 0 };
    case 'health': return { kind: k, cmp: '<=', value: 8 };
    case 'loop_index': return { kind: k, cmp: '>=', value: 1 };
    case 'te_nbt': return { kind: k, path: 'mana', cmp: '>=', value: 1000 };
    case 'ground_item': return { kind: k, radius: 3, item: null, cmp: '==', value: 0 };
  }
}
const NUM_IN: CSSProperties = { width: 70 };
export function CondEditor({ value, onChange }: { value: Condition; onChange: (c: Condition) => void }) {
  const tz = useStore((s) => s.server?.timezone ?? '');
  const c = value as Condition & { cmp?: Cmp; value?: number };
  const up = (patch: Record<string, unknown>) => onChange({ ...value, ...patch } as Condition);
  const cmpValue = (label: string, step = 1) => (
    <span className="row" style={{ gap: 4 }}>
      <span className="muted">{label}</span>
      <select value={c.cmp} onChange={(e) => up({ cmp: e.target.value })} data-testid="cond-cmp">{CMPS.map((x) => <option key={x}>{x}</option>)}</select>
      <input type="number" step={step} value={c.value} onChange={(e) => up({ value: Number(e.target.value) })} style={NUM_IN} data-testid="cond-value" />
    </span>
  );
  return (
    <div className="col" style={{ gap: 4 }}>
      <div className="row">
        <select value={value.kind} onChange={(e) => onChange(defaultCondition(e.target.value as Condition['kind']))} data-testid="cond-kind">
          <optgroup label="物品与容器">
            <option value="inv_count">背包物品数量</option><option value="free_slots">背包空格数</option><option value="item_space">背包还能放多少指定物品</option><option value="slot_count">容器槽位数量</option>
          </optgroup>
          <optgroup label="角色状态">
            <option value="health">生命值</option><option value="food">饥饿值</option><option value="dimension">所在维度</option>
          </optgroup>
          <optgroup label="发生的事（触发一次）">
            <option value="damaged">受到攻击/伤害</option><option value="chat">收到聊天消息</option>
          </optgroup>
          <optgroup label="时间">
            <option value="time_between">现实时间段</option><option value="game_time">游戏内时间段</option>
          </optgroup>
          <optgroup label="周围">
            <option value="mob_near">附近的怪物</option><option value="player_near">附近的其他玩家</option>
          </optgroup>
          <optgroup label="流程">
            <option value="loop_index">循环序号(从0)</option>
          </optgroup>
        </select>
        {(value.kind === 'inv_count' || value.kind === 'free_slots' || value.kind === 'item_space' || value.kind === 'slot_count' || value.kind === 'health' || value.kind === 'food' || value.kind === 'loop_index') && cmpValue('')}
      </div>
      {(value.kind === 'inv_count' || value.kind === 'item_space') && <ItemPicker value={value.item} onChange={(item) => onChange({ ...value, item })} />}
      {value.kind === 'slot_count' && (
        <>
          <TargetSelect value={value.target} kinds={['container', 'machine']} onChange={(target) => onChange({ ...value, target })} />
          <SlotsField value={value.slots} target={value.target} onChange={(slots) => onChange({ ...value, slots })} />
          <ItemPicker value={value.item} onChange={(item) => onChange({ ...value, item })} />
        </>
      )}
      {value.kind === 'damaged' && (
        <>
          <div className="row">
            <span className="muted">最近</span>
            <input type="number" min={1} max={600} value={value.withinSec} onChange={(e) => up({ withinSec: Number(e.target.value) })} style={NUM_IN} data-testid="cond-within" />
            <span className="muted">秒内受到的伤害合计</span>
            {cmpValue('', 0.5)}
          </div>
          <span className="muted">伤害 = 服务器发来的生命值下降（1 = 半颗心）。每次伤害只触发一次（事件处理完不会因为同一次伤害再次触发）。</span>
        </>
      )}
      {value.kind === 'chat' && (
        <>
          <div className="row">
            <span className="muted">包含</span>
            <input value={value.text} maxLength={100} onChange={(e) => up({ text: e.target.value })} data-testid="cond-text" />
            <span className="muted">最近</span>
            <input type="number" min={1} max={3600} value={value.withinSec} onChange={(e) => up({ withinSec: Number(e.target.value) })} style={NUM_IN} />
            <span className="muted">秒内</span>
          </div>
          <span className="muted">不区分大小写，匹配聊天与系统消息的纯文本。每条消息只触发一次。</span>
        </>
      )}
      {value.kind === 'time_between' && (
        <>
          <div className="row">
            <input type="time" value={value.from} onChange={(e) => up({ from: e.target.value.slice(0, 5) })} data-testid="cond-from" />
            <span className="muted">到</span>
            <input type="time" value={value.to} onChange={(e) => up({ to: e.target.value.slice(0, 5) })} data-testid="cond-to" />
          </div>
          <span className="muted">时区 {tz || '（后端设置）'}，与定时计划相同；开始含、结束不含；可跨午夜（如 22:00→06:00）；起止相同 = 全天。</span>
        </>
      )}
      {value.kind === 'game_time' && (
        <>
          <div className="row">
            <input type="number" min={0} max={23999} value={value.from} onChange={(e) => up({ from: Number(e.target.value) })} style={NUM_IN} />
            <span className="muted">到</span>
            <input type="number" min={0} max={23999} value={value.to} onChange={(e) => up({ to: Number(e.target.value) })} style={NUM_IN} />
            <span className="muted">刻</span>
          </div>
          <span className="muted">0 = 早上6点，6000 = 正午，13000 起为夜晚（怪物生成），23000 ≈ 天亮；可跨 0。未收到服务器时间时视为不成立。</span>
        </>
      )}
      {(value.kind === 'mob_near' || value.kind === 'player_near') && (
        <div className="row">
          <span className="muted">半径</span>
          <input type="number" min={1} max={value.kind === 'mob_near' ? 48 : 128} value={value.radius} onChange={(e) => up({ radius: Number(e.target.value) })} style={NUM_IN} />
          <span className="muted">格内数量</span>
          {cmpValue('')}
        </div>
      )}
      {value.kind === 'mob_near' && (
        <div className="row">
          <span className="muted">怪物</span>
          <input placeholder="留空 = 任意原版敌对生物" value={value.mobs.join(',')} onChange={(e) => up({ mobs: e.target.value.split(',').map((x) => x.trim()).filter(Boolean).slice(0, 20) })} />
        </div>
      )}
      {value.kind === 'player_near' && <span className="muted">只统计服务器发给本客户端的其他玩家（视距内）。</span>}
      {value.kind === 'dimension' && (
        <select value={value.dim} onChange={(e) => up({ dim: Number(e.target.value) })}>
          <option value={0}>主世界</option><option value={-1}>下界</option><option value={1}>末地</option>
        </select>
      )}
    </div>
  );
}

export function targetSummary(t: Target) {
  if (t.pos) return `(${t.pos.x},${t.pos.y},${t.pos.z})`;
  if (t.min && t.max) return `(${t.min.x},${t.min.y},${t.min.z})→(${t.max.x},${t.max.y},${t.max.z})`;
  if (t.points) return `${t.points.length} 个路径点`;
  return '';
}
