import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { AppConfig } from '../../src/server/config';
import { Gateway } from '../../src/server/gateway';
import { Manager } from '../../src/server/instance/manager';
import { World } from '../../src/server/world/world';
import { PROTOCOL_VERSION } from '../../src/shared/types';
import { SnapshotInterpolator } from '../../src/web/three/interp';

const dirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('SnapshotInterpolator', () => {
  it('smooths constant flight across Windows 15.6ms timer jitter with zero backward steps and zero steady-state pauses', () => {
    const interp = new SnapshotInterpolator({ tickMs: 50, delayMs: 80 });
    // Realistic Windows 15.6ms timer arrival cadence (~50ms average, heavy jitter)
    const arrivalGaps = [62.5, 46.8, 46.8, 62.5, 31.2, 62.5, 31.2, 46.8, 62.5, 46.8];
    const packets: Array<{ arriveAt: number; simMs: number; x: number }> = [];
    let tArrive = 0;
    for (let tick = 0; tick < 60; tick++) {
      if (tick > 0) tArrive += arrivalGaps[(tick - 1) % arrivalGaps.length];
      packets.push({ arriveAt: tArrive, simMs: tick * 50, x: tick * 1.0 });
    }

    const dt = 1000 / 60;
    let pktIdx = 0;
    const trace: Array<{ t: number; x: number }> = [];
    const totalMs = packets[packets.length - 1].arriveAt - 60;

    for (let now = 0; now <= totalMs; now += dt) {
      while (pktIdx < packets.length && packets[pktIdx].arriveAt <= now) {
        const p = packets[pktIdx++];
        interp.push(p.simMs, { x: p.x, y: 80, z: 0 });
      }
      const pos = interp.sample(trace.length === 0 ? 0 : dt);
      if (pos) trace.push({ t: now, x: pos.x });
    }

    expect(trace.length).toBeGreaterThan(100);
    for (let i = 1; i < trace.length; i++) {
      const dx = trace[i].x - trace[i - 1].x;
      // Strict monotonicity: zero backward snap on any frame
      expect(dx, `backward snap at t=${trace[i].t.toFixed(1)}ms`).toBeGreaterThanOrEqual(0);
      // After initial 150ms buffer fill, every 60fps frame moves continuously (~0.33 blocks/frame)
      if (trace[i].t >= 150) {
        expect(dx, `movement stalled at t=${trace[i].t.toFixed(1)}ms`).toBeGreaterThan(0.05);
      }
    }
  });

  it('has zero overshoot and zero backward pull on sudden flight stop and 90-degree turn', () => {
    const interp = new SnapshotInterpolator({ tickMs: 50, delayMs: 80 });
    const trace: Array<{ x: number; z: number }> = [];
    const dt = 1000 / 60;
    let now = 0;
    const stepMs = 50;

    // Fly along +X for 15 ticks (1.1 blocks/tick), decelerate 3 ticks, then abruptly turn +Z for 10 ticks
    const xs = [0, 1.1, 2.2, 3.3, 4.4, 5.5, 6.6, 7.7, 8.8, 9.9, 11.0, 11.7, 12.1, 12.3, 12.3, 12.3];
    const zs = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0.9, 1.8];
    const maxServerX = Math.max(...xs);

    for (let i = 0; i < xs.length; i++) {
      interp.push(i * stepMs, { x: xs[i], y: 80, z: zs[i] });
      const until = (i + 1) * stepMs;
      while (now + dt <= until) {
        now += dt;
        const pos = interp.sample(dt);
        if (pos) trace.push({ x: pos.x, z: pos.z });
      }
    }
    // Drain buffer completely
    for (let i = 0; i < 15; i++) {
      const pos = interp.sample(dt);
      if (pos) trace.push({ x: pos.x, z: pos.z });
    }

    for (let i = 0; i < trace.length; i++) {
      expect(trace[i].x, `overshot max server X at frame ${i}`).toBeLessThanOrEqual(maxServerX + 1e-9);
      if (i > 0) {
        expect(trace[i].x - trace[i - 1].x, `backward X at frame ${i}`).toBeGreaterThanOrEqual(-1e-9);
        expect(trace[i].z - trace[i - 1].z, `backward Z at frame ${i}`).toBeGreaterThanOrEqual(-1e-9);
      }
    }
    const last = trace[trace.length - 1];
    expect(last.x).toBeCloseTo(12.3, 6);
    expect(last.z).toBeCloseTo(1.8, 6);
  });

  it('resumes at normal 1-tick speed after standing still for 3000ms without teleporting or stretching', () => {
    const interp = new SnapshotInterpolator({ tickMs: 50, delayMs: 80 });
    interp.push(500, { x: 10, y: 70, z: 0 });
    for (let i = 0; i < 10; i++) interp.sample(16.67);

    // 60 stationary ticks (3000ms without emits), then move 1 block on tick 70 (3500ms)
    interp.push(3500, { x: 11, y: 70, z: 0 });

    const first = interp.sample(16.67)!;
    // Starts cleanly from resting position x=10 rather than snapping straight to 11 or crawling at 1/60 speed
    expect(first.x).toBeGreaterThan(10.1);
    expect(first.x).toBeLessThan(10.6);

    const second = interp.sample(16.67)!;
    expect(second.x).toBeGreaterThan(first.x);
    expect(second.x).toBeLessThan(11);
  });

  it('snaps immediately on teleport (dist > 4) and ignores same-tick duplicate updates without regressing', () => {
    const interp = new SnapshotInterpolator({ tickMs: 50, delayMs: 80 });
    interp.push(0, { x: 0, y: 70, z: 0 });
    interp.push(50, { x: 1, y: 70, z: 0 });
    interp.push(100, { x: 2, y: 70, z: 0 });

    const before = interp.sample(16.67)!;
    // Same simMs=100 duplicate non-move update (e.g. health/abilities) must not regress playhead
    interp.push(100, { x: 2, y: 70, z: 0 });
    const afterDup = interp.sample(16.67)!;
    expect(afterDup.x).toBeGreaterThanOrEqual(before.x);

    // Server teleport +25 blocks
    interp.push(150, { x: 27, y: 90, z: -12 });
    const afterTp = interp.sample(16.67)!;
    expect(afterTp).toEqual({ x: 27, y: 90, z: -12 });
  });
});

