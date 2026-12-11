import { useEffect, useRef, useState } from 'react';
import { useStore, useTargets } from '../state/store';
import { ws } from '../state/ws';
import type { TargetKind, Vec3 } from '../../shared/types';
import { kindLabel, targetSummary } from './pickers';

export function TargetsPanel() {
  const selected = useStore((s) => s.selected);
  if (!selected) return <div className="muted">请先选择或新建实例</div>;
  return <TargetsPanelForInstance key={selected} selected={selected} />;
}

function TargetsPanelForInstance({ selected }: { selected: string }) {
  const inst = useStore((s) => s.instances[selected] ?? null);
  const targets = useTargets();
  const toast = useStore((s) => s.toast);
  const ownedPick = useRef<ReturnType<typeof useStore.getState>['pick']>(null);
  const [form, setForm] = useState<{ id?: string; name: string; group: string; kind: TargetKind; pos?: Vec3; points: Vec3[]; min?: Vec3; max?: Vec3 }>({ name: '', group: '基地', kind: 'container', points: [] });

  useEffect(() => () => {
    if (ownedPick.current && useStore.getState().pick === ownedPick.current) useStore.setState({ pick: null });
  }, []);

  if (!inst) return <div className="muted">请先选择或新建实例</div>;

  const pickBlock = (purpose: string, cb: (p: Vec3) => void, multi = false) => {
    const pick = { kind: 'block' as const, purpose, cb: (p: Vec3) => { cb(p); if (!multi) useStore.setState({ pick: null }); } };
    ownedPick.current = pick;
    useStore.setState({ pick });
    useStore.getState().setWorldView(true);
  };
  const stopPick = () => {
    if (ownedPick.current && useStore.getState().pick === ownedPick.current) useStore.setState({ pick: null });
    ownedPick.current = null;
  };
  const resetForm = () => {
    stopPick();
    setForm({ name: '', group: form.group, kind: form.kind, points: [] });
  };
  const clearSelection = () => {
    stopPick();
    setForm((f) => ({ ...f, pos: undefined, points: [], min: undefined, max: undefined }));
  };
  const startPick = () => {
    stopPick();
    const k = form.kind;
    if (k === 'container' || k === 'machine') pickBlock('点击容器/机器方块', (p) => setForm((f) => ({ ...f, pos: p })));
    else if (k === 'position') pickBlock('点击站立位置脚下的方块', (p) => setForm((f) => ({ ...f, pos: { x: p.x, y: p.y + 1, z: p.z } })));
    else if (k === 'area') {
      let first: Vec3 | null = null;
      pickBlock('依次点击区域的两个角', (p) => {
        if (!first) { first = p; setForm((f) => ({ ...f, min: p, max: undefined })); }
        else { const a = first; setForm((f) => ({ ...f, min: a, max: p })); useStore.setState({ pick: null }); }
      }, true);
    } else pickBlock('依次点击路径点脚下方块（完成后点“完成”）', (p) => setForm((f) => ({ ...f, points: [...f.points, { x: p.x, y: p.y + 1, z: p.z }] })), true);
  };
  const save = async () => {
    try {
      await ws.req({ type: 'target.upsert', instanceId: selected, target: { id: form.id, name: form.name, group: form.group, kind: form.kind, pos: form.pos, points: form.kind === 'route' ? form.points : undefined, min: form.min, max: form.max } });
      stopPick();
      toast('info', `已保存目标“${form.name}”`);
      resetForm();
    } catch (e) { toast('error', (e as Error).message); }
  };
  const hasLocation = form.kind === 'area'
    ? !!form.min && !!form.max
    : form.kind === 'route'
      ? form.points.length > 0
      : !!form.pos;
  const groups = new Map<string, typeof targets>();
  for (const t of targets) groups.set(t.group || '未分组', [...(groups.get(t.group || '未分组') ?? []), t]);

  return (
    <div className="col" style={{ gap: 14 }}>
      <div className="page-head">
        <div>
          <h2>作业区与目标</h2>
          <div className="page-sub">标定容器、机器、站位、路线与采集/战斗授权区域；保存时自动记录服务器、维度与方块校验。</div>
        </div>
        <span className="badge">{targets.length} 个目标</span>
      </div>

      <div className="targets-layout">
        <div className="card col">
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <h3 style={{ margin: 0 }}>{form.id ? '编辑目标' : '新建目标'}</h3>
            {form.id && <span className="badge s-waiting">编辑中</span>}
          </div>
          <div className="field"><span>名称</span><input value={form.name} placeholder="例如：原料箱、主熔炉" onChange={(e) => setForm({ ...form, name: e.target.value })} data-testid="tg-name" /></div>
          <div className="field"><span>分组</span><input value={form.group} onChange={(e) => setForm({ ...form, group: e.target.value })} data-testid="tg-group" /></div>
          <div className="field"><span>类型</span>
            <select value={form.kind} onChange={(e) => { stopPick(); setForm({ ...form, kind: e.target.value as TargetKind, pos: undefined, min: undefined, max: undefined, points: [] }); }} data-testid="tg-kind">
              {(['container', 'machine', 'position', 'route', 'area'] as TargetKind[]).map((k) => <option key={k} value={k}>{kindLabel(k)}</option>)}
            </select>
          </div>
          <div className="field"><span>位置</span>
            <div className="row">
              <span className="mono" style={{ fontSize: 12 }} data-testid="tg-pos">
                {form.pos ? `(${form.pos.x},${form.pos.y},${form.pos.z})` : form.min ? `(${form.min.x},${form.min.y},${form.min.z}) → ${form.max ? `(${form.max.x},${form.max.y},${form.max.z})` : '请选择第二个角'}` : form.points.length ? `${form.points.length} 点` : '未选择'}
              </span>
              <button className="small" onClick={startPick} disabled={inst.conn !== 'ready'} data-testid="tg-pick">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <circle cx="12" cy="12" r="8" />
                  <circle cx="12" cy="12" r="2.5" />
                  <path d="M12 2v3M12 19v3M2 12h3M19 12h3" />
                </svg>
                在3D中选择
              </button>
              {(form.pos || form.min || form.points.length > 0) && <button className="small ghost" onClick={clearSelection}>清空位置</button>}
            </div>
          </div>
          <div className="row" style={{ marginTop: 4 }}>
            <button className="primary" onClick={save} disabled={!form.name || !hasLocation || inst.conn !== 'ready'} data-testid="tg-save">{form.id ? '保存修改' : '新建目标'}</button>
            {form.id && <button onClick={resetForm}>取消编辑</button>}
          </div>
          <div className="muted" style={{ fontSize: 11.5 }}>目标方块被拆除或变化时，相关任务步骤会安全停止并提示。</div>
        </div>

        <div className="col" style={{ gap: 12 }}>
          {[...groups.entries()].map(([g, list]) => (
            <div key={g} className="card col" style={{ gap: 8 }}>
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <b>{g}</b>
                <span className="badge">{list.length} 项</span>
              </div>
              {list.map((t) => (
                <div key={t.id} className="target-row" data-testid={`target-${t.name}`}>
                  <b style={{ fontSize: 13 }}>{t.name}</b>
                  <span className={`badge target-kind-${t.kind}`}>{kindLabel(t.kind)}</span>
                  <span className="muted mono" style={{ fontSize: 11.5 }}>
                    {targetSummary(t)} · 维度{t.dimension}{t.expectBlockName ? ` · ${t.expectBlockName}` : ''}
                  </span>
                  <div className="grow" />
                  <button className="small" onClick={() => { stopPick(); setForm({ id: t.id, name: t.name, group: t.group, kind: t.kind, pos: t.pos, points: t.points ?? [], min: t.min, max: t.max }); }}>编辑</button>
                  <button className="small ghost" onClick={() => ws.req({ type: 'target.delete', instanceId: selected, targetId: t.id }).catch((e) => toast('error', e.message))}>删除</button>
                </div>
              ))}
            </div>
          ))}
          {!targets.length && <div className="card muted" style={{ fontSize: 12.5 }}>尚无目标。连接后可点击「在3D中选择」标定箱子、机器、站位、路线或区域。</div>}
        </div>
      </div>
    </div>
  );
}
