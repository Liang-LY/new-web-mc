import { Component, lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import { ChatOverlay, openChat } from './components/Chat';
import { useStore, useTargets, type Panel } from './state/store';
import { CONN_LABEL } from './components/labels';
import { DEFAULT_SIDE, EXPANDED_SIDE, sideWidthFor } from './layout';
import { TopBar } from './components/TopBar';
import { InventoryWindow } from './components/Inventory';
import { ConsoleTools } from './components/Console';
import { TaskPanel } from './components/TaskPanel';
import { TargetsPanel } from './components/TargetsPanel';
import { DebugPanel } from './components/DebugPanel';
import { McpPanel } from './components/McpPanel';
import { SettingsPanel } from './components/SettingsPanel';
import { DiagPanel } from './components/DiagPanel';
import { applyTheme, themeOf } from './theme';
import { keyCodeOf } from './three/controls';
import { versionSpecOf } from '../shared/versions';

const WorldView = lazy(() => import('./three/WorldView'));
const WORLD_TOOLS = [['targets', '作业区'], ['mcp', 'AI / MCP'], ['settings', '设置与资源'], ['debug', '执行调试'], ['diag', '诊断']] as const;

type NavItem = { id: Panel; label: string; icon: ReactNode };

const ICONS: Record<Panel, ReactNode> = {
  overview: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="3" width="7" height="9" rx="1.5" /><rect x="14" y="3" width="7" height="5" rx="1.5" /><rect x="14" y="12" width="7" height="9" rx="1.5" /><rect x="3" y="16" width="7" height="5" rx="1.5" /></svg>,
  tasks: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="7" height="5" rx="1.5" /><rect x="14" y="15" width="7" height="5" rx="1.5" /><rect x="14" y="4" width="7" height="5" rx="1.5" /><path d="M10 6.5h4M6.5 9v5.5a3 3 0 0 0 3 3H14" /></svg>,
  targets: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="8" /><circle cx="12" cy="12" r="3" /><path d="M12 2v3M12 19v3M2 12h3M19 12h3" /></svg>,
  mcp: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><rect x="4" y="6" width="16" height="12" rx="3" /><path d="M9 6V3M15 6V3M9 12h.01M15 12h.01M9.5 15.5h5" /></svg>,
  debug: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><polyline points="4 17 10 11 4 5" /><line x1="12" y1="19" x2="20" y2="19" /></svg>,
  diag: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12" /></svg>,
  settings: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" /></svg>,
};

const NAV_GROUPS: Array<{ title: string; items: NavItem[] }> = [
  {
    title: '工作台',
    items: [{ id: 'overview', label: '总览', icon: ICONS.overview }],
  },
  {
    title: '自动化与 AI',
    items: [
      { id: 'tasks', label: '任务', icon: ICONS.tasks },
      { id: 'targets', label: '作业区', icon: ICONS.targets },
      { id: 'mcp', label: 'AI / MCP', icon: ICONS.mcp },
    ],
  },
  {
    title: '运维与系统',
    items: [
      { id: 'debug', label: '执行调试', icon: ICONS.debug },
      { id: 'diag', label: '诊断', icon: ICONS.diag },
      { id: 'settings', label: '设置与资源', icon: ICONS.settings },
    ],
  },
];

class WorldBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  override componentDidCatch(error: Error) {
    const state = useStore.getState();
    state.setWorldView(false);
    state.toast('error', `3D 无法打开：${error.message || '请检查浏览器的 WebGL 支持'}。已返回控制台。`);
  }
  override render() { return this.state.failed ? null : this.props.children; }
}

function StatusLine() {
  const wsStatus = useStore((s) => s.wsStatus);
  const server = useStore((s) => s.server);
  const inst = useStore((s) => (s.selected ? s.instances[s.selected] : null));
  return (
    <div className="statusline" data-testid="statusline">
      <span><i className={`dot ${wsStatus === 'open' ? 'ready' : 'lost'}`} />后端 {wsStatus === 'open' ? '已连接' : wsStatus === 'connecting' ? '连接中' : '断开'}</span>
      {inst && <span>{inst.config.name} · {versionSpecOf(inst.config.mcVersion).label}{inst.config.adapter === 'forge' ? ' Forge' : ''} · {CONN_LABEL[inst.conn]}</span>}
      <span className="grow" />
      {server && <span>v{server.version} · {server.timezone}</span>}
    </div>
  );
}

