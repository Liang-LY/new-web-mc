import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PNG } from 'pngjs';
import { startHarness, until, type Harness } from './harness';
import { FakeSkinSite, FAKE_USERS } from '../../src/sim/yggdrasil';

// Evidence class: simulator. The simulator runs in online mode and verifies every login at a local fake
// authlib-injector skin site (hasJoined), like a server started with authlib-injector. No real accounts/servers.
let site: FakeSkinSite;
let h: Harness;
beforeAll(async () => {
  site = new FakeSkinSite(FAKE_USERS);
  await site.start();
  h = await startHarness({ forge: true, sessionServer: `${site.root}/sessionserver` });
});
afterAll(async () => { await h?.close(); await site?.close(); });

describe('online-mode login through a skin site', () => {
  it('an offline instance is refused by the online server', async () => {
    const cfg = h.mgr.create({
      name: 'Off', host: '127.0.0.1', port: h.sim.opt.port, username: 'Offliner', auth: 'offline', adapter: 'forge',
      autoReconnect: true, reconnectMaxAttempts: 3, reconnectBaseDelaySec: 2, viewDistance: 4, simulator: true,
    });
    const { inst } = h.mgr.get(cfg.id);
    await inst.connect();
    await until(() => inst.conn === 'lost' || inst.conn === 'error', 'offline refused');
    expect(inst.connDetail).toMatch(/Failed to verify username/);
    expect(inst.connDetail).toMatch(/正版验证 online-mode.*添加账号/);
    await new Promise((r) => setTimeout(r, 2600));
    expect(inst.conn).toBe('lost'); // no reconnect loop: the same offline login cannot succeed
    h.mgr.remove(cfg.id);
  });

  it('account login: joins via the site, spawns with the profile uuid, own skin from the site; second player seen with a slim skin', async () => {
    const solo = await h.mgr.accounts.siteLogin(site.base, 'solo@example.test', 'pass-5678');
    const joins = site.stats.join, verified = site.stats.hasJoined;
    const a = h.addAccountInstance('A', solo.accountId!);
    const A = h.mgr.get(a).inst;
    expect(A.config.username).toBe('SkinSolo');
    await A.connect();
    await until(() => A.conn === 'ready', 'A ready');
    expect(site.stats.join).toBe(joins + 1);
    expect(site.stats.hasJoined).toBe(verified + 1);
    expect(A.selfUuid).toBe(site.uuidOf('SkinSolo'));
    expect(A.summary({ taskId: null, name: null, status: 'idle' as never, stepId: null }).login).toBe('本地测试皮肤站：SkinSolo');
    const self = await until(() => A.playerView().skin, 'own skin');
    expect(A.playerView().slim).toBe(false);
    const png = PNG.sync.read(h.mgr.skins.get(self)!);
    expect([png.width, png.height]).toEqual([64, 64]);
    expect([...png.data.subarray((20 * 64 + 20) * 4, (20 * 64 + 20) * 4 + 3)]).toEqual([60, 90, 200]); // body colour of SkinSolo

    const multi = await h.mgr.accounts.siteLogin(site.base, 'multi@example.test', 'pass-1234');
    const beta = multi.profiles!.find((p) => p.name === 'SkinBeta')!;
    const { accountId } = await h.mgr.accounts.selectProfile(multi.jobId!, beta.id);
    const b = h.addAccountInstance('B', accountId);
    const B = h.mgr.get(b).inst;
    await B.connect();
    await until(() => B.conn === 'ready', 'B ready');
    // A sees B as a player entity: profile uuid, name, and B's slim skin from the signed player-list textures
    const seen = await until(() => [...A.entities.values()].find((e) => e.uuid === site.uuidOf('SkinBeta') && e.skin), 'B seen with skin');
    expect(seen).toMatchObject({ name: 'SkinBeta', slim: true });
    expect(seen.skin).not.toBe(self);
    const bp = PNG.sync.read(h.mgr.skins.get(seen.skin!)!);
    expect([...bp.data.subarray((20 * 64 + 20) * 4, (20 * 64 + 20) * 4 + 3)]).toEqual([60, 160, 60]);
    B.disconnect(true);
    await until(() => ![...A.entities.values()].some((e) => e.uuid === site.uuidOf('SkinBeta')), 'B gone');
    h.mgr.remove(b);
  });

  it('expired token refreshed on connect; revoked login stops with a clear message and no reconnect loop', async () => {
    const id = [...h.mgr.entries.values()].find((e) => e.inst.config.name === 'A')!.inst.config.id;
    const A = h.mgr.get(id).inst;
    A.disconnect(true);
    await until(() => A.conn === 'disconnected', 'A disconnected');
    site.expireTokens();
    const refreshes = site.stats.refresh;
    await A.connect();
    await until(() => A.conn === 'ready', 'A ready again');
    expect(site.stats.refresh).toBe(refreshes + 1);
    A.disconnect(true);
    await until(() => A.conn === 'disconnected', 'A disconnected');

    site.revokeAll();
    A.config = { ...A.config, autoReconnect: true, reconnectMaxAttempts: 3, reconnectBaseDelaySec: 1 };
    const joins = site.stats.join;
    await A.connect();
    await until(() => A.conn === 'error', 'login error');
    expect(A.connDetail).toMatch(/重新输入密码登录/);
    await new Promise((r) => setTimeout(r, 1500));
    expect(A.conn).toBe('error'); // no automatic retry: only signing in again can help
    expect(site.stats.join).toBe(joins);
    expect(h.mgr.accounts.list().find((x) => x.name === 'SkinSolo')!.status).toBe('relogin');
  });
});
