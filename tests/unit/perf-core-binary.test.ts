import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BlockRegistry, ItemRegistry } from '../../src/server/world/blocks';
import { World } from '../../src/server/world/world';
import { findPath, packRelPathKey } from '../../src/server/physics/pathfind';
import { physicsTick, NO_INPUT, type PhysState } from '../../src/server/physics/physics';
import { encodeBinaryChunkFrame } from '../../src/server/gateway';
import { nbtHash } from '../../src/server/inventory/slots';
import { writeJsonAtomicAsync } from '../../src/server/store/atomic-json';
import { JsonStore } from '../../src/server/store/persist';
import { ModStateTracker } from '../../src/server/mods/registry';
import { modAdapters } from '../../src/server/mods/index';
import { RollingNoiseTracker } from '../../src/server/mcp/receipt';
import { Instance } from '../../src/server/instance/instance';
import { TaskRunner } from '../../src/server/tasks/runner';
import { packBlockState } from '../../src/shared/block-state';
import type { InstanceConfig, Target } from '../../src/shared/types';
import type { Task } from '../../src/shared/task';

function testInstConfig(id: string): InstanceConfig {
  return {
    id,
    name: id,
    host: '127.0.0.1',
    port: 25565,
    username: 'bot',
    auth: 'offline',
    adapter: 'vanilla',
    mcVersion: '1.12.2',
    viewDistance: 4,
    autoReconnect: false,
    reconnectMaxAttempts: 0,
    reconnectBaseDelaySec: 5,
    simulator: false,
  };
}

const tempDirs: string[] = [];
function makeTempDir(prefix = 'mc-perf-core-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('ItemRegistry O(1) lookup & durability-normalized infoCache', () => {
  it('resolves vanilla and Forge item IDs in O(1) and invalidates on registry sync', () => {
    const items = new ItemRegistry('1.12.2');
    const stoneId = items.vanillaIds().get('stone');
    expect(stoneId).toBeDefined();
    expect(items.idByName('stone')).toBe(stoneId);
    expect(items.idByName('minecraft:stone')).toBe(stoneId);
    expect(items.idByName('appliedenergistics2:certus_quartz_crystal')).toBeUndefined();

    items.setForgeItems(new Map([
      [1, 'minecraft:stone'],
      [4096, 'appliedenergistics2:certus_quartz_crystal'],
    ]));
    expect(items.idByName('minecraft:stone')).toBe(1);
    expect(items.idByName('appliedenergistics2:certus_quartz_crystal')).toBe(4096);
  });

  it('reuses single cache entry across tool durability values while keeping metadata variants distinct', () => {
    const items = new ItemRegistry('1.12.2');
    const pickId = items.idByName('minecraft:diamond_pickaxe')!;
    const dyeId = items.idByName('minecraft:dye')!;
    expect(pickId).toBeGreaterThan(0);
    expect(dyeId).toBeGreaterThan(0);

    const p0 = items.info(pickId, 0);
    const p1 = items.info(pickId, 1);
    const p999 = items.info(pickId, 999);
    // Same normalized cache object reference across durability wear
    expect(p1).toBe(p0);
    expect(p999).toBe(p0);
    expect(p999.maxDurability).toBeGreaterThan(100);

    // Metadata variants (dye colors) must remain distinct
    const inkSac = items.info(dyeId, 0);
    const orangeDye = items.info(dyeId, 14);
    expect(inkSac.displayName).not.toBe(orangeDye.displayName);
  });
});

