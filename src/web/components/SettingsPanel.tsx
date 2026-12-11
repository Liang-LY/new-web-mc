import { useEffect, useState } from 'react';
import { useStore } from '../state/store';
import { ws } from '../state/ws';
import { InstanceDialog } from './TopBar';
import { world } from '../state/world';
import { AccountsSection } from './AccountsPanel';
import { ResourcesSection } from './ResourcesSection';
import { ManualItemLooksSection, ManualLooksSection } from './ManualLooks';
import { listSkins, onSkinsChange, themeOf, type SkinDefinition, type ThemeId } from '../theme';
import { versionSpecOf } from '../../shared/versions';
import '../styles/settings.css';

export function SettingsPanel() {
  const settings = useStore((s) => s.settings);
  const server = useStore((s) => s.server);
  const wsStatus = useStore((s) => s.wsStatus);
  const inst = useStore((s) => (s.selected ? s.instances[s.selected] : null));
  const toast = useStore((s) => s.toast);
  const [edit, setEdit] = useState(false);
  const setS = (p: Partial<typeof settings>) => {
    const next = { ...settings, ...p };
    useStore.setState({ settings: next });
    ws.send({ type: 'settings.set', renderMode: next.renderMode, viewDistance: next.viewDistance });
  };
  const theme = themeOf(settings.theme);
  const [skins, setSkins] = useState<readonly SkinDefinition[]>(() => listSkins());
  useEffect(() => onSkinsChange(() => setSkins(listSkins())), []);
  const setTheme = (id: ThemeId) => useStore.setState({ settings: { ...useStore.getState().settings, theme: id } });
  const ver = inst ? versionSpecOf(inst.config.mcVersion) : null;

  return (
    <div className="col settings-page">
      <div className="page-head">
        <div>
          <h2>设置与资源</h2>
          <div className="page-sub">管理材质库、实例与登录账号、方块碰撞覆盖及界面显示偏好。</div>
        </div>
      </div>

      <nav className="settings-nav" aria-label="设置分组">
        <a href="#settings-resources">资源</a>
        <a href="#settings-instance">实例与账号</a>
        <a href="#settings-display">显示</a>
        <a href="#settings-system">系统</a>
      </nav>

      <section id="settings-resources" className="col settings-group">
        <ResourcesSection />
        <details className="settings-detail">
          <summary>手动材质与物品外观</summary>
          <div className="col settings-detail-body">
            <ManualLooksSection />
            <ManualItemLooksSection />
          </div>
        </details>
      </section>

      <section id="settings-instance" className="col settings-group">
        <h3>当前实例与账号</h3>
        <div className="settings-bento-2">
          <div className="col">
            {inst && ver ? (
              <div className="card col">
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <b>当前选中实例</b>
                  <span className="badge">{inst.config.adapter === 'forge' ? `Forge/FML (${ver.label})` : `原版 ${ver.label}`}</span>
                </div>
                <div className="kv">
                  <span>名称</span><span><b>{inst.config.name}</b></span>
                  <span>服务器</span><span className="mono">{inst.config.host}:{inst.config.port}</span>
                  <span>登录</span><span data-testid="inst-login">{inst.config.auth === 'account' ? inst.login ?? inst.config.username : `${inst.config.username}（离线）`}</span>
                  <span>自动重连</span><span>{inst.config.autoReconnect ? `开，最多 ${inst.config.reconnectMaxAttempts} 次` : '关'}</span>
                  <span>服务端品牌</span><span>{inst.serverBrand || '—'}</span>
                </div>
                <div className="row">
                  <button onClick={() => setEdit(true)} disabled={inst.conn !== 'disconnected' && inst.conn !== 'lost' && inst.conn !== 'error'} title="断开后才能修改">修改</button>
                  <button className="danger" onClick={() => { if (confirm(`删除实例“${inst.config.name}”及其任务/目标？`)) ws.req({ type: 'instance.delete', instanceId: inst.id }).catch((e) => toast('error', e.message)); }} disabled={inst.conn !== 'disconnected' && inst.conn !== 'lost' && inst.conn !== 'error'}>删除实例</button>
                </div>
              </div>
            ) : <div className="card muted">没有选中的实例</div>}
          </div>
          <div className="col">
            <AccountsSection />
          </div>
        </div>
        {edit && inst && <InstanceDialog initial={inst.config} onClose={() => setEdit(false)} />}
        {inst ? <CollisionSection instanceId={inst.id} marks={inst.config.collisionOverrides} /> : null}
      </section>

      <section id="settings-display" className="col settings-group">
        <h3>外观与皮肤</h3>
        <div className="settings-bento-2">
          <div className="card col" data-testid="theme-picker">
            <div className="theme-grid">
              {skins.map((t) => (
                <button key={t.id} className={`theme-card ${theme === t.id ? 'on' : ''}`} onClick={() => setTheme(t.id)} aria-pressed={theme === t.id} data-testid={`theme-${t.id}`} title={t.desc}>
                  <span className="theme-sw" style={{ background: t.preview.bg }}><i style={{ background: t.preview.panel }} /><i style={{ background: t.preview.accent }} /></span>
                  <span className="row" style={{ justifyContent: 'space-between', gap: 6 }}>
                    <b>{t.name}</b>
                    <span className="badge">{t.appearance === 'dark' ? '深色' : '浅色'}</span>
                  </span>
                </button>
              ))}
            </div>
            <div className="muted" style={{ fontSize: 12 }}>{skins.find((t) => t.id === theme)?.desc} 偏好保存在当前浏览器中。</div>
            <details className="skin-api-box" data-testid="skin-api-card">
              <summary>皮肤扩展接口（Skin API）· 已就绪（已加载 {skins.length} 款）</summary>
              <div className="col skin-api-body">
                <div className="muted" style={{ fontSize: 12 }}>
                  当前已预留标准皮肤插件接口：调用 <code className="mono">window.__mcSkins.register(&#123; id, name, appearance, preview, tokens, customCss &#125;)</code> 即可热插拔注册新皮肤并覆盖全站语义令牌（<code className="mono">--bg</code>、<code className="mono">--panel</code>、<code className="mono">--accent</code>、<code className="mono">--hud-bg</code>、<code className="mono">--inv-bg</code> 等）。
                </div>
                <pre className="skin-api-code">{`window.__mcSkins?.register({
  id: 'custom-skin',
  name: '自定义皮肤',
  desc: '仅通过语义 CSS 令牌定制全站外观',
  appearance: 'dark',
  preview: { bg: '#0b0e14', panel: '#151a24', accent: '#6366f1' },
  tokens: { '--accent': '#38bdf8', '--hud-bg': 'rgba(10, 15, 28, 0.78)' },
});`}</pre>
              </div>
            </details>
          </div>
          <div className="card col">
            <b>3D 渲染与视距偏好</b>
            <div className="field">
              <span>视距（区块）</span>
              <div className="row">
                <input type="range" min={2} max={12} value={settings.viewDistance} onChange={(e) => setS({ viewDistance: Number(e.target.value) })} data-testid="view-distance" />
                <span className="mono">{settings.viewDistance}</span>
              </div>
            </div>
            <div className="field">
              <span>渲染模式</span>
              <div className="seg">
                <button className={settings.renderMode === 'fluid' ? 'active' : ''} onClick={() => setS({ renderMode: 'fluid' })}>流畅优先</button>
                <button className={settings.renderMode === 'locked' ? 'active' : ''} onClick={() => setS({ renderMode: 'locked' })}>锁定画质</button>
              </div>
            </div>
            <div className="muted" style={{ fontSize: 12 }}>流畅优先：帧时间过长时自动降低渲染分辨率（0.6–1.0×）。锁定画质：固定分辨率。视距只影响浏览器显示，不改变服务器视距。</div>
          </div>
        </div>
      </section>

      <section id="settings-system" className="col settings-group">
        <h3>系统与后端</h3>
        <div className="settings-kpi-grid">
          <div className="settings-kpi-tile">
            <span className="k">服务版本</span>
            <span className="v mono">{server?.version ?? '—'}</span>
          </div>
          <div className="settings-kpi-tile">
            <span className="k">运行模式</span>
            <span className="v">{server?.mode ?? '—'}</span>
          </div>
          <div className="settings-kpi-tile">
            <span className="k">定时时区</span>
            <span className="v mono">{server?.timezone ?? '—'}</span>
          </div>
          <div className="settings-kpi-tile">
            <span className="k">连接状态</span>
            <span className="v">
              <span className={`badge ${wsStatus === 'open' ? 's-ready' : 's-lost'}`}>
                {wsStatus === 'open' ? '已连接' : wsStatus === 'connecting' ? '连接中' : '断开'}
              </span>
            </span>
          </div>
        </div>
      </section>
    </div>
  );
}

type Mark = 'full' | 'none';
const EMPTY_MARKS: Record<string, Mark> = {};

function CollisionSection({ instanceId, marks = EMPTY_MARKS }: { instanceId: string; marks?: Record<string, Mark> }) {
  const toast = useStore((s) => s.toast);
  const [tick, setTick] = useState(0);
  const [filter, setFilter] = useState('');
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | null = null;
    const off = world.on((ev) => { if ((ev.t === 'blockinfo' || ev.t === 'reset') && !t) t = setTimeout(() => { t = null; setTick((n) => n + 1); }, 500); });
    return () => { off(); if (t) clearTimeout(t); };
  }, []);
  void tick;
  const rows = new Map<string, string>();
  for (const i of world.info.values()) if (i.csrc && !rows.has(i.reg)) rows.set(i.reg, i.name);
  for (const r of Object.keys(marks)) if (!rows.has(r)) rows.set(r, r);
  const f = filter.trim().toLowerCase();
  const list = [...rows].filter(([r, n]) => !f || r.toLowerCase().includes(f) || n.toLowerCase().includes(f)).sort((a, b) => a[0].localeCompare(b[0]));
  const set = (reg: string, mode: Mark | 'auto') => ws.req({ type: 'blocks.collision', instanceId, reg, mode }).catch((e) => toast('error', (e as Error).message));
  return (
    <>
      <h3>方块碰撞（mod 方块）</h3>
      <div className="card col" data-testid="collision-section">
        <div className="muted" style={{ fontSize: 12 }}>mod 方块没有碰撞数据，默认按实心整块处理（可以站在上面、不能穿过）。电线/管道/面板/植物这类实际可以穿过或不满一格的方块，可以标记为“可穿过”。只影响本实例的移动和寻路，立即生效并保存。</div>
        {rows.size > 8 && <input placeholder="筛选名称或注册名" value={filter} onChange={(e) => setFilter(e.target.value)} data-testid="collision-filter" />}
        {rows.size === 0 && <WorldDataHint />}
        <div className="col scrolllist" data-testid="collision-list">
          {list.map(([reg, name]) => {
            const m = marks[reg];
            return (
              <div key={reg} className="row" style={{ fontSize: 12, alignItems: 'center' }} data-testid="collision-row" data-reg={reg}>
                <div style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={reg}>
                  {name}{name !== reg && <span className="muted"> {reg}</span>}
                </div>
                <span className="muted" data-testid="collision-state">{m === 'none' ? '可穿过（已标记）' : m === 'full' ? '实心（已标记）' : '实心（默认）'}</span>
                <div className="seg">
                  <button className={m !== 'none' ? 'active' : ''} onClick={() => void set(reg, 'full')} data-testid="collision-full">实心</button>
                  <button className={m === 'none' ? 'active' : ''} onClick={() => void set(reg, 'none')} data-testid="collision-none">可穿过</button>
                </div>
                {m && <button className="small" onClick={() => void set(reg, 'auto')} title="取消标记（恢复默认：实心）" data-testid="collision-auto">默认</button>}
              </div>
            );
          })}
        </div>
      </div>
    </>
  );
}

function WorldDataHint() {
  const open = useStore((s) => s.worldView);
  return <div className="row muted" style={{ fontSize: 12 }}>{open ? '已加载区域里还没有 mod 方块。' : <>打开 3D 后可识别周围的 mod 方块。 <button className="small" onClick={() => useStore.getState().setWorldView(true)}>打开 3D</button></>}</div>;
}
