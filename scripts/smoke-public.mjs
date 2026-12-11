#!/usr/bin/env node
// Release verification in a fresh ZIP extraction: standalone runtime -> auth -> online simulator -> browser 3D.
// Test-only simulator and fake skin site are launched from developer files, never shipped in the public archive.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { chromium } from '@playwright/test';
import WebSocket from 'ws';
import { SimServer, IDS } from '../src/sim/server.ts';
import { FakeSkinSite, FAKE_USERS } from '../src/sim/yggdrasil.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const app = path.resolve(process.argv[2] || '');
assert(app.startsWith(path.join(root, 'public-release') + path.sep), 'Refusing to test a path outside public-release');
assert(fs.existsSync(path.join(app, 'node.exe')), 'bundled runtime missing');
for (const name of ['data', 'logs', '.env', 'src', 'test-env', 'tests']) {
  assert(!fs.existsSync(path.join(app, name)), `Archive leaked ${name}`);
}
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
async function unusedPort() {
  const s = net.createServer();
  await new Promise((res, rej) => s.once('error', rej).listen(0, '127.0.0.1', res));
  const port = s.address().port;
  await new Promise((res) => s.close(res));
  return port;
}
async function until(fn, label, timeout = 30000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { if ((last = await fn())) return last; } catch (e) { last = e.message; }
    await delay(130);
  }
  throw new Error(`Timed out waiting for ${label}: ${last}`);
}

