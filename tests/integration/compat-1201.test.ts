import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Instance } from '../../src/server/instance/instance';
import { Manager } from '../../src/server/instance/manager';
import { IDS_1201, SimServer1201 } from '../../src/sim/server1201';
import { freePort, sleep, until } from './harness';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function start1201(forge = false) {
  const port = await freePort();
  const sim = new SimServer1201({ port, forge });
  await sim.start();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc1201-it-'));
  const mgr = new Manager(dataDir, 'Asia/Shanghai');
  const cfg = mgr.create({
    mcVersion: '1.20.1',
    name: forge ? 'Forge1201Bot' : 'Vanilla1201Bot',
    host: '127.0.0.1',
    port,
    username: forge ? 'Forge1201Bot' : 'Vanilla1201Bot',
    auth: 'offline',
    adapter: forge ? 'forge' : 'vanilla',
    autoReconnect: false,
    reconnectMaxAttempts: 0,
    reconnectBaseDelaySec: 2,
    viewDistance: 4,
    simulator: true,
  });
  const { inst } = mgr.get(cfg.id);
  cleanups.push(async () => {
    for (const e of mgr.entries.values()) { e.runner.cancel(); e.inst.disconnect(true); }
    mgr.scheduler.stop();
    await sleep(80);
    sim.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  await inst.connect();
  await until(() => inst.conn === 'ready' && inst.inv.isReady().ok, '1.20.1 ready');
  return { sim, mgr, inst };
}

describe('1.20.1 vanilla & Forge FML3 integration (local protocol 763 simulator)', () => {
  it('connects vanilla 1.20.1 at negative Y, navigates, digs, places, syncs containers/crafting, chat, entities & multi_block_change', async () => {
    const { sim, inst } = await start1201(false);

    // Negative Y world (-64..319) & TEs
    expect(inst.world.minY).toBe(-64);
    expect(inst.world.maxY).toBe(319);
    expect(inst.phys.pos.y).toBe(-59);
    expect(inst.world.getInfo(0, -60, 0)?.name).toBe('deepslate');
    expect(inst.world.getInfo(-4, -59, -1)?.name).toBe('deepslate_iron_ore');
    expect(inst.world.getBlockEntityId(3, -59, 0)).toBe('minecraft:chest');

    // Entities spawned via merged spawn_entity + metadata key 8
    await until(() => [...inst.entities.values()].some((e) => e.kind === 'mob' && e.type === 'zombie'), 'zombie spawned');
    await until(() => [...inst.entities.values()].some((e) => e.kind === 'item' && e.item?.id === IDS_1201.ironIngotItem), 'item entity metadata');

    // Navigate & dig deepslate_iron_ore at (-4, -59, -1) with diamond pickaxe (slot 1 -> hotbar 37)
    const ac = new AbortController();
    inst.holdHotbar(1);
    await inst.goto({ x: -3, y: -59, z: -1 }, 1.5, ac.signal);
    await inst.dig({ x: -4, y: -59, z: -1 }, ac.signal);
    expect(sim.stats.digs).toBe(1);
    expect(sim.stats.sequences.length).toBeGreaterThanOrEqual(2);
    expect(inst.blocks.isAirState(inst.world.getState(-4, -59, -1)!)).toBe(true);

    // Place cobblestone at (-2, -59, -1)
    inst.holdHotbar(0);
    await inst.goto({ x: -1, y: -59, z: -1 }, 2.2, ac.signal);
    await inst.place({ x: -2, y: -59, z: -1 }, ac.signal);
    expect(sim.stats.places).toBe(1);
    expect(inst.world.getInfo(-2, -59, -1)?.name).toBe('cobblestone');

    // 1.20.1 multi_block_change at section cy = -4 (y = -64..-49)
    sim.triggerMultiBlockChange(0, -4, 0, [[2, 5, 2, IDS_1201.stoneState]]);
    await until(() => inst.world.getState(2, -59, 2) === IDS_1201.stoneState, 'multi_block_change applied');

    // Open chest at (3, -59, 0), shift-click & forced resync via stateId mismatch
    await inst.goto({ x: 2, y: -59, z: 0 }, 1.8, ac.signal);
    await inst.openContainer({ x: 3, y: -59, z: 0 }, ac.signal);
    expect(inst.inv.open?.type).toBe('minecraft:chest');
    expect(inst.inv.open?.slots[0]?.id).toBe(IDS_1201.ironOreItem);
    const shiftRes = await inst.inv.click({ windowId: inst.inv.open!.windowId, gen: inst.inv.open!.gen, slot: 0, button: 0, mode: 1, source: 'task' });
    expect(shiftRes.status).toBe('done');
    const resyncRes = await inst.inv.requestResync();
    expect(resyncRes.status).toBe('done');
    expect(sim.stats.resyncRequests).toBeGreaterThanOrEqual(1);
    inst.inv.closeWindow();

    // Chat message & slash command
    inst.sendChat('hello 1.20.1');
    inst.sendChat('/ping');
    await until(() => inst.chatLog.some((l) => l.text.includes('pong 1.20.1')), 'chat command reply');
    expect(sim.stats.chats).toContain('hello 1.20.1');
    expect(sim.stats.commands).toContain('ping');
  }, 45_000);

  it('completes Forge 1.20.1 FML3 handshake and syncs custom block/item registries', async () => {
    const { sim, inst } = await start1201(true);
    expect(sim.stats.fmlHandshakes).toBe(1);
    expect(inst.forgeInfo?.mods).toBe(3);
    expect(inst.forgeInfo?.registries).toBeGreaterThanOrEqual(2);
    expect(inst.items.info(4100).name).toBe('example1201:cobalt_ingot');
    expect(inst.serverBrand).toBe('forge');
  }, 30_000);

  it('rejects protocol mismatch cleanly when 1.20.1 connects to 1.12.2 peer before login', async () => {
    const port = await freePort();
    const peer = require('minecraft-protocol').createServer({ host: '127.0.0.1', port, version: '1.12.2', 'online-mode': false });
    await new Promise<void>((r) => peer.once('listening', r));
    let inst: Instance | undefined;
    try {
      inst = new Instance({
        id: 'inst_mismatch', name: 'VerCheck', host: '127.0.0.1', port, username: 'VerCheck',
        auth: 'offline', adapter: 'forge', mcVersion: '1.20.1', autoReconnect: false, reconnectMaxAttempts: 0, reconnectBaseDelaySec: 2, viewDistance: 4, simulator: true,
      });
      await inst.connect();
      expect(inst.conn).toBe('error');
      expect(inst.connDetail).toMatch(/版本不兼容.*协议 340.*1\.20\.1.*协议 763/);
    } finally {
      inst?.disconnect(true);
      peer.close();
    }
  }, 15_000);
});
