// Login accounts (Microsoft / third-party skin site). Backend-only: tokens live in <data>/accounts.json and
// <data>/auth/msa/<key>/ (prismarine-auth cache); the page only ever gets AccountView (no tokens, no cache keys).
// Passwords are forwarded to the skin site once at login and never stored.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type { AccountJobView, AccountView } from '../../shared/types.js';
import { JsonStore } from '../store/persist.js';
import { logger } from '../diag/log.js';
import { MOJANG_SKIN_DOMAINS, isLoopback } from './net.js';
import * as ygg from './yggdrasil.js';
import { msaLogin, msaToken, prismarineFactory, NeedLogin, type MsaFactory, type MsaResult } from './microsoft.js';
import type { SkinPolicy } from './skins.js';

export const MAX_ACCOUNTS = 20;
const JOB_TTL = 10 * 60 * 1000;

interface StoredAccount {
  id: string;
  type: 'microsoft' | 'yggdrasil';
  name: string;
  uuid: string; // 32 hex, no dashes
  addedAt: number;
  status: 'ok' | 'relogin';
  statusDetail?: string;
  skin?: { url: string; slim: boolean } | null;
  /** microsoft: prismarine-auth cache folder name under auth/msa */
  msaKey?: string;
  /** yggdrasil */
  site?: ygg.SiteInfo;
  login?: string;
  accessToken?: string;
  clientToken?: string;
}

/** what an instance needs to log in with an account */
export interface Session {
  accountId: string;
  type: 'microsoft' | 'yggdrasil';
  name: string;
  uuid: string;
  accessToken: string;
  /** join endpoint root (undefined = Mojang's) */
  sessionServer?: string;
  skinPolicy: SkinPolicy;
  skin: { url: string; slim: boolean } | null;
  label: string;
}

interface Job { view: AccountJobView; cancel?: () => void; pending?: { site: ygg.SiteInfo; login: string; accessToken: string; clientToken: string } }

const mask = (s: string) => {
  const at = s.indexOf('@');
  const head = at > 0 ? s.slice(0, at) : s;
  const shown = head.length <= 2 ? head.slice(0, 1) : head.slice(0, 2);
  return `${shown}***${at > 0 ? s.slice(at) : ''}`.slice(0, 80);
};
const dashed = (u: string) => u.replace(/^(\w{8})(\w{4})(\w{4})(\w{4})(\w{12})$/, '$1-$2-$3-$4-$5');
export { dashed as dashedUuid };

export class AccountStore extends EventEmitter {
  private store: JsonStore<{ version: 1; accounts: StoredAccount[] }>;
  private accounts: StoredAccount[];
  private jobs = new Map<string, Job>();
  private locks = new Map<string, Promise<unknown>>();
  readonly msaDir: string;

  constructor(private dataDir: string, private msaFactory: MsaFactory = prismarineFactory) {
    super();
    this.store = new JsonStore(path.join(dataDir, 'accounts.json'), () => ({ version: 1 as const, accounts: [] }));
    this.msaDir = path.join(dataDir, 'auth', 'msa');
    let loaded: StoredAccount[] = [];
    try { loaded = this.store.load().accounts ?? []; } catch (e) { logger.error('auth', (e as Error).message); }
    this.accounts = loaded.filter((a) => a && typeof a.id === 'string' && (a.type === 'microsoft' || a.type === 'yggdrasil') && /^[0-9a-f]{32}$/.test(a.uuid));
  }

  // ------------------------------------------------------------------ views
  list(): AccountView[] {
    return this.accounts.map((a) => ({
      id: a.id, type: a.type, name: a.name, uuid: dashed(a.uuid), addedAt: a.addedAt, status: a.status, statusDetail: a.statusDetail,
      site: a.site ? { name: a.site.name, root: a.site.root } : undefined, login: a.login ? mask(a.login) : undefined, hasSkin: !!a.skin,
    }));
  }
  jobList(): AccountJobView[] {
    const now = Date.now();
    for (const [id, j] of this.jobs) if (j.view.state !== 'code' && j.view.state !== 'starting' && now - j.view.startedAt > JOB_TTL) this.jobs.delete(id);
    return [...this.jobs.values()].map((j) => j.view);
  }
  has(id: string) { return this.accounts.some((a) => a.id === id); }
  labelOf(id: string): string | null {
    const a = this.accounts.find((x) => x.id === id);
    return a ? `${a.type === 'microsoft' ? '正版' : a.site?.name ?? '皮肤站'}：${a.name}` : null;
  }

  private save() {
    this.store.save({ version: 1, accounts: this.accounts });
    try { fs.chmodSync(path.join(this.dataDir, 'accounts.json'), 0o600); } catch { /* not supported (Windows ACLs) */ }
    this.emit('changed');
  }
  private changedJobs() { this.emit('changed'); }

