import { useRef, useState, type ReactNode } from 'react';
import { useStore } from '../state/store';
import { ws } from '../state/ws';
import { CONN_LABEL, TASK_LABEL } from './labels';
import { ManualControl } from './Console';
import type { InstanceConfig } from '../../shared/types';
import { DEFAULT_MC_VERSION, VERSION_LIST, versionSpecOf, type AdapterKind, type MinecraftVersion } from '../../shared/versions';

export function InstanceDialog({ initial, onClose }: { initial?: InstanceConfig; onClose: () => void }) {
  const [c, setC] = useState<Omit<InstanceConfig, 'id'>>(initial ?? {
    name: '实例' + (useStore.getState().order.length + 1),
    host: '127.0.0.1',
    port: 25565,
    username: 'Player' + Math.floor(Math.random() * 900 + 100),
    auth: 'offline',
    adapter: 'vanilla',
    mcVersion: DEFAULT_MC_VERSION,
    autoReconnect: false,
    reconnectMaxAttempts: 3,
    reconnectBaseDelaySec: 10,
    viewDistance: 6,
    simulator: false,
  });
  const [err, setErr] = useState('');
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const accounts = useStore((s) => s.accounts);
  const accList = accounts?.list ?? [];
  const verSpec = versionSpecOf(c.mcVersion);
  const up = <K extends keyof typeof c>(k: K, v: (typeof c)[K]) => setC({ ...c, [k]: v });

  const save = async () => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setErr('');
    try {
      const { id: _i, ...cfg } = c as InstanceConfig;
      const wireCfg = { ...cfg, mcVersion: verSpec.id };
      if (initial) await ws.req({ type: 'instance.update', instanceId: initial.id, config: wireCfg });
      else {
        const r = await ws.req<InstanceConfig>({ type: 'instance.create', config: wireCfg });
        useStore.getState().select(r.id);
      }
      onClose();
    } catch (e) { setErr((e as Error).message); }
    finally { savingRef.current = false; setSaving(false); }
  };

  return (
    <div className="modal-bg" onKeyDown={(e) => {
      e.stopPropagation();
      if (e.key === 'Escape' && !savingRef.current) { e.preventDefault(); onClose(); }
    }}>
      <form className="modal" role="dialog" aria-modal="true" aria-labelledby="instance-dialog-title" data-testid="instance-dialog" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <h3 id="instance-dialog-title">{initial ? '编辑实例' : '新建实例'}</h3>
        <div className="field"><span>名称</span><input autoFocus value={c.name} onChange={(e) => up('name', e.target.value)} data-testid="inst-name" /></div>
        <div className="field"><span>服务器地址</span><input value={c.host} onChange={(e) => up('host', e.target.value)} data-testid="inst-host" /></div>
        <div className="field"><span>端口</span><input type="number" value={c.port} onChange={(e) => up('port', Number(e.target.value))} data-testid="inst-port" /></div>
        <div className="field"><span>登录方式</span>
          <select value={c.auth} onChange={(e) => {
            if (e.target.value === 'offline') {
              const { accountId: _a, ...rest } = c;
              setC({ ...rest, auth: 'offline' });
            } else {
              const a = accList.find((x) => x.id === c.accountId) ?? accList[0];
              setC({ ...c, auth: 'account', accountId: a?.id, username: a ? a.name.slice(0, 16) : c.username });
            }
          }} data-testid="inst-auth">
            <option value="offline">离线（仅 offline-mode 服务器）</option>
            <option value="account">账号（微软正版 / 皮肤站）</option>
          </select>
        </div>
        {c.auth === 'account' && (
          <div className="field"><span>账号</span>
            {accList.length ? (
              <select value={c.accountId ?? ''} onChange={(e) => { const a = accList.find((x) => x.id === e.target.value); if (a) setC({ ...c, accountId: a.id, username: a.name.slice(0, 16) }); }} data-testid="inst-account">
                {!c.accountId && <option value="">请选择</option>}
                {accList.map((a) => <option key={a.id} value={a.id}>{a.type === 'microsoft' ? '正版' : a.site?.name ?? '皮肤站'}：{a.name}{a.status === 'relogin' ? '（需重新登录）' : ''}</option>)}
                {c.accountId && !accList.some((a) => a.id === c.accountId) && <option value={c.accountId}>（已删除的账号）</option>}
              </select>
            ) : <span className="muted">还没有账号：先到「设置与资源 → 实例与账号」添加</span>}
          </div>
        )}
        <div className="field"><span>用户名</span><input value={c.username} disabled={c.auth === 'account'} title={c.auth === 'account' ? '使用账号的角色名' : ''} onChange={(e) => up('username', e.target.value)} data-testid="inst-user" /></div>
        <div className="muted" style={{ fontSize: 12 }}>{c.auth === 'account'
          ? '连接时后端用保存的登录令牌向微软/皮肤站验证；令牌不会发送到网页。使用皮肤站账号时，服务器需装有 authlib-injector 并指向同一个皮肤站。'
          : '离线登录只能进入 online-mode=false 的服务器（本机/测试环境）。'}</div>
        <div className="field"><span>游戏版本</span>
          <select value={verSpec.id} onChange={(e) => {
            const nextVer = e.target.value as MinecraftVersion;
            const nextSpec = versionSpecOf(nextVer);
            const nextAdapter: AdapterKind = nextSpec.adapters.includes(c.adapter) ? c.adapter : nextSpec.adapters[0]!;
            setC({ ...c, mcVersion: nextVer, adapter: nextAdapter });
          }} data-testid="inst-version">
            {VERSION_LIST.map((v) => <option key={v.id} value={v.id}>{v.label}（{v.note}）</option>)}
          </select>
        </div>
        <div className="field"><span>适配层</span>
          <select value={c.adapter} onChange={(e) => up('adapter', e.target.value as AdapterKind)} data-testid="inst-adapter">
            <option value="vanilla" disabled={!verSpec.adapters.includes('vanilla')}>原版 {verSpec.label}</option>
            <option value="forge" disabled={!verSpec.adapters.includes('forge')}>Forge {verSpec.label}（FML握手）</option>
          </select>
        </div>
        {c.adapter === 'forge' && verSpec.supportsLocalForgeMods && <>
          <div className="field"><span>客户端 Mods 目录</span><input value={c.forgeModsPath ?? ''} onChange={(e) => up('forgeModsPath', e.target.value)} placeholder="整合包根目录或 .minecraft/mods" data-testid="inst-forge-mods-path" /></div>
          <div className="muted" style={{ fontSize: 12 }}>填写你能正常进入该服的 {verSpec.label} 整合包目录；后端仅读取运行时日志、mods.toml 或 mcmod.info，不执行 JAR。若状态 ping 没有 modList / forgeData，将用此清单进行 FML 握手。</div>
        </>}
        <div className="field"><span>自动重连</span>
          <label>
            <span className="inline-group"><input type="checkbox" checked={c.autoReconnect} onChange={(e) => up('autoReconnect', e.target.checked)} />启用</span>
            <span className="inline-group">最多 <input type="number" value={c.reconnectMaxAttempts} onChange={(e) => up('reconnectMaxAttempts', Number(e.target.value))} /> 次</span>
            <span className="inline-group">基础间隔 <input type="number" value={c.reconnectBaseDelaySec} onChange={(e) => up('reconnectBaseDelaySec', Number(e.target.value))} /> 秒（指数退避）</span>
          </label>
        </div>
        <div className="field"><span>视距(区块)</span><input type="number" value={c.viewDistance} onChange={(e) => up('viewDistance', Number(e.target.value))} /></div>
        <div className="field"><span>模拟器实例</span><label><input type="checkbox" checked={c.simulator} onChange={(e) => up('simulator', e.target.checked)} data-testid="inst-sim" />连接本机协议模拟器（界面会明确标注）</label></div>
        {err && <div className="errbar" role="alert">{err}</div>}
        <div className="row modal-actions">
          <button className="primary" type="submit" disabled={saving} data-testid="inst-save">{saving ? '保存中…' : '保存'}</button>
          <button type="button" disabled={saving} onClick={onClose}>取消</button>
          <span className="muted" style={{ fontSize: 12 }}>保存不会自动连接</span>
        </div>
      </form>
    </div>
  );
}

