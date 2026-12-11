import { afterEach, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import type { AppConfig } from '../../src/server/config';
import { Gateway } from '../../src/server/gateway';
import { Manager } from '../../src/server/instance/manager';
import { freePort } from './harness';
import { modJar, zip } from '../helpers/archive';
import { FakeSkinSite, FAKE_USERS } from '../../src/sim/yggdrasil';

/** Real HTTP/WS gateway on a random loopback port: access control, anti-rebinding, CSRF. */
let server: http.Server | null = null;
let mgr: Manager | null = null;
afterEach(async () => {
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  server = null; mgr = null;
});

async function start(token = '', reuseDir?: string) {
  const dir = reuseDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'gw-'));
  const dist = path.join(dir, 'dist');
  fs.mkdirSync(dist, { recursive: true });
  fs.writeFileSync(path.join(dist, 'index.html'), '<html>SPA_MARKER_7f3a</html>');
  const cfg: AppConfig = {
    bind: '127.0.0.1', port: 0, token, allowedOrigins: [], dataDir: dir, logDir: dir, timezone: 'Asia/Shanghai', resourceRoots: [], mode: 'normal', root: dir,
    sessionSecret: token ? crypto.createHash('sha256').update('mcsess:' + token).digest('hex') : '',
  };
  mgr = new Manager(dir, cfg.timezone);
  const port = await freePort();
  let gw: Gateway;
  server = http.createServer((q, s) => gw.handleHttp(q, s, dist));
  gw = new Gateway(cfg, mgr, server);
  await new Promise<void>((r) => server!.listen(port, '127.0.0.1', r));
  return { port, cfg, dir, gw: gw! };
}

function req(port: number, opts: { method?: string; path?: string; headers?: Record<string, string>; body?: string }) {
  return new Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method: opts.method ?? 'GET', path: opts.path ?? '/', headers: opts.headers }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: b, headers: res.headers }));
    });
    r.on('error', reject);
    r.end(opts.body);
  });
}

function wsTry(port: number, headers: Record<string, string>) {
  return new Promise<'open' | 'rejected'>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
    ws.on('open', () => { ws.close(); resolve('open'); });
    ws.on('error', () => resolve('rejected'));
    ws.on('unexpected-response', () => resolve('rejected'));
  });
}

