import { useState, type ReactNode } from 'react';
import type { Condition, EventHandler, Step, StepKind, Task } from '../../shared/task';
import { STEP_LABELS, flatten, insertStep, moveStep, removeStep, replaceStep, findStep } from '../../shared/task';
import type { TaskRuntimeView } from '../../shared/messages';
import { CondEditor, ItemPicker, SlotsField, TargetSelect } from './pickers';
import { CATEGORY_COLOR, STEP_CATEGORY, condText, stepSummary } from './taskMeta';
import { CategoryIcon } from './TaskFlow';

export const newStepId = () => 's' + Math.random().toString(36).slice(2, 8);
const defCond = (): Condition => ({ kind: 'free_slots', cmp: '<=', value: 0 });

export function defaultStep(kind: StepKind): Step {
  const id = newStepId();
  const item = { id: 1, damage: 0, label: 'Stone' };
  switch (kind) {
    case 'goto': return { id, kind, target: '', range: 2 };
    case 'follow_route': return { id, kind, target: '' };
    case 'open_container': return { id, kind, target: '' };
    case 'close_container': return { id, kind };
    case 'withdraw': return { id, kind, target: '', item, count: 16 };
    case 'deposit': return { id, kind, target: '', slots: [0], item, count: 16 };
    case 'wait_slot': return { id, kind, target: '', slots: [0], item, count: 1, timeoutSec: 120 };
    case 'collect': return { id, kind, target: '', slots: [2], item, count: 16, timeoutSec: 120 };
    case 'produce': return { id, kind, source: '', machine: '', input: { id: 15, damage: 0, label: 'Iron Ore' }, inputPerOutput: 1, inputSlots: [0], product: { id: 265, damage: 0, label: 'Iron Ingot' }, outputSlots: [2], count: 16, batch: 16, timeoutSec: 60, preexistingOutput: 'pause' };
    case 'mine_area': return { id, kind, target: '', blocks: ['stone'], maxBlocks: 16 };
    case 'place_block': return { id, kind, target: '', item: { id: 4, damage: 0, label: 'Cobblestone' } };
    case 'combat_area': return { id, kind, target: '', mobs: ['zombie'], durationSec: 120, maxKills: 10, pickup: true, retreatHealth: 8 };
    case 'wait': return { id, kind, seconds: 5 };
    case 'wait_until': return { id, kind, cond: defCond(), timeoutSec: 120 };
    case 'notify': return { id, kind, message: '通知' };
    case 'pause': return { id, kind, message: '' };
    case 'end': return { id, kind };
    case 'if': return { id, kind, cond: defCond(), then: [], else: [] };
    case 'loop': return { id, kind, mode: 'count', count: 3, maxIterations: 100, body: [] };
  }
}

export { condText, stepSummary };

/** starting points for new event handlers (all fields editable afterwards) */
const EVENT_TEMPLATES: { name: string; trigger: Condition; priority: number; cooldownSec: number }[] = [
  { name: '背包满', trigger: { kind: 'free_slots', cmp: '<=', value: 0 }, priority: 50, cooldownSec: 30 },
  { name: '受到攻击', trigger: { kind: 'damaged', withinSec: 5, cmp: '>', value: 0 }, priority: 90, cooldownSec: 10 },
  { name: '生命值低', trigger: { kind: 'health', cmp: '<=', value: 8 }, priority: 95, cooldownSec: 30 },
  { name: '饥饿', trigger: { kind: 'food', cmp: '<=', value: 6 }, priority: 60, cooldownSec: 60 },
  { name: '附近有敌对生物', trigger: { kind: 'mob_near', radius: 8, mobs: [], cmp: '>=', value: 1 }, priority: 80, cooldownSec: 15 },
  { name: '附近有其他玩家', trigger: { kind: 'player_near', radius: 16, cmp: '>=', value: 1 }, priority: 70, cooldownSec: 60 },
  { name: '收到聊天消息', trigger: { kind: 'chat', text: '关键字', withinSec: 60 }, priority: 40, cooldownSec: 5 },
  { name: '游戏内入夜', trigger: { kind: 'game_time', from: 13000, to: 23000 }, priority: 30, cooldownSec: 600 },
  { name: '现实时间段', trigger: { kind: 'time_between', from: '22:00', to: '06:00' }, priority: 20, cooldownSec: 3600 },
];

// ---------------------------------------------------------------- inspector
/** module-level so field children keep identity across renders (no remount / focus loss) */
function F({ label, children }: { label: string; children: ReactNode }) {
  return <div className="field"><span>{label}</span><div>{children}</div></div>;
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="inspector-section">
      <div className="inspector-section-title">{title}</div>
      {children}
    </div>
  );
}