  private upsert(a: Omit<StoredAccount, 'id' | 'addedAt'>): StoredAccount {
    const same = this.accounts.find((x) => x.type === a.type && x.uuid === a.uuid && (a.type === 'microsoft' || x.site?.root === a.site?.root));
    if (same) {
      if (same.msaKey && a.msaKey && same.msaKey !== a.msaKey) this.dropMsaCache(same.msaKey);
      Object.assign(same, a, { status: 'ok', statusDetail: undefined });
      this.save();
      return same;
    }
    if (this.accounts.length >= MAX_ACCOUNTS) throw new Error(`最多保存 ${MAX_ACCOUNTS} 个账号，请先删除不用的`);
    const acc: StoredAccount = { ...a, id: `acc_${crypto.randomBytes(5).toString('hex')}`, addedAt: Date.now() };
    this.accounts.push(acc);
    this.save();
    return acc;
  }

  private dropMsaCache(key: string) {
    if (!/^[0-9a-f]{16}$/.test(key)) return;
    fs.rmSync(path.join(this.msaDir, key), { recursive: true, force: true });
  }

  // ------------------------------------------------------------------ Microsoft
  startMicrosoft(): string {
    if ([...this.jobs.values()].some((j) => j.view.kind === 'microsoft' && (j.view.state === 'code' || j.view.state === 'starting'))) throw new Error('已有一个微软登录在进行中');
    const jobId = `job_${crypto.randomBytes(5).toString('hex')}`;
    const key = crypto.randomBytes(8).toString('hex');
    const dir = path.join(this.msaDir, key);
    fs.mkdirSync(dir, { recursive: true });
    const job: Job = { view: { id: jobId, kind: 'microsoft', state: 'starting', startedAt: Date.now() } };
    this.jobs.set(jobId, job);
    const run = msaLogin(this.msaFactory, key, dir, (code) => { job.view = { ...job.view, state: 'code', code }; this.changedJobs(); });
    job.cancel = run.cancel;
    run.done.then((r: MsaResult) => {
      if (job.view.state === 'cancelled') { this.dropMsaCache(key); return; }
      const acc = this.upsert({ type: 'microsoft', name: r.name, uuid: r.id, status: 'ok', msaKey: key, skin: r.skinUrl ? { url: r.skinUrl, slim: r.slim } : null });
      job.view = { ...job.view, state: 'done', code: undefined, accountId: acc.id };
      logger.info('auth', `微软账号已登录：${r.name}`);
      this.changedJobs();
    }).catch((e: Error) => {
      this.dropMsaCache(key);
      if (job.view.state === 'cancelled') return;
      job.view = { ...job.view, state: 'error', code: undefined, error: e.message.slice(0, 300) };
      logger.warn('auth', `微软登录失败：${e.message}`);
      this.changedJobs();
    });
    this.changedJobs();
    return jobId;
  }

  cancelJob(jobId: string) {
    const j = this.jobs.get(jobId);
    if (!j) throw new Error('登录任务不存在');
    if (j.view.state === 'done' || j.view.state === 'error') { this.jobs.delete(jobId); this.changedJobs(); return; }
    j.view = { ...j.view, state: 'cancelled', code: undefined, profiles: undefined };
    j.cancel?.();
    j.pending = undefined;
    this.changedJobs();
  }

  // ------------------------------------------------------------------ skin sites
  resolveSite(url: string) { return ygg.resolveSite(url); }

  /** log in to a skin site; several roles -> returns a job to choose one (selectProfile) */
  async siteLogin(rootInput: string, login: string, password: string): Promise<{ accountId?: string; jobId?: string; profiles?: ygg.YggProfile[] }> {
    const site = await ygg.resolveSite(rootInput); // resolved again here: never trust the page's copy
    const clientToken = crypto.randomUUID().replace(/-/g, '');
    const r = await ygg.authenticate(site.root, login, password, clientToken);
    if (r.selected) return { accountId: (await this.finishSite(site, login, r.accessToken, r.clientToken, r.selected)).id };
    if (!r.profiles.length) throw new Error('这个皮肤站账号下还没有角色，请先在皮肤站创建角色');
    if (r.profiles.length === 1) {
      const f = await ygg.refresh(site.root, r.accessToken, r.clientToken, r.profiles[0]);
      return { accountId: (await this.finishSite(site, login, f.accessToken, r.clientToken, f.selected ?? r.profiles[0]!)).id };
    }
    const jobId = `job_${crypto.randomBytes(5).toString('hex')}`;
    this.jobs.set(jobId, {
      view: { id: jobId, kind: 'site', state: 'choose', site: { name: site.name, root: site.root }, profiles: r.profiles, startedAt: Date.now() },
      pending: { site, login, accessToken: r.accessToken, clientToken: r.clientToken },
    });
    this.changedJobs();
    return { jobId, profiles: r.profiles };
  }