describe('A* binary min-heap & 50-bit relative safe integer keys', () => {
  it('packs negative and large relative offsets injectively within IEEE-754 safe integers', () => {
    const samples: [number, number, number][] = [
      [0, 0, 0],
      [-1, 0, 0],
      [0, -64, 0],
      [0, 320, 0],
      [-131000, -8000, 131000],
      [131000, 8000, -131000],
    ];
    const seen = new Set<number>();
    for (const [dx, dy, dz] of samples) {
      const k = packRelPathKey(dx, dy, dz);
      expect(Number.isSafeInteger(k)).toBe(true);
      expect(k).toBeGreaterThanOrEqual(0);
      seen.add(k);
    }
    expect(seen.size).toBe(samples.length);
  });

  it('finds optimal detour at 1.20.1 negative Y (minY=-64) near +/-30M world border', () => {
    const reg = new BlockRegistry('1.20.1');
    const world = new World(0, reg);
    // Locatestone state in 1.20.1
    const stoneState = reg.mcData.blocksByName.stone.minStateId as number;

    const baseX = 29_999_504; // chunk 1874969
    const baseZ = -29_999_504; // chunk -1874969
    const cx = baseX >> 4;
    const cz = baseZ >> 4;
    world.columns.set(World.key(cx, cz), {
      sections: new Array(world.sectionsCount).fill(null),
      receivedAt: Date.now(),
    });

    // Build a 7x7 platform at y = -60 (standing feet at y = -59)
    for (let x = baseX; x <= baseX + 8; x++) {
      for (let z = baseZ; z <= baseZ + 8; z++) {
        expect(world.setBlock(x, -60, z, stoneState)).toBe(true);
      }
    }
    // Wall blocking direct x=baseX+4 for z=baseZ..baseZ+5 (height 2)
    for (let z = baseZ; z <= baseZ + 5; z++) {
      world.setBlock(baseX + 4, -59, z, stoneState);
      world.setBlock(baseX + 4, -58, z, stoneState);
    }

    const res = findPath(
      world,
      { x: baseX + 1.5, y: -59, z: baseZ + 2.5 },
      { x: baseX + 6, y: -59, z: baseZ + 2 },
      0,
    );
    expect(res.ok).toBe(true);
    expect(res.path.length).toBeGreaterThan(6);
    expect(res.path[0]).toEqual({ x: baseX + 1, y: -59, z: baseZ + 2 });
    expect(res.path[res.path.length - 1]).toEqual({ x: baseX + 6, y: -59, z: baseZ + 2 });
  });

  it('penalizes thin mod conduit floors via precomputed BlockInfo.thinConduitAssumed', () => {
    const reg = new BlockRegistry('1.12.2');
    reg.setForgeBlocks(new Map([
      [1, 'minecraft:stone'],
      [2500, 'appliedenergistics2:part_cable_bus'],
    ]));
    const stoneState = packBlockState(1, 0);
    const cableState = packBlockState(2500, 0);
    expect(reg.info(cableState).thinConduitAssumed).toBe(true);
    expect(reg.info(stoneState).thinConduitAssumed).toBe(false);

    const world = new World(0, reg);
    world.columns.set(World.key(0, 0), { sections: new Array(16).fill(null), receivedAt: Date.now() });
    // Direct row z=2 uses cable floor at x=2..4; detour z=3 uses stone floor
    for (let x = 1; x <= 5; x++) {
      world.setBlock(x, 63, 2, x >= 2 && x <= 4 ? cableState : stoneState);
      world.setBlock(x, 63, 3, stoneState);
    }
    const res = findPath(world, { x: 1.5, y: 64, z: 2.5 }, { x: 5, y: 64, z: 2 }, 0);
    expect(res.ok).toBe(true);
    // Detour through z=3 avoids stepping onto the thin conduit floor at (3,63,2)
    expect(res.path.some((p) => p.z === 3)).toBe(true);
  });
});

describe('physicsTick sneak-edge pre-scan & Guardrail 7 unknown_collision scoping', () => {
  it('clamps movement at overhang edge when sneaking without falsely blocking on deep unknown blocks', () => {
    const reg = new BlockRegistry('1.12.2');
    const world = new World(0, reg);
    world.columns.set(World.key(0, 0), { sections: new Array(16).fill(null), receivedAt: Date.now() });
    const stoneState = packBlockState(1, 0);
    const unknownState = packBlockState(3999, 0); // unnamed unknown block -> collision === 'unknown'
    expect(reg.info(unknownState).collision).toBe('unknown');

    // Solid block at (4, 63, 4), unknown block buried at (4, 61, 4) (2 blocks below feet y=64)
    world.setBlock(4, 63, 4, stoneState);
    world.setBlock(4, 61, 4, unknownState);

    const st: PhysState = {
      pos: { x: 4.5, y: 64, z: 4.5 },
      vel: { x: 0, y: 0, z: 0 },
      yaw: 0,
      pitch: 0,
      onGround: true,
      collidedH: false,
      inWater: false,
    };

    // Standing / walking on top of stone at y=64 must NOT hit unknown_collision at y=61
    const idle = physicsTick(world, st, { ...NO_INPUT, sneak: true });
    expect(idle.blocked).toBe('none');

    // Sneaking toward +Z off the single stone block at (4, 63, 4) must clamp and never fall off edge
    for (let t = 0; t < 25; t++) {
      const tick = physicsTick(world, st, { ...NO_INPUT, forward: 1, sneak: true });
      expect(tick.blocked).toBe('none');
    }
    expect(st.pos.y).toBe(64);
    expect(st.pos.z).toBeLessThanOrEqual(5.31);
  });
});

