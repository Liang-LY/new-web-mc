// Microsoft (official) accounts through prismarine-auth (MIT): device-code sign-in (the user opens
// microsoft.com/link and enters a code; no password ever passes through this app), tokens cached by prismarine-auth
// in the backend data directory, refreshed silently when connecting.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export interface MsaCode { userCode: string; verificationUri: string; directUri: string; expiresAt: number }
export interface MsaResult { token: string; id: string; name: string; skinUrl: string | null; slim: boolean }

/** the parts of prismarine-auth's Authflow used here (a fake one is injected in tests) */
export interface MsaFlow {
  getMinecraftJavaToken(o: { fetchProfile: boolean }): Promise<{ token: string; profile: any }>;
}
export type MsaFactory = (cacheKey: string, cacheDir: string, onCode: (c: { user_code: string; verification_uri: string; expires_in: number }) => void) => MsaFlow;

export const prismarineFactory: MsaFactory = (key, dir, onCode) => {
  const { Authflow, Titles } = require('prismarine-auth');
  // same sign-in settings minecraft-protocol uses for auth: 'microsoft'
  return new Authflow(key, dir, { flow: 'live', authTitle: Titles.MinecraftNintendoSwitch, deviceType: 'Nintendo' }, onCode);
};

export class NeedLogin extends Error {
  constructor() { super('微软账号登录已过期，请在「设置 → 账号」里重新登录'); }
}

function result(r: { token: string; profile: any }): MsaResult {
  const p = r.profile;
  if (!r.token) throw new Error('微软登录没有拿到 Minecraft 令牌');
  if (!p || typeof p.id !== 'string' || typeof p.name !== 'string' || p.error) {
    throw new Error('这个微软账号没有 Minecraft Java 版（或还没有创建游戏名）');
  }
  const skin = Array.isArray(p.skins) ? p.skins.find((s: any) => s?.state === 'ACTIVE' && typeof s.url === 'string') ?? p.skins[0] : null;
  return { token: r.token, id: p.id.replace(/-/g, '').toLowerCase(), name: p.name, skinUrl: typeof skin?.url === 'string' ? skin.url : null, slim: skin?.variant === 'SLIM' };
}

/** interactive sign-in: onCode gets the code to show to the user; resolves when they finished on microsoft.com */
export function msaLogin(factory: MsaFactory, key: string, dir: string, onCode: (c: MsaCode) => void): { done: Promise<MsaResult>; cancel: () => void } {
  let flow: MsaFlow | null = null;
  let cancelled = false;
  const done = (async () => {
    flow = factory(key, dir, (c) => {
      if (cancelled) throw new Error('已取消');
      const code = String(c.user_code).slice(0, 32);
      onCode({ userCode: code, verificationUri: String(c.verification_uri), directUri: `https://www.microsoft.com/link?otc=${encodeURIComponent(code)}`, expiresAt: Date.now() + Number(c.expires_in) * 1000 });
    });
    const r = await flow.getMinecraftJavaToken({ fetchProfile: true });
    if (cancelled) throw new Error('已取消');
    return result(r);
  })();
  return {
    done,
    cancel: () => {
      cancelled = true;
      const m = (flow as any)?.msa;
      if (m && typeof m === 'object') m.polling = false; // stops prismarine-auth's device-code polling loop
    },
  };
}

/** silent token for connecting: cached / refreshed tokens only; if the user has to sign in again -> NeedLogin */
export async function msaToken(factory: MsaFactory, key: string, dir: string): Promise<MsaResult> {
  let needed = false;
  const flow = factory(key, dir, () => { needed = true; throw new NeedLogin(); });
  try {
    return result(await flow.getMinecraftJavaToken({ fetchProfile: true }));
  } catch (e) {
    if (needed || e instanceof NeedLogin) throw new NeedLogin();
    throw e;
  }
}