function useViewportWidth() {
  const [w, setW] = useState(window.innerWidth);
  useEffect(() => { const f = () => setW(window.innerWidth); window.addEventListener('resize', f); return () => window.removeEventListener('resize', f); }, []);
  return w;
}

function useConsoleShortcuts() {
  useEffect(() => {
    const closeMenus = (target: Element | null) => {
      for (const menu of document.querySelectorAll<HTMLDetailsElement>('.topbar details[open]')) {
        if (!target || !menu.contains(target)) menu.open = false;
      }
    };
    const onPointer = (e: PointerEvent) => closeMenus(e.target instanceof Element ? e.target : null);
    const onKey = (e: KeyboardEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.altKey || e.metaKey || target?.closest('input, textarea, select, [contenteditable], [role="dialog"]')) return;
      const s = useStore.getState();
      const code = keyCodeOf(e);
      if (code === 'Escape' && document.querySelector('.topbar details[open]')) { closeMenus(null); e.preventDefault(); return; }
      if (!s.selected) return;
      if (code === 'Escape' && (s.invOpen || s.pick)) {
        useStore.setState({ invOpen: false, pick: null });
      } else if (code === 'KeyE' && !s.chatOpen) {
        useStore.setState({ invOpen: !s.invOpen, ...(s.invOpen && s.pick?.kind === 'slot' ? { pick: null } : {}) });
        if (!s.invOpen) document.exitPointerLock?.();
      } else if ((code === 'KeyT' || e.key === '/') && !s.invOpen && !s.pick && !s.chatOpen) {
        if (!s.worldView && s.panel !== 'overview') useStore.setState({ panel: 'overview' });
        openChat(e.key === '/' ? '/' : '');
      } else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPointer);
    return () => { window.removeEventListener('keydown', onKey); document.removeEventListener('pointerdown', onPointer); };
  }, []);
}

function ConsoleNav({ panel, onSelect }: { panel: Panel; onSelect: (p: Panel) => void }) {
  const rt = useStore((s) => (s.selected ? s.runtime[s.selected] : undefined));
  const mcp = useStore((s) => (s.selected ? s.mcpState[s.selected] : undefined));
  const targets = useTargets();
  const tasks = useStore((s) => s.tasks);
  const selected = useStore((s) => s.selected);
  const inst = useStore((s) => (s.selected ? s.instances[s.selected] : undefined));
  const setWorldView = useStore((s) => s.setWorldView);
  const myTasks = tasks.filter((t) => t.instanceId === selected).length;
  const activeRun = rt?.taskId && ['running', 'waiting', 'event', 'paused', 'failed'].includes(rt.status);
  const ver = inst ? versionSpecOf(inst.config.mcVersion) : null;
  return (
    <nav className="console-nav" aria-label="主导航">
      <div className="nav-inst-card">
        <div className="nav-inst-head">
          <span className={`dot ${inst?.conn ?? 'disconnected'}`} />
          <span className="nav-inst-title">{inst?.config.name ?? '未选择实例'}</span>
        </div>
        {inst ? (
          <>
            <div className="nav-inst-meta">{inst.config.host}:{inst.config.port}</div>
            <div className="nav-inst-pills">
              {ver && <span className="badge">{ver.label}{inst.config.adapter === 'forge' ? ' Forge' : ''}</span>}
              {inst.config.simulator && <span className="badge sim-tag">模拟器</span>}
            </div>
            <button type="button" className="small nav-inst-cta" onClick={() => setWorldView(true)}>进入 3D 视野</button>
          </>
        ) : (
          <div className="muted" style={{ fontSize: 11.5 }}>请在顶部创建或选择一个实例</div>
        )}
      </div>

      {NAV_GROUPS.map((grp) => (
        <div key={grp.title} className="nav-group">
          <div className="nav-section-label">{grp.title}</div>
          {grp.items.map((item) => (
            <button key={item.id} className="nav-item" aria-pressed={panel === item.id} onClick={() => onSelect(item.id)} data-testid={`tab-${item.id}`}>
              {item.icon}
              <span className="nav-label">{item.label}</span>
              {item.id === 'tasks' && (
                activeRun
                  ? <span className={`dot ${rt!.status}`} style={{ marginLeft: 'auto' }} />
                  : myTasks > 0 ? <span className="nav-meta">{myTasks}</span> : null
              )}
              {item.id === 'targets' && targets.length > 0 && <span className="nav-meta">{targets.length}</span>}
              {item.id === 'mcp' && (
                (mcp?.pendingHelp.length ?? 0) > 0
                  ? <span className="nav-meta">{mcp!.pendingHelp.length}</span>
                  : mcp?.activeTool
                    ? <span className="dot running" style={{ marginLeft: 'auto' }} />
                    : mcp?.locked
                      ? <span className="dot error" style={{ marginLeft: 'auto' }} />
                      : null
              )}
            </button>
          ))}
        </div>
      ))}
    </nav>
  );
}