describe('0x01 binary chunk frame wire format & alignment', () => {
  it('encodes 4-byte aligned 16-bit and 32-bit sections (including >0x80000000 NEID states)', () => {
    const sec0 = new Uint16Array(4096);
    sec0[0] = 17;
    sec0[4095] = 65534;

    const sec5 = new Uint32Array(4096);
    const neidState = packBlockState(1200, 25); // > 0x80000000 unsigned 32-bit NEID state!
    expect(neidState).toBeGreaterThan(0x80000000);
    sec5[0] = neidState;
    sec5[2048] = 0x12345678;
    sec5[4095] = 0xffffffff;

    const sections: (Uint16Array | Uint32Array | null)[] = new Array(24).fill(null);
    sections[0] = sec0;
    sections[5] = sec5;

    for (const instanceId of ['a', 'ab', 'abc', 'inst_5', ' survival-1201-节点 ']) {
      const frame = encodeBinaryChunkFrame(instanceId, -1234, 5678, sections, true);
      expect(frame[0]).toBe(0x01);
      const idLen = frame[1]!;
      expect(idLen).toBe(Buffer.byteLength(instanceId, 'utf8'));
      expect(frame.subarray(2, 2 + idLen).toString('utf8')).toBe(instanceId);

      const headerOffset = (2 + idLen + 3) & ~3;
      expect(headerOffset % 4).toBe(0);
      for (let p = 2 + idLen; p < headerOffset; p++) {
        expect(frame[p]).toBe(0);
      }

      const dv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
      expect(dv.getInt32(headerOffset, true)).toBe(-1234);
      expect(dv.getInt32(headerOffset + 4, true)).toBe(5678);
      expect(dv.getUint16(headerOffset + 8, true)).toBe(2);
      expect(dv.getUint16(headerOffset + 10, true)).toBe(1);

      const dirOffset = headerOffset + 12;
      expect(dv.getUint16(dirOffset, true)).toBe(0);
      expect(frame[dirOffset + 2]).toBe(16);
      expect(frame[dirOffset + 3]).toBe(0);

      expect(dv.getUint16(dirOffset + 4, true)).toBe(5);
      expect(frame[dirOffset + 6]).toBe(32);
      expect(frame[dirOffset + 7]).toBe(0);

      const dataOffset = dirOffset + 8;
      expect(dataOffset % 4).toBe(0);
      expect(frame.byteLength).toBe(dataOffset + 8192 + 16384);

      // Copy into standalone ArrayBuffer (as browser WebSocket binaryType='arraybuffer' delivers)
      const ab = frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength);
      const decoded0 = new Uint16Array(ab, dataOffset, 4096);
      const decoded5 = new Uint32Array(ab, dataOffset + 8192, 4096);
      expect(decoded0[0]).toBe(17);
      expect(decoded0[4095]).toBe(65534);
      expect(decoded5[0]).toBe(neidState);
      expect(decoded5[2048]).toBe(0x12345678);
      expect(decoded5[4095]).toBe(0xffffffff);
    }
  });
});

describe('World incremental stats, nbtHash WeakMap, and O(1) chunk unload indices', () => {
  it('maintains exact World.stats() and uniqueStates across setBlock promotions and unloads', () => {
    const reg = new BlockRegistry('1.12.2');
    const world = new World(0, reg);
    world.columns.set(World.key(2, -3), { sections: new Array(16).fill(null), receivedAt: Date.now(), uniqueStates: new Set() });
    expect(world.stats()).toEqual({ columns: 1, sections: 0, bytes: 0 });

    const st16 = packBlockState(1, 0);
    world.setBlock(32, 10, -48, st16);
    expect(world.stats()).toEqual({ columns: 1, sections: 1, bytes: 8192 });

    const st32 = packBlockState(5000, 3);
    world.setBlock(33, 10, -48, st32);
    expect(world.stats()).toEqual({ columns: 1, sections: 1, bytes: 16384 });
    expect(world.columns.get(World.key(2, -3))!.uniqueStates?.has(st32)).toBe(true);

    world.applyUnload(2, -3);
    expect(world.stats()).toEqual({ columns: 0, sections: 0, bytes: 0 });
  });

  it('caches nbtHash via WeakMap and cleans chunk indices in ModStateTracker & RollingNoiseTracker', () => {
    const tag = { type: 'compound', name: '', value: { Energy: { type: 'int', value: 42000 } } };
    const h1 = nbtHash(tag);
    const h2 = nbtHash(tag);
    expect(h1).toBeTruthy();
    expect(h2).toBe(h1);

    const tracker = new ModStateTracker(modAdapters);
    tracker.clear();
    const inst = new Instance(testInstConfig('t1'));
    const noise = new RollingNoiseTracker(inst);
    const now = Date.now();
    for (let i = 0; i < 4; i++) {
      noise.record('16,64,32', now + i, 1, 2);
      noise.record('48,64,32', now + i, 3, 2);
    }
    expect(noise.isNoisy('16,64,32', now + 10)).toBe(true);
    expect(noise.isNoisy('48,64,32', now + 10)).toBe(true);
    inst.emit('unload', 1, 2);
    expect(noise.isNoisy('16,64,32', now + 10)).toBe(false);
    expect(noise.isNoisy('48,64,32', now + 10)).toBe(true);
    noise.dispose();
  });
});