describe('gateway access control (real sockets)', () => {
  it('token-less loopback mode: rejects DNS-rebinding Host and cross-site Origins; accepts same-origin loopback', async () => {
    const { port, dir } = await start();
    const self = `127.0.0.1:${port}`;
    expect((await req(port, { headers: { Host: self } })).body).toContain('SPA_MARKER_7f3a');
    expect((await req(port, { headers: { Host: `localhost:${port}` } })).status).toBe(200);
    // rebinding: attacker page addresses us by its own name
    expect((await req(port, { headers: { Host: `evil.example:${port}` } })).status).toBe(421);
    expect(await wsTry(port, { Host: `evil.example:${port}`, Origin: `http://evil.example:${port}` })).toBe('rejected');
    // cross-site page talking to the real loopback host
    expect(await wsTry(port, { Host: self, Origin: 'http://evil.example' })).toBe('rejected');
    expect(await wsTry(port, { Host: self, Origin: `http://${self}` })).toBe('open');
    // CSRF: a cross-site POST is refused before any work is done
    const up = await req(port, { method: 'POST', path: '/api/resources/upload', headers: { Host: self, Origin: 'http://evil.example', 'Content-Type': 'text/plain' }, body: 'PK' });
    expect(up.status).toBe(403);
    expect(fs.existsSync(path.join(dir, 'uploads'))).toBe(false);
  });

  it('token mode: everything requires login; wrong token refused; cookie is HttpOnly + SameSite=Strict', async () => {
    const token = 'test-token-0123456789abcdef';
    const { port, cfg } = await start(token);
    const self = `127.0.0.1:${port}`;
    expect((await req(port, { headers: { Host: self } })).body).not.toContain('SPA_MARKER_7f3a'); // login page instead of the app
    expect((await req(port, { path: '/api/anything', headers: { Host: self } })).status).toBe(401);
    expect(await wsTry(port, { Host: self, Origin: `http://${self}` })).toBe('rejected');
    const bad = await req(port, { method: 'POST', path: '/api/login', headers: { Host: self, Origin: `http://${self}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ token: 'nope' }) });
    expect(bad.status).toBe(401);
    const ok = await req(port, { method: 'POST', path: '/api/login', headers: { Host: self, Origin: `http://${self}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
    expect(ok.status).toBe(200);
    const cookie = String(ok.headers['set-cookie']?.[0] ?? '');
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Strict/);
    expect(cookie).not.toContain(token); // the raw token is never handed back
    const c = cookie.split(';')[0]!;
    expect(c).toBe(`mcsess=${cfg.sessionSecret}`);
    expect((await req(port, { headers: { Host: self, Cookie: c } })).body).toContain('SPA_MARKER_7f3a');
    expect(await wsTry(port, { Host: self, Origin: `http://${self}`, Cookie: c })).toBe('open');
    // even logged in, a foreign Origin cannot open the socket
    expect(await wsTry(port, { Host: self, Origin: 'http://evil.example', Cookie: c })).toBe('rejected');
  });

  it('upload: a non-zip file (e.g. an unrenamed hash file) gets 400 with a hint; an aborted upload leaves no file behind', async () => {
    const { port, dir } = await start();
    const self = `127.0.0.1:${port}`;
    const headers = (name: string) => ({ Host: self, Origin: `http://${self}`, 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(name) });
    const bad = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/api/resources/upload', headers: headers('0ab1c2d3e4f5') }, (res) => {
        let body = ''; res.on('data', (d) => (body += d)); res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      });
      r.on('error', reject); r.end('item.foo.name=Foo\n');
    });
    expect(bad.status).toBe(400);
    expect(JSON.parse(bad.body).error).toMatch(/zh_cn\.lang/);
    // abort in the middle of the body: the partial file must be deleted, the backend must stay up
    await new Promise<void>((resolve) => {
      const r = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/api/resources/upload', headers: { ...headers('big.jar'), 'Content-Length': String(10 * 1024 * 1024) } });
      r.on('error', () => resolve());
      r.write(Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), Buffer.alloc(256 * 1024)]));
      setTimeout(() => { r.destroy(); resolve(); }, 200);
    });
    const up = path.join(dir, 'uploads');
    for (let i = 0; i < 50 && fs.existsSync(up) && fs.readdirSync(up).length > 0; i++) await new Promise((r) => setTimeout(r, 50));
    expect(fs.existsSync(up) ? fs.readdirSync(up) : []).toEqual([]);
    expect((await req(port, { path: '/api/health', headers: { Host: self } })).status).toBe(200);
  });

  it('upload wait: returns that upload’s completed import result and reports archives with no resources', async () => {
    const { port, dir, gw } = await start();
    const self = `127.0.0.1:${port}`;
    const upload = (name: string, data: Buffer) => new Promise<{ status: number; body: string }>((resolve, reject) => {
      const r = http.request({
        host: '127.0.0.1', port, method: 'POST', path: '/api/resources/upload?wait=1',
        headers: { Host: self, Origin: `http://${self}`, 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(name) },
      }, (res) => {
        let body = ''; res.on('data', (d) => (body += d)); res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      });
      r.on('error', reject); r.end(data);
    });

    const [good, empty] = await Promise.all([
      upload('waitmod.jar', modJar('waitmod', 'ore', [120, 80, 200], 'Wait Ore')),
      upload('empty.zip', zip([{ name: 'README.txt', data: Buffer.from('no resource assets') }])),
    ]);
    expect(good.status).toBe(200);
    expect(JSON.parse(good.body)).toMatchObject({ ok: true, message: expect.stringContaining('waitmod.jar'), errors: expect.any(Array) });
    expect(gw.library.packs().some((p) => p.name === 'waitmod.jar')).toBe(true);

    expect(empty.status).toBe(200);
    expect(JSON.parse(empty.body)).toMatchObject({ ok: true, discarded: true, message: expect.stringContaining('empty.zip'), errors: [] });
    expect(fs.readdirSync(path.join(dir, 'uploads'))).toEqual([]);
  });

  it('resource upload batch keeps old atlas URLs until finish and rejects target mismatch', async () => {
    const { port, gw } = await start();
    const self = `127.0.0.1:${port}`;
    const headers = { Host: self, Origin: `http://${self}`, 'Content-Type': 'application/octet-stream' };
    const post = (url: string, body = '') => req(port, { method: 'POST', path: url, headers, body });
    const send = (name: string, mod: string, query: string) => new Promise<number>((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, method: 'POST', path: `/api/resources/upload?${query}`, headers: { ...headers, 'X-File-Name': encodeURIComponent(name) } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode ?? 0)); });
      r.on('error', reject); r.end(modJar(mod, 'ore', [120, 80, 200], mod));
    });
    // Seed a working atlas so its prior immutable URL can be checked during the batch.
    expect(await send('seed.jar', 'seed', 'wait=1')).toBe(200);
    const before = gw.library.profile('shared');
    const startBatch = await post('/api/resources/batch');
    expect(startBatch.status).toBe(200);
    const { batchId } = JSON.parse(startBatch.body) as { batchId: string };
    const otherId = mgr!.create({ host: '127.0.0.1', port: 25999, username: 'Other', auth: 'offline', adapter: 'vanilla', autoReconnect: false, reconnectMaxAttempts: 0, reconnectBaseDelaySec: 2, viewDistance: 4, simulator: true, name: 'Other' }).id;
    expect(await send('missing.jar', 'missing', `wait=1&batchId=${batchId}&instanceId=deleted-instance`)).toBe(404);
    const mismatch = await send('wrong.jar', 'wrong', `wait=1&batchId=${batchId}&instanceId=${otherId}`);
    expect(mismatch).toBe(409);
    expect(await send('first.jar', 'first', `wait=1&batchId=${batchId}`)).toBe(200);
    expect(await send('second.jar', 'second', `wait=1&batchId=${batchId}`)).toBe(200);
    expect(gw.library.profile('shared')).toBe(before);
    const oldAtlas = await req(port, { path: `/api/resources/atlas.png?p=shared&v=${before.version}&h=${before.atlasHash}`, headers: { Host: self } });
    expect(oldAtlas.status).toBe(200);
    const originalPush = (gw as any).pushResources.bind(gw);
    (gw as any).pushResources = () => { throw new Error('simulated refresh failure'); };
    const failedFinish = await post(`/api/resources/batch/${batchId}/finish`);
    expect(failedFinish.status).toBe(500);
    expect(JSON.parse(failedFinish.body)).toMatchObject({ ok: false, error: expect.stringContaining('可重试') });
    (gw as any).pushResources = originalPush;
    const done = await post(`/api/resources/batch/${batchId}/finish`);
    expect(done.status).toBe(200);
    expect((await post(`/api/resources/batch/${batchId}/finish`)).status).toBe(200); // idempotent after successful application
    const after = gw.library.profile('shared');
    expect(after.version).toBeGreaterThan(before.version);
    expect(after.packIds).toHaveLength(3);
    expect((await req(port, { path: `/api/resources/atlas.png?p=shared&v=${after.version}&h=${after.atlasHash}`, headers: { Host: self } })).status).toBe(200);
  });

  it('resource atlas image: login required, 404 before any import, PNG after importing a real mod jar', async () => {
    const token = 'test-token-0123456789abcdef';
    const { port, gw: gwNow } = await start(token);
    const self = `127.0.0.1:${port}`;
    expect((await req(port, { path: '/api/resources/atlas.png?p=shared&v=1', headers: { Host: self } })).status).toBe(401);
    const ok = await req(port, { method: 'POST', path: '/api/login', headers: { Host: self, Origin: `http://${self}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
    const c = String(ok.headers['set-cookie']?.[0] ?? '').split(';')[0]!;
    expect((await req(port, { path: '/api/resources/atlas.png?p=shared&v=1', headers: { Host: self, Cookie: c } })).status).toBe(404);
    const jar = process.env.MC_TEST_MOD_JAR ?? path.resolve('test-env/forge-1.12.2/mods/BetterFurnacesReforged-1.12.2-1.5.5.jar');
    if (!fs.existsSync(jar)) return; // real jar only present on the machine with the local Forge test server
    const up = await new Promise<number>((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/api/resources/upload', headers: { Host: self, Origin: `http://${self}`, Cookie: c, 'Content-Type': 'application/octet-stream' } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      r.on('error', reject);
      r.end(fs.readFileSync(jar));
    });
    expect(up).toBe(200);
    let got = { status: 0, body: '', headers: {} as http.IncomingHttpHeaders };
    for (let i = 0; i < 100 && got.status !== 200; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const v = gwNow!.library.profile('shared').version;
      got = await req(port, { path: `/api/resources/atlas.png?p=shared&v=${v}`, headers: { Host: self, Cookie: c } });
    }
    expect(got.status).toBe(200);
    expect(got.headers['content-type']).toBe('image/png');
  });

  it('resource library survives a backend restart: no re-upload, imports accumulate, old atlas URLs expire', async () => {
    const token = 'test-token-0123456789abcdef';
    const first = await start(token);
    const login = async (port: number) => {
      const self = `127.0.0.1:${port}`;
      const ok = await req(port, { method: 'POST', path: '/api/login', headers: { Host: self, Origin: `http://${self}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
      return { self, c: String(ok.headers['set-cookie']?.[0] ?? '').split(';')[0]! };
    };
    const upload = (port: number, self: string, c: string, name: string, data: Buffer, q = '') => new Promise<{ status: number; body: string }>((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, method: 'POST', path: `/api/resources/upload${q}`, headers: { Host: self, Origin: `http://${self}`, Cookie: c, 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(name) } }, (res) => {
        let body = ''; res.on('data', (d) => (body += d)); res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      });
      r.on('error', reject);
      r.end(data);
    });
    const waitPacks = async (g: Gateway, n: number) => {
      for (let i = 0; i < 100 && g.library.profile('shared').packIds.length < n; i++) await new Promise((r) => setTimeout(r, 50));
      expect(g.library.profile('shared').packIds).toHaveLength(n);
    };
    let { self, c } = await login(first.port);
    expect((await upload(first.port, self, c, '模组A.jar', modJar('moda', 'ore', [200, 30, 30], 'A矿'))).status).toBe(200);
    expect((await upload(first.port, self, c, 'modb.jar', modJar('modb', 'stone', [30, 30, 200], 'B石'))).status).toBe(200);
    await waitPacks(first.gw, 2); // second import did not replace the first
    expect(first.gw.library.packs().map((p) => p.name).sort()).toEqual(['modb.jar', '模组A.jar']);
    expect((await upload(first.port, self, c, 'x.jar', Buffer.from('x'), '?instanceId=nope')).status).toBe(404);
    const oldV = first.gw.library.profile('shared').version;
    expect((await req(first.port, { path: `/api/resources/atlas.png?p=shared&v=${oldV}`, headers: { Host: self, Cookie: c } })).status).toBe(200);

    // "restart": close everything, new Manager + Gateway on the same data directory
    await new Promise<void>((r) => server!.close(() => r()));
    server = null;
    const second = await start(token, first.dir);
    ({ self, c } = await login(second.port));
    const prof = second.gw.library.profile('shared');
    expect(prof.packIds).toHaveLength(2);
    expect(prof.colors['moda:ore']).toBe('#c81e1e');
    expect(prof.lang.get('tile.modb.stone.name')).toBe('B石');
    const got = await req(second.port, { path: `/api/resources/atlas.png?p=shared&v=${prof.version}`, headers: { Host: self, Cookie: c } });
    expect(got.status).toBe(200);
    expect(got.headers['content-type']).toBe('image/png');
    // the browser caches atlas URLs as immutable: a restarted backend must never hand out a URL of the previous run
    // (it counted from 1 again before, so pages showed an old cached image with the new tile layout)
    expect(prof.version).not.toBe(oldV);
    expect((await req(second.port, { path: `/api/resources/atlas.png?p=shared&v=${oldV}`, headers: { Host: self, Cookie: c } })).status).toBe(404);
    expect(prof.atlasHash).toMatch(/^[0-9a-f]{16}$/);
    expect((await req(second.port, { path: `/api/resources/atlas.png?p=shared&v=${prof.version}&h=${prof.atlasHash}`, headers: { Host: self, Cookie: c } })).status).toBe(200);
    expect((await req(second.port, { path: `/api/resources/atlas.png?p=shared&v=${prof.version}&h=0000000000000000`, headers: { Host: self, Cookie: c } })).status).toBe(404);
    expect((await req(second.port, { path: `/api/resources/atlas.png?p=inst:nope&v=${prof.version}`, headers: { Host: self, Cookie: c } })).status).toBe(404);
    expect((await req(second.port, { path: `/api/resources/atlas.png?p=..%2F..%2Fetc&v=1`, headers: { Host: self, Cookie: c } })).status).toBe(404);
  });

  it('per-instance resources over the real WebSocket: shared vs isolated, init from shared / empty, remove, delete instance', async () => {
    const token = 'test-token-0123456789abcdef';
    const { port, gw } = await start(token);
    const self = `127.0.0.1:${port}`;
    const ok = await req(port, { method: 'POST', path: '/api/login', headers: { Host: self, Origin: `http://${self}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
    const c = String(ok.headers['set-cookie']?.[0] ?? '').split(';')[0]!;
    const base = { host: '127.0.0.1', port: 25999, username: 'Bot', auth: 'offline' as const, adapter: 'vanilla' as const, autoReconnect: false, reconnectMaxAttempts: 0, reconnectBaseDelaySec: 2, viewDistance: 4, simulator: true };
    const i1 = mgr!.create({ ...base, name: 'I1', username: 'BotA' }).id;
    const i2 = mgr!.create({ ...base, name: 'I2', username: 'BotB' }).id;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Host: self, Origin: `http://${self}`, Cookie: c } });
    const msgs: any[] = [];
    ws.on('message', (d) => msgs.push(JSON.parse(String(d))));
    await new Promise((r) => ws.on('open', r));
    let n = 0;
    const call = async (msg: object) => {
      const rid = `r${++n}`;
      ws.send(JSON.stringify({ v: 1, rid, msg }));
      for (let i = 0; i < 100; i++) { const a = msgs.find((m) => m.type === 'ack' && m.rid === rid); if (a) return a; await new Promise((r) => setTimeout(r, 20)); }
      throw new Error('no ack');
    };
    const view = () => [...msgs].reverse().find((m) => m.type === 'resources')?.view;
    const until = async (f: () => boolean) => { for (let i = 0; i < 150 && !f(); i++) await new Promise((r) => setTimeout(r, 30)); expect(f()).toBe(true); };
    const upload = (name: string, data: Buffer, q = '') => new Promise<number>((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, method: 'POST', path: `/api/resources/upload${q}`, headers: { Host: self, Origin: `http://${self}`, Cookie: c, 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(name) } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      r.on('error', reject); r.end(data);
    });
    try {
      await call({ type: 'hello', clientId: 'test-client-1234' });
      await until(() => view()?.instanceId === null);
      await call({ type: 'subscribe', instanceId: i1 });
      await until(() => view()?.instanceId === i1);
      expect(view().mode).toBe('shared');

      expect(await upload('a.jar', modJar('moda', 'ore', [200, 30, 30], 'A矿'), `?instanceId=${i1}`)).toBe(200); // i1 is shared -> goes to the shared list
      await until(() => view()?.packs.length === 1 && view().job.status === 'done');
      expect(view().job.target).toBe('共享材质库');
      expect(view().atlas.url).toMatch(/^api\/resources\/atlas\.png\?p=shared&v=\d+&h=[0-9a-f]{16}$/); // relative: works behind a path prefix; hash = exact image
      const packA = view().packs[0].id;

      expect((await call({ type: 'resources.mode', instanceId: i1, mode: 'isolated' })).ok).toBe(true);
      await until(() => view()?.mode === 'isolated' && view().packs.length === 0);
      expect(view().sharedCount).toBe(1);

      expect(await upload('b.jar', modJar('modb', 'stone', [30, 30, 200], 'B石'), `?instanceId=${i1}`)).toBe(200);
      await until(() => view()?.packs.length === 1 && view().job.status === 'done' && view().packs[0].name === 'b.jar');
      expect(view().job.target).toContain('I1');
      expect(view().atlas.url).toContain(`p=inst%3A${i1}`);
      expect(gw.library.profileFor(i2).colors['modb:stone']).toBeUndefined(); // other instance still shared
      expect(gw.library.profile('shared').packIds).toEqual([packA]);
      const packB = view().packs[0].id;

      expect((await call({ type: 'resources.reset', instanceId: i1, from: 'shared' })).ok).toBe(true);
      await until(() => view()?.packs.length === 1 && view().packs[0].id === packA);
      expect(gw.library.packs().some((p) => p.id === packB)).toBe(false); // unused -> removed from disk

      expect((await call({ type: 'resources.remove', instanceId: i1, packId: packA })).ok).toBe(true);
      await until(() => view()?.packs.length === 0);
      expect(gw.library.profile('shared').packIds).toEqual([packA]); // shared list untouched
      expect((await call({ type: 'resources.move', instanceId: i1, packId: packA, dir: 1 })).ok).toBe(false); // not in this list
      expect((await call({ type: 'resources.remove', instanceId: null, packId: '../../x' })).ok).toBe(false); // schema rejects
      expect((await call({ type: 'resources.mode', instanceId: 'nope', mode: 'isolated' })).ok).toBe(false);

      await call({ type: 'resources.reset', instanceId: i1, from: 'empty' });
      await call({ type: 'instance.delete', instanceId: i1 });
      await until(() => gw.library.mode(i1) === 'shared');
    } finally { ws.close(); }
  });
  it('accounts over the real WebSocket: login via a skin site, choose a role, tokens/passwords never reach the page; skins need login', async () => {
    const site = new FakeSkinSite(FAKE_USERS);
    await site.start();
    const token = 'test-token-0123456789abcdef';
    const { port, dir } = await start(token);
    const self = `127.0.0.1:${port}`;
    const ok = await req(port, { method: 'POST', path: '/api/login', headers: { Host: self, Origin: `http://${self}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
    const c = String(ok.headers['set-cookie']?.[0] ?? '').split(';')[0]!;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Host: self, Origin: `http://${self}`, Cookie: c } });
    const raw: string[] = [];
    const msgs: any[] = [];
    ws.on('message', (d) => { raw.push(String(d)); msgs.push(JSON.parse(String(d))); });
    await new Promise((r) => ws.on('open', r));
    let n = 0;
    const call = async (msg: object) => {
      const rid = `r${++n}`;
      ws.send(JSON.stringify({ v: 1, rid, msg }));
      for (let i = 0; i < 150; i++) { const a = msgs.find((m) => m.type === 'ack' && m.rid === rid); if (a) return a; await new Promise((r) => setTimeout(r, 20)); }
      throw new Error('no ack');
    };
    const accounts = () => [...msgs].reverse().find((m) => m.type === 'accounts');
    try {
      await call({ type: 'hello', clientId: 'test-client-1234' });
      expect(accounts()).toMatchObject({ list: [], jobs: [] });
      const res = await call({ type: 'account.site.resolve', url: site.base });
      expect(res).toMatchObject({ ok: true, data: { root: site.root, name: '本地测试皮肤站' } });
      expect((await call({ type: 'account.site.resolve', url: 'http://example.com/api' })).error).toMatch(/https/);
      expect((await call({ type: 'account.site.login', root: site.root, login: 'multi@example.test', password: 'nope' })).error).toMatch(/用户名或密码错误/);
      const login = await call({ type: 'account.site.login', root: site.root, login: 'multi@example.test', password: 'pass-1234' });
      expect(login.ok).toBe(true);
      expect(accounts().jobs[0]).toMatchObject({ kind: 'site', state: 'choose' });
      const alpha = login.data.profiles.find((p: any) => p.name === 'SkinAlpha');
      const sel = await call({ type: 'account.site.select', jobId: login.data.jobId, profileId: alpha.id });
      expect(sel.ok).toBe(true);
      await new Promise((r) => setTimeout(r, 100));
      expect(accounts().list).toMatchObject([{ id: sel.data.accountId, type: 'yggdrasil', name: 'SkinAlpha', status: 'ok', login: 'mu***@example.test' }]);
      // the stored token (backend file) never appears in anything sent to the page; neither does the password
      const stored = JSON.parse(fs.readFileSync(path.join(dir, 'accounts.json'), 'utf8')).accounts[0];
      const all = raw.join('\n');
      expect(all).not.toContain(stored.accessToken);
      expect(all).not.toContain(stored.clientToken);
      expect(all).not.toContain('pass-1234');
      expect(fs.readFileSync(path.join(dir, 'accounts.json'), 'utf8')).not.toContain('pass-1234');
      // instance with the account: the name is the account's; an account instance needs an account
      const base = { name: 'Acc', host: '127.0.0.1', port: 25999, username: 'Whatever', adapter: 'vanilla', autoReconnect: false, reconnectMaxAttempts: 0, reconnectBaseDelaySec: 2, viewDistance: 4, simulator: true };
      expect((await call({ type: 'instance.create', config: { ...base, auth: 'account' } })).error).toMatch(/请选择登录账号/);
      expect((await call({ type: 'instance.create', config: { ...base, auth: 'account', accountId: 'acc_0000000000' } })).error).toMatch(/不存在/);
      const cr = await call({ type: 'instance.create', config: { ...base, auth: 'account', accountId: sel.data.accountId } });
      expect(cr.data).toMatchObject({ username: 'SkinAlpha', auth: 'account', accountId: sel.data.accountId });
      // skins: login required; unknown -> 404; odd paths never reach the file system
      const skinUrl = `${site.base}/textures/${[...site.profiles.values()].find((p) => p.name === 'SkinAlpha')!.skinHash}`;
      const id = (await mgr!.skins.fetch(skinUrl, { domains: [], allowLoopback: true }))!;
      expect((await req(port, { path: `/api/skins/${id}.png`, headers: { Host: self } })).status).toBe(401);
      const got = await req(port, { path: `/api/skins/${id}.png`, headers: { Host: self, Cookie: c } });
      expect([got.status, got.headers['content-type']]).toEqual([200, 'image/png']);
      expect((await req(port, { path: `/api/skins/${'0'.repeat(24)}.png`, headers: { Host: self, Cookie: c } })).status).toBe(404);
      expect((await req(port, { path: '/api/skins/..%2f..%2faccounts.json', headers: { Host: self, Cookie: c } })).status).toBe(404);
      const inv = site.stats.invalidate;
      expect((await call({ type: 'account.remove', accountId: sel.data.accountId })).ok).toBe(true);
      expect(site.stats.invalidate).toBe(inv + 1);
      await new Promise((r) => setTimeout(r, 100));
      expect(accounts().list).toEqual([]);
    } finally {
      ws.close();
      await site.close();
    }
  });
});

describe('manual control over the real WebSocket', () => {
  /** one browser page: its own clientId, every received message kept in arrival order */
  async function page(port: number, self: string, cookie: string, clientId: string) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Host: self, Origin: `http://${self}`, Cookie: cookie } });
    const msgs: any[] = [];
    ws.on('message', (d) => msgs.push(JSON.parse(String(d))));
    await new Promise((r) => ws.on('open', r));
    let n = 0;
    const call = async (msg: object) => {
      const rid = `${clientId}-${++n}`;
      ws.send(JSON.stringify({ v: 1, rid, msg }));
      for (let i = 0; i < 100; i++) { const a = msgs.find((m) => m.type === 'ack' && m.rid === rid); if (a) return a; await new Promise((r) => setTimeout(r, 20)); }
      throw new Error('no ack');
    };
    await call({ type: 'hello', clientId });
    return { ws, msgs, call };
  }

  it('claim/release: the new controlOwner reaches the pages before the ack (the UI gates slot clicks on it; no 200ms gap)', async () => {
    const token = 'test-token-0123456789abcdef';
    const { port } = await start(token);
    const self = `127.0.0.1:${port}`;
    const ok = await req(port, { method: 'POST', path: '/api/login', headers: { Host: self, Origin: `http://${self}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
    const cookie = String(ok.headers['set-cookie']?.[0] ?? '').split(';')[0]!;
    const id = mgr!.create({ name: 'Ctl', host: '127.0.0.1', port: 25999, username: 'BotCtl', auth: 'offline', adapter: 'vanilla', autoReconnect: false, reconnectMaxAttempts: 0, reconnectBaseDelaySec: 2, viewDistance: 4, simulator: true }).id;
    const a = await page(port, self, cookie, 'test-client-A-0001');
    const b = await page(port, self, cookie, 'test-client-B-0002');
    const ownerAt = (msgs: any[], owner: string | null, after: number) =>
      msgs.findIndex((m, i) => i > after && m.type === 'instance' && m.summary.id === id && m.summary.controlOwner === owner);
    const ackAt = (msgs: any[], rid: string) => msgs.findIndex((m) => m.type === 'ack' && m.rid === rid);
    try {
      const claim = await a.call({ type: 'control.claim', instanceId: id });
      expect(claim.ok).toBe(true);
      const claimAck = ackAt(a.msgs, claim.rid);
      const owned = ownerAt(a.msgs, 'test-client-A-0001', -1);
      expect(owned).toBeGreaterThanOrEqual(0);
      expect(owned).toBeLessThan(claimAck); // the requester already sees itself as the owner when its ack arrives

      // unchanged rule: another page cannot take over; it has already been told who owns the instance
      const other = await b.call({ type: 'control.claim', instanceId: id });
      expect(other.ok).toBe(false);
      const seen = ownerAt(b.msgs, 'test-client-A-0001', -1);
      expect(seen).toBeGreaterThanOrEqual(0);
      expect(seen).toBeLessThan(ackAt(b.msgs, other.rid));

      const rel = await a.call({ type: 'control.release', instanceId: id });
      expect(rel.ok).toBe(true);
      const released = ownerAt(a.msgs, null, claimAck);
      expect(released).toBeGreaterThan(claimAck);
      expect(released).toBeLessThan(ackAt(a.msgs, rel.rid));
    } finally {
      a.ws.close();
      b.ws.close();
    }
  });
});
