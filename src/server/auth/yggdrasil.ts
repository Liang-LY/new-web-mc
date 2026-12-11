// Client for third-party skin sites that speak the authlib-injector Yggdrasil API (Blessing Skin, LittleSkin, ...).
// Spec: https://github.com/yushijinhun/authlib-injector/wiki (API root, ALI header, authserver/sessionserver).
// Passwords are only forwarded to the site during login and never stored.
import { checkUrl, http, parseJson, NetError, type HttpResult } from './net.js';

export interface SiteInfo { root: string; name: string; skinDomains: string[] }
export interface YggProfile { id: string; name: string }

export const LITTLESKIN_ROOT = 'https://littleskin.cn/api/yggdrasil';

const UUID_RE = /^[0-9a-f]{32}$/;
const NAME_RE = /^[A-Za-z0-9_\u4e00-\u9fa5]{1,16}$/; // login name (max 16 in the protocol; some sites allow CJK)

export class YggError extends NetError {
  constructor(msg: string, public kind: 'credentials' | 'token' | 'site' | 'other' = 'other') { super(msg); }
}

const strip = (s: string) => s.replace(/\/+$/, '');

/** a site address (home page or API root) -> API root, via the ALI header (X-Authlib-Injector-API-Location) */
export async function resolveSite(input: string): Promise<SiteInfo> {
  let url = checkUrl(input).toString();
  let res: HttpResult | null = null;
  for (let hop = 0; hop < 4; hop++) {
    res = await http(url, { maxBytes: 512 * 1024, accept: 'application/json, text/html' });
    const loc = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    const ali = res.headers.get('x-authlib-injector-api-location');
    const next = loc ? new URL(loc, url).toString() : ali && new URL(ali, url).toString() !== url ? new URL(ali, url).toString() : null;
    if (!next) break;
    if (loc && hop === 3) throw new YggError('跳转次数过多', 'site');
    url = checkUrl(next).toString(); // every hop is checked again
    res = null;
  }
  if (!res) res = await http(url, { maxBytes: 512 * 1024 });
  if (res.status !== 200) throw new YggError(`${new URL(url).host} 不是 Yggdrasil 接口（HTTP ${res.status}）`, 'site');
  let meta: any;
  try { meta = parseJson(res); } catch { throw new YggError('这个地址不是 authlib-injector 接口（返回的不是 JSON；请填写皮肤站地址或它的 API 地址）', 'site'); }
  if (!meta || typeof meta !== 'object' || (!meta.meta && !Array.isArray(meta.skinDomains))) throw new YggError('这个地址不是 authlib-injector 接口（没有 meta / skinDomains）', 'site');
  const name = typeof meta.meta?.serverName === 'string' && meta.meta.serverName.trim() ? meta.meta.serverName.trim().slice(0, 60) : new URL(url).host;
  const skinDomains = (Array.isArray(meta.skinDomains) ? meta.skinDomains : []).filter((d: unknown): d is string => typeof d === 'string' && /^\.?[a-z0-9.-]{1,253}$/i.test(d)).slice(0, 32);
  return { root: strip(url), name, skinDomains };
}

async function call(root: string, path: string, body: unknown): Promise<HttpResult> {
  return http(`${strip(root)}/authserver/${path}`, { method: 'POST', json: body, maxBytes: 128 * 1024 });
}

function fail(r: HttpResult, what: string): never {
  let j: any = null;
  try { j = parseJson(r); } catch { /* not json */ }
  const err = typeof j?.error === 'string' ? j.error : '';
  const msg = typeof j?.errorMessage === 'string' ? j.errorMessage.slice(0, 200) : '';
  if (err === 'ForbiddenOperationException') {
    if (/token/i.test(msg)) throw new YggError('登录已失效，需要重新输入密码登录', 'token');
    throw new YggError(`用户名或密码错误${msg ? `（${msg}）` : ''}`, 'credentials');
  }
  if (r.status === 429) throw new YggError('皮肤站限制了请求频率，请稍后再试', 'site');
  throw new YggError(`${what}失败：HTTP ${r.status}${err ? ` ${err}` : ''}${msg ? ` ${msg}` : ''}`, 'site');
}

function profile(p: any): YggProfile | null {
  if (!p || typeof p.id !== 'string' || typeof p.name !== 'string') return null;
  const id = p.id.replace(/-/g, '').toLowerCase();
  if (!UUID_RE.test(id) || !NAME_RE.test(p.name)) return null;
  return { id, name: p.name };
}

export interface AuthResult { accessToken: string; clientToken: string; profiles: YggProfile[]; selected: YggProfile | null }

export async function authenticate(root: string, username: string, password: string, clientToken: string): Promise<AuthResult> {
  const r = await call(root, 'authenticate', { agent: { name: 'Minecraft', version: 1 }, username, password, clientToken, requestUser: false });
  if (r.status !== 200) fail(r, '登录');
  const j = parseJson(r);
  if (typeof j?.accessToken !== 'string' || !j.accessToken) throw new YggError('皮肤站没有返回令牌', 'site');
  const profiles = (Array.isArray(j.availableProfiles) ? j.availableProfiles : []).map(profile).filter((p: YggProfile | null): p is YggProfile => !!p).slice(0, 50);
  return { accessToken: j.accessToken, clientToken: typeof j.clientToken === 'string' ? j.clientToken : clientToken, profiles, selected: profile(j.selectedProfile) };
}

/** new access token (optionally binding a profile, for accounts with several roles) */
export async function refresh(root: string, accessToken: string, clientToken: string, select?: YggProfile): Promise<{ accessToken: string; selected: YggProfile | null }> {
  const r = await call(root, 'refresh', { accessToken, clientToken, requestUser: false, ...(select ? { selectedProfile: select } : {}) });
  if (r.status !== 200) fail(r, '刷新登录');
  const j = parseJson(r);
  if (typeof j?.accessToken !== 'string' || !j.accessToken) throw new YggError('皮肤站没有返回令牌', 'site');
  return { accessToken: j.accessToken, selected: profile(j.selectedProfile) };
}

export async function validate(root: string, accessToken: string, clientToken: string): Promise<boolean> {
  const r = await call(root, 'validate', { accessToken, clientToken });
  if (r.status === 204 || r.status === 200) return true;
  if (r.status === 403 || r.status === 401) return false;
  fail(r, '检查登录');
}

export async function invalidate(root: string, accessToken: string, clientToken: string): Promise<void> {
  await call(root, 'invalidate', { accessToken, clientToken }).catch(() => undefined);
}

/** the "textures" property value (base64 JSON) -> skin url + model */
export function decodeTextures(value: string): { skinUrl: string; slim: boolean } | null {
  try {
    const j = JSON.parse(Buffer.from(value, 'base64').toString('utf8'));
    const s = j?.textures?.SKIN;
    if (!s || typeof s.url !== 'string' || s.url.length > 500) return null;
    return { skinUrl: s.url, slim: s.metadata?.model === 'slim' };
  } catch { return null; }
}

/** skin of a profile from a session server (<root>/sessionserver or Mojang's) */
export async function profileSkin(sessionRoot: string, uuid: string): Promise<{ skinUrl: string; slim: boolean } | null> {
  const r = await http(`${strip(sessionRoot)}/session/minecraft/profile/${uuid}?unsigned=true`, { maxBytes: 64 * 1024 });
  if (r.status !== 200) return null;
  const j = parseJson(r);
  const t = Array.isArray(j?.properties) ? j.properties.find((p: any) => p?.name === 'textures' && typeof p.value === 'string') : null;
  return t ? decodeTextures(t.value) : null;
}