describe('Async atomic JSON persistence & TaskRunner pre-packet inflight barrier', () => {
  it('persists async writes atomically and never lets superseded async writes overwrite newer sync saves', async () => {
    const dir = makeTempDir();
    const file = path.join(dir, 'run.json');
    await writeJsonAtomicAsync(file, { step: 1 });
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ step: 1 });
    expect(fs.readdirSync(dir)).toEqual(['run.json']);

    const store = new JsonStore(file, () => ({ step: 0 }));
    const asyncSave = store.saveAsync({ step: 2 });
    store.save({ step: 3 }); // Newer synchronous save (e.g. cancel/estop)
    await asyncSave;
    expect(store.load()).toEqual({ step: 3 });
    expect(fs.readdirSync(dir)).toEqual(['run.json']);
  });

  it('guarantees overlapping saveAsync calls commit to disk before resolving (Guardrail 6)', async () => {
    const dir = makeTempDir();
    const file = path.join(dir, 'overlap.json');
    const store = new JsonStore(file, () => ({ step: 0 }));

    const p1 = store.saveAsync({ step: 1 });
    const p2 = store.saveAsync({ step: 2 });
    await p1;
    expect(fs.existsSync(file)).toBe(true);
    expect(store.load().step).toBeGreaterThanOrEqual(1);
    await p2;
    expect(store.load()).toEqual({ step: 2 });
    expect(fs.readdirSync(dir)).toEqual(['overlap.json']);
  });

  it('flushes inflight marker to disk before inv.click sends packet (Guardrail 6)', async () => {
    const dir = makeTempDir();
    const inst = new Instance(testInstConfig('runner-inst'));
    inst.conn = 'ready';
    inst.spawned = true;
    const stoneId = inst.items.idByName('minecraft:stone')!;
    // Populate slot 9 (main inventory) with stone so equipHotbar clicks slot 9 -> hotbar
    inst.inv.player[9] = { id: stoneId, damage: 0, count: 16, nbt: null, nbtHash: null };
    inst.inv.playerSynced = true;
    inst.inv.cursorKnown = true;

    let inflightOnDiskAtSend: string | null = null;
    const runFile = path.join(dir, 'runs', 'runner-inst.json');
    inst.inv.click = async () => {
      const onDisk = JSON.parse(fs.readFileSync(runFile, 'utf8')) as { inflight: string | null };
      inflightOnDiskAtSend = onDisk.inflight;
      return { txId: 'tx1', status: 'unknown', reason: 'simulated crash right after send' };
    };

    const task: Task = {
      id: 'task-1',
      name: 'place-test',
      instanceId: 'runner-inst',
      auth: { areas: ['area-1'], allowMine: false, allowPlace: true, allowAttack: false, allowAttackPlayers: false },
      events: [],
      layout: {},
      updatedAt: 0,
      steps: [{ id: 's1', kind: 'place_block', target: 'pt-1', item: { id: stoneId, damage: 0, label: 'stone' } }],
    };
    const targets = new Map<string, Target>([
      ['area-1', { id: 'area-1', instanceId: 'runner-inst', name: 'a', group: '', kind: 'area', server: '127.0.0.1:25565', dimension: 0, createdAt: 0, min: { x: 0, y: 0, z: 0 }, max: { x: 10, y: 100, z: 10 } }],
      ['pt-1', { id: 'pt-1', instanceId: 'runner-inst', name: 'p', group: '', kind: 'position', server: '127.0.0.1:25565', dimension: 0, createdAt: 0, pos: { x: 2, y: 64, z: 2 } }],
    ]);

    const runner = new TaskRunner(inst, {
      dataDir: dir,
      getTask: (id) => (id === 'task-1' ? task : undefined),
      getTarget: (id) => targets.get(id),
      notify: () => {},
    });
    const settled = new Promise<void>(resolve => {
      const onChange = () => {
        if (runner.isBusy()) return;
        runner.off('changed', onChange);
        resolve();
      };
      runner.on('changed', onChange);
    });
    expect(runner.start('task-1').ok).toBe(true);
    await settled;
    expect(inflightOnDiskAtSend).toBe('整理快捷栏：拿起');
    expect(runner.rec.status).toBe('failed');
    expect(runner.rec.needsUserAck).toBe(true);
  });
});

