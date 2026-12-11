import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PNG } from 'pngjs';
import { checkUrl, domainAllowed } from '../../src/server/auth/net';
import { authenticate, resolveSite, YggError } from '../../src/server/auth/yggdrasil';
import { AccountStore } from '../../src/server/auth/accounts';
import { NeedLogin, type MsaFactory } from '../../src/server/auth/microsoft';
import { normaliseSkin, SkinCache } from '../../src/server/auth/skins';
import { FakeSkinSite, FAKE_USERS, fakeSkin } from '../../src/sim/yggdrasil';

// Evidence class: offline (local fake authlib-injector site on 127.0.0.1; fake Microsoft flow). No real accounts.
let site: FakeSkinSite;
beforeAll(async () => { site = new FakeSkinSite(FAKE_USERS); await site.start(); });
afterAll(async () => { await site.close(); });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'acct-'));
const until = async <T>(f: () => T, what: string, ms = 5000): Promise<NonNullable<T>> => {
  const t0 = Date.now();
  for (;;) { const v = f(); if (v) return v as NonNullable<T>; if (Date.now() - t0 > ms) throw new Error(`timeout: ${what}`); await new Promise((r) => setTimeout(r, 20)); }
};

describe('network policy', () => {
  it('https anywhere, plain http only to this machine, no credentials in URLs', () => {
    expect(checkUrl('littleskin.cn/api/yggdrasil').toString()).toBe('https://littleskin.cn/api/yggdrasil');
    expect(checkUrl('http://127.0.0.1:1234/x').protocol).toBe('http:');
    expect(() => checkUrl('http://example.com/api')).toThrow(/https/);
    expect(() => checkUrl('https://u:p@example.com/')).toThrow(/用户名/);
    expect(() => checkUrl('file:///etc/passwd')).toThrow(/https/);
    expect(domainAllowed('textures.minecraft.net', ['.minecraft.net'])).toBe(true);
    expect(domainAllowed('minecraft.net', ['.minecraft.net'])).toBe(true);
    expect(domainAllowed('evilminecraft.net', ['.minecraft.net'])).toBe(false);
    expect(domainAllowed('a.littleskin.cn', ['littleskin.cn'])).toBe(false);
  });
});

