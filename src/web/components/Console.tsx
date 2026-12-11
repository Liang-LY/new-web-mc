import { useStore } from '../state/store';
import { ws } from '../state/ws';
import { TASK_LABEL } from './labels';
import { ActionBar } from './Chat';
import { versionSpecOf } from '../../shared/versions';
import { STEP_LABELS, findStep, flatten } from '../../shared/task';
import { fmtTime } from './format';

export function ManualControl({ inWorld = false }: { inWorld?: boolean }) {
  const inst = useStore((s) => (s.selected ? s.instances[s.selected] : undefined));
  const wsStatus = useStore((s) => s.wsStatus);
  const rt = useStore((s) => (s.selected ? s.runtime[s.selected] : undefined));
  const toast = useStore((s) => s.toast);
  if (!inst) return null;
  const owner = inst.controlOwner === ws.clientId;
  const busy = isRunning(rt?.status);
  const change = () => ws.req({ type: owner ? 'control.release' : 'control.claim', instanceId: inst.id }).then(() => {
    if (!owner) toast('info', busy ? '已接管：当前任务已暂停' : inWorld ? '已获取手动控制权，点击画面锁定鼠标' : '已获取手动控制权，可以操作背包');
  }).catch((e) => toast('error', e.message));
  return owner
    ? <button className="active" disabled={wsStatus !== 'open'} onClick={() => void change()} data-testid="release">释放控制</button>
    : <button onClick={() => void change()} disabled={wsStatus !== 'open' || inst.conn !== 'ready' || !!inst.controlOwner}
        title={busy ? '接管会暂停正在运行的任务' : undefined} data-testid="claim">
        {busy ? '接管（暂停任务）' : inWorld ? '接管（手动）' : '接管背包'}
      </button>;
}

function isRunning(status?: string) {
  return status === 'running' || status === 'waiting' || status === 'event';
}

function dimName(d: number) {
  return d === 0 ? '主世界' : d === -1 ? '下界' : d === 1 ? '末地' : `维度 ${d}`;
}