describe('Reconnect inferredCollisions retention & cursorUncertain rejection barrier', () => {
  it('retains resource-inferred mod fluid hazards and passable plants across Instance.refreshRegistries()', () => {
    const inst = new Instance(testInstConfig('inferred-retain'));
    const inferred = new Map<string, 'fluid_hazard' | 'assumed_none' | 'unknown'>([
      ['biomesoplenty:poison', 'fluid_hazard'],
      ['biomesoplenty:clover', 'assumed_none'],
    ]);
    inst.blocks.setInferredCollisions(inferred);
    expect(inst.blocks.getInferredCollisions()).toBe(inferred);

    // Simulate reconnect / version refresh rebuilding BlockRegistry & ItemRegistry
    (inst as any).refreshRegistries();
    expect(inst.blocks.getInferredCollisions()).toBe(inferred);

    inst.blocks.setForgeBlocks(new Map([
      [2600, 'biomesoplenty:poison'],
      [2601, 'biomesoplenty:clover'],
    ]));
    const poisonInfo = inst.blocks.info(packBlockState(2600, 0));
    const cloverInfo = inst.blocks.info(packBlockState(2601, 0));
    expect(poisonInfo.fluid).toBe('mod_hazard');
    expect(poisonInfo.collisionSource).toBe('inferred');
    expect(cloverInfo.collision).toBe('none');
    expect(cloverInfo.collisionSource).toBe('inferred_soft');
  });

  it('keeps cursorKnown=false after a rejected real click until SetSlot(-1,-1) arrives, while allowing internalResync', async () => {
    const inst = new Instance(testInstConfig('cursor-barrier'));
    const sent: Array<{ name: string; data: any }> = [];
    (inst as any).send = (name: string, data: any) => { sent.push({ name, data }); return true; };

    const emptySlots = new Array(46).fill({ blockId: -1 });
    emptySlots[1] = { blockId: 5, itemCount: 2, itemDamage: 0 }; // 2x2 craft grid non-empty so closeBackpack checks cursorKnown
    emptySlots[36] = { blockId: 4, itemCount: 16, itemDamage: 0 };
    inst.inv.onWindowItems(0, emptySlots);
    expect(inst.inv.cursorKnown).toBe(true);

    // Real click on slot 36 rejected by server (e.g. server actually holds an item on cursor)
    const clickP = inst.inv.click({ windowId: 0, gen: inst.inv.playerGen, slot: 36, button: 0, mode: 0, source: 'manual' });
    const clickAction = sent.at(-1)!.data.action as number;
    inst.inv.onTransaction(0, clickAction, false);
    expect((await clickP).status).toBe('rejected');
    expect(inst.inv.cursorKnown).toBe(false);

    // Packet 1 of resync: WindowItems(0) arrives BEFORE SetSlot(-1,-1) -> cursorKnown must stay false!
    inst.inv.onWindowItems(0, emptySlots);
    expect(inst.inv.cursorKnown).toBe(false);
    expect(inst.inv.closeBackpack(false)).toMatchObject({ status: 'cursor' });

    // Packet 2 of resync: SetSlot(-1,-1) delivers real server cursor -> cursorKnown restored
    inst.inv.onSetSlot(-1, -1, { blockId: 4, itemCount: 8, itemDamage: 0 });
    expect(inst.inv.cursorKnown).toBe(true);
    expect(inst.inv.cursor).toMatchObject({ id: 4, count: 8 });
    inst.inv.onSetSlot(-1, -1, { blockId: -1 });

    // internalResync (requestResync) rejection + WindowItems(0) must NOT block cursorKnown when cursor is empty
    const resyncP = inst.inv.requestResync();
    const resyncAction = sent.at(-1)!.data.action as number;
    inst.inv.onTransaction(0, resyncAction, false);
    expect((await resyncP).status).toBe('done');
    inst.inv.onWindowItems(0, emptySlots);
    expect(inst.inv.cursorKnown).toBe(true);
  });
});