describe('skin site (authlib-injector API)', () => {
  it('finds the API root from the site address (ALI header) and reads the site name', async () => {
    const s = await resolveSite(site.base);
    expect(s).toEqual({ root: site.root, name: '本地测试皮肤站', skinDomains: ['127.0.0.1', 'localhost'] });
    expect((await resolveSite(`${site.root}/`)).root).toBe(site.root);
    await expect(resolveSite(`${site.base}/nothing-here`)).rejects.toThrow(/不是 Yggdrasil|不是 authlib/);
  });

  it('wrong password: a clear error, nothing saved', async () => {
    await expect(authenticate(site.root, 'solo@example.test', 'wrong', 'c1')).rejects.toSatisfy((e: unknown) => e instanceof YggError && e.kind === 'credentials');
    const dir = tmp();
    const store = new AccountStore(dir);
    await expect(store.siteLogin(site.base, 'solo@example.test', 'wrong')).rejects.toThrow(/用户名或密码错误/);
    expect(store.list()).toEqual([]);
  });

  it('login with one role: account saved; tokens stay in the backend file, never in the page view; password never stored', async () => {
    const dir = tmp();
    const store = new AccountStore(dir);
    const r = await store.siteLogin(site.base, 'solo@example.test', 'pass-5678');
    expect(r.accountId).toMatch(/^acc_/);
    const [v] = store.list();
    expect(v).toMatchObject({ type: 'yggdrasil', name: 'SkinSolo', status: 'ok', site: { name: '本地测试皮肤站', root: site.root }, login: 'so***@example.test', hasSkin: true });
    const file = fs.readFileSync(path.join(dir, 'accounts.json'), 'utf8');
    const token = JSON.parse(file).accounts[0].accessToken as string;
    expect(token).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.stringify(store.list())).not.toContain(token);
    expect(JSON.stringify(store.jobList())).not.toContain(token);
    expect(file).not.toContain('pass-5678');
    // the password went to the site's authenticate endpoint only
    expect(site.seenBodies.filter((b) => b.body.includes('pass-5678')).map((b) => b.path)).toEqual(['/api/yggdrasil/authserver/authenticate']);
    // credentials for connecting; survives a backend restart
    const again = new AccountStore(dir);
    const s = await again.session(r.accountId!);
    expect(s).toMatchObject({ name: 'SkinSolo', uuid: site.uuidOf('SkinSolo'), accessToken: token, sessionServer: `${site.root}/sessionserver`, label: '本地测试皮肤站：SkinSolo' });
    expect(s.skin?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/textures\/[0-9a-f]{64}$/);
    expect(s.skinPolicy).toEqual({ domains: ['127.0.0.1', 'localhost', '.minecraft.net', '.mojang.com'], allowLoopback: true });
  });

  it('several roles: the user picks one; the token is bound to it', async () => {
    const store = new AccountStore(tmp());
    const r = await store.siteLogin(site.base, 'multi@example.test', 'pass-1234');
    expect(r.accountId).toBeUndefined();
    expect(r.profiles!.map((p) => p.name)).toEqual(['SkinAlpha', 'SkinBeta']);
    expect(store.jobList()[0]).toMatchObject({ kind: 'site', state: 'choose' });
    const beta = r.profiles!.find((p) => p.name === 'SkinBeta')!;
    const done = await store.selectProfile(r.jobId!, beta.id);
    const s = await store.session(done.accountId);
    expect(s.name).toBe('SkinBeta');
    expect(s.skin?.slim).toBe(true);
    await expect(store.selectProfile(r.jobId!, beta.id)).rejects.toThrow(/已结束/);
  });

  it('expired token is refreshed silently; a revoked login needs the password again (status shown, no endless retries)', async () => {
    const store = new AccountStore(tmp());
    const { accountId } = await store.siteLogin(site.base, 'solo@example.test', 'pass-5678');
    const before = site.stats.refresh;
    site.expireTokens();
    const s = await store.session(accountId!);
    expect(site.stats.refresh).toBe(before + 1);
    expect(s.accessToken).toMatch(/^[0-9a-f]{32}$/);
    site.revokeAll();
    await expect(store.session(accountId!)).rejects.toThrow(/重新输入密码登录/);
    expect(store.list()[0]).toMatchObject({ status: 'relogin' });
    // logging in again updates the same account (same site + role), status back to ok
    await store.siteLogin(site.base, 'solo@example.test', 'pass-5678');
    expect(store.list()).toHaveLength(1);
    expect(store.list()[0]!.status).toBe('ok');
  });

  it('remove: invalidates the token at the site and deletes the account', async () => {
    const store = new AccountStore(tmp());
    const { accountId } = await store.siteLogin(site.base, 'solo@example.test', 'pass-5678');
    const inv = site.stats.invalidate;
    await store.remove(accountId!);
    expect(site.stats.invalidate).toBe(inv + 1);
    expect(store.list()).toEqual([]);
  });
});