export function App() {
  const panel = useStore((s) => s.panel);
  const expanded = useStore((s) => s.editorExpanded);
  const invOpen = useStore((s) => s.invOpen);
  const selected = useStore((s) => s.selected);
  const toasts = useStore((s) => s.toasts);
  const pick = useStore((s) => s.pick);
  const worldView = useStore((s) => s.worldView);
  const [sideCollapsed, setCollapsed] = useState(true);
  const savedSide = useStore((s) => s.settings.sideWidth ?? DEFAULT_SIDE);
  const theme = useStore((s) => themeOf(s.settings.theme));

  useEffect(() => { applyTheme(theme); }, [theme]);
  useConsoleShortcuts();

  // Entering 3D from Overview opens full-bleed 3D; entering from an active tool panel keeps that drawer open.
  const prevWorld = useRef(worldView);
  useEffect(() => {
    if (worldView && !prevWorld.current) {
      const s = useStore.getState();
      setCollapsed(s.panel === 'overview' && s.pick?.kind !== 'block');
    }
    prevWorld.current = worldView;
  }, [worldView]);

  const vw = useViewportWidth();
  const [dragW, setDragW] = useState<number | null>(null);
  const dragRef = useRef<{ id: number } | null>(null);
  const more = useRef<HTMLDetailsElement>(null);
  const drawerPanel: Exclude<Panel, 'overview'> = panel === 'overview' ? 'tasks' : panel;
  const sideW = sideCollapsed ? 0 : sideWidthFor(dragW ?? (expanded ? Math.max(EXPANDED_SIDE, savedSide) : savedSide), vw);

  const setSideCollapsed = (collapsed: boolean) => {
    setCollapsed(collapsed);
    if (collapsed && useStore.getState().pick) useStore.setState({ pick: null });
  };
  const openDrawer = (next: Exclude<Panel, 'overview'>) => {
    if (more.current) more.current.open = false;
    useStore.setState({ panel: next });
    setSideCollapsed(false);
  };
  const onSplitDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    dragRef.current = { id: e.pointerId };
    setDragW(sideW);
  };
  const onSplitMove = (e: React.PointerEvent<HTMLDivElement>) => { if (dragRef.current) setDragW(window.innerWidth - e.clientX - 3); };
  const onSplitUp = () => {
    if (!dragRef.current) return;
    dragRef.current = null;
    const w = sideWidthFor(dragW ?? sideW, window.innerWidth);
    setDragW(null);
    useStore.setState({ editorExpanded: false, settings: { ...useStore.getState().settings, sideWidth: w } });
  };

  // Single unified tree keeps visited tool panels (<aside>) & <InventoryWindow /> mounted across Console <-> 3D transitions
  // (preserving block/slot pick callbacks and unsaved drafts), while avoiding eager mount before first visit and pausing
  // background timers/log filtering while hidden.
  const sideHidden = worldView ? sideCollapsed : panel === 'overview';
  const stageHidden = !worldView && panel !== 'overview';
  const visitedPanels = useRef<Set<Exclude<Panel, 'overview'>>>(new Set());
  if (!sideHidden) visitedPanels.current.add(drawerPanel);
  const drawerMounted = !sideHidden || pick !== null || visitedPanels.current.has(drawerPanel);

  return (
    <div className={`app ${worldView ? 'world-mode' : 'console-mode'}`} data-block-picking={pick?.kind === 'block' || undefined} style={{ '--side-w': `${sideW}px` } as React.CSSProperties}>
      <TopBar>
        {worldView && <>
          <button aria-pressed={!sideCollapsed && drawerPanel === 'tasks'} onClick={() => openDrawer('tasks')} data-testid="tab-tasks">任务</button>
          <details className="popover tools-menu" ref={more}>
            <summary data-testid="more-tools">更多</summary>
            <div className="popover-list" aria-label="更多工具">
              {WORLD_TOOLS.map(([k, label]) => (
                <button key={k} aria-pressed={!sideCollapsed && drawerPanel === k} onClick={() => openDrawer(k)} data-testid={`tab-${k}`}>{label}</button>
              ))}
            </div>
          </details>
        </>}
      </TopBar>

      <div
        className={`shell-body ${worldView ? `main${sideCollapsed ? ' side-collapsed' : expanded ? ' expanded' : ''}` : 'console-shell'}`}
        style={worldView ? { gridTemplateColumns: `minmax(0, 1fr) ${sideCollapsed ? '0' : '6'}px ${sideW}px` } : undefined}
      >
        {!worldView && <ConsoleNav panel={panel} onSelect={(p) => useStore.setState({ panel: p })} />}

        <main className="stage" hidden={stageHidden}>
          {worldView ? (
            <>
              <WorldBoundary>
                <Suspense fallback={<div className="overlay-msg"><div role="status">正在加载 3D…</div></div>}>
                  <WorldView />
                </Suspense>
              </WorldBoundary>
              <ChatOverlay key={selected} inline={false} />
            </>
          ) : (
            <div className="overview-grid">
              <ChatOverlay key={selected} inline />
              <ConsoleTools />
            </div>
          )}
        </main>

        <div
          className={`splitter ${dragW !== null ? 'drag' : ''}`}
          hidden={!worldView || sideCollapsed}
          role="separator"
          aria-orientation="vertical"
          title="拖动调整面板宽度"
          onPointerDown={onSplitDown}
          onPointerMove={onSplitMove}
          onPointerUp={onSplitUp}
          onPointerCancel={onSplitUp}
          data-testid="splitter"
          onDoubleClick={() => useStore.setState({ editorExpanded: false, settings: { ...useStore.getState().settings, sideWidth: DEFAULT_SIDE } })}
        />

        <aside className={`side ${worldView ? 'side-drawer' : 'side-full'}`} hidden={sideHidden}>
          {worldView && (
            <div className="panel-header">
              <span className="panel-title">{drawerPanel === 'tasks' ? '任务' : WORLD_TOOLS.find(([k]) => k === drawerPanel)?.[1]}</span>
              <div className="grow" />
              <button className="small ghost" title="展开/收起大窗口" onClick={() => useStore.setState({ editorExpanded: !expanded })}>{expanded ? '⇥' : '⇤'}</button>
              <button className="small ghost" title="收起侧栏" aria-label="收起侧栏" onClick={() => setSideCollapsed(true)}>×</button>
            </div>
          )}
          <div className={`side-body ${!worldView && drawerPanel === 'tasks' ? 'side-body-flush' : !worldView ? 'side-body-page' : ''}`} hidden={sideHidden}>
            {drawerMounted && (drawerPanel === 'tasks' ? <TaskPanel /> : (
              <div className={!worldView ? 'workspace-scroll-inner' : undefined}>
                {drawerPanel === 'targets' && <TargetsPanel />}
                {drawerPanel === 'mcp' && <McpPanel />}
                {drawerPanel === 'debug' && <DebugPanel active={!sideHidden && drawerPanel === 'debug'} />}
                {drawerPanel === 'settings' && <SettingsPanel />}
                {drawerPanel === 'diag' && <DiagPanel active={!sideHidden && drawerPanel === 'diag'} />}
              </div>
            ))}
          </div>
        </aside>

        {invOpen && selected && <InventoryWindow />}
        {pick && (
          <div className="pickbar" data-testid="pickbar">
            选择模式：{pick.purpose}（{pick.kind === 'block' ? '在 3D 中点击方块' : '在容器界面中点击槽位'}）
            <button className="small" onClick={() => useStore.setState({ pick: null })}>完成/取消 (Esc)</button>
          </div>
        )}
      </div>

      {theme === 'ide' && <StatusLine />}
      <div className="toasts" aria-live="polite">{toasts.map((t) => <div key={t.id} className={`toast ${t.level}`}>{t.text}</div>)}</div>
    </div>
  );
}