describe('Instance.physTick & Gateway direct tick push', () => {
  it('increments physTick per physics step and pushes immediately through Gateway even within 35ms of a non-tick update', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phys-gw-'));
    dirs.push(dir);
    const mgr = new Manager(dir, 'Asia/Shanghai');
    const cfg: AppConfig = {
      bind: '127.0.0.1',
      port: 0,
      token: '',
      allowedOrigins: [],
      dataDir: dir,
      builtinDir: null,
      logDir: dir,
      timezone: 'Asia/Shanghai',
      resourceRoots: [],
      mode: 'normal',
      root: dir,
      sessionSecret: '',
    };
    const server = http.createServer();
    new Gateway(cfg, mgr, server);
    const instCfg = mgr.create({
      mcVersion: '1.12.2',
      name: 'PhysBot',
      host: '127.0.0.1',
      port: 25565,
      username: 'PhysBot',
      auth: 'offline',
      adapter: 'forge',
      autoReconnect: false,
      reconnectMaxAttempts: 0,
      reconnectBaseDelaySec: 2,
      viewDistance: 4,
      simulator: true,
    });
    const { inst } = mgr.get(instCfg.id);
    inst.conn = 'ready';
    inst.spawned = true;
    (inst as any).client = { write: () => {} };
    inst.send = () => true;
    inst.world.columns.set(World.key(0, 0), { sections: Array(16).fill(null), receivedAt: Date.now() });
    inst.world.setBlock(0, 5, 0, 16);
    inst.phys.pos = { x: 0.5, y: 10, z: 0.5 };
    inst.phys.flying = true;
    inst.allowFlying = true;
    inst.claimControl('test-ws-client-1');

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const received: Array<{ pos: { x: number; y: number; z: number }; physTick?: number }> = [];

    cleanups.push(async () => {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        await new Promise<void>((r) => {
          ws.once('close', () => r());
          ws.close();
          setTimeout(r, 200);
        });
      }
      mgr.scheduler.stop();
      await new Promise<void>((r) => server.close(() => r()));
    });

    await new Promise<void>((resolve, reject) => {
      ws.once('error', reject);
      ws.on('open', () => {
        ws.send(JSON.stringify({ v: PROTOCOL_VERSION, rid: '1', msg: { type: 'hello', clientId: 'test-ws-client-1' } }));
        ws.send(JSON.stringify({ v: PROTOCOL_VERSION, rid: '2', msg: { type: 'subscribe', instanceId: instCfg.id } }));
      });
      ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.type === 'player' && msg.instanceId === instCfg.id) received.push(msg.p);
        if (msg.type === 'ack' && msg.rid === '2') {
          if (msg.ok) resolve();
          else reject(new Error(msg.error ?? 'subscribe failed'));
        }
      });
    });

    const initialCount = received.length;
    expect(initialCount).toBeGreaterThanOrEqual(1);
    const startTick = inst.physTick;

    // Trigger a non-tick 'player' emit (<35ms before next tick()) and then run 3 physics ticks immediately.
    // All 3 fresh physTicks must flush immediately without waiting for startPlayerPump's 35ms coalescing timer.
    inst.emit('player');
    inst.manualInput.forward = true;
    (inst as any).tick();
    (inst as any).tick();
    (inst as any).tick();

    expect(inst.physTick).toBe(startTick + 3);
    expect(inst.playerView().physTick).toBe(startTick + 3);

    await new Promise((r) => setTimeout(r, 5));
    const ticksAfter = received.slice(initialCount).map((p) => p.physTick);
    expect(ticksAfter).toEqual([startTick + 1, startTick + 2, startTick + 3]);
  });
});
