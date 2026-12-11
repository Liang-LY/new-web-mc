import { useEffect, useRef, useState } from 'react';
import { useStore } from '../state/store';
import { world } from '../state/world';
import { ws } from '../state/ws';
import { CONN_LABEL, MOVE_LABEL, TASK_LABEL } from './labels';
import { CAM_LABEL, nextF5, playerView } from '../three/controls';
import { canChat, openChat } from './Chat';
import { ManualControl } from './Console';

function useTick(ms: number) {
  const [, set] = useState(0);
  useEffect(() => { const t = setInterval(() => set((x) => x + 1), ms); return () => clearInterval(t); }, [ms]);
}

export function Hud() {
  useTick(250); // player/FPS read at 4Hz: position changes never re-render panels
  const selected = useStore((s) => s.selected);
  const inst = useStore((s) => (s.selected ? s.instances[s.selected] : null));
  const rt = useStore((s) => (s.selected ? s.runtime[s.selected] : null));
  const camMode = useStore((s) => s.camMode);
  const collapsed = useStore((s) => s.settings.hudCollapsed);
  const toast = useStore((s) => s.toast);
  // block label: in the free slot between HUD and controls; when that slot is too narrow (small window) it hangs under
  // the controls on the right, or — on a very narrow stage — under the crosshair. Never squeezed into a 1-char column.
  const topRef = useRef<HTMLDivElement>(null), slotRef = useRef<HTMLDivElement>(null), ctlRef = useRef<HTMLDivElement>(null);
  const [aim, setAim] = useState<'slot' | 'center' | { top: number; maxWidth: number }>('slot');
  useEffect(() => {
    const top = topRef.current, slot = slotRef.current, ctl = ctlRef.current;
    if (!top || !slot || !ctl) return;
    const place = () => {
      if (slot.clientWidth >= 220) { setAim('slot'); return; }
      const free = top.clientWidth - slot.offsetLeft; // from the HUD column's right edge to the stage's right side
      const t = ctl.offsetTop + ctl.offsetHeight + 6;
      setAim((a) => (free < 220 ? 'center' : typeof a === 'object' && a.top === t && a.maxWidth === free ? a : { top: t, maxWidth: free }));
    };
    const ro = new ResizeObserver(place);
    for (const el of [top, slot, ctl]) ro.observe(el);
    place();
    return () => ro.disconnect();
  }, [selected, !!inst]);
  if (!selected || !inst) {
    return <div className="overlay-msg"><div><h3>还没有实例</h3><p className="muted">点击顶部“＋ 实例”添加一个客户端实例。本程序不会自动连接任何服务器。</p></div></div>;
  }
  const p = world.player;
  const owner = inst.controlOwner === ws.clientId;
  const otherOwner = inst.controlOwner && !owner;
  const perf = window.__perf;
  const act = (m: Parameters<typeof ws.req>[0], ok?: string) => ws.req(m).then(() => ok && toast('info', ok)).catch((e) => toast('error', e.message));
  const busy = rt && ['running', 'waiting', 'event'].includes(rt.status);
  return (
    <>
      <div className="stage-top" ref={topRef}>
      <div className="hud" data-testid="hud">
        <div className="hud-card row hud-capsule" title={`${inst.config.host}:${inst.config.port}`}>
          <span className={`dot ${inst.conn}`} />
          <b className="hud-capsule-name">{inst.config.name}</b>
          {inst.config.simulator && <span className="badge sim-tag">模拟器</span>}
          <span className={`badge s-${inst.conn}`}>{CONN_LABEL[inst.conn]}</span>
          {inst.forge && <span className="badge">Forge {inst.forge.mods} mods</span>}
          <button className="small ghost" style={{ marginLeft: 'auto' }} onClick={() => useStore.setState({ settings: { ...useStore.getState().settings, hudCollapsed: !collapsed } })}>{collapsed ? '展开' : '折叠'}</button>
        </div>
        {inst.conn === 'loading' && <div className="warnbar" data-testid="loading-stage">加载世界：{inst.loadingStage || '…'}（未就绪前，移动与物品操作已禁用）</div>}
        {(inst.conn === 'lost' || inst.conn === 'error') && inst.connDetail && <div className="errbar">{inst.connDetail}</div>}
        {!collapsed && p && (
          <div className="hud-card hud-telemetry kv" data-testid="player-info">
            <span>位置</span><span data-testid="player-pos">{p.pos.x.toFixed(2)}, {p.pos.y.toFixed(2)}, {p.pos.z.toFixed(2)}{p.flying ? '（飞行中）' : p.allowFlying ? (p.onGround ? '（着地·双击空格飞行）' : '（空中·双击空格飞行）') : p.onGround ? '（着地）' : '（空中）'}</span>
            <span>维度</span><span>{p.dimension === 0 ? '主世界' : p.dimension === -1 ? '下界' : p.dimension === 1 ? '末地' : p.dimension}</span>
            <span>生命 / 饥饿</span><span>{p.health.toFixed(1)} / {p.food}</span>
            <span>FPS</span><span data-testid="fps">{perf?.fps ?? '-'}（p95 {perf?.frameMsP95 ?? '-'}ms）</span>
          </div>
        )}
        {p && p.moveBlocked !== 'none' && p.moveBlocked !== 'not_spawned' && <div className="warnbar" data-testid="move-blocked">{MOVE_LABEL[p.moveBlocked]}{p.moveBlockedDetail ? `：${p.moveBlockedDetail}` : ''}</div>}
        {rt?.taskId && (
          <div className="hud-card col" data-testid="hud-task">
            <div className="row"><span>任务：<b>{rt.taskName}</b></span><span className={`badge s-${rt.status}`} data-testid="task-status">{TASK_LABEL[rt.status]}</span></div>
            {rt.message && <div className="muted" data-testid="task-message">{rt.message}</div>}
            {rt.needsUserAck && <div className="errbar">存在结果未知的物品操作：请检查背包/容器后，在“任务”面板确认继续。</div>}
          </div>
        )}
        {otherOwner && <div className="warnbar">另一浏览器会话正在手动控制此实例（只读观察）</div>}
      </div>
      {/* block/item under the crosshair: top centre like WAILA/Jade, in the free space between HUD and controls */}
      <div className="aim-slot" ref={slotRef}>{aim === 'slot' && <AimLabel />}</div>
      <div className="hud-controls" ref={ctlRef}>
        <ManualControl inWorld />
        {owner && p?.allowFlying && playerView(camMode) && (
          <button onClick={() => act({ type: 'input.action', instanceId: selected, action: 'toggle_flight' })} data-testid="flight-toggle" title="切换飞行（也可在画面中双击空格）">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 19V5M5 12l7-7 7 7" />
            </svg>
            {p.flying ? '降落' : '起飞'}
          </button>
        )}
        <button onClick={() => useStore.setState({ camMode: camMode === 'free' ? 'first' : 'free' })} data-testid="cam-toggle" title="切换角色视角 / 自由相机（V）">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M23 7l-7 5 7 5V7z" />
            <rect x="1" y="5" width="15" height="14" rx="2" />
          </svg>
          {CAM_LABEL[camMode]}
        </button>
        <button onClick={() => useStore.setState({ camMode: nextF5(camMode) })} data-testid="cam-view" title="F5：第一人称 → 第三人称（背后）→ 第三人称（正面）">F5 视角</button>
        <button onClick={() => useStore.setState({ invOpen: !useStore.getState().invOpen })} data-testid="inv-toggle">背包 (E)</button>
        <button disabled={!canChat(inst)} title="聊天或输入服务器登录命令" data-testid="chat-toggle" onClick={() => openChat()}>聊天 (T)</button>
        {busy && <button className="warn" onClick={() => act({ type: 'task.pause', instanceId: selected })} data-testid="hud-pause">暂停任务</button>}
      </div>
      {typeof aim === 'object' && <div className="aim-under" style={{ top: aim.top, maxWidth: aim.maxWidth }}><AimLabel /></div>}
      </div>
      {aim === 'center' && <div className="aim-float"><AimLabel /></div>}
      {camMode === 'free' && <div className="overlay-msg" style={{ alignItems: 'end', paddingBottom: 112 }}><div style={{ padding: '4px 10px', maxWidth: 'min(560px, 60vw)' }}>自由相机：只观察已加载区域，不移动角色、不发送指令（WASD/空格/Shift，按住 R 加速，点击画面锁定鼠标）</div></div>}
    </>
  );
}

/** Name of the block under the crosshair, read at the HUD's 4Hz tick. */
function AimLabel() {
  const h = window.__mcDebug?.hit as { name?: string; reg?: string } | null | undefined;
  if (!h?.name) return null;
  return (
    <div className="aim-label" data-testid="aim-label">
      <b>{h.name}</b>{h.reg && h.reg !== h.name && <span className="muted"> {h.reg}</span>}
    </div>
  );
}