export function ConsoleTools() {
  const inst = useStore((s) => (s.selected ? s.instances[s.selected] : undefined));
  const rt = useStore((s) => (s.selected ? s.runtime[s.selected] : undefined));
  const mcp = useStore((s) => (s.selected ? s.mcpState[s.selected] : undefined));
  const tasks = useStore((s) => s.tasks);
  const invOpen = useStore((s) => s.invOpen);
  const wsStatus = useStore((s) => s.wsStatus);
  const pause = () => inst && ws.req({ type: 'task.pause', instanceId: inst.id }).catch((e) => useStore.getState().toast('error', e.message));
  const unlockMcp = () => inst && ws.req({ type: 'mcp.unlock', instanceId: inst.id }).then(() => {
    useStore.getState().toast('info', '已解除 MCP 控制锁定');
  }).catch((e) => useStore.getState().toast('error', e.message));
  const respondHelp = (helpId: string, decision: 'approve' | 'deny' | 'done') => inst && ws.req({
    type: 'mcp.help.respond', instanceId: inst.id, helpId, decision,
  }).catch((e) => useStore.getState().toast('error', e.message));
  const p = inst?.player;
  const ver = inst ? versionSpecOf(inst.config.mcVersion) : null;
  const activeTask = rt?.taskId ? tasks.find((t) => t.id === rt.taskId) ?? null : null;
  const flatSteps = activeTask ? flatten(activeTask.steps) : [];
  const curStep = activeTask && rt?.currentStepId ? findStep(activeTask.steps, rt.currentStepId) : null;
  const curStepState = rt?.currentStepId ? rt.stepStates[rt.currentStepId] : undefined;
  const doneSteps = flatSteps.filter((r) => rt?.stepStates[r.step.id]?.status === 'done').length;
  const stepPct = curStepState?.target
    ? Math.min(100, Math.round(((curStepState.confirmed ?? 0) / curStepState.target) * 100))
    : flatSteps.length > 0
      ? Math.round((doneSteps / flatSteps.length) * 100)
      : 0;

  const hasMcpFeed = !!(inst && mcp && (mcp.locked || mcp.activeTool || mcp.pendingHelp.length > 0 || (mcp.recentActions?.length ?? 0) > 0));

  return (
    <aside className="console-tools" aria-label="实例和任务">
      <section className="console-card bento-hero" aria-label="当前实例">
        <div className="bento-hero-top">
          <div>
            <span className="console-eyebrow">当前实例 · BENTO 总览</span>
            <h2 className="bento-title">{inst?.config.name ?? '还没有实例'}</h2>
            {inst && <p className="console-server">{inst.config.host}:{inst.config.port}{inst.forge ? ` · ${inst.forge.mods} mods` : ''}</p>}
          </div>
          {inst && (
            <div className="row" style={{ gap: 6 }}>
              <button
                type="button"
                className={`badge badge-btn ${mcp?.locked ? 'mcp-locked' : mcp?.activeTool ? 'mcp-active' : ''}`}
                data-testid="mcp-status"
                title={mcp?.lockDetail ?? (mcp?.activeTool ? `AI 动作：${mcp.activeTool}（点击查看 AI / MCP 面板）` : '点击配置 MCP 与查看 AI 动作')}
                onClick={() => useStore.setState({ panel: 'mcp' })}
              >
                {mcp?.locked ? 'MCP 锁定' : mcp?.activeTool ? `MCP: ${mcp.activeTool}` : 'MCP 待命'}
              </button>
              {ver && <span className="badge">{ver.label}{inst.config.adapter === 'forge' ? ' Forge' : ''}</span>}
            </div>
          )}
        </div>
        {inst ? <>
          {inst.conn === 'loading' && <div className="warnbar" data-testid="loading-stage">加载世界：{inst.loadingStage || '…'}</div>}
          {(inst.conn === 'lost' || inst.conn === 'error') && inst.connDetail && <div className="errbar">{inst.connDetail}</div>}
          {p && (
            <div className="stat-grid">
              <div className="stat-tile span2">
                <span className="k">当前位置</span>
                <span className="v" data-testid="player-pos">{p.pos.x.toFixed(2)}, {p.pos.y.toFixed(2)}, {p.pos.z.toFixed(2)}{p.flying ? '（飞行）' : p.onGround ? '（着地）' : '（空中）'}</span>
              </div>
              <div className="stat-tile">
                <span className="k">维度</span>
                <span className="v">{dimName(p.dimension)}</span>
              </div>
              <div className="stat-tile">
                <span className="k">生命 / 饥饿</span>
                <span className="v">{p.health.toFixed(1)} / {p.food}</span>
              </div>
              <div className="stat-tile">
                <span className="k">飞行能力</span>
                <span className="v">{p.flying ? '飞行中' : p.allowFlying ? '支持飞行' : '常规行走'}</span>
              </div>
              <div className="stat-tile">
                <span className="k">视角模式</span>
                <span className="v">{p.gameMode === 1 ? '创造' : p.gameMode === 3 ? '旁观' : p.gameMode === 2 ? '冒险' : '生存'}</span>
              </div>
            </div>
          )}
          <div className="console-actions">
            <button aria-pressed={invOpen} onClick={() => useStore.setState({ invOpen: !invOpen })}>查看背包 (E)</button>
            <button className="small" onClick={() => useStore.setState({ panel: 'mcp' })} data-testid="open-mcp-panel">MCP 配置与动态</button>
          </div>
          {inst.controlOwner && inst.controlOwner !== ws.clientId && <p className="muted" style={{ fontSize: 12, margin: 0 }}>另一页面正在手动控制，此处可只读查看。</p>}
          <ActionBar />
        </> : <p className="muted" style={{ margin: 0 }}>点击顶部「＋ 实例」，保存后手动连接。</p>}
      </section>

      <div className="bento-pair">
        <section className="console-card console-task" aria-label="任务状态">
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <span className="console-eyebrow">自动任务</span>
            {rt?.taskId && <span className={`badge s-${rt.status}`} data-testid="task-status">{TASK_LABEL[rt.status]}</span>}
          </div>
          {rt?.taskId ? <>
            <h2>{rt.taskName}</h2>
            {curStep && (
              <div className="col" style={{ gap: 4 }}>
                <div className="row" style={{ justifyContent: 'space-between', fontSize: 12 }}>
                  <span className="muted">当前：{curStep.label ?? STEP_LABELS[curStep.kind]}</span>
                  <span className="mono" style={{ fontSize: 11.5 }}>
                    {curStepState?.target !== undefined ? `${curStepState.confirmed ?? 0}/${curStepState.target}` : flatSteps.length ? `${doneSteps}/${flatSteps.length}` : ''}
                  </span>
                </div>
                <div className="mini-progress"><span style={{ width: `${stepPct}%` }} /></div>
              </div>
            )}
            {rt.message && <p className="muted" style={{ margin: 0, fontSize: 12.5 }} data-testid="task-message">{rt.message}</p>}
            {rt.itemDelta.length > 0 && (
              <div className="delta-chips">
                {rt.itemDelta.map((d, i) => (
                  <span key={i} className={`delta-chip ${d.delta > 0 ? 'pos' : 'neg'}`}>
                    {d.label} {d.delta > 0 ? '+' : ''}{d.delta}
                  </span>
                ))}
              </div>
            )}
            {rt.needsUserAck && <div className="errbar">存在结果未知的物品操作：请检查背包或容器，再到「任务」确认继续。</div>}
            <div className="console-actions">
              {isRunning(rt.status) && <button onClick={() => void pause()} disabled={wsStatus !== 'open'} data-testid="hud-pause">暂停任务</button>}
              <button className="small" onClick={() => useStore.setState({ panel: 'tasks' })}>查看任务画布</button>
            </div>
          </> : (
            <div className="col" style={{ gap: 8 }}>
              <h2 className="console-idle">暂无运行中的任务</h2>
              <div className="console-actions">
                <button className="small" onClick={() => useStore.setState({ panel: 'tasks' })}>前往任务工作台</button>
              </div>
            </div>
          )}
        </section>

        {hasMcpFeed && mcp && (
          <section className="console-card console-mcp" aria-label="AI 协同">
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <span className="console-eyebrow">AI 协同 (MCP)</span>
              <div className="row" style={{ gap: 6 }}>
                {mcp.locked && <span className="badge mcp-locked">已锁定</span>}
                <button className="small" onClick={() => useStore.setState({ panel: 'mcp' })}>查看全部</button>
              </div>
            </div>
            {mcp.locked && (
              <div className="warnbar row" style={{ justifyContent: 'space-between', gap: 8 }}>
                <span style={{ fontSize: 12 }}>{mcp.lockDetail ?? (mcp.lockReason === 'estop' ? '全局急停已锁定 MCP 写操作' : '网页手动接管中')}</span>
                <button className="primary small" disabled={wsStatus !== 'open'} onClick={() => void unlockMcp()} data-testid="mcp-unlock">解除锁定</button>
              </div>
            )}
            {mcp.activeTool && !mcp.locked && (
              <div className="muted" style={{ fontSize: 12 }}>当前动作：<span className="mono">{mcp.activeTool}</span></div>
            )}
            {mcp.pendingHelp.map((h) => (
              <div key={h.id} className="mcp-help-card" data-testid="mcp-help-card" data-help-id={h.id}>
                <div className="row" style={{ justifyContent: 'space-between', gap: 6 }}>
                  <strong style={{ fontSize: 12.5 }}>{h.title}</strong>
                  <span className="badge s-waiting">{h.kind}</span>
                </div>
                <p className="muted" style={{ margin: 0, fontSize: 12 }}>{h.detail}</p>
                <div className="mcp-help-actions">
                  <button className="primary small" disabled={wsStatus !== 'open'} onClick={() => void respondHelp(h.id, 'approve')} data-testid="mcp-help-approve">批准</button>
                  <button className="small" disabled={wsStatus !== 'open'} onClick={() => void respondHelp(h.id, 'done')} data-testid="mcp-help-done">我已处理</button>
                  <button className="danger small" disabled={wsStatus !== 'open'} onClick={() => void respondHelp(h.id, 'deny')} data-testid="mcp-help-deny">拒绝</button>
                </div>
              </div>
            ))}
            {(mcp.recentActions?.length ?? 0) > 0 && (
              <div className="col mcp-mini-log" data-testid="mcp-overview-actions">
                {mcp.recentActions!.slice(-3).reverse().map((a) => (
                  <div key={a.id} className="row mcp-mini-row">
                    <span className="mono muted">{fmtTime(a.t)}</span>
                    <span className="mono" style={{ fontWeight: 500 }}>{a.tool}</span>
                    <span className="muted mcp-mini-args">{a.argsSummary || a.resultSummary || ''}</span>
                    <span className={`badge s-${a.status === 'running' ? 'running' : a.status === 'ok' ? 'done' : 'error'}`}>
                      {a.status === 'running' ? '执行中' : a.status === 'ok' ? 'ok' : '失败'}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}
      </div>
    </aside>
  );
}