  async selectProfile(jobId: string, profileId: string): Promise<{ accountId: string }> {
    const j = this.jobs.get(jobId);
    if (!j?.pending || j.view.state !== 'choose') throw new Error('登录任务不存在或已结束，请重新登录');
    const p = j.view.profiles?.find((x) => x.id === profileId);
    if (!p) throw new Error('没有这个角色');
    const { site, login, accessToken, clientToken } = j.pending;
    const f = await ygg.refresh(site.root, accessToken, clientToken, p);
    const acc = await this.finishSite(site, login, f.accessToken, clientToken, f.selected ?? p);
    j.pending = undefined;
    j.view = { ...j.view, state: 'done', profiles: undefined, accountId: acc.id };
    this.changedJobs();
    return { accountId: acc.id };
  }

  private async finishSite(site: ygg.SiteInfo, login: string, accessToken: string, clientToken: string, p: ygg.YggProfile) {
    const skin = await this.siteSkin(site, p.id).catch(() => null);
    const acc = this.upsert({ type: 'yggdrasil', name: p.name, uuid: p.id, status: 'ok', site, login: login.slice(0, 120), accessToken, clientToken, skin });
    logger.info('auth', `皮肤站账号已登录：${site.name} / ${p.name}`);
    return acc;
  }

  private async siteSkin(site: ygg.SiteInfo, uuid: string): Promise<{ url: string; slim: boolean } | null> {
    const t = await ygg.profileSkin(`${site.root}/sessionserver`, uuid);
    return t ? { url: t.skinUrl, slim: t.slim } : null;
  }

  // ------------------------------------------------------------------ common
  async remove(id: string) {
    const a = this.accounts.find((x) => x.id === id);
    if (!a) throw new Error('账号不存在');
    this.accounts = this.accounts.filter((x) => x !== a);
    this.save();
    if (a.type === 'yggdrasil' && a.site && a.accessToken && a.clientToken) await ygg.invalidate(a.site.root, a.accessToken, a.clientToken);
    if (a.msaKey) this.dropMsaCache(a.msaKey);
    logger.info('auth', `已删除账号 ${a.name}`);
  }

  /** credentials for connecting (refreshed if needed); serialised per account */
  session(id: string): Promise<Session> {
    const prev = this.locks.get(id) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(() => this.sessionNow(id));
    this.locks.set(id, next);
    void next.finally(() => { if (this.locks.get(id) === next) this.locks.delete(id); }).catch(() => undefined);
    return next;
  }

  private markRelogin(a: StoredAccount, detail: string) {
    a.status = 'relogin';
    a.statusDetail = detail;
    this.save();
  }

  private async sessionNow(id: string): Promise<Session> {
    const a = this.accounts.find((x) => x.id === id);
    if (!a) throw new Error('实例使用的账号已被删除，请在实例设置里重新选择登录方式');
    if (a.type === 'microsoft') {
      let r: MsaResult;
      try {
        r = await msaToken(this.msaFactory, a.msaKey!, path.join(this.msaDir, a.msaKey!));
      } catch (e) {
        if (e instanceof NeedLogin) { this.markRelogin(a, '登录已过期'); }
        throw e;
      }
      if (r.id !== a.uuid) throw new Error('微软账号返回的角色与保存的不一致，请删除后重新登录');
      const skin = r.skinUrl ? { url: r.skinUrl, slim: r.slim } : null;
      if (r.name !== a.name || a.status !== 'ok' || JSON.stringify(skin) !== JSON.stringify(a.skin ?? null)) { a.name = r.name; a.skin = skin; a.status = 'ok'; a.statusDetail = undefined; this.save(); }
      return { accountId: a.id, type: a.type, name: a.name, uuid: a.uuid, accessToken: r.token, skinPolicy: { domains: MOJANG_SKIN_DOMAINS, allowLoopback: false }, skin, label: `正版：${a.name}` };
    }
    const site = a.site!;
    try {
      let ok = await ygg.validate(site.root, a.accessToken!, a.clientToken!);
      if (!ok) {
        const f = await ygg.refresh(site.root, a.accessToken!, a.clientToken!);
        a.accessToken = f.accessToken;
        if (f.selected && f.selected.id !== a.uuid) throw new Error('皮肤站返回的角色与保存的不一致，请重新登录');
        if (f.selected) a.name = f.selected.name;
        ok = true;
      }
      const skin = await this.siteSkin(site, a.uuid).catch(() => a.skin ?? null);
      a.skin = skin;
      if (a.status !== 'ok') { a.status = 'ok'; a.statusDetail = undefined; }
      this.save();
    } catch (e) {
      if (e instanceof ygg.YggError && (e.kind === 'token' || e.kind === 'credentials')) {
        this.markRelogin(a, '登录已失效');
        throw new Error(`皮肤站「${site.name}」的登录已失效，请在「设置 → 账号」里重新输入密码登录`);
      }
      throw e;
    }
    const loop = isLoopback(new URL(site.root));
    return {
      accountId: a.id, type: a.type, name: a.name, uuid: a.uuid, accessToken: a.accessToken!, sessionServer: `${site.root}/sessionserver`,
      skinPolicy: { domains: [...site.skinDomains, ...MOJANG_SKIN_DOMAINS], allowLoopback: loop }, skin: a.skin ?? null, label: `${site.name}：${a.name}`,
    };
  }
}
