import { useMemo, useState } from 'react';
import { fmtDateTime, fmtTime } from './format';
import { useStore } from '../state/store';
import { TASK_LABEL } from './labels';
import { STEP_LABELS, findStep } from '../../shared/task';
import type { LogEntry } from '../../shared/messages';

const EMPTY_LOGS: LogEntry[] = [];
let nextLogKey = 1;
const logKeyMap = new WeakMap<LogEntry, number>();

export function logEntryKey(entry: LogEntry): number {
  let k = logKeyMap.get(entry);
  if (k === undefined) {
    k = nextLogKey++;
    logKeyMap.set(entry, k);
  }
  return k;
}

export function DebugPanel({ active = true }: { active?: boolean }) {
  const selected = useStore((s) => s.selected);
  const rt = useStore((s) => (s.selected ? s.runtime[s.selected] : null));
  const tasks = useStore((s) => s.tasks);
  const logs = useStore((s) => (active ? s.logs : EMPTY_LOGS));
  const [filter, setFilter] = useState<'mine' | 'all'>('mine');
  const [level, setLevel] = useState<'all' | 'warn'>('all');
  const task = rt?.taskId ? tasks.find((t) => t.id === rt.taskId) : null;
  const cur = task && rt?.currentStepId ? findStep(task.steps, rt.currentStepId) : null;
  const shown = useMemo(
    () => (active
      ? logs.filter((l) => (filter === 'all' || l.instanceId === selected || l.instanceId === null) && (level === 'all' || l.level !== 'info')).slice(-300).reverse()
      : EMPTY_LOGS),
    [active, logs, filter, level, selected],
  );

  return (
    <div className="col" style={{ gap: 14 }}>
      <div className="page-head">
        <div>
          <h2>执行调试与日志</h2>
          <div className="page-sub">查看后端任务执行器实时状态、变量、服务器确认计数及分级运行日志。</div>
        </div>
        {rt?.taskId && <span className={`badge s-${rt.status}`}>{TASK_LABEL[rt.status]}</span>}
      </div>

      {rt?.taskId ? (
        <div className="card col" data-testid="debug-runtime">
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <div className="row" style={{ gap: 8 }}>
              <span className={`dot ${rt.status}`} />
              <b>{rt.taskName}</b>
            </div>
            <span className={`badge s-${rt.status}`}>{TASK_LABEL[rt.status]}</span>
          </div>
          <div className="kv">
            <span>当前步骤</span><span data-testid="debug-step">{cur ? `${cur.label ?? STEP_LABELS[cur.kind]} (#${cur.id})` : '—'}</span>
            <span>等待</span><span>{rt.currentStepId ? rt.stepStates[rt.currentStepId]?.wait ?? '—' : '—'}</span>
            <span>进度</span><span>{rt.currentStepId && rt.stepStates[rt.currentStepId]?.target !== undefined ? `${rt.stepStates[rt.currentStepId]!.confirmed ?? 0} / ${rt.stepStates[rt.currentStepId]!.target}（服务器确认的数量）` : '—'}</span>
            <span>变量</span><span className="mono">{Object.entries(rt.vars).map(([k, v]) => `${k}=${v}`).join('  ') || '—'}</span>
            <span>物品变化</span><span>{rt.itemDelta.map((d) => `${d.label} ${d.delta > 0 ? '+' : ''}${d.delta}`).join('，') || '—'}</span>
            <span>断点</span><span>{rt.breakpoints.length}</span>
            <span>开始于</span><span>{rt.startedAt ? fmtDateTime(rt.startedAt) : '—'}</span>
          </div>
        </div>
      ) : (
        <div className="card muted" style={{ fontSize: 12.5 }}>当前实例没有运行中的任务。</div>
      )}

      <div className="card col" style={{ gap: 10 }}>
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <div className="row">
            <h3 style={{ margin: 0 }}>运行日志</h3>
            <span className="badge">{shown.length} 条</span>
          </div>
          <div className="row">
            <div className="seg">
              <button className={filter === 'mine' ? 'active' : ''} onClick={() => setFilter('mine')}>本实例</button>
              <button className={filter === 'all' ? 'active' : ''} onClick={() => setFilter('all')}>全部</button>
            </div>
            <div className="seg">
              <button className={level === 'all' ? 'active' : ''} onClick={() => setLevel('all')}>全部级别</button>
              <button className={level === 'warn' ? 'active' : ''} onClick={() => setLevel('warn')}>警告+错误</button>
            </div>
          </div>
        </div>
        <div className="logbox" data-testid="logs">
          {shown.map((l) => (
            <div key={logEntryKey(l)} className={`log-${l.level}`}>
              <span className="muted">{fmtTime(l.t)}</span> [{l.area}] {l.msg}
            </div>
          ))}
          {!shown.length && <p className="muted" style={{ margin: 0 }}>暂无日志</p>}
        </div>
      </div>
    </div>
  );
}
