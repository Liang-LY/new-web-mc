import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AppConfig } from '../../src/server/config';
import { Gateway } from '../../src/server/gateway';
import { Manager } from '../../src/server/instance/manager';
import { World } from '../../src/server/world/world';

const dirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function setupEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manual-click-'));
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
  const gw = new Gateway(cfg, mgr, server);
  const instCfg = mgr.create({
    mcVersion: '1.12.2',
    name: 'ClickBot',
    host: '127.0.0.1',
    port: 25565,
    username: 'ClickBot',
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
  inst.phys.pos = { x: 0.5, y: 1, z: 0.5 };
  inst.world.columns.set(World.key(0, 0), { sections: Array(16).fill(null), receivedAt: Date.now() });
  inst.world.setBlock(0, 1, 2, 16); // stone at (0, 1, 2)
  inst.world.recordKnownTeBlock(0, 1, 2);
  inst.world.ensurePlaceholderBlockEntity(0, 1, 2, 'storagedrawers:basicdrawers.1');

  const sent: Array<{ name: string; data: Record<string, unknown> }> = [];
  inst.send = (name: string, data: Record<string, unknown>) => {
    sent.push({ name, data });
    return true;
  };
  cleanups.push(async () => {
    mgr.scheduler.stop();
    await new Promise<void>((r) => server.close(() => r()));
  });
  return { gw, mgr, inst, instanceId: instCfg.id, sent };
}

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('manual Web 3D left-click short-tap and hold-to-dig', () => {
  it('tapBlock succeeds on a TileEntity drawer without tripping dig guard, flushing look toward clicked face/cursor', async () => {
    const { inst, sent } = setupEnv();
    await inst.tapBlock({ x: 0, y: 1, z: 2 }, 2, undefined, { cursor: { x: 0.25, y: 0.75, z: 0.0 } });

    const lookIdx = sent.findIndex((p) => p.name === 'look');
    const startIdx = sent.findIndex((p) => p.name === 'block_dig' && p.data.status === 0);
    const abortIdx = sent.findIndex((p) => p.name === 'block_dig' && p.data.status === 1);
    expect(lookIdx).toBeGreaterThanOrEqual(0);
    expect(startIdx).toBeGreaterThan(lookIdx);
    expect(abortIdx).toBeGreaterThan(startIdx);
    expect(sent[startIdx]?.data).toMatchObject({ location: { x: 0, y: 1, z: 2 }, face: 2 });
    expect(sent[abortIdx]?.data).toMatchObject({ location: { x: 0, y: 1, z: 2 }, face: 2 });
  });

  it('inst.dig flushes look toward clicked face/cursor and sends block_dig(status: 1, face) when aborted', async () => {
    const { inst, sent } = setupEnv();
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error('abort')), 30);

    await expect(
      inst.dig({ x: 0, y: 1, z: 2 }, ac.signal, { allowTileEntity: true, face: 2, cursor: { x: 0.5, y: 0.5, z: 0 } }),
    ).rejects.toThrow();

    const lookIdx = sent.findIndex((p) => p.name === 'look');
    const startIdx = sent.findIndex((p) => p.name === 'block_dig' && p.data.status === 0);
    const abortIdx = sent.findIndex((p) => p.name === 'block_dig' && p.data.status === 1);
    expect(lookIdx).toBeGreaterThanOrEqual(0);
    expect(startIdx).toBeGreaterThan(lookIdx);
    expect(abortIdx).toBeGreaterThan(startIdx);
    expect(sent[startIdx]?.data.face).toBe(2);
    expect(sent[abortIdx]?.data.face).toBe(2);
  });

  it('Gateway manualAction handles tap_block, hold dig_start allowing manual TE dig, and dig_stop abort', async () => {
    const { gw, inst, instanceId, sent } = setupEnv();
    inst.claimControl('web-client-1');
    const clientStub = { connId: 'web-client-1', clientId: 'web-client-1' };

    const tapRes = await (gw as any).manualAction(clientStub, {
      type: 'input.action',
      instanceId,
      action: 'tap_block',
      block: { x: 0, y: 1, z: 2 },
      face: 2,
      cursor: { x: 0.5, y: 0.5, z: 0 },
    });
    expect(tapRes).toEqual({ status: 'tapped' });
    expect(sent.some((p) => p.name === 'block_dig' && p.data.status === 0 && p.data.face === 2)).toBe(true);
    expect(sent.some((p) => p.name === 'block_dig' && p.data.status === 1 && p.data.face === 2)).toBe(true);

    sent.length = 0;
    const digPromise = (gw as any).manualAction(clientStub, {
      type: 'input.action',
      instanceId,
      action: 'dig_start',
      block: { x: 0, y: 1, z: 2 },
      face: 2,
      cursor: { x: 0.5, y: 0.5, z: 0 },
    });
    await new Promise((r) => setTimeout(r, 30));
    const stopRes = await (gw as any).manualAction(clientStub, {
      type: 'input.action',
      instanceId,
      action: 'dig_stop',
    });
    expect(stopRes).toEqual({ status: 'stopped' });
    await expect(digPromise).resolves.toEqual({ status: 'aborted' });
    expect(sent.some((p) => p.name === 'block_dig' && p.data.status === 1 && p.data.face === 2)).toBe(true);
  });
});
