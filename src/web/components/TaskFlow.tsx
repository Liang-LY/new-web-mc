// Interactive visual flowchart canvas for tasks (same underlying step tree model as StepList).
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode, type WheelEvent as ReactWheelEvent } from 'react';
import { STEP_LABELS, type StepKind, type Task } from '../../shared/task';
import type { TaskRuntimeView } from '../../shared/messages';
import { CATEGORY_COLOR, STEP_CATEGORY, layoutTaskFlow, stepSummary, type FlowEdge, type FlowNode, type StepCategory } from './taskMeta';

export function CategoryIcon({ cat }: { cat: StepCategory }): ReactNode {
  switch (cat) {
    case 'move':
      return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polygon points="3 11 22 2 13 21 11 13 3 11" /></svg>;
    case 'item':
      return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z" /><path d="m3.3 7 8.7 5 8.7-5M12 22V12" /></svg>;
    case 'world':
      return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M14 4 20 10M4 20l9-9M10 6l4-2 6 6-2 4" /></svg>;
    case 'action':
      return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" /></svg>;
    case 'flow':
      return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="17 1 21 5 17 9" /><path d="M3 11V9a4 4 0 0 1 4-4h14" /><polyline points="7 23 3 19 7 15" /><path d="M21 13v2a4 4 0 0 1-4 4H3" /></svg>;
  }
}

const EDGE_COLOR: Record<NonNullable<FlowEdge['label']>, string> = {
  next: 'var(--muted)',
  then: 'var(--ok)',
  else: 'var(--err)',
  body: 'var(--cat-flow)',
  loop: 'var(--cat-flow)',
  exit: 'var(--muted)',
};

const EDGE_TEXT: Partial<Record<NonNullable<FlowEdge['label']>, string>> = {
  then: '是 ✓',
  else: '否 ✕',
  body: '循环体',
  loop: '下一轮',
  exit: '结束后',
};

const STEP_STATE_LABEL: Record<string, string> = {
  done: '完成',
  running: '执行中',
  waiting: '等待',
  failed: '失败',
  skipped: '跳过',
};

function edgePath(e: FlowEdge, a: FlowNode, b: FlowNode): { d: string; lx: number; ly: number } {
  const ax = a.x + a.w / 2;
  const ayBot = a.y + a.h;
  const bx = b.x + b.w / 2;
  const byTop = b.y;

  if (e.label === 'loop') {
    const x1 = a.x + a.w;
    const y1 = a.y + a.h / 2;
    const x2 = b.x + b.w;
    const y2 = b.y + b.h / 2;
    const rx = Math.max(e.railX ?? Math.max(x1, x2) + 46, Math.max(x1, x2) + 26);
    const r = 12;
    const d = `M ${x1} ${y1} L ${rx - r} ${y1} Q ${rx} ${y1} ${rx} ${y1 - r} L ${rx} ${y2 + r} Q ${rx} ${y2} ${rx - r} ${y2} L ${x2} ${y2}`;
    return { d, lx: rx, ly: (y1 + y2) / 2 };
  }

  if (e.label === 'else' && e.railX !== undefined && byTop > ayBot + 80) {
    const x1 = a.x + a.w;
    const y1 = a.y + a.h / 2;
    const rx = Math.max(e.railX, x1 + 26);
    const midY = byTop - 16;
    const r = 10;
    const d = `M ${x1} ${y1} L ${rx - r} ${y1} Q ${rx} ${y1} ${rx} ${y1 + r} L ${rx} ${midY - r} Q ${rx} ${midY} ${rx - r} ${midY} L ${bx + r} ${midY} Q ${bx} ${midY} ${bx} ${midY + r} L ${bx} ${byTop}`;
    return { d, lx: rx, ly: y1 + 28 };
  }

  // Standard smooth vertical cubic Bezier (place body label slightly higher so it clears nested group frames)
  const dy = Math.max(24, Math.abs(byTop - ayBot) * 0.48);
  const d = `M ${ax} ${ayBot} C ${ax} ${ayBot + dy}, ${bx} ${byTop - dy}, ${bx} ${byTop}`;
  const ly = e.label === 'body' ? ayBot + Math.min(18, (byTop - ayBot) * 0.36) : (ayBot + byTop) / 2;
  return { d, lx: (ax + bx) / 2, ly };
}

const QUICK_STARTERS: { kind: StepKind; label: string }[] = [
  { kind: 'produce', label: '＋ 机器生产' },
  { kind: 'mine_area', label: '＋ 区域采集' },
  { kind: 'loop', label: '＋ 循环' },
  { kind: 'if', label: '＋ 条件判断' },
  { kind: 'goto', label: '＋ 前往目标' },
];

