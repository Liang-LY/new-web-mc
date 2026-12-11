import { useEffect, useMemo, useState } from 'react';
import { useStore, useTargets } from '../state/store';
import { ws } from '../state/ws';
import type { StepKind, Task } from '../../shared/task';
import { STEP_LABELS, findStep, flatten, insertStep, moveStep, referencedTargets, removeStep, replaceStep, taskSchema } from '../../shared/task';
import { TASK_LABEL } from './labels';
import { EventsEditor, StepInspector, StepList, defaultStep } from './TaskEditor';
import { TaskFlow } from './TaskFlow';
import { STEP_GROUPS } from './taskMeta';
import { kindLabel } from './pickers';

function blankTask(instanceId: string): Task {
  return {
    id: 't' + Date.now().toString(36),
    instanceId,
    name: '新任务',
    steps: [],
    events: [],
    auth: { areas: [], allowMine: false, allowPlace: false, allowAttack: false, allowAttackPlayers: false },
    layout: {},
    updatedAt: Date.now(),
  };
}

function defaultOnceAt(): string {
  const d = new Date(Date.now() + 3600_000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:00`;
}

export function TaskPanel() {
  const selected = useStore((s) => s.selected);
  const tasks = useStore((s) => s.tasks);
  const rt = useStore((s) => (s.selected ? s.runtime[s.selected] ?? null : null));
  const targets = useTargets();
  const expanded = useStore((s) => s.editorExpanded);
  const worldView = useStore((s) => s.worldView);
  const toast = useStore((s) => s.toast);
  const mine = tasks.filter((t) => t.instanceId === selected);

  const [editId, setEditId] = useState<string | null>(null);
  const [draft, setDraft] = useState<Task | null>(null);
  const [dirty, setDirty] = useState(false);
  const [view, setView] = useState<'graph' | 'list'>('graph');
  const [sub, setSub] = useState<'steps' | 'events' | 'auth'>('steps');
  const [sel, setSel] = useState<string | null>(null);
  const [confirmStart, setConfirmStart] = useState(false);
  const [copyOpen, setCopyOpen] = useState(false);

  const stored = mine.find((t) => t.id === editId) ?? null;
  useEffect(() => {
    if (stored && !dirty) setDraft(structuredClone(stored));
  }, [stored, dirty]);

  // Reset editor on instance switch; auto-select active/first task if none selected yet
  useEffect(() => {
    setEditId(null);
    setDraft(null);
    setDirty(false);
    setSel(null);
  }, [selected]);

  useEffect(() => {
    if (!selected || draft || editId || !mine.length) return;
    const initial = (rt?.taskId ? mine.find((t) => t.id === rt.taskId) : null) ?? mine[0]!;
    setEditId(initial.id);
    setDraft(structuredClone(initial));
  }, [selected, mine, draft, editId, rt?.taskId]);

  // Follow executing step when viewing the running task
  useEffect(() => {
    if (rt?.currentStepId && draft && rt.taskId === draft.id) setSel(rt.currentStepId);
  }, [rt?.currentStepId, rt?.taskId, draft?.id]);

  const targetName = useMemo(() => {
    const m = new Map(targets.map((t) => [t.id, t.name]));
    return (id: string) => (id ? m.get(id) ?? `⚠${id}` : '〈未选目标〉');
  }, [targets]);

  if (!selected) return <div className="task-empty-center"><div className="muted">请先选择或新建实例</div></div>;

  const update = (t: Task) => { setDraft(t); setDirty(true); };
  const save = async (): Promise<boolean> => {
    if (!draft) return false;
    const parsed = taskSchema.safeParse({ ...draft, updatedAt: Date.now() });
    if (!parsed.success) {
      toast('error', '任务不合法：' + parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.')} ${i.message}`).join('；'));
      return false;
    }
    try {
      await ws.req({ type: 'task.save', task: parsed.data });
      setDirty(false);
      toast('info', '任务已保存');
      return true;
    } catch (e) {
      toast('error', (e as Error).message);
      return false;
    }
  };

  const addStep = (kind: StepKind) => {
    if (!draft) return;
    const st = defaultStep(kind);
    const cur = sel ? findStep(draft.steps, sel) : null;
    const into = cur && (cur.kind === 'loop' ? { id: cur.id, branch: 'body' as const } : cur.kind === 'if' ? { id: cur.id, branch: 'then' as const } : undefined);
    update({ ...draft, steps: insertStep(draft.steps, st, into ? { into } : { afterId: sel }) });
    setSel(st.id);
  };

  const running = !!(rt && rt.taskId && ['running', 'waiting', 'event', 'paused', 'failed'].includes(rt.status));
  const live = !!(rt && draft && rt.taskId === draft.id);
  const act = (m: Parameters<typeof ws.req>[0]) => ws.req(m).catch((e) => toast('error', e.message));
  const toggleBp = (id: string) => {
    const cur = rt?.breakpoints ?? [];
    act({ type: 'task.breakpoints', instanceId: selected, stepIds: cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id] });
  };
  const createTask = () => {
    if (dirty && !confirm('放弃未保存的修改并创建新任务？')) return;
    const t = blankTask(selected);
    setDraft(t);
    setEditId(t.id);
    setDirty(true);
    setSel(null);
    setSub('steps');
  };
  const selStep = draft && sel ? findStep(draft.steps, sel) : null;

  return (
    <div className="task-studio">
      {/* Live Runtime Control Banner */}
      {rt?.taskId && (
        <div className="rt-banner" data-testid="runtime-card">
          <div className="rt-banner-top">
            <span className={`dot ${rt.status}`} />
            <b>{rt.taskName}</b>
            <span className={`badge s-${rt.status}`} data-testid="rt-status">{TASK_LABEL[rt.status]}</span>
            {rt.eventActive && <span className="badge s-event">⚡ 事件：{rt.eventActive}</span>}
            <div className="rt-banner-controls">
              {(rt.status === 'running' || rt.status === 'waiting' || rt.status === 'event') && (
                <button className="small" onClick={() => act({ type: 'task.pause', instanceId: selected })} data-testid="rt-pause">暂停</button>
              )}
              {(rt.status === 'paused' || rt.status === 'failed') && !rt.needsUserAck && (
                <button className="small primary" onClick={() => act({ type: 'task.resume', instanceId: selected, ack: 'normal' })} data-testid="rt-resume">核对后继续</button>
              )}
              {rt.needsUserAck && (
                <button className="small warn" onClick={() => act({ type: 'task.resume', instanceId: selected, ack: 'confirm_unknown' })} data-testid="rt-confirm-unknown">我已核对，按实际状态继续</button>
              )}
              {(rt.status === 'paused' || rt.status === 'failed') && (
                <button className="small" onClick={() => act({ type: 'task.step', instanceId: selected })} data-testid="rt-step">单步</button>
              )}
              {running && (
                <button className="small danger" onClick={() => act({ type: 'task.cancel', instanceId: selected })} data-testid="rt-cancel">取消</button>
              )}
            </div>
          </div>
          {(rt.message || rt.itemDelta.length > 0) && (
            <div className="rt-banner-sub">
              {rt.message && <span className={rt.status === 'failed' ? 'errbar' : 'muted'} data-testid="rt-message">{rt.message}</span>}
              {rt.itemDelta.length > 0 && (
                <span className="muted" data-testid="rt-delta">
                  本次物品变化：{rt.itemDelta.map((d) => `${d.label} ${d.delta > 0 ? '+' : ''}${d.delta}`).join('，')}
                </span>
              )}
            </div>
          )}
        </div>
      )}

      {/* Main Studio Body */}
      <div className="task-studio-body">
        {/* Left Sidebar: Task List + Queue/Schedules */}
        <aside className="task-sidebar">
          <div className="task-sidebar-head">
            <h3 style={{ margin: 0 }}>任务列表</h3>
            {(!!mine.length || !!draft) && <button className="small primary" onClick={createTask} data-testid="task-new">＋ 新任务</button>}
          </div>
          <div className="task-sidebar-list" data-testid="task-list">
            {mine.map((t) => {
              const total = flatten(t.steps).length;
              return (
                <div
                  key={t.id}
                  className={`task-list-item ${editId === t.id ? 'sel' : ''}`}
                  onClick={() => {
                    if (dirty && !confirm('放弃未保存的修改？')) return;
                    setDirty(false);
                    setEditId(t.id);
                    setDraft(structuredClone(t));
                    setSel(null);
                  }}
                  data-testid={`task-${t.name}`}
                >
                  <div className="task-list-item-head">
                    <span className="task-list-item-name" title={t.name}>{t.name}</span>
                    {rt?.taskId === t.id && <span className={`badge s-${rt.status}`}>{TASK_LABEL[rt.status]}</span>}
                  </div>
                  <div className="task-list-item-meta">
                    <span>{total} 步</span>
                    {t.events.length > 0 && <span>· ⚡ {t.events.length} 事件</span>}
                    {t.auth.allowMine && <span>· 挖</span>}
                    {t.auth.allowPlace && <span>· 放</span>}
                    {t.auth.allowAttack && <span>· 战</span>}
                  </div>
                </div>
              );
            })}
            {!mine.length && !draft && (
              <div className="card col task-empty">
                <b>从一个新任务开始</b>
                <span className="muted" style={{ fontSize: 12 }}>为这个实例创建任务，编排可视化流程、选择目标并确认授权范围。</span>
                <button className="primary" onClick={createTask} data-testid="task-new">＋ 创建第一个任务</button>
              </div>
            )}
          </div>
          <div className="task-sidebar-foot">
            <QueuePanel instanceId={selected} tasks={mine} />
          </div>
        </aside>

        {/* Main Editor Area */}
        <section className="task-main" data-testid={draft ? 'task-editor' : undefined}>
          {draft ? (
            <>
              <div className="task-editor-bar">
                <input className="task-name-input" value={draft.name} onChange={(e) => update({ ...draft, name: e.target.value })} data-testid="task-name" />
                {dirty && <span className="badge s-waiting">未保存</span>}
                <div className="seg">
                  <button className={sub === 'steps' ? 'active' : ''} onClick={() => setSub('steps')}>流程</button>
                  <button className={sub === 'events' ? 'active' : ''} onClick={() => setSub('events')} data-testid="sub-events">
                    事件{draft.events.length ? ` (${draft.events.length})` : ''}
                  </button>
                  <button className={sub === 'auth' ? 'active' : ''} onClick={() => setSub('auth')} data-testid="sub-auth">授权</button>
                </div>
                {sub === 'steps' && (
                  <div className="seg">
                    <button className={view === 'graph' ? 'active' : ''} onClick={() => { setView('graph'); if (worldView) useStore.setState({ editorExpanded: true }); }} data-testid="view-graph">流程图</button>
                    <button className={view === 'list' ? 'active' : ''} onClick={() => setView('list')} data-testid="view-list">步骤树</button>
                  </div>
                )}
                <div className="grow" />
                {worldView && <button className="small" onClick={() => useStore.setState({ editorExpanded: !expanded })}>{expanded ? '收窄' : '展开编辑器'}</button>}
                <button className="small" onClick={() => setCopyOpen(true)} disabled={dirty}>复制…</button>
                <button className="small danger" onClick={() => { if (confirm(`删除任务“${draft.name}”？`)) { act({ type: 'task.delete', taskId: draft.id }); setDraft(null); setEditId(null); setDirty(false); } }}>删除</button>
                <button onClick={() => void save()} disabled={!dirty} data-testid="task-save">保存</button>
                <button className="primary" disabled={running || dirty} title={dirty ? '先保存' : running ? '已有任务在运行' : ''} onClick={() => setConfirmStart(true)} data-testid="task-start">开始</button>
              </div>

              {sub === 'steps' && (
                <>
                  <div className="task-subbar">
                    <select value="" onChange={(e) => e.target.value && addStep(e.target.value as StepKind)} data-testid="add-step">
                      <option value="">＋ 添加步骤{selStep && (selStep.kind === 'loop' || selStep.kind === 'if') ? (selStep.kind === 'loop' ? '（加入循环体）' : '（加入“是”分支）') : sel ? '（插在所选之后）' : ''}</option>
                      {STEP_GROUPS.map((g) => (
                        <optgroup key={g.id} label={g.label}>
                          {g.kinds.map((k) => <option key={k} value={k}>{STEP_LABELS[k]}</option>)}
                        </optgroup>
                      ))}
                    </select>
                    {selStep && <>
                      <button className="small" title="上移步骤" onClick={() => update({ ...draft, steps: moveStep(draft.steps, selStep.id, -1) })}>↑</button>
                      <button className="small" title="下移步骤" onClick={() => update({ ...draft, steps: moveStep(draft.steps, selStep.id, 1) })}>↓</button>
                      <button className="small" onClick={() => { update({ ...draft, steps: removeStep(draft.steps, selStep.id) }); setSel(null); }} data-testid="step-remove">删除步骤</button>
                      {selStep.kind === 'if' && (
                        <select value="" onChange={(e) => { if (!e.target.value) return; const st = defaultStep(e.target.value as StepKind); update({ ...draft, steps: insertStep(draft.steps, st, { into: { id: selStep.id, branch: 'else' } }) }); setSel(st.id); }}>
                          <option value="">＋ 加入“否”分支</option>
                          {STEP_GROUPS.map((g) => (
                            <optgroup key={g.id} label={g.label}>
                              {g.kinds.map((k) => <option key={k} value={k}>{STEP_LABELS[k]}</option>)}
                            </optgroup>
                          ))}
                        </select>
                      )}
                    </>}
                    <div className="grow" />
                    {live && <span className="muted" style={{ fontSize: 11.5 }}>点击节点圆点切断点；运行中编辑需暂停并保存后生效</span>}
                  </div>

                  <div className={`task-workspace ${selStep ? '' : 'no-inspector'}`}>
                    <div className="task-canvas-pane">
                      {view === 'graph' ? (
                        <TaskFlow
                          task={draft}
                          rt={rt}
                          sel={sel}
                          onSel={setSel}
                          onLayout={(id, x, y) => update({ ...draft, layout: { ...draft.layout, [id]: { x, y } } })}
                          onResetLayout={() => update({ ...draft, layout: {} })}
                          onToggleBp={toggleBp}
                          onAddStep={addStep}
                          onOpenEvents={() => setSub('events')}
                          targetName={targetName}
                        />
                      ) : (
                        <StepList task={draft} rt={rt} sel={sel} onSel={setSel} onToggleBp={toggleBp} targetName={targetName} />
                      )}
                    </div>
                    {selStep && (
                      <div className="task-inspector-pane">
                        <StepInspector step={selStep} onChange={(ns) => update({ ...draft, steps: replaceStep(draft.steps, ns) })} />
                        {rt && (
                          <button className="small" onClick={() => toggleBp(selStep.id)}>
                            {rt.breakpoints.includes(selStep.id) ? '● 移除断点' : '○ 设为断点'}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                </>
              )}

              {sub === 'events' && (
                <div className="task-subpage"><div className="task-subpage-inner"><EventsEditor task={draft} onChange={update} /></div></div>
              )}

              {sub === 'auth' && (
                <div className="task-subpage"><div className="task-subpage-inner"><AuthEditor task={draft} onChange={update} /></div></div>
              )}
            </>
          ) : (
            <div className="task-empty-center">
              <div className="card col task-empty">
                <b>选择或新建一个任务</b>
                <span className="muted" style={{ fontSize: 12.5 }}>在左侧选择已有任务查看可视化流程，或点击新建开始编排。</span>
              </div>
            </div>
          )}
        </section>
      </div>

      {confirmStart && draft && <StartConfirm task={draft} onClose={() => setConfirmStart(false)} targetName={targetName} />}
      {copyOpen && draft && <CopyDialog task={draft} onClose={() => setCopyOpen(false)} />}
    </div>
  );
}

function AuthEditor({ task, onChange }: { task: Task; onChange: (t: Task) => void }) {
  const areas = useTargets().filter((t) => t.kind === 'area');
  const a = task.auth;
  const set = (p: Partial<Task['auth']>) => onChange({ ...task, auth: { ...a, ...p } });
  return (
    <div className="card col">
      <h3>动作授权边界</h3>
      <label><input type="checkbox" checked={a.allowMine} onChange={(e) => set({ allowMine: e.target.checked })} data-testid="auth-mine" /> 允许挖掘（仅限授权区域内、步骤指定的方块）</label>
      <label><input type="checkbox" checked={a.allowPlace} onChange={(e) => set({ allowPlace: e.target.checked })} /> 允许放置方块</label>
      <label><input type="checkbox" checked={a.allowAttack} onChange={(e) => set({ allowAttack: e.target.checked })} /> 允许攻击指定生物（仅授权区域）</label>
      <label className="muted"><input type="checkbox" checked={false} disabled /> 攻击玩家：本版本始终禁止</label>
      <h3 style={{ marginTop: 8 }}>授权区域</h3>
      {areas.map((t) => (
        <label key={t.id}>
          <input type="checkbox" checked={a.areas.includes(t.id)} onChange={(e) => set({ areas: e.target.checked ? [...a.areas, t.id] : a.areas.filter((x) => x !== t.id) })} />
          {t.name}
        </label>
      ))}
      {!areas.length && <div className="muted" style={{ fontSize: 12.5 }}>尚无“区域”目标，可在「作业区」面板中在 3D 里框选。</div>}
    </div>
  );
}

function StartConfirm({ task, onClose, targetName }: { task: Task; onClose: () => void; targetName: (id: string) => string }) {
  const toast = useStore((s) => s.toast);
  const inst = useStore((s) => s.instances[task.instanceId]);
  const refs = referencedTargets(task);
  const a = task.auth;
  return (
    <div className="modal-bg" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()} data-testid="start-confirm">
        <h3>开始任务：{task.name}</h3>
        <div className="kv">
          <span>实例</span><span><b>{inst?.config.name}</b>（{inst?.config.host}:{inst?.config.port}）{inst?.config.simulator && <span className="badge sim-tag" style={{ marginLeft: 6 }}>模拟器</span>}</span>
          <span>动作授权</span><span>挖掘 {a.allowMine ? '允许' : '禁止'} · 放置 {a.allowPlace ? '允许' : '禁止'} · 攻击生物 {a.allowAttack ? '允许' : '禁止'} · 攻击玩家 禁止</span>
          <span>授权区域</span><span>{a.areas.map(targetName).join('，') || '无'}</span>
          <span>使用目标</span><span>{refs.map(targetName).join('，') || '无'}</span>
        </div>
        <p className="muted" style={{ margin: 0, fontSize: 12 }}>开始后后端独立执行（关闭浏览器不会停止）。接管、断线或结果不明时会暂停，恢复需要你手动确认。</p>
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button onClick={onClose}>取消</button>
          <button className="primary" data-testid="start-confirm-ok" onClick={() => ws.req({ type: 'task.start', taskId: task.id, confirmAuth: true }).then(() => { toast('info', '任务已开始'); onClose(); }).catch((e) => toast('error', e.message))}>确认授权并开始</button>
        </div>
      </div>
    </div>
  );
}

function CopyDialog({ task, onClose }: { task: Task; onClose: () => void }) {
  const instances = useStore((s) => s.instances);
  const allTargets = useStore((s) => s.targets);
  const toast = useStore((s) => s.toast);
  const others = Object.values(instances).filter((i) => i.id !== task.instanceId);
  const [to, setTo] = useState(others[0]?.id ?? '');
  const refs = referencedTargets(task);
  const src = allTargets[task.instanceId] ?? [];
  const dst = allTargets[to] ?? [];
  const [map, setMap] = useState<Record<string, string>>({});
  useEffect(() => {
    const m: Record<string, string> = {};
    for (const r of refs) {
      const s = src.find((t) => t.id === r);
      const d = s && dst.find((t) => t.name === s.name && t.kind === s.kind);
      if (d) m[r] = d.id;
    }
    setMap(m);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [to]);
  const missing = refs.filter((r) => !map[r]);
  return (
    <div className="modal-bg" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h3>复制任务到其他实例</h3>
        {!others.length ? <p className="muted">没有其他实例。</p> : <>
          <div className="field"><span>目标实例</span><select value={to} onChange={(e) => setTo(e.target.value)}>{others.map((i) => <option key={i.id} value={i.id}>{i.config.name}</option>)}</select></div>
          <p className="muted" style={{ margin: 0, fontSize: 12 }}>目标（容器、机器、区域）属于具体服务器与坐标，必须逐一重新绑定：</p>
          {refs.map((r) => {
            const s = src.find((t) => t.id === r);
            return (
              <div key={r} className="field">
                <span>{s ? `${s.name}（${kindLabel(s.kind)}）` : r}</span>
                <select value={map[r] ?? ''} onChange={(e) => setMap({ ...map, [r]: e.target.value })}>
                  <option value="">— 未绑定 —</option>
                  {dst.filter((t) => !s || t.kind === s.kind).map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                </select>
              </div>
            );
          })}
          {missing.length > 0 && <div className="warnbar">还有 {missing.length} 个目标未绑定</div>}
        </>}
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button onClick={onClose}>关闭</button>
          <button className="primary" disabled={!to || missing.length > 0} onClick={() => ws.req({ type: 'task.copy', taskId: task.id, toInstance: to, mapping: map }).then(() => { toast('info', '已复制'); onClose(); }).catch((e) => toast('error', e.message))}>复制</button>
        </div>
      </div>
    </div>
  );
}

function QueuePanel({ instanceId, tasks }: { instanceId: string; tasks: Task[] }) {
  const rt = useStore((s) => s.runtime[instanceId]);
  const tz = useStore((s) => s.server?.timezone ?? '?');
  const toast = useStore((s) => s.toast);
  const [open, setOpen] = useState(false);
  const [sch, setSch] = useState({ taskId: '', kind: 'daily' as 'daily' | 'once', at: '08:00' });
  const queue = rt?.queue.taskIds ?? [];
  const name = (id: string) => tasks.find((t) => t.id === id)?.name ?? id;
  const act = (m: Parameters<typeof ws.req>[0]) => ws.req(m).catch((e) => toast('error', e.message));
  return (
    <div>
      <div className="queue-head" onClick={() => setOpen(!open)}>
        <b>队列与定时</b>
        <span className="muted" style={{ fontSize: 11.5 }}>{queue.length} 排队 · {rt?.schedules.length ?? 0} 定时</span>
        <div className="grow" />
        <span className="muted">{open ? '▾' : '▸'}</span>
      </div>
      {open && (
        <div className="queue-body">
          <div className="row" style={{ gap: 4 }}>
            {queue.map((id, i) => <span key={i} className={`badge ${rt && i === rt.queue.position ? 's-running' : ''}`}>{i + 1}. {name(id)}</span>)}
            {!queue.length && <span className="muted" style={{ fontSize: 12 }}>队列为空</span>}
          </div>
          <div className="row">
            <select style={{ flex: 1, minWidth: 0 }} value="" onChange={(e) => e.target.value && act({ type: 'queue.set', instanceId, taskIds: [...queue, e.target.value] })}>
              <option value="">＋ 加入队列</option>
              {tasks.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
            <button className="small" onClick={() => act({ type: 'queue.set', instanceId, taskIds: [] })} disabled={!queue.length}>清空</button>
            <button className="small primary" onClick={() => act({ type: 'queue.start', instanceId })} disabled={!queue.length}>运行</button>
          </div>
          <div className="muted" style={{ fontSize: 11.5 }}>时区 {tz}；错过不补跑，忙时跳过并记录。</div>
          {rt?.schedules.map((s) => (
            <div key={s.id} className="row" style={{ fontSize: 12 }}>
              <span>{name(s.taskId)}</span>
              <span className="badge">{s.kind === 'daily' ? `每天 ${s.at}` : s.at}</span>
              <span className="muted">下次：{s.nextRun ?? '—'}</span>
              {s.lastNote && <span className="muted">（{s.lastNote}）</span>}
              <button className="small" onClick={() => act({ type: 'schedule.upsert', instanceId, schedule: { id: s.id, taskId: s.taskId, kind: s.kind, at: s.at, enabled: !s.enabled } })}>{s.enabled ? '停用' : '启用'}</button>
              <button className="small" onClick={() => act({ type: 'schedule.delete', instanceId, scheduleId: s.id })}>删除</button>
            </div>
          ))}
          <div className="col" style={{ gap: 6 }}>
            <select value={sch.taskId} onChange={(e) => setSch({ ...sch, taskId: e.target.value })}>
              <option value="">选择定时任务…</option>
              {tasks.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
            <div className="row">
              <select value={sch.kind} onChange={(e) => setSch({ ...sch, kind: e.target.value as 'daily' | 'once', at: e.target.value === 'daily' ? '08:00' : defaultOnceAt() })}>
                <option value="daily">每天</option>
                <option value="once">一次</option>
              </select>
              <input value={sch.at} onChange={(e) => setSch({ ...sch, at: e.target.value })} style={{ flex: 1, minWidth: 100 }} />
              <button className="small" disabled={!sch.taskId} onClick={() => act({ type: 'schedule.upsert', instanceId, schedule: { ...sch, enabled: true } })}>添加</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