export function StepInspector({ step, onChange }: { step: Step; onChange: (s: Step) => void }) {
  const cat = STEP_CATEGORY[step.kind];
  const patch = (p: Partial<Step>) => onChange({ ...step, ...p } as Step);
  const num = (key: string, val: number, min = 0) => (
    <input type="number" min={min} value={val} onChange={(e) => patch({ [key]: Number(e.target.value) } as Partial<Step>)} data-testid={`insp-${key}`} />
  );

  return (
    <div className="inspector" data-testid="inspector">
      <div className="inspector-head">
        <span className="gnode-ico" style={{ '--node-cat': CATEGORY_COLOR[cat] } as React.CSSProperties}><CategoryIcon cat={cat} /></span>
        <div className="col" style={{ gap: 1, minWidth: 0, flex: 1 }}>
          <b>{STEP_LABELS[step.kind]}</b>
          <span className="muted mono" style={{ fontSize: 11 }}>#{step.id}</span>
        </div>
      </div>

      <Section title="基础">
        <F label="备注名"><input value={step.label ?? ''} placeholder={STEP_LABELS[step.kind]} onChange={(e) => patch({ label: e.target.value || undefined })} /></F>
      </Section>

      {step.kind === 'goto' && (
        <Section title="移动目标">
          <F label="目标"><TargetSelect value={step.target} kinds={['position', 'container', 'machine', 'area']} onChange={(target) => patch({ target })} testid="insp-target" /></F>
          <F label="到达半径">{num('range', step.range)}</F>
        </Section>
      )}

      {step.kind === 'follow_route' && (
        <Section title="路线">
          <F label="目标"><TargetSelect value={step.target} kinds={['route']} onChange={(target) => patch({ target })} testid="insp-target" /></F>
        </Section>
      )}

      {step.kind === 'open_container' && (
        <Section title="目标容器">
          <F label="目标"><TargetSelect value={step.target} kinds={['container', 'machine']} onChange={(target) => patch({ target })} testid="insp-target" /></F>
        </Section>
      )}

      {step.kind === 'withdraw' && (
        <Section title="取出物品">
          <F label="目标"><TargetSelect value={step.target} kinds={['container', 'machine']} onChange={(target) => patch({ target })} testid="insp-target" /></F>
          <F label="物品"><ItemPicker value={step.item} onChange={(item) => patch({ item })} testid="insp-item" /></F>
          <F label="数量">{num('count', step.count, 1)}</F>
        </Section>
      )}

      {step.kind === 'deposit' && (
        <Section title="放入槽位">
          <F label="目标"><TargetSelect value={step.target} kinds={['container', 'machine']} onChange={(target) => patch({ target })} testid="insp-target" /></F>
          <F label="物品"><ItemPicker value={step.item} onChange={(item) => patch({ item })} testid="insp-item" /></F>
          <F label="槽位"><SlotsField value={step.slots} target={step.target} onChange={(slots) => patch({ slots })} testid="insp-slots" /></F>
          <F label="入库数量">
            <select value={step.count === 'all' ? 'all' : 'fixed'} onChange={(e) => patch({ count: e.target.value === 'all' ? 'all' : 16 })}>
              <option value="fixed">指定数量</option>
              <option value="all">背包中匹配的全部</option>
            </select>
          </F>
          {step.count !== 'all' && <F label="数量">{num('count', step.count, 1)}</F>}
        </Section>
      )}

      {(step.kind === 'wait_slot' || step.kind === 'collect') && (
        <Section title={step.kind === 'collect' ? '收取产物' : '等待槽位物品'}>
          <F label="目标"><TargetSelect value={step.target} kinds={['container', 'machine']} onChange={(target) => patch({ target })} testid="insp-target" /></F>
          <F label="物品"><ItemPicker value={step.item} onChange={(item) => patch({ item })} testid="insp-item" /></F>
          <F label="槽位"><SlotsField value={step.slots} target={step.target} onChange={(slots) => patch({ slots })} testid="insp-slots" /></F>
          <F label={step.kind === 'collect' ? '本次收取数量' : '数量'}>{num('count', step.count, 1)}</F>
          <F label="超时(秒)">{num('timeoutSec', step.timeoutSec, 1)}</F>
        </Section>
      )}

      {step.kind === 'produce' && (
        <>
          <Section title="原料与机器">
            <F label="原料来源"><TargetSelect value={step.source} kinds={['container', 'machine']} onChange={(source) => patch({ source })} testid="insp-source" /></F>
            <F label="机器"><TargetSelect value={step.machine} kinds={['machine', 'container']} onChange={(machine) => patch({ machine })} testid="insp-machine" /></F>
            <F label="原料"><ItemPicker value={step.input} onChange={(input) => patch({ input })} testid="insp-input" /></F>
            <F label="每个产物耗原料">{num('inputPerOutput', step.inputPerOutput, 1)}</F>
            <F label="输入槽"><SlotsField value={step.inputSlots} target={step.machine} onChange={(inputSlots) => patch({ inputSlots })} testid="insp-inslots" /></F>
          </Section>
          <Section title="产物与数量语义">
            <F label="产物"><ItemPicker value={step.product} onChange={(product) => patch({ product })} testid="insp-product" /></F>
            <F label="输出槽"><SlotsField value={step.outputSlots} target={step.machine} onChange={(outputSlots) => patch({ outputSlots })} testid="insp-outslots" /></F>
            <F label="本次目标数量">{num('count', step.count, 1)}</F>
            <F label="每批投入(产物数)">{num('batch', step.batch, 1)}</F>
            <F label="无产出超时(秒)">{num('timeoutSec', step.timeoutSec, 1)}</F>
            <F label="开始前已有物品">
              <select value={step.preexistingOutput} onChange={(e) => patch({ preexistingOutput: e.target.value as 'pause' | 'collect_uncounted' })}>
                <option value="pause">暂停并说明（默认）</option>
                <option value="collect_uncounted">收取但不计入本次完成量</option>
              </select>
            </F>
            <div className="muted" style={{ fontSize: 11.5 }}>完成量只统计本次从输出槽确认取出、且能归因于本次投入原料的产物；暂停后恢复只补齐剩余数量。</div>
          </Section>
        </>
      )}

      {step.kind === 'mine_area' && (
        <Section title="区域采集">
          <F label="目标"><TargetSelect value={step.target} kinds={['area']} onChange={(target) => patch({ target })} testid="insp-target" /></F>
          <F label="允许的方块">
            <input value={step.blocks.join(',')} placeholder="stone,dirt 或 *" title="方块注册名，逗号分隔；* 表示区域内全部可挖方块"
              onChange={(e) => patch({ blocks: e.target.value.split(',').map((x) => x.trim()).filter(Boolean) })} />
          </F>
          {step.blocks.includes('*') && <div className="warnbar" data-testid="mine-all-warning">* 会挖掉区域内所有可挖方块，包括箱子、熔炉等容器（里面的物品会掉落）；空气、液体和基岩等挖不动的方块会跳过。</div>}
          <F label="最多采集">{num('maxBlocks', step.maxBlocks, 1)}</F>
        </Section>
      )}

      {step.kind === 'place_block' && (
        <Section title="放置方块">
          <F label="目标"><TargetSelect value={step.target} kinds={['position', 'container', 'machine', 'area']} onChange={(target) => patch({ target })} testid="insp-target" /></F>
          <F label="物品"><ItemPicker value={step.item} onChange={(item) => patch({ item })} testid="insp-item" /></F>
        </Section>
      )}

      {step.kind === 'combat_area' && (
        <Section title="区域战斗">
          <F label="目标"><TargetSelect value={step.target} kinds={['area']} onChange={(target) => patch({ target })} testid="insp-target" /></F>
          <F label="目标生物"><input value={step.mobs.join(',')} onChange={(e) => patch({ mobs: e.target.value.split(',').map((x) => x.trim()).filter(Boolean) })} /></F>
          <F label="持续(秒)">{num('durationSec', step.durationSec, 1)}</F>
          <F label="最多击杀">{num('maxKills', step.maxKills, 1)}</F>
          <F label="拾取掉落"><input type="checkbox" checked={step.pickup} onChange={(e) => patch({ pickup: e.target.checked })} /></F>
          <F label="低血停止阈值">{num('retreatHealth', step.retreatHealth)}</F>
          <div className="muted" style={{ fontSize: 11.5 }}>只攻击授权区域内的指定生物类型；玩家始终禁止攻击。</div>
        </Section>
      )}

      {step.kind === 'wait' && (
        <Section title="等待">
          <F label="秒">{num('seconds', step.seconds)}</F>
        </Section>
      )}

      {step.kind === 'wait_until' && (
        <Section title="等待条件">
          <F label="条件"><CondEditor value={step.cond} onChange={(cond) => patch({ cond })} /></F>
          <F label="超时(秒)">{num('timeoutSec', step.timeoutSec, 1)}</F>
        </Section>
      )}

      {(step.kind === 'notify' || step.kind === 'pause') && (
        <Section title={step.kind === 'notify' ? '通知内容' : '暂停提示'}>
          <F label="消息"><input value={step.message} onChange={(e) => patch({ message: e.target.value })} /></F>
        </Section>
      )}

      {step.kind === 'if' && (
        <Section title="分支条件">
          <F label="条件"><CondEditor value={step.cond} onChange={(cond) => patch({ cond })} /></F>
        </Section>
      )}

      {step.kind === 'loop' && (
        <Section title="循环配置">
          <F label="方式">
            <select value={step.mode} onChange={(e) => patch({ mode: e.target.value as 'count' | 'while' | 'forever' })}>
              <option value="count">固定次数</option>
              <option value="while">条件成立时循环</option>
              <option value="forever">持续循环</option>
            </select>
          </F>
          {step.mode === 'count' && <F label="次数">{num('count', step.count, 1)}</F>}
          {step.mode === 'while' && <F label="条件"><CondEditor value={step.cond ?? defCond()} onChange={(cond) => patch({ cond })} /></F>}
          {step.mode !== 'forever' && <F label="安全上限">{num('maxIterations', step.maxIterations, 1)}</F>}
          {step.mode === 'forever' && <div className="muted" style={{ fontSize: 11.5 }}>持续循环无固定次数上限，每轮均可暂停或取消；单步超时、同步异常或容器满时会安全停下。</div>}
        </Section>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- structured list view
export function StepList({ task, rt, sel, onSel, onToggleBp, targetName }: { task: Task; rt: TaskRuntimeView | null; sel: string | null; onSel: (id: string) => void; onToggleBp: (id: string) => void; targetName: (id: string) => string }) {
  const rows = flatten(task.steps);
  const live = rt && rt.taskId === task.id;
  return (
    <div className="steplist-wrap">
      <div className="steplist" data-testid="step-list">
        {rows.map((r) => {
          const cat = STEP_CATEGORY[r.step.kind];
          const st = live ? rt!.stepStates[r.step.id] : undefined;
          const cur = !!live && rt!.currentStepId === r.step.id;
          const bp = !!rt?.breakpoints.includes(r.step.id);
          const summary = stepSummary(r.step, targetName);
          const pct = st?.target ? Math.min(100, Math.round(((st.confirmed ?? 0) / st.target) * 100)) : null;
          return (
            <div
              key={r.step.id}
              className={`step step-row ${sel === r.step.id ? 'sel' : ''} ${cur ? 'cur' : ''} ${bp ? 'bp' : ''}`}
              style={{ marginInlineStart: Math.min(r.depth, 5) * 14, '--node-cat': CATEGORY_COLOR[cat] } as React.CSSProperties}
              onClick={() => onSel(r.step.id)}
              data-testid={`step-${r.step.id}`}
              data-current={cur ? '1' : '0'}
            >
              <span className={`bpdot ${bp ? 'on' : ''}`} title="断点" onClick={(e) => { e.stopPropagation(); onToggleBp(r.step.id); }} data-testid={`bp-${r.step.id}`} />
              <div className="step-content">
                <div className="step-copy">
                  <div className="step-heading">
                    <span className="gnode-ico" style={{ width: 18, height: 18 }}><CategoryIcon cat={cat} /></span>
                    {r.branch !== 'root' && (
                      <span className={`step-branch ${r.branch}`}>{{ then: '是', else: '否', body: '↻ 循环体' }[r.branch]}</span>
                    )}
                    <b>{r.step.label ?? STEP_LABELS[r.step.kind]}</b>
                  </div>
                  {summary && <div className="muted step-summary">{summary}</div>}
                  {pct !== null && <div className="step-inline-bar"><span style={{ width: `${pct}%` }} /></div>}
                </div>
                {st && (
                  <span className="prog">
                    {st.status === 'done' ? '✓ ' : st.status === 'running' ? '▶ ' : ''}
                    {st.target !== undefined ? `${st.confirmed ?? 0}/${st.target}` : ''}
                    {st.wait ? ` ⏳${st.wait}` : ''}
                    {st.detail && !st.wait ? ` ${st.detail}` : ''}
                  </span>
                )}
              </div>
            </div>
          );
        })}
        {!rows.length && <div className="muted" style={{ padding: 12 }}>空任务：用上方「添加步骤」开始。</div>}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- events editor
const EVENT_STEP_KINDS: StepKind[] = ['goto', 'follow_route', 'open_container', 'close_container', 'withdraw', 'deposit', 'wait', 'notify', 'pause'];

export function EventsEditor({ task, onChange }: { task: Task; onChange: (t: Task) => void }) {
  const [sel, setSel] = useState<string | null>(task.events[0]?.id ?? null);
  const ev = task.events.find((e) => e.id === sel) ?? null;
  const upEv = (e: EventHandler) => onChange({ ...task, events: task.events.map((x) => (x.id === e.id ? e : x)) });
  const [selStep, setSelStep] = useState<string | null>(null);
  return (
    <div className="col">
      <div className="row">
        <b>事件处理</b>
        <select value="" data-testid="event-add" onChange={(x) => {
          const t = EVENT_TEMPLATES.find((y) => y.name === x.target.value);
          if (!t) return;
          const e: EventHandler = { id: 'e' + Math.random().toString(36).slice(2, 7), name: t.name, enabled: true, trigger: t.trigger, priority: t.priority, cooldownSec: t.cooldownSec, steps: [], maxRunsPerTask: 20 };
          onChange({ ...task, events: [...task.events, e] });
          setSel(e.id);
        }}>
          <option value="">＋ 添加事件模板…</option>
          {EVENT_TEMPLATES.map((t) => <option key={t.name} value={t.name}>{t.name}</option>)}
        </select>
      </div>
      <div className="muted" style={{ fontSize: 12 }}>在步骤之间与等待期间检查；暂停主任务 → 执行事件处理 → 检查解除 → 恢复主任务（不可递归）。</div>
      {task.events.map((e) => (
        <div key={e.id} className={`step ${sel === e.id ? 'sel' : ''}`} onClick={() => setSel(e.id)}>
          <input type="checkbox" checked={e.enabled} onChange={(x) => upEv({ ...e, enabled: x.target.checked })} onClick={(x) => x.stopPropagation()} />
          <b>{e.name}</b>
          <span className="muted" style={{ fontSize: 12 }}>{condText(e.trigger)} · 优先级 {e.priority} · 冷却 {e.cooldownSec}s · {e.steps.length} 步</span>
          <button className="small" style={{ marginLeft: 'auto' }} onClick={(x) => { x.stopPropagation(); onChange({ ...task, events: task.events.filter((y) => y.id !== e.id) }); }}>删除</button>
        </div>
      ))}
      {!task.events.length && <div className="card muted" style={{ fontSize: 12.5 }}>尚未配置事件处理器，可从上方模板快速添加（如受到攻击、背包满、收到聊天消息等）。</div>}
      {ev && (
        <div className="card col">
          <div className="field"><span>名称</span><input value={ev.name} onChange={(e) => upEv({ ...ev, name: e.target.value })} /></div>
          <div className="field"><span>触发条件</span><CondEditor value={ev.trigger} onChange={(c) => upEv({ ...ev, trigger: c })} /></div>
          <div className="field"><span>优先级 / 冷却</span><div className="row"><input type="number" value={ev.priority} onChange={(e) => upEv({ ...ev, priority: Number(e.target.value) })} /><input type="number" value={ev.cooldownSec} onChange={(e) => upEv({ ...ev, cooldownSec: Number(e.target.value) })} /><span className="muted">秒</span></div></div>
          <div className="field"><span>每次任务上限</span><input type="number" value={ev.maxRunsPerTask} onChange={(e) => upEv({ ...ev, maxRunsPerTask: Number(e.target.value) })} /></div>
          <div className="row" style={{ marginTop: 4 }}>
            <b>处理步骤（受限类型）</b>
            <select value="" onChange={(e) => { if (!e.target.value) return; const st = defaultStep(e.target.value as StepKind); upEv({ ...ev, steps: [...ev.steps, st] }); setSelStep(st.id); }}>
              <option value="">＋ 添加处理步骤</option>
              {EVENT_STEP_KINDS.map((k) => <option key={k} value={k}>{STEP_LABELS[k]}</option>)}
            </select>
          </div>
          {ev.steps.map((s) => (
            <div key={s.id} className={`step ${selStep === s.id ? 'sel' : ''}`} onClick={() => setSelStep(s.id)}>
              <b>{s.label ?? STEP_LABELS[s.kind]}</b>
              <button className="small" style={{ marginLeft: 'auto' }} onClick={(x) => { x.stopPropagation(); upEv({ ...ev, steps: ev.steps.filter((y) => y.id !== s.id) }); }}>删除</button>
            </div>
          ))}
          {selStep && ev.steps.find((s) => s.id === selStep) && (
            <StepInspector step={ev.steps.find((s) => s.id === selStep)!} onChange={(ns) => upEv({ ...ev, steps: ev.steps.map((x) => (x.id === ns.id ? ns : x)) })} />
          )}
        </div>
      )}
    </div>
  );
}

export { insertStep, moveStep, removeStep, replaceStep, findStep };