export function TopBar({ children }: { children?: ReactNode }) {
  const order = useStore((s) => s.order);
  const instances = useStore((s) => s.instances);
  const selected = useStore((s) => s.selected);
  const wsStatus = useStore((s) => s.wsStatus);
  const worldView = useStore((s) => s.worldView);
  const setWorldView = useStore((s) => s.setWorldView);
  const invOpen = useStore((s) => s.invOpen);
  const inst = selected ? instances[selected] : undefined;
  const [dlg, setDlg] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const switcher = useRef<HTMLDetailsElement>(null);
  const offline = inst && ['disconnected', 'lost', 'error'].includes(inst.conn);

  const act = async () => {
    if (!inst || pending) return;
    setPending(inst.id);
    try { await ws.req({ type: offline ? 'instance.connect' : 'instance.disconnect', instanceId: inst.id }); }
    catch (e) { useStore.getState().toast('error', (e as Error).message); }
    finally { setPending(null); }
  };

  return (
    <header className="topbar">
      <b className="brand">
        <span className="brand-logo" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 3 4 7.5v9L12 21l8-4.5v-9L12 3Z" />
            <path d="M12 12 4 7.5M12 12l8-4.5M12 12v9" />
          </svg>
        </span>
        new-web-mc
      </b>
      <details className="popover instance-menu" ref={switcher}>
        <summary data-testid="instance-switcher" aria-label="切换实例">
          {inst && <span className={`dot ${inst.conn}`} />}
          <span className="instance-name">{inst?.config.name ?? '选择实例'}</span>
        </summary>
        <div className="popover-list">
          {order.length === 0 && <span className="muted" style={{ padding: '4px 6px' }}>还没有实例</span>}
          {order.map((id) => {
            const i = instances[id];
            if (!i) return null;
            const v = versionSpecOf(i.config.mcVersion).label;
            return (
              <button key={id} className={`inst-tab ${selected === id ? 'sel' : ''}`} aria-current={selected === id ? 'true' : undefined} onClick={() => {
                if (switcher.current) switcher.current.open = false;
                if (selected !== id) useStore.getState().select(id);
              }} data-testid={`inst-tab-${i.config.name}`}>
                <span className={`dot ${i.conn}`} />
                <span style={{ fontWeight: 500 }}>{i.config.name}</span>
                <span className="muted" style={{ fontSize: 11 }}>{v}</span>
                {i.config.simulator && <span className="badge sim-tag">模拟器</span>}
                <span className={`badge s-${i.conn}`} style={{ marginLeft: 'auto' }}>{CONN_LABEL[i.conn]}</span>
                {i.task.taskId && <span className={`badge s-${i.task.status}`}>{TASK_LABEL[i.task.status]}</span>}
              </button>
            );
          })}
        </div>
      </details>
      <button className="small" onClick={() => setDlg(true)} disabled={order.length >= 3} title={order.length >= 3 ? '最多支持 3 个实例' : '新建实例'} data-testid="new-instance">＋ 实例</button>
      {inst && <>
        <span className={`badge s-${inst.conn}`} data-testid="conn-state">{CONN_LABEL[inst.conn]}</span>
        {inst.config.simulator && <span className="badge sim-tag top-sim-tag">模拟器</span>}
        <button className={offline ? 'primary' : undefined} onClick={() => void act()} disabled={wsStatus !== 'open' || pending !== null} data-testid={offline ? 'connect' : 'disconnect'}>
          {offline ? '连接' : '断开'}
        </button>
      </>}
      <div className="grow" />
      {children}
      {!worldView && inst && (
        <>
          <button className="tb-icon-btn" aria-pressed={invOpen} onClick={() => useStore.setState({ invOpen: !invOpen })} data-testid="inv-toggle">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M5 9h14l-1.2 10.5a1.5 1.5 0 0 1-1.5 1.3H7.7a1.5 1.5 0 0 1-1.5-1.3L5 9Z" />
              <path d="M8.5 9V6.5a3.5 3.5 0 0 1 7 0V9" />
            </svg>
            背包
          </button>
          <ManualControl />
        </>
      )}
      {worldView ? (
        <button className="tb-icon-btn" onClick={() => setWorldView(false)} data-testid="close-3d">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M15 18l-6-6 6-6" />
          </svg>
          返回控制台
        </button>
      ) : (
        <button className="primary tb-icon-btn" onClick={() => setWorldView(true)} data-testid="open-3d">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M12 3 4 7.5v9L12 21l8-4.5v-9L12 3Z" />
            <path d="M12 12 4 7.5M12 12l8-4.5M12 12v9" />
          </svg>
          打开 3D
        </button>
      )}
      <span className="topbar-sep" aria-hidden />
      <span className={`badge tb-srv ${wsStatus === 'open' ? 's-ready' : 's-lost'}`}>后端 {wsStatus === 'open' ? '已连接' : wsStatus === 'connecting' ? '连接中' : '断开'}</span>
      <button className="danger tb-icon-btn" disabled={wsStatus !== 'open'} onClick={() => ws.req({ type: 'estop' }).then(() => useStore.getState().toast('warn', '已紧急停止所有实例的任务与手动输入')).catch((e) => useStore.getState().toast('error', e.message))} data-testid="estop">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <polygon points="7.86 2 16.14 2 22 7.86 22 16.14 16.14 22 7.86 22 2 16.14 2 7.86 7.86 2" />
          <line x1="12" y1="8" x2="12" y2="12" />
          <line x1="12" y1="16" x2="12.01" y2="16" />
        </svg>
        紧急停止
      </button>
      {dlg && <InstanceDialog onClose={() => setDlg(false)} />}
    </header>
  );
}