let site, sim, backend, browser, socket;
const output = [];
let instanceId;
try {
  site = new FakeSkinSite(FAKE_USERS);
  await site.start(0, '127.0.0.1');
  const simPort = await unusedPort(), ctlPort = await unusedPort(), port = await unusedPort();
  sim = new SimServer({ port: simPort, controlPort: ctlPort, forge: true,
    sessionServer: `${site.root}/sessionserver`, windowIdCycle: 3, smeltMs: 1000 });
  await sim.start();
  // Sanitize inherited project configuration: the release test can only bind to 127.0.0.1 and use its own data.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('MC_')));
  Object.assign(env, { MC_BIND: '127.0.0.1', MC_PORT: String(port), MC_DATA_DIR: 'data', MC_LOG_DIR: 'logs', MC_MODE: 'normal' });
  backend = spawn(path.join(app, 'node.exe'), ['bin/server/main.mjs'], { cwd: app, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  backend.stdout.on('data', (b) => output.push(b.toString().slice(0, 2000)));
  backend.stderr.on('data', (b) => output.push(b.toString().slice(0, 2000)));
  backend.on('error', (e) => output.push(e.message));
  const base = `http://127.0.0.1:${port}`;
  await until(async () => {
    if (backend.exitCode !== null) throw new Error(`release backend exited ${backend.exitCode}: ${output.join(' ').slice(-2500)}`);
    const r = await fetch(base + '/api/health');
    return r.ok && (await r.json()).ok;
  }, 'standalone backend health', 40000);
  const html = await (await fetch(base + '/')).text();
  assert.match(html, /assets\/index-/);
  socket = new WebSocket(base.replace('http', 'ws') + '/ws', { origin: base });
  await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
  const queue = [];
  const pending = new Map();
  socket.on('message', (raw) => {
    const m = JSON.parse(String(raw));
    if (m.type === 'ack' && pending.has(m.rid)) {
      const { resolve, reject } = pending.get(m.rid); pending.delete(m.rid);
      if (m.ok) resolve(m.data); else reject(new Error(m.error));
    }
    if (queue.length < 500) queue.push(m);
  });
  let seq = 0;
  const request = (msg) => new Promise((resolve, reject) => {
    const rid = 'p' + (++seq);
    const t = setTimeout(() => { pending.delete(rid); reject(new Error(`WS ${msg.type} timed out`)); }, 30000);
    pending.set(rid, { resolve: (data) => { clearTimeout(t); resolve(data); }, reject: (e) => { clearTimeout(t); reject(e); } });
    socket.send(JSON.stringify({ v: 1, rid, msg }));
  });
  await request({ type: 'hello', clientId: 'release-smoke-test' });
  const login = await request({ type: 'account.site.login', root: site.base, login: 'solo@example.test', password: 'pass-5678' });
  assert.match(login.accountId, /^acc_[0-9a-f]{10}$/);
  assert.equal(site.stats.authenticate, 1);
  const inst = await request({ type: 'instance.create', config: {
    name: '发布测试', host: '127.0.0.1', port: simPort, username: 'TestPkg', auth: 'account', accountId: login.accountId,
    adapter: 'forge', autoReconnect: false, reconnectMaxAttempts: 0, reconnectBaseDelaySec: 2, viewDistance: 4, simulator: true,
  } });
  instanceId = inst.id;
  await request({ type: 'instance.connect', instanceId });
  await until(() => queue.some((m) => m.type === 'instance' && m.summary.id === instanceId && m.summary.conn === 'ready'), 'online sim ready');
  assert.equal(site.stats.join, 1, 'authenticated join to fake Yggdrasil');
  assert.equal(site.stats.hasJoined, 1, 'server verified fake Yggdrasil profile');
  assert(!queue.some((m) => JSON.stringify(m).includes('pass-5678') || JSON.stringify(m).includes('accessToken')),
    'credentials must not come back to the page');
  browser = await chromium.launch({ channel: 'msedge', headless: true,
    args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  const errors = [], badAssets = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('response', (r) => { if (r.url().includes('/assets/') && r.status() >= 400) badAssets.push(`${r.status()} ${r.url()}`); });
  await page.goto(base, { waitUntil: 'load' });
  await page.getByTestId('conn-state').waitFor({ state: 'visible', timeout: 15000 });
  await until(async () => (await page.getByTestId('conn-state').textContent()) === '可操作', 'ready in actual browser');
  await page.getByTestId('world-canvas').waitFor({ state: 'visible' });
  await page.waitForFunction(() => window.__perf?.chunkMeshes > 10 && window.__perf?.triangles > 1000, null, { timeout: 30000 });
  await page.waitForFunction(() => /^[0-9a-f]{24}$/.test(window.__mcDebug?.models?.selfSkin || '') &&
    (window.__mcDebug?.models?.loadedSkins?.length || 0) >= 1, null, { timeout: 20000 });
  assert.deepEqual(errors, [], 'JavaScript runtime errors');
  assert.deepEqual(badAssets, [], 'missing compiled assets');
  const perf = await page.evaluate(() => window.__perf);
  console.log(`Release smoke: health + authenticated online sim + browser 3D + skin OK; ${perf.chunkMeshes} chunk meshes, ${perf.triangles} triangles, ${perf.fps} FPS (headless/software renderer, not a hardware benchmark).`);
  // Exercise the OBFUSCATED task runner and inventory transaction path too, not only the login and UI.
  // This runs against the locally started protocol simulator, never the user's real Forge server.
  const total = (id) => {
    let n = 0;
    for (const c of sim.containers.values()) for (const s of c.slots) if (s?.id === id) n += s.count;
    for (const p of sim.players.values()) {
      for (const s of p.inv) if (s?.id === id) n += s.count;
      if (p.cursor?.id === id) n += p.cursor.count;
    }
    for (const p of sim.offline.values()) for (const s of p.inv) if (s?.id === id) n += s.count;
    for (const it of sim.items.values()) if (it.item.id === id) n += it.item.count;
    return n;
  };
  assert.equal(total(IDS.ironOre) + total(IDS.ironIngot), 128, 'simulator initial iron');
  const target = (name, kind, x, y, z) => request({ type: 'target.upsert', instanceId, target: {
    name, group: 'base', kind, pos: { x, y, z },
  } });
  const raw = await target('raw', 'container', 3, 6, 0);
  const furnace = await target('furnace', 'machine', 3, 6, 3);
  const out = await target('out', 'container', 3, 6, -3);
  const taskId = 'task_release_smoke';
  await request({ type: 'task.save', task: {
    id: taskId, instanceId, name: '发布版生产 2 个铁锭', updatedAt: Date.now(), layout: {}, events: [],
    auth: { areas: [], allowMine: false, allowPlace: false, allowAttack: false, allowAttackPlayers: false },
    steps: [
      { id: 'p', kind: 'produce', source: raw.id, machine: furnace.id, input: { id: IDS.ironOre, damage: 0 },
        inputPerOutput: 1, inputSlots: [0], product: { id: IDS.ironIngot, damage: 0 }, outputSlots: [2],
        count: 2, batch: 16, timeoutSec: 30, preexistingOutput: 'pause' },
      { id: 'd', kind: 'deposit', target: out.id, slots: [0, 1, 2, 3], item: { id: IDS.ironIngot, damage: 0 }, count: 2 },
    ],
  } });
  await request({ type: 'task.start', taskId, confirmAuth: true });
  const completed = await until(() => queue.findLast((m) => m.type === 'task.runtime' && m.rt.instanceId === instanceId)?.rt.status === 'completed',
    'obfuscated backend produces + deposits exactly 2 items', 60000);
  assert(completed);
  const deposited = sim.containers.get('3,6,-3').slots.filter((s) => s?.id === IDS.ironIngot).reduce((n, s) => n + s.count, 0);
  assert.equal(deposited, 2, 'server-side container count');
  assert.equal(total(IDS.ironOre) + total(IDS.ironIngot), 128, 'no lost/duplicated items');
  console.log('Release smoke: real task through obfuscated bundle => 2 ingots deposited, 128 total iron conserved.');
  await request({ type: 'instance.disconnect', instanceId });
  await until(() => !sim.players.has('SkinSolo'), 'test user disconnect');
  await browser.close(); browser = null;
  socket.close(); socket = null;
  const accountFile = fs.readFileSync(path.join(app, 'data', 'accounts.json'), 'utf8');
  assert(!accountFile.includes('pass-5678'), 'password written to disk');
} catch (e) {
  console.error(`Release smoke FAILED: ${e.stack}\nbackend log tail: ${output.join('').slice(-5000)}`);
  process.exitCode = 1;
} finally {
  try { socket?.close(); } catch { /* closing */ }
  try { await browser?.close(); } catch { /* closing */ }
  try {
    if (backend && backend.exitCode === null) {
      const exited = new Promise((resolve) => backend.once('exit', resolve));
      backend.kill(); // only the backend launched by this smoke test
      await Promise.race([exited, delay(5000)]);
    }
  } catch { /* closing only this test process */ }
  try { sim?.stop(); } catch { /* closing */ }
  try { await site?.close(); } catch { /* closing */ }
}