export function TaskFlow({
  task,
  rt,
  sel,
  onSel,
  onLayout,
  onResetLayout,
  onToggleBp,
  onAddStep,
  onOpenEvents,
  targetName,
}: {
  task: Task;
  rt: TaskRuntimeView | null;
  sel: string | null;
  onSel: (id: string) => void;
  onLayout: (id: string, x: number, y: number) => void;
  onResetLayout: () => void;
  onToggleBp: (id: string) => void;
  onAddStep: (kind: StepKind) => void;
  onOpenEvents: () => void;
  targetName: (id: string) => string;
}) {
  const shellRef = useRef<HTMLDivElement>(null);
  const flow = useMemo(() => layoutTaskFlow(task), [task]);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 24, y: 12 });
  const [panning, setPanning] = useState(false);
  const [tmp, setTmp] = useState<Record<string, { x: number; y: number }>>({});

  const dragNode = useRef<{ id: string; startX: number; startY: number; origX: number; origY: number; moved: boolean } | null>(null);
  const dragPan = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);

  const fitView = useCallback(() => {
    const el = shellRef.current;
    if (!el) return;
    const cw = el.clientWidth;
    const ch = el.clientHeight;
    if (!cw || !ch) return;
    const pad = 44;
    const bw = Math.max(flow.bounds.width, 260);
    const bh = Math.max(flow.bounds.height, 180);
    const nextZoom = Math.max(0.45, Math.min(1, Math.min((cw - pad * 2) / bw, (ch - pad * 2) / bh)));
    const nextX = Math.round((cw - bw * nextZoom) / 2 - flow.bounds.minX * nextZoom);
    const nextY = Math.round(Math.max(24, (ch - bh * nextZoom) / 2) - flow.bounds.minY * nextZoom);
    setZoom(Number(nextZoom.toFixed(2)));
    setPan({ x: nextX, y: nextY });
  }, [flow.bounds.height, flow.bounds.minX, flow.bounds.minY, flow.bounds.width]);

  // Auto-fit nicely whenever switching to another task
  useEffect(() => {
    const raf = requestAnimationFrame(fitView);
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [task.id]);

  const nodeOf = (id: string): FlowNode | undefined => {
    const base = flow.nodes.find((n) => n.id === id);
    if (!base) return undefined;
    const t = tmp[id];
    return t ? { ...base, x: t.x, y: t.y } : base;
  };

  const live = rt && rt.taskId === task.id;
  const hasCustomLayout = Object.keys(task.layout ?? {}).length > 0;

  const onShellMouseDown = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest('.gnode, .flow-toolbar, .flow-events-strip, .flow-empty-card')) return;
    dragPan.current = { startX: e.clientX, startY: e.clientY, origX: pan.x, origY: pan.y };
    setPanning(true);
  };

  const onMouseMove = (e: ReactMouseEvent<HTMLDivElement>) => {
    const dn = dragNode.current;
    if (dn) {
      const dx = (e.clientX - dn.startX) / zoom;
      const dy = (e.clientY - dn.startY) / zoom;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) dn.moved = true;
      if (dn.moved) setTmp((prev) => ({ ...prev, [dn.id]: { x: Math.round(dn.origX + dx), y: Math.round(dn.origY + dy) } }));
      return;
    }
    const dp = dragPan.current;
    if (dp) {
      setPan({ x: dp.origX + (e.clientX - dp.startX), y: dp.origY + (e.clientY - dp.startY) });
    }
  };

  const onMouseUp = () => {
    const dn = dragNode.current;
    dragNode.current = null;
    if (dn && dn.moved && tmp[dn.id]) {
      onLayout(dn.id, tmp[dn.id]!.x, tmp[dn.id]!.y);
      setTmp({});
    }
    if (dragPan.current) {
      dragPan.current = null;
      setPanning(false);
    }
  };

  const onWheel = (e: ReactWheelEvent<HTMLDivElement>) => {
    if (!shellRef.current) return;
    const rect = shellRef.current.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const factor = e.deltaY < 0 ? 1.1 : 0.9;
    const nextZoom = Math.max(0.4, Math.min(1.6, Number((zoom * factor).toFixed(2))));
    if (nextZoom === zoom) return;
    const wx = (mx - pan.x) / zoom;
    const wy = (my - pan.y) / zoom;
    setZoom(nextZoom);
    setPan({ x: Math.round(mx - wx * nextZoom), y: Math.round(my - wy * nextZoom) });
  };

  const stepCount = flow.nodes.filter((n) => !n.isStart).length;

  return (
    <div
      ref={shellRef}
      className={`flow-shell ${panning ? 'panning' : ''}`}
      data-testid="task-graph"
      onMouseDown={onShellMouseDown}
      onMouseMove={onMouseMove}
      onMouseUp={onMouseUp}
      onMouseLeave={onMouseUp}
      onWheel={onWheel}
    >
      {/* Attached Event Handlers Strip */}
      {task.events.length > 0 && (
        <div className="flow-events-strip" data-testid="flow-events">
          {task.events.map((ev) => (
            <button
              key={ev.id}
              className={`flow-event-chip ${!ev.enabled ? 'disabled' : ''} ${live && rt.eventActive === ev.name ? 'active' : ''}`}
              onClick={onOpenEvents}
              title={`事件处理器（优先级 ${ev.priority}，冷却 ${ev.cooldownSec}s）— 点击编辑`}
            >
              ⚡ {ev.name}
            </button>
          ))}
        </div>
      )}

      {/* Floating Zoom & Layout Toolbar */}
      <div className="flow-toolbar" role="toolbar" aria-label="画布工具">
        <button title="缩小" onClick={() => setZoom((z) => Math.max(0.4, Number((z - 0.15).toFixed(2))))}>−</button>
        <span className="flow-zoom-label">{Math.round(zoom * 100)}%</span>
        <button title="放大" onClick={() => setZoom((z) => Math.min(1.6, Number((z + 0.15).toFixed(2))))}>＋</button>
        <button title="适应画布" onClick={fitView} data-testid="flow-fit">适应</button>
        <button title="按结构自动整理位置" disabled={!hasCustomLayout} onClick={() => { onResetLayout(); requestAnimationFrame(fitView); }} data-testid="flow-auto-layout">自动整理</button>
      </div>

      {/* Empty Canvas Guide */}
      {stepCount === 0 ? (
        <div className="flow-empty">
          <div className="flow-empty-card">
            <h3>开始编排任务流程</h3>
            <span className="muted" style={{ fontSize: 12.5 }}>
              使用上方「添加步骤」或点击下方常用步骤，构建可视化的自动化流程。列表树与流程图共享同一份数据。
            </span>
            <div className="quick-starters">
              {QUICK_STARTERS.map((q) => (
                <button key={q.kind} className="small" onClick={() => onAddStep(q.kind)}>{q.label}</button>
              ))}
            </div>
          </div>
        </div>
      ) : (
        <div className="flow-viewport" style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }}>
          {/* Group Containers (Loop & If) */}
          {flow.groups.map((g) => {
            const active = !!live && !!rt.currentStepId && g.memberIds.includes(rt.currentStepId);
            return (
              <div
                key={g.id}
                className={`flow-group kind-${g.kind} ${active ? 'active' : ''}`}
                style={{ left: g.x, top: g.y, width: g.w, height: g.h }}
                data-testid={`flow-group-${g.stepId}`}
              >
                <span className="flow-group-tag">{g.label}</span>
              </div>
            );
          })}

          {/* SVG Flow Connectors (paths layer below, pill labels layer above so lines never cut through text) */}
          <svg className="flow-svg" width={Math.max(1000, flow.bounds.maxX + 200)} height={Math.max(600, flow.bounds.maxY + 200)}>
            <defs>
              {Object.entries(EDGE_COLOR).map(([k, color]) => (
                <marker key={k} id={`arr-${k}`} viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6" markerHeight="6" orient="auto">
                  <path d="M0,1 L9,5 L0,9 z" fill={color} />
                </marker>
              ))}
            </defs>
            {(() => {
              const items = flow.edges.map((e, i) => {
                const a = nodeOf(e.from);
                const b = nodeOf(e.to);
                if (!a || !b) return null;
                const lbl = e.label ?? 'next';
                const color = EDGE_COLOR[lbl];
                const geom = edgePath(e, a, b);
                const isLive = !!live && (rt.currentStepId === e.to || (rt.currentStepId === e.from && lbl === 'loop'));
                const txt = e.caption ?? EDGE_TEXT[lbl];
                return { i, e, lbl, color, geom, isLive, txt };
              }).filter((x): x is NonNullable<typeof x> => !!x);
              return (
                <>
                  <g>
                    {items.map(({ i, e, lbl, color, geom, isLive }) => (
                      <path
                        key={i}
                        d={geom.d}
                        className={`flow-edge-path ${lbl === 'loop' || (lbl === 'else' && e.railX !== undefined) ? 'dashed' : ''} ${isLive ? 'live' : ''}`}
                        stroke={isLive ? 'var(--ok)' : color}
                        markerEnd={`url(#arr-${lbl})`}
                      />
                    ))}
                  </g>
                  <g>
                    {items.filter((x) => !!x.txt).map(({ i, color, geom, txt }) => {
                      const pw = Math.max(32, txt!.length * 11 + 14);
                      const ph = 18;
                      return (
                        <g key={`lbl-${i}`}>
                          <rect x={geom.lx - pw / 2} y={geom.ly - ph / 2} width={pw} height={ph} rx={9} className="flow-edge-badge-bg" stroke={color} />
                          <text x={geom.lx} y={geom.ly} textAnchor="middle" dominantBaseline="central" fill={color} className="flow-edge-badge-txt">
                            {txt}
                          </text>
                        </g>
                      );
                    })}
                  </g>
                </>
              );
            })()}
          </svg>

          {/* Flow Nodes */}
          {flow.nodes.map((base) => {
            const n = nodeOf(base.id)!;
            if (n.isStart) {
              return (
                <div key={n.id} className="gnode start" style={{ left: n.x, top: n.y }}>
                  ▶ 开始
                </div>
              );
            }
            const cat = STEP_CATEGORY[n.step.kind];
            const st = live ? rt.stepStates[n.id] : undefined;
            const cur = !!live && rt.currentStepId === n.id;
            const bp = !!rt?.breakpoints.includes(n.id);
            const pct = st?.target ? Math.min(100, Math.round(((st.confirmed ?? 0) / st.target) * 100)) : null;

            return (
              <div
                key={n.id}
                className={`gnode ${sel === n.id ? 'sel' : ''} ${cur ? 'cur' : ''} ${st ? `st-${st.status}` : ''} ${bp ? 'bp' : ''}`}
                style={{ left: n.x, top: n.y, '--node-cat': CATEGORY_COLOR[cat] } as React.CSSProperties}
                data-testid={`gnode-${n.id}`}
                data-current={cur ? '1' : '0'}
                onMouseDown={(e) => {
                  if (e.button !== 0 || (e.target as HTMLElement).closest('.bpdot')) return;
                  e.stopPropagation();
                  onSel(n.id);
                  dragNode.current = { id: n.id, startX: e.clientX, startY: e.clientY, origX: n.x, origY: n.y, moved: false };
                }}
              >
                <div className="gnode-head">
                  <span
                    className={`bpdot ${bp ? 'on' : ''}`}
                    title={bp ? '移除断点' : '设为断点'}
                    onClick={(e) => { e.stopPropagation(); onToggleBp(n.id); }}
                    data-testid={`gbp-${n.id}`}
                  />
                  <span className="gnode-ico"><CategoryIcon cat={cat} /></span>
                  <span className="gnode-title" title={n.step.label ?? STEP_LABELS[n.step.kind]}>
                    {n.step.label ?? STEP_LABELS[n.step.kind]}
                  </span>
                  {st && STEP_STATE_LABEL[st.status] && (
                    <span className={`gnode-state-pill ${st.status}`}>{STEP_STATE_LABEL[st.status]}</span>
                  )}
                </div>
                <div className="gnode-summary" title={stepSummary(n.step, targetName)}>
                  {stepSummary(n.step, targetName)}
                </div>
                {(pct !== null || st?.wait || st?.detail) && (
                  <div className="gnode-foot">
                    {pct !== null && (
                      <>
                        <div className="gnode-prog"><span style={{ width: `${pct}%` }} /></div>
                        <span className="mono">{st!.confirmed ?? 0}/{st!.target}</span>
                      </>
                    )}
                    {st?.wait && <span className="muted" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>⏳ {st.wait}</span>}
                    {!st?.wait && st?.detail && pct === null && <span className="muted" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{st.detail}</span>}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Subtle Bottom Category Legend */}
      {stepCount > 0 && (
        <div className="flow-legend" aria-hidden>
          <span><i className="flow-legend-dot" style={{ background: 'var(--cat-item)' }} />容器/生产</span>
          <span><i className="flow-legend-dot" style={{ background: 'var(--cat-move)' }} />移动</span>
          <span><i className="flow-legend-dot" style={{ background: 'var(--cat-world)' }} />采集/建造</span>
          <span><i className="flow-legend-dot" style={{ background: 'var(--cat-flow)' }} />逻辑/等待</span>
          <span><i className="flow-legend-dot" style={{ background: 'var(--cat-action)' }} />战斗/控制</span>
        </div>
      )}
    </div>
  );
}