describe('Microsoft accounts (fake sign-in flow shaped like prismarine-auth)', () => {
  /** needSignIn: no cached tokens -> the device-code callback runs (like prismarine-auth), then "the user signs in" */
  function fakeFactory(state: { needSignIn: boolean; profile: any; calls: number }): MsaFactory {
    return (_key, _dir, onCode) => ({
      async getMinecraftJavaToken() {
        state.calls++;
        if (state.needSignIn) {
          onCode({ user_code: 'ABCD-1234', verification_uri: 'https://www.microsoft.com/link', expires_in: 900 }); // may throw (silent mode)
          await new Promise((r) => setTimeout(r, 50));
          state.needSignIn = false;
        }
        return { token: 'mc-token-xyz', profile: state.profile };
      },
    });
  }
  const PROFILE = { id: '0123456789abcdef0123456789abcdef', name: 'RealName', skins: [{ id: 's', state: 'ACTIVE', url: 'http://textures.minecraft.net/texture/abc', variant: 'SLIM' }] };

  it('device code shown to the user, then the account is saved (no token in the page view)', async () => {
    const st = { needSignIn: true, profile: PROFILE, calls: 0 };
    const store = new AccountStore(tmp(), fakeFactory(st));
    const jobId = store.startMicrosoft();
    const code = await until(() => store.jobList().find((j) => j.id === jobId && j.state === 'code'), 'code');
    expect(code.code).toMatchObject({ userCode: 'ABCD-1234', verificationUri: 'https://www.microsoft.com/link', directUri: 'https://www.microsoft.com/link?otc=ABCD-1234' });
    const done = await until(() => store.jobList().find((j) => j.id === jobId && j.state === 'done'), 'done');
    expect(store.list()[0]).toMatchObject({ id: done.accountId, type: 'microsoft', name: 'RealName', uuid: '01234567-89ab-cdef-0123-456789abcdef', hasSkin: true });
    expect(JSON.stringify([store.list(), store.jobList()])).not.toContain('mc-token-xyz');
    const s = await store.session(done.accountId!);
    expect(s.sessionServer).toBeUndefined(); // Mojang's session server
    expect(s).toMatchObject({ accessToken: 'mc-token-xyz', skin: { url: 'http://textures.minecraft.net/texture/abc', slim: true }, label: '正版：RealName' });
    expect(s.skinPolicy.allowLoopback).toBe(false);
  });

  it('connecting when the sign-in expired: NeedLogin, status "relogin", no code shown silently', async () => {
    const st = { needSignIn: false, profile: PROFILE, calls: 0 };
    const store = new AccountStore(tmp(), fakeFactory(st));
    const jobId = store.startMicrosoft();
    const done = await until(() => store.jobList().find((j) => j.id === jobId && j.state === 'done'), 'done');
    st.needSignIn = true; // refresh token gone
    await expect(store.session(done.accountId!)).rejects.toBeInstanceOf(NeedLogin);
    expect(store.list()[0]!.status).toBe('relogin');
  });

  it('an account without Minecraft Java: clear error; cancel stops a sign-in', async () => {
    const store = new AccountStore(tmp(), fakeFactory({ needSignIn: true, profile: { error: 'NOT_FOUND' }, calls: 0 }));
    const j1 = store.startMicrosoft();
    const err = await until(() => store.jobList().find((j) => j.id === j1 && j.state === 'error'), 'error');
    expect(err.error).toMatch(/没有 Minecraft Java/);
    const store2 = new AccountStore(tmp(), fakeFactory({ needSignIn: true, profile: PROFILE, calls: 0 }));
    const j2 = store2.startMicrosoft();
    await until(() => store2.jobList().find((j) => j.id === j2 && j.state === 'code'), 'code');
    store2.cancelJob(j2);
    await new Promise((r) => setTimeout(r, 120));
    expect(store2.jobList().find((j) => j.id === j2)!.state).toBe('cancelled');
    expect(store2.list()).toEqual([]);
  });
});

describe('player skins', () => {
  it('normalises: old 64x32 layout gets mirrored left limbs, base layer opaque; non-skins refused', () => {
    const legacy = PNG.sync.read(normaliseSkin(fakeSkin([10, 200, 30], true))!);
    expect([legacy.width, legacy.height]).toEqual([64, 64]);
    const px = (x: number, y: number) => [...legacy.data.subarray((y * 64 + x) * 4, (y * 64 + x) * 4 + 4)];
    expect(px(36, 56)).toEqual([10, 200, 30, 255]); // left arm front (from the right arm)
    expect(px(20, 56)).toEqual([40, 40, 90, 255]); // left leg front (from the right leg)
    expect(normaliseSkin(PNG.sync.write(new PNG({ width: 64, height: 48 })))).toBeNull();
    expect(normaliseSkin(Buffer.from('not a png'))).toBeNull();
  });

  it('fetches only from allowed skin domains; serves the re-encoded image by id', async () => {
    const cache = new SkinCache();
    const s = await new AccountStore(tmp()).siteLogin(site.base, 'solo@example.test', 'pass-5678');
    expect(s.accountId).toBeTruthy();
    const url = `${site.base}/textures/${[...site.profiles.values()].find((p) => p.name === 'SkinSolo')!.skinHash}`;
    const n = site.stats.textures;
    expect(await cache.fetch(url, { domains: ['.minecraft.net'], allowLoopback: false })).toBeNull(); // not allowed: no request
    // (a refusal under one login system's policy must not block the same url for an instance whose policy allows it)
    expect(site.stats.textures).toBe(n);
    const id = await cache.fetch(url, { domains: [], allowLoopback: true });
    expect(id).toMatch(/^[0-9a-f]{24}$/);
    expect(PNG.sync.read(cache.get(id!)!).width).toBe(64);
    expect(await cache.fetch(url, { domains: [], allowLoopback: true })).toBe(id); // cached
    expect(site.stats.textures).toBe(n + 1);
    expect(await cache.fetch('https://evil.example/skin.png', { domains: ['127.0.0.1'], allowLoopback: true })).toBeNull();
  });
});
