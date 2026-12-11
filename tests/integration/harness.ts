import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { SimServer, IDS } from '../../src/sim/server';
import { Manager } from '../../src/server/instance/manager';
import type { Task } from '../../src/shared/task';
import type { TaskStatus } from '../../src/shared/types';

export async function freePort(): Promise<number> {
  return new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => res(p)); }); });
}
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export async function until<T>(fn: () => T | Promise<T>, what: string, timeoutMs = 20000, stepMs = 50): Promise<NonNullable<T>> {
  const t0 = Date.now();
  let last: T | undefined;
  while (Date.now() - t0 < timeoutMs) {
    last = await fn();
    if (last) return last as NonNullable<T>;
    await sleep(stepMs);
  }
  throw new Error(`timeout waiting for ${what} (last=${JSON.stringify(last)})`);
}

export interface Harness {
  sim: SimServer;
  mgr: Manager;
  dataDir: string;
  addBot(name: string, opts?: Partial<{ autoReconnect: boolean; reconnectMaxAttempts: number; reconnectBaseDelaySec: number; adapter: 'vanilla' | 'forge' }>): Promise<string>;
  /** an instance that logs in with a saved account (not connected yet) */
  addAccountInstance(name: string, accountId: string): string;
  close(): Promise<void>;
}

/** sessionServer: online mode (logins verified there, e.g. a FakeSkinSite's `${root}/sessionserver`) */
export async function startHarness(opts: Partial<{ forge: boolean; windowIdCycle: number; smeltMs: number; sessionServer: string }> = {}): Promise<Harness> {
  const port = await freePort(), controlPort = await freePort();
  const sim = new SimServer({ port, controlPort, forge: opts.forge ?? false, windowIdCycle: opts.windowIdCycle ?? 3, smeltMs: opts.smeltMs ?? 200, ...(opts.sessionServer ? { sessionServer: opts.sessionServer } : {}) });
  await sim.start();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcit-'));
  const mgr = new Manager(dataDir, 'Asia/Shanghai');
  return {
    sim, mgr, dataDir,
    async addBot(name, o = {}) {
      const cfg = mgr.create({
        name, host: '127.0.0.1', port, username: name, auth: 'offline', adapter: o.adapter ?? (opts.forge ? 'forge' : 'vanilla'),
        autoReconnect: o.autoReconnect ?? false, reconnectMaxAttempts: o.reconnectMaxAttempts ?? 0, reconnectBaseDelaySec: o.reconnectBaseDelaySec ?? 2, viewDistance: 4, simulator: true,
      });
      const { inst } = mgr.get(cfg.id);
      await inst.connect();
      await until(() => inst.conn === 'ready' && inst.inv.isReady().ok, `${name} ready`);
      return cfg.id;
    },
    addAccountInstance(name, accountId) {
      return mgr.create({
        name, host: '127.0.0.1', port, username: '', auth: 'account', accountId, adapter: opts.forge ? 'forge' : 'vanilla',
        autoReconnect: false, reconnectMaxAttempts: 0, reconnectBaseDelaySec: 2, viewDistance: 4, simulator: true,
      }).id;
    },
    async close() {
      for (const e of mgr.entries.values()) { e.runner.cancel(); e.inst.disconnect(true); }
      mgr.scheduler.stop();
      await sleep(100);
      sim.stop();
    },
  };
}

/** Targets used by most tests (positions match the simulator's fixed layout). */
export function addBaseTargets(h: Harness, iid: string) {
  const t = (name: string, kind: 'container' | 'machine' | 'area' | 'position', pos?: { x: number; y: number; z: number }, extra: object = {}) =>
    h.mgr.upsertTarget(iid, { name, group: 'base', kind, pos, ...extra } as any).id;
  return {
    raw: t('raw', 'container', { x: 3, y: 6, z: 0 }),
    out: t('out', 'container', { x: 3, y: 6, z: -3 }),
    furnace: t('furnace', 'machine', { x: 3, y: 6, z: 3 }),
    modMachine: t('modmachine', 'machine', { x: 3, y: 6, z: 6 }),
    mine: t('mine', 'area', undefined, { min: { x: -6, y: 6, z: -2 }, max: { x: -4, y: 6, z: 0 } }),
  };
}

export function produceTask(iid: string, tg: ReturnType<typeof addBaseTargets>, count: number, extraSteps: Task['steps'] = []): Task {
  return {
    id: 'task_' + Math.random().toString(36).slice(2, 8), instanceId: iid, name: 'smelt', updatedAt: Date.now(), layout: {}, events: [],
    auth: { areas: [], allowMine: false, allowPlace: false, allowAttack: false, allowAttackPlayers: false },
    steps: [
      { id: 'p', kind: 'produce', source: tg.raw, machine: tg.furnace, input: { id: IDS.ironOre, damage: 0 }, inputPerOutput: 1, inputSlots: [0], product: { id: IDS.ironIngot, damage: 0 }, outputSlots: [2], count, batch: 16, timeoutSec: 30, preexistingOutput: 'pause' },
      { id: 'd', kind: 'deposit', target: tg.out, slots: [0, 1, 2, 3], item: { id: IDS.ironIngot, damage: 0 }, count },
      ...extraSteps,
    ],
  };
}

export async function waitStatus(h: Harness, iid: string, statuses: TaskStatus[], timeoutMs = 60000) {
  const { runner } = h.mgr.get(iid);
  await until(() => statuses.includes(runner.view().status) && !(runner as any).running, `status ${statuses.join('|')} (now ${runner.view().status}: ${runner.view().message})`, timeoutMs);
  return runner.view();
}

/** Server-side truth: total count of an item id across all containers, player inventories and cursors. */
export function totalOf(sim: SimServer, id: number) {
  let n = 0;
  for (const c of sim.containers.values()) for (const s of c.slots) if (s && s.id === id) n += s.count;
  for (const p of sim.players.values()) {
    for (const s of p.inv) if (s && s.id === id) n += s.count;
    if (p.cursor && p.cursor.id === id) n += p.cursor.count;
  }
  for (const o of sim.offline.values()) for (const s of o.inv) if (s && s.id === id) n += s.count;
  for (const it of sim.items.values()) if (it.item.id === id) n += it.item.count;
  return n;
}
export function containerCount(sim: SimServer, key: string, id: number) {
  return (sim.containers.get(key)?.slots ?? []).reduce((a, s) => a + (s && s.id === id ? s.count : 0), 0);
}
export { IDS };
