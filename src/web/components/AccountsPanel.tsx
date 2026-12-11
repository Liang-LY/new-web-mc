import { useEffect, useState } from 'react';
import { useStore } from '../state/store';
import { ws } from '../state/ws';
import type { AccountJobView, AccountView } from '../../shared/types';

// Login accounts. The backend does every sign-in and keeps the tokens; this page only sees names/status.
// Microsoft: device code (the user signs in on microsoft.com; no password here).
// Skin sites (authlib-injector / Yggdrasil): the password is sent once to the backend, which forwards it to the
// site and does not store it.

/** LittleSkin's Yggdrasil API (preset; any other authlib-injector site can be entered as a custom address) */
const LITTLESKIN = 'https://littleskin.cn/api/yggdrasil';

export const accountLabel = (a: AccountView) => `${a.type === 'microsoft' ? '正版' : a.site?.name ?? '皮肤站'}：${a.name}`;

function copy(text: string, done: () => void) {
  const fallback = () => {
    const ta = document.createElement('textarea');
    ta.value = text; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); done(); } catch { /* ignore */ }
    ta.remove();
  };
  if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(done, fallback); else fallback();
}

function Countdown({ until }: { until: number }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  const s = Math.max(0, Math.round((until - now) / 1000));
  return <span className="muted">{s > 0 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')} 内有效` : '已过期，请取消后重试'}</span>;
}

function JobCard({ job }: { job: AccountJobView }) {
  const toast = useStore((s) => s.toast);
  const [copied, setCopied] = useState(false);
  const cancel = () => ws.req({ type: 'account.job.cancel', jobId: job.id }).catch((e) => toast('error', e.message));
  if (job.kind === 'microsoft') {
    return (
      <div className="card col" data-testid={`acct-job-${job.state}`}>
        <b>微软正版登录</b>
        {job.state === 'starting' && <span className="muted">正在向微软请求登录码…</span>}
        {job.state === 'code' && job.code && (
          <>
            <span>1. 打开 <a href={job.code.verificationUri} target="_blank" rel="noopener noreferrer">{job.code.verificationUri}</a>（或 <a href={job.code.directUri} target="_blank" rel="noopener noreferrer">直接打开并自动填码</a>）</span>
            <span>2. 输入下面的代码，用你的微软账号登录并同意授权：</span>
            <div className="row">
              <code style={{ fontSize: 22, letterSpacing: 3, userSelect: 'all' }} data-testid="msa-code">{job.code.userCode}</code>
              <button className="small" onClick={() => copy(job.code!.userCode, () => { setCopied(true); setTimeout(() => setCopied(false), 1500); })}>{copied ? '已复制' : '复制'}</button>
            </div>
            <span className="muted" style={{ fontSize: 12 }}>完成后这里会自动变成“已添加”。密码只在微软网站输入，本程序拿不到。<Countdown until={job.code.expiresAt} /></span>
          </>
        )}
        {job.state === 'done' && <span>已添加账号。</span>}
        {job.state === 'error' && <div className="errbar">{job.error}</div>}
        {job.state === 'cancelled' && <span className="muted">已取消</span>}
        <div className="row"><button className="small" onClick={cancel}>{job.state === 'code' || job.state === 'starting' ? '取消' : '关闭'}</button></div>
      </div>
    );
  }
  return (
    <div className="card col" data-testid={`acct-job-${job.state}`}>
      <b>{job.site?.name ?? '皮肤站'}：选择角色</b>
      {job.state === 'choose' && (
        <div className="row" style={{ flexWrap: 'wrap' }}>
          {(job.profiles ?? []).map((p) => (
            <button key={p.id} onClick={() => ws.req({ type: 'account.site.select', jobId: job.id, profileId: p.id }).then(() => toast('info', `已添加 ${p.name}`)).catch((e) => toast('error', e.message))} data-testid={`acct-profile-${p.name}`}>{p.name}</button>
          ))}
        </div>
      )}
      {job.state === 'done' && <span>已添加账号。</span>}
      {job.state === 'error' && <div className="errbar">{job.error}</div>}
      <div className="row"><button className="small" onClick={cancel}>{job.state === 'choose' ? '取消' : '关闭'}</button></div>
    </div>
  );
}

function SiteLogin({ presetRoot, onDone }: { presetRoot?: string; onDone: () => void }) {
  const toast = useStore((s) => s.toast);
  const [kind, setKind] = useState<'littleskin' | 'custom'>(presetRoot && presetRoot !== LITTLESKIN ? 'custom' : 'littleskin');
  const [url, setUrl] = useState(presetRoot && presetRoot !== LITTLESKIN ? presetRoot : '');
  const [site, setSite] = useState<{ root: string; name: string } | null>(presetRoot && presetRoot !== LITTLESKIN ? { root: presetRoot, name: '已保存的站点' } : null);
  const [login, setLogin] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const root = kind === 'littleskin' ? LITTLESKIN : site?.root ?? '';
  const resolve = async () => {
    setErr(''); setBusy(true); setSite(null);
    try { setSite(await ws.req<{ root: string; name: string }>({ type: 'account.site.resolve', url: url.trim() }, 30000)); } catch (e) { setErr((e as Error).message); }
    setBusy(false);
  };
  const submit = async () => {
    setErr(''); setBusy(true);
    const pw = password;
    setPassword(''); // not kept in the page after sending
    try {
      const r = await ws.req<{ accountId?: string; profiles?: unknown[] }>({ type: 'account.site.login', root, login: login.trim(), password: pw }, 45000);
      toast('info', r.accountId ? '已添加皮肤站账号' : '登录成功，请选择要使用的角色');
      onDone();
    } catch (e) { setErr((e as Error).message); }
    setBusy(false);
  };
  return (
    <div className="card col" data-testid="site-login">
      <div className="field"><span>皮肤站</span>
        <div className="seg">
          <button className={kind === 'littleskin' ? 'active' : ''} onClick={() => { setKind('littleskin'); setErr(''); }} data-testid="site-littleskin">LittleSkin</button>
          <button className={kind === 'custom' ? 'active' : ''} onClick={() => { setKind('custom'); setErr(''); }} data-testid="site-custom">自定义地址</button>
        </div>
      </div>
      {kind === 'custom' && (
        <div className="field"><span>地址</span>
          <div className="row">
            <input style={{ flex: 1 }} value={url} placeholder="皮肤站地址或 authlib-injector API 地址" onChange={(e) => { setUrl(e.target.value); setSite(null); }} data-testid="site-url" />
            <button className="small" onClick={resolve} disabled={busy || !url.trim()} data-testid="site-resolve">检测</button>
          </div>
        </div>
      )}
      {kind === 'custom' && site && <div className="muted" style={{ fontSize: 12 }} data-testid="site-resolved">✓ {site.name}（{site.root}）</div>}
      {kind === 'littleskin' && <div className="muted" style={{ fontSize: 12 }}>{LITTLESKIN}</div>}
      <div className="field"><span>账号</span><input value={login} onChange={(e) => setLogin(e.target.value)} placeholder="邮箱（部分站点也支持角色名）" autoComplete="off" data-testid="site-login-name" /></div>
      <div className="field"><span>密码</span><input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="off" onKeyDown={(e) => { if (e.key === 'Enter' && root && login && password && !busy) void submit(); }} data-testid="site-password" /></div>
      <div className="muted" style={{ fontSize: 12 }}>密码只由后端转发给该皮肤站一次，不会保存；保存的是皮肤站发放的登录令牌（仅后端数据目录）。</div>
      {err && <div className="errbar" data-testid="site-error">{err}</div>}
      <div className="row">
        <button className="primary" onClick={submit} disabled={busy || !root || !login.trim() || !password} data-testid="site-submit">{busy ? '请稍候…' : '登录'}</button>
        <button onClick={onDone}>取消</button>
        {kind === 'custom' && !site && <span className="muted" style={{ fontSize: 12 }}>先点“检测”确认地址</span>}
      </div>
    </div>
  );
}

export function AccountsSection() {
  const accounts = useStore((s) => s.accounts);
  const instances = useStore((s) => s.instances);
  const toast = useStore((s) => s.toast);
  const [siteForm, setSiteForm] = useState<{ root?: string } | null>(null);
  const list = accounts?.list ?? [];
  const jobs = accounts?.jobs ?? [];
  const msaRunning = jobs.some((j) => j.kind === 'microsoft' && (j.state === 'code' || j.state === 'starting'));
  const startMsa = () => ws.req({ type: 'account.msa.start' }).catch((e) => toast('error', e.message));
  const inUse = (id: string) => Object.values(instances).filter((i) => i.config.accountId === id);
  const remove = (a: AccountView) => {
    const users = inUse(a.id);
    if (!confirm(`删除账号“${accountLabel(a)}”？${users.length ? `\n使用它的实例（${users.map((u) => u.config.name).join('、')}）之后需要重新选择登录方式。` : ''}`)) return;
    ws.req({ type: 'account.remove', accountId: a.id }).catch((e) => toast('error', e.message));
  };
  return (
    <div className="card col" data-testid="accounts-section">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <b>登录账号</b>
        <span className="badge">{list.length} 个已保存</span>
      </div>
      {accounts === null && <div className="muted">正在读取…</div>}
      {accounts && list.length === 0 && <div className="muted" style={{ fontSize: 12 }}>还没有账号。离线实例不需要账号；连接正版服务器需要微软账号，authlib-injector 服务器需对应皮肤站账号。</div>}
      {list.map((a) => (
        <div key={a.id} className="card col acct-card" style={{ background: 'var(--list-bg)' }} data-testid={`account-${a.name}`}>
          <div className="row">
            <span className="badge">{a.type === 'microsoft' ? '微软正版' : a.site?.name ?? '皮肤站'}</span>
            <b>{a.name}</b>
            {a.status === 'ok' ? <span className="badge s-ready">可用</span> : <span className="badge s-error" data-testid="account-relogin">需要重新登录</span>}
            <div className="grow" />
            <button className="small danger" onClick={() => remove(a)} data-testid={`account-remove-${a.name}`}>删除</button>
          </div>
          <div className="acct-meta">
            UUID {a.uuid}{a.login ? ` · 登录名 ${a.login}` : ''}{a.site ? ` · ${a.site.root}` : ''} · {a.hasSkin ? '有皮肤' : '默认皮肤'}
            {inUse(a.id).length > 0 && ` · 实例：${inUse(a.id).map((i) => i.config.name).join('、')}`}
          </div>
          {a.status === 'relogin' && (
            <div className="row">
              <span className="muted" style={{ fontSize: 12 }}>{a.statusDetail ?? '登录已失效'}：</span>
              {a.type === 'microsoft'
                ? <button className="small" onClick={startMsa} disabled={msaRunning}>重新登录微软账号</button>
                : <button className="small" onClick={() => setSiteForm({ root: a.site?.root })}>重新输入密码</button>}
            </div>
          )}
        </div>
      ))}
      {jobs.map((j) => <JobCard key={j.id} job={j} />)}
      {siteForm ? <SiteLogin presetRoot={siteForm.root} onDone={() => setSiteForm(null)} /> : (
        <div className="row">
          <button className="small" onClick={startMsa} disabled={msaRunning || !accounts} data-testid="add-msa">添加微软正版账号</button>
          <button className="small" onClick={() => setSiteForm({})} disabled={!accounts} data-testid="add-site">添加皮肤站账号</button>
        </div>
      )}
    </div>
  );
}
