import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Inventory } from '../../src/server/inventory/inventory';
import { Manager } from '../../src/server/instance/manager';
import { aimAtSubBox, ensureHeldItem, mcpAnnotateKnowledge, mcpBatchBlocks, mcpInteractWorld, mcpOperateWindow } from '../../src/server/mcp/actions';
import type { Vec3 } from '../../src/shared/types';
import { KnowledgeStore } from '../../src/server/mcp/knowledge';
import { parseNbtInput } from '../../src/server/mcp/nbt';
import { ResourceLibrary } from '../../src/server/resources/library';
import type { McpDeps } from '../../src/server/mcp/views';

const dirs: string[] = [];
const disposers: Array<() => Promise<void> | void> = [];

function makeTestEnv(mcVersion: '1.12.2' | '1.20.1' = '1.12.2') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-batch-'));
  dirs.push(dir);
  const mgr = new Manager(dir, 'Asia/Shanghai');
  const library = new ResourceLibrary(path.join(dir, 'resources'));
  const knowledge = new KnowledgeStore(dir);
  const cfg = mgr.create({
    mcVersion,
    name: 'BatchBot',
    host: '127.0.0.1',
    port: 25565,
    username: 'BatchBot',
    auth: 'offline',
    adapter: mcVersion === '1.12.2' ? 'forge' : 'vanilla',
    autoReconnect: false,
    reconnectMaxAttempts: 0,
    reconnectBaseDelaySec: 2,
    viewDistance: 4,
    simulator: true,
  });
  const { inst } = mgr.get(cfg.id);
  inst.conn = 'ready';
  inst.spawned = true;
  inst.gameMode = 1;
  inst.inv.playerSynced = true;
  inst.inv.heldSlot = 0;
  inst.phys.pos = { x: 266.5, y: 100, z: 266.5 };
  inst.phys.onGround = true;

  const sent: Array<{ name: string; data: Record<string, unknown> }> = [];
  (inst as any).client = {};
  inst.send = (name: string, data: Record<string, unknown>) => {
    sent.push({ name, data });
    return true;
  };
  disposers.push(() => mgr.mcp.dispose());
  return { deps: { mgr, library, mcp: mgr.mcp, knowledge } as McpDeps, instanceId: cfg.id, inst, sent };
}

afterEach(async () => {
  while (disposers.length) await disposers.pop()!();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('Inventory creativeSet NBT and ensureHeldItem combinations', () => {
  it('rejects a flattened block-only name before writing a creative inventory slot', async () => {
    const { inst, sent } = makeTestEnv('1.20.1');
    await expect(ensureHeldItem(inst, new AbortController().signal, {
      itemReg: 'minecraft:water', autoCreative: true,
    })).rejects.toThrow(/找不到物品 minecraft:water/);
    expect(inst.items.idByName('water')).toBeUndefined();
    expect(sent.some(p => p.name === 'set_creative_slot')).toBe(false);
  });

  it('blocks behavioral knowledge writes during human control and preserves noDig on a note-only update', () => {
    const { deps, instanceId } = makeTestEnv();
    const item = { instanceId, kind: 'hypothesis' as const, reg: 'review:ore' };
    mcpAnnotateKnowledge(deps, { ...item, noDig: true });
    const t = deps.mgr.upsertTarget(instanceId, { name: 'area', group: 'review', kind: 'area', min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 1, z: 1 }, protected: true });
    deps.mcp.manualLock(instanceId, 'manual review');
    for (const write of [
      { instanceId, kind: 'target_note' as const, targetId: t.id, protected: false },
      { instanceId, kind: 'collision' as const, reg: 'review:ore', collisionMode: 'none' as const },
      { ...item, noDig: false }, { ...item, wrenchOnly: true },
    ]) expect(() => mcpAnnotateKnowledge(deps, write)).toThrow(/锁定|manual review/);
    expect(mcpAnnotateKnowledge(deps, { ...item, note: 'observed' }).ok).toBe(true);
    expect(deps.knowledge.isProtectedFromDig('review:ore', 0)).toBe(true);
    expect(deps.mgr.targets.find(v => v.id === t.id)?.protected).toBe(true);
  });

  it('sends nbtData in set_creative_slot and accepts server-normalized NBT on resync', async () => {
    const sent: Array<{ name: string; data: Record<string, unknown> }> = [];
    const inv = new Inventory((n, d) => { sent.push({ name: n, data: d }); return true; }, () => 1, undefined, '1.12.2');
    inv.onWindowItems(0, Array.from({ length: 46 }, () => ({ blockId: -1 })));

    const clientNbt = parseNbtInput('{mekData:{stored:{gasName:"fusionFuelDT",amount:10}}}');
    const p = inv.creativeSet(44, { id: 500, damage: 0, count: 1, nbt: clientNbt }, 'task');

    const creativePkt = sent.find((s) => s.name === 'set_creative_slot');
    expect(creativePkt?.data.slot).toBe(44);
    expect((creativePkt?.data.item as any).nbtData).toEqual(clientNbt);

    // Trigger resync completion matching Inventory.doCreative order (confirm rejection of -999 click -> full window_items)
    const syncPkt = sent.find((s) => s.name === 'window_click')!;
    inv.onTransaction(0, syncPkt.data.action as number, false);
    const serverNbt = parseNbtInput('{mekData:{stored:{gasName:"fusionFuelDT",amount:10}},mekNormalized:1b}');
    const wireSlots = Array.from({ length: 46 }, () => ({ blockId: -1 })) as any[];
    wireSlots[44] = { blockId: 500, itemCount: 1, itemDamage: 0, nbtData: serverNbt };
    inv.onWindowItems(0, wireSlots);

    const res = await p;
    expect(res.status).toBe('done');
    expect(res.reason).toContain('规范化');
    expect(inv.player[44]?.nbtHash).toBeTruthy();
  });

  it('fills explicit hotbarSlot with itemReg + autoCreative when slot holds wrong item', async () => {
    const { inst } = makeTestEnv();
    inst.inv.onWindowItems(0, Array.from({ length: 46 }, () => ({ blockId: -1 })));
    // Mock creativeSet to update inv.player immediately cleanly
    inst.creativeSet = async (slot, item) => {
      inst.inv.player[slot] = item ? { id: item.id, damage: item.damage, count: item.count, nbt: item.nbt ?? null, nbtHash: null } : null;
      return { txId: 't1', status: 'done', reason: 'mocked' };
    };
    const stoneId = inst.items.vanillaIds().get('stone')!;
    const dirtId = inst.items.vanillaIds().get('dirt')!;
    inst.inv.player[38] = { id: stoneId, damage: 0, count: 64, nbt: null, nbtHash: null };

    await ensureHeldItem(inst, new AbortController().signal, {
      hotbarSlot: 2,
      itemReg: 'minecraft:dirt',
      meta: 0,
      autoCreative: true,
    });
    expect(inst.inv.heldSlot).toBe(2);
    expect(inst.inv.player[38]?.id).toBe(dirtId);
  });
});

describe('Sneak eye height, auto-sneak placement, batch_blocks retry, and subPart aiming', () => {
  it('uses version-exact sneak eye height (1.54 in 1.12.2, 1.27 in 1.20.1) in lookAt and useBlock', () => {
    const env12 = makeTestEnv('1.12.2');
    const env20 = makeTestEnv('1.20.1');
    expect(env12.inst.eyeHeight(false)).toBe(1.62);
    expect(env12.inst.eyeHeight(true)).toBe(1.54);
    expect(env20.inst.eyeHeight(true)).toBe(1.27);

    // Block directly ahead in +Z at y = 100 + 1.54 = 101.54 -> pitch must be 0 when sneaking in 1.12.2
    env12.inst.world.getState = () => 1 << 4;
    env12.inst.world.getInfo = () => ({ state: 1 << 4, id: 1, meta: 0, known: true, color: '#888', name: 'minecraft:stone', displayName: 'Stone', collision: 'full', collisionSource: 'vanilla', fluid: null, diggable: true, climbable: false, boxes: [] });
    env12.inst.useBlock({ x: 266, y: 101, z: 268 }, 2, { x: 0.5, y: 0.54, z: 0 }, { sneak: true });
    expect(env12.inst.phys.pitch).toBeCloseTo(0, 3);
    expect(env12.sent.some((s) => s.name === 'entity_action' && s.data.actionId === 'start_sneaking')).toBe(true);
  });

  it('auto-sneaks when placing against adjacent TileEntity / mod blocks and retries sneak on accidental GUI open', async () => {
    const { deps, instanceId, inst, sent } = makeTestEnv();
    const stoneId = inst.items.vanillaIds().get('stone')!;
    inst.inv.player[36] = { id: stoneId, damage: 0, count: 64, nbt: null, nbtHash: null };
    const worldBlocks = new Map<string, { st: number; name: string; full: boolean }>([
      ['266,100,268', { st: 54 << 4, name: 'minecraft:chest', full: true }],
    ]);
    inst.world.getState = (x, y, z) => worldBlocks.get(`${x},${y},${z}`)?.st ?? 0;
    inst.world.getInfo = (x, y, z) => {
      const b = worldBlocks.get(`${x},${y},${z}`);
      if (!b) return { state: 0, id: 0, meta: 0, known: true, color: '#000', name: 'minecraft:air', displayName: 'Air', collision: 'none', collisionSource: 'vanilla', fluid: null, diggable: false, climbable: false, boxes: [] };
      return { state: b.st, id: b.st >> 4, meta: 0, known: true, color: '#888', name: b.name, displayName: b.name, collision: b.full ? 'full' : 'none', collisionSource: 'vanilla', fluid: null, diggable: true, climbable: false, boxes: [] };
    };
    const origSend = inst.send.bind(inst);
    inst.send = (name, data) => {
      origSend(name, data);
      if (name === 'block_place') {
        worldBlocks.set('266,101,268', { st: 1 << 4, name: 'minecraft:stone', full: true });
      }
      return true;
    };

    await inst.place({ x: 266, y: 101, z: 268 }, new AbortController().signal);
    expect(sent.some((s) => s.name === 'entity_action' && s.data.actionId === 'start_sneaking')).toBe(true);

    // Now test mcpBatchBlocks auto-retry when inst.place throws GUI-opened error once, plus skippedPositions
    let attempts = 0;
    const sneakCalls: Array<boolean | undefined> = [];
    inst.place = async (pos, _sig, opts) => {
      attempts++;
      sneakCalls.push(opts?.sneak);
      if (attempts === 1) throw new Error('右键相邻方块打开了界面，没有放置方块；请换可放置的方块面，或先潜行再放置');
      worldBlocks.set(`${pos.x},${pos.y},${pos.z}`, { st: 1 << 4, name: 'minecraft:stone', full: true });
    };
    const batchRes = await mcpBatchBlocks(deps, {
      instanceId,
      autoMove: false,
      actions: [
        { op: 'place', pos: { x: 266, y: 101, z: 268 }, itemReg: 'minecraft:stone' }, // already stone -> skipped
        { op: 'place', pos: { x: 267, y: 101, z: 268 }, itemReg: 'minecraft:stone' }, // GUI error then retried with sneak=true
      ],
    });
    expect(batchRes.ok).toBe(true);
    expect(batchRes.skipped).toBe(1);
    expect(batchRes.skippedPositions).toEqual([{ x: 266, y: 101, z: 268 }]);
    expect(batchRes.succeeded).toBe(1);
    expect(sneakCalls).toEqual([undefined, true]);
  });

  it('computes accurate subPart hit cursor, face, and gaze yaw/pitch in interact_world', async () => {
    const { deps, instanceId, inst, sent } = makeTestEnv();
    (inst as any).fml = { serverMods: [{ modid: 'Mekanism', version: '9.8.3' }], channels: [] };
    inst.blocks.setForgeBlocks(new Map([[305, 'mekanism:transmitter']]));
    inst.world.getState = () => (305 << 4) | 0;
    inst.world.getInfo = () => ({ state: 305 << 4, id: 305, meta: 0, known: true, color: '#888', name: 'mekanism:transmitter', displayName: 'Pipe', collision: 'none', collisionSource: 'vanilla', fluid: null, diggable: true, climbable: false, boxes: [] });
    inst.phys.pos = { x: 264.5, y: 100, z: 266.5 };

    const aim = aimAtSubBox({ x: 264.5, y: 101.62, z: 266.5 }, { x: 266, y: 101, z: 266 }, [0.28, 0.28, 0.28, 0.72, 0.72, 0.72]);
    expect(aim.face).toBe(4); // player is west (-X) of block center
    expect(aim.cursor.x).toBeCloseTo(0.28, 2);

    const res = await mcpInteractWorld(deps, {
      instanceId,
      action: 'use_block',
      pos: { x: 266, y: 101, z: 266 },
      subPart: 'west',
      allowTileEntity: true,
    });
    expect(res.ok).toBe(true);
    const placePkt = sent.find((s) => s.name === 'block_place');
    expect(placePkt?.data.cursorX).toBeCloseTo(0.01, 2);

    // Disconnected arm fails fast, and backside east arm occluded by center is blocked when !autoMove
    inst.modState.onChannel('MEK', new (await import('../../src/server/mods/index')).BufWriter()
      .u8(5).i32(266).i32(101).i32(266).i32(0)
      .i32(0) // UniversalCable tier = Basic
      .u8(0b00110000).u8(0) // west(4) + east(5) connected
      .i32(0).i32(0).i32(0).i32(0).i32(1).i32(2) // west=Push, east=Pull
      .build(), {
      dim: 0, mcVersion: '1.12.2', world: inst.modBlockResolver(), loadedModIds: inst.loadedModIdSet(),
    });
    await expect(mcpInteractWorld(deps, { instanceId, action: 'use_block', pos: { x: 266, y: 101, z: 266 }, subPart: 'north', allowTileEntity: true }))
      .rejects.toThrow(/未连接/);
    await expect(mcpInteractWorld(deps, { instanceId, action: 'use_block', pos: { x: 266, y: 101, z: 266 }, subPart: 'east', autoMove: false, allowTileEntity: true }))
      .rejects.toThrow(/遮挡/);

    // World wall between player (264.5,100,266.5) and pipe center (266,101,266) blocks subPart="center"
    const origGetInfo = inst.world.getInfo;
    inst.world.getInfo = (x, y, z) => (x === 265 && y === 101 && z === 266)
      ? { state: 1 << 4, id: 1, meta: 0, known: true, color: '#888', name: 'minecraft:stone', displayName: 'Stone', collision: 'full', collisionSource: 'vanilla', fluid: null, diggable: true, climbable: false, boxes: [] }
      : origGetInfo(x, y, z);
    await expect(mcpInteractWorld(deps, { instanceId, action: 'use_block', pos: { x: 266, y: 101, z: 266 }, subPart: 'center', autoMove: false, allowTileEntity: true }))
      .rejects.toThrow(/遮挡/);
  });

  it('protects NBT hotbar tools during batch_blocks, avoids front face on drawers, and clears modState on block_change', async () => {
    const { deps, instanceId, inst, sent } = makeTestEnv();
    const stoneId = inst.items.vanillaIds().get('stone')!;
    const pickId = inst.items.vanillaIds().get('diamond_pickaxe')!;
    const toolNbt = parseNbtInput('{Unbreakable:1b}');
    inst.inv.onWindowItems(0, Array.from({ length: 46 }, () => ({ blockId: -1 })));
    // Put enchanted/NBT tool in hotbar 7 (slot 43), leave hotbar 8 (slot 44) empty
    inst.inv.player[43] = { id: pickId, damage: 0, count: 1, nbt: toolNbt, nbtHash: 'tool1234' };
    inst.creativeSet = async (slot, item) => {
      inst.inv.player[slot] = item ? { id: item.id, damage: item.damage, count: item.count, nbt: item.nbt ?? null, nbtHash: null } : null;
      return { txId: 't1', status: 'done', reason: 'mocked' };
    };
    const placed = new Map<string, number>();
    inst.world.getState = (x, y, z) => placed.get(`${x},${y},${z}`) ?? (y === 100 ? (1 << 4) : 0);
    inst.world.getInfo = (x, y, z) => {
      const st = placed.get(`${x},${y},${z}`) ?? (y === 100 ? (1 << 4) : 0);
      return st
        ? { state: st, id: st >> 4, meta: 0, known: true, color: '#888', name: 'minecraft:stone', displayName: 'Stone', collision: 'full', collisionSource: 'vanilla', fluid: null, diggable: true, climbable: false, boxes: [] }
        : { state: 0, id: 0, meta: 0, known: true, color: '#000', name: 'minecraft:air', displayName: 'Air', collision: 'none', collisionSource: 'vanilla', fluid: null, diggable: false, climbable: false, boxes: [] };
    };
    inst.place = async (pos) => { placed.set(`${pos.x},${pos.y},${pos.z}`, stoneId << 4); };

    // Request hotbarSlot 7 with autoCreative -> must NOT overwrite NBT tool in slot 43; redirects to empty hotbar 8
    const bRes = await mcpBatchBlocks(deps, {
      instanceId,
      autoMove: false,
      actions: [{ op: 'place', pos: { x: 266, y: 101, z: 266 }, itemReg: 'minecraft:stone', hotbarSlot: 7 }],
    });
    expect(bRes.ok).toBe(true);
    expect(inst.inv.player[43]?.nbtHash).toBe('tool1234');
    expect(inst.inv.player[44]?.id).toBe(stoneId);

    // Drawer facing west (Dir=4): dig() without explicit face must pick non-front face 1
    placed.set('267,101,266', 400 << 4);
    inst.blocks.setForgeBlocks(new Map([[400, 'storagedrawers:basicdrawers']]));
    inst.world.getInfo = (x, y, z) => (x === 267 && y === 101 && z === 266)
      ? { state: 400 << 4, id: 400, meta: 0, known: true, color: '#888', name: 'storagedrawers:basicdrawers', displayName: 'Drawer', collision: 'full', collisionSource: 'vanilla', fluid: null, diggable: true, climbable: false, boxes: [] }
      : { state: 0, id: 0, meta: 0, known: true, color: '#000', name: 'minecraft:air', displayName: 'Air', collision: 'none', collisionSource: 'vanilla', fluid: null, diggable: false, climbable: false, boxes: [] };
    inst.world.setBlockEntity(267, 101, 266, parseNbtInput('{id:"storagedrawers:drawers",Dir:4b}'));
    sent.length = 0;
    const origSend = inst.send.bind(inst);
    inst.send = (n, d) => {
      origSend(n, d);
      if (n === 'block_dig' && d.status === 2) placed.delete('267,101,266');
      return true;
    };
    await inst.dig({ x: 267, y: 101, z: 266 }, new AbortController().signal, { allowTileEntity: true });
    const digStart = sent.find((s) => s.name === 'block_dig' && s.data.status === 0);
    expect(digStart?.data.face).toBe(1);

    // modState cleared on block_change
    inst.blocks.setForgeBlocks(new Map([[401, 'mekanism:machineblock3']]));
    placed.set('267,101,266', (401 << 4) | 4);
    inst.world.getInfo = (x, y, z) => (x === 267 && y === 101 && z === 266)
      ? { state: (401 << 4) | 4, id: 401, meta: 4, known: true, color: '#888', name: 'mekanism:machineblock3', displayName: 'Heater', collision: 'full', collisionSource: 'vanilla', fluid: null, diggable: true, climbable: false, boxes: [] }
      : { state: 0, id: 0, meta: 0, known: true, color: '#000', name: 'minecraft:air', displayName: 'Air', collision: 'none', collisionSource: 'vanilla', fluid: null, diggable: false, climbable: false, boxes: [] };
    (inst as any).fml = { serverMods: [{ modid: 'Mekanism', version: '9.8.3' }], channels: ['MEK'] };
    inst.modState.onChannel('MEK', new (await import('../../src/server/mods/index')).BufWriter()
      .u8(5).i32(267).i32(101).i32(266).i32(0).i32(2).bool(false).build(),
      { dim: 0, mcVersion: '1.12.2', world: inst.modBlockResolver(), loadedModIds: inst.loadedModIdSet() },
    );
    expect((inst.modState as any).size()).toBeGreaterThan(0);
    (inst as any).onPacket('block_change', { location: { x: 267, y: 101, z: 266 }, type: 0 });
    expect(inst.modState.getBlockState({ dim: 0, pos: { x: 267, y: 101, z: 266 }, reg: 'minecraft:air', meta: 0, mcVersion: '1.12.2' }, null, new Set())).toBeNull();
  });

  it('blocks implicit hotbar NBT overwrite when all slots carry NBT, and prevents digging underfoot platform', async () => {
    const { deps, instanceId, inst } = makeTestEnv();
    const stoneId = inst.items.vanillaIds().get('stone')!;
    const pickId = inst.items.vanillaIds().get('diamond_pickaxe')!;
    const toolNbt = parseNbtInput('{Unbreakable:1b}');
    inst.inv.onWindowItems(0, Array.from({ length: 46 }, () => ({ blockId: -1 })));
    for (let h = 0; h < 9; h++) {
      inst.inv.player[36 + h] = { id: pickId, damage: 0, count: 1, nbt: toolNbt, nbtHash: `nbt_${h}` };
    }
    inst.creativeSet = async (slot, item) => {
      inst.inv.player[slot] = item ? { id: item.id, damage: item.damage, count: item.count, nbt: item.nbt ?? null, nbtHash: null } : null;
      return { txId: 't1', status: 'done', reason: 'mocked' };
    };
    const worldBlocks = new Map<string, number>([['266,99,266', stoneId << 4]]);
    inst.world.getState = (x, y, z) => worldBlocks.get(`${x},${y},${z}`) ?? 0;
    inst.world.getInfo = (x, y, z) => {
      const st = worldBlocks.get(`${x},${y},${z}`) ?? 0;
      return st
        ? { state: st, id: st >> 4, meta: 0, known: true, color: '#888', name: 'minecraft:stone', displayName: 'Stone', collision: 'full', collisionSource: 'vanilla', fluid: null, diggable: true, climbable: false, boxes: [] }
        : { state: 0, id: 0, meta: 0, known: true, color: '#000', name: 'minecraft:air', displayName: 'Air', collision: 'none', collisionSource: 'vanilla', fluid: null, diggable: false, climbable: false, boxes: [] };
    };

    // Without hotbarSlot & all 9 slots NBT -> blocked unless allowOverwriteNbt: true
    await expect(ensureHeldItem(inst, new AbortController().signal, { itemReg: 'minecraft:stone', autoCreative: true }))
      .rejects.toThrow(/allowOverwriteNbt/);

    const overwritten: number[] = [];
    await ensureHeldItem(inst, new AbortController().signal, {
      itemReg: 'minecraft:stone',
      autoCreative: true,
      allowOverwriteNbt: true,
      onOverwrite: (o) => overwritten.push(o.hotbar),
    });
    expect(overwritten).toHaveLength(1);

    // Anti-pitfall: standing directly on single pillar block (266,99,266) at y=100 refuses self-dig
    inst.phys.pos = { x: 266.5, y: 100, z: 266.5 };
    inst.phys.flying = false;
    const pitRes = await mcpBatchBlocks(deps, {
      instanceId,
      autoMove: true,
      actions: [{ op: 'dig', pos: { x: 266, y: 99, z: 266 } }],
    });
    expect(pitRes.ok).toBe(false);
    expect(pitRes.failures[0]?.error).toMatch(/高空坠落|安全落脚点/);
  });

  it('allows center subPart on non-telemetry ducts, isolates cross-machine window modData, and clears modState on chunk unload', async () => {
    const { deps, instanceId, inst, sent } = makeTestEnv();
    (inst as any).fml = { serverMods: [{ modid: 'thermaldynamics', version: '2.5.5' }, { modid: 'mekanism', version: '9.8.3' }], channels: ['MEK'] };
    inst.blocks.setForgeBlocks(new Map([[320, 'thermaldynamics:duct_0'], [321, 'mekanism:machineblock3']]));
    inst.world.getState = () => 320 << 4;
    inst.world.getInfo = () => ({ state: 320 << 4, id: 320, meta: 0, known: true, color: '#888', name: 'thermaldynamics:duct_0', displayName: 'Fluxduct', collision: 'none', collisionSource: 'assumed', fluid: null, diggable: true, climbable: false, boxes: [] });
    inst.phys.pos = { x: 264.5, y: 100, z: 266.5 };

    const ductRes = await mcpInteractWorld(deps, {
      instanceId,
      action: 'use_block',
      pos: { x: 266, y: 101, z: 266 },
      subPart: 'center',
      allowTileEntity: true,
    });
    expect(ductRes.ok).toBe(true);
    expect(sent.some((s) => s.name === 'block_place')).toBe(true);

    // Open window at (266,101,266) ignores MEK packet targeting another coordinate (270,101,266)
    inst.inv.onOpenWindow(1, 'fml:mekanism:32', 'mekanism GUI #32', 4, { x: 266, y: 101, z: 266 });
    const otherMek = new (await import('../../src/server/mods/index')).BufWriter()
      .u8(5).i32(270).i32(101).i32(266).i32(0).i32(2).bool(false).build();
    (inst as any).onModChannel('MEK', otherMek);
    expect(inst.inv.open?.machine.mod).toBeNull();

    // Unload chunk clears tracked modState
    inst.world.getState = () => (321 << 4) | 4;
    inst.world.getInfo = () => ({ state: (321 << 4) | 4, id: 321, meta: 4, known: true, color: '#888', name: 'mekanism:machineblock3', displayName: 'Heater', collision: 'full', collisionSource: 'vanilla', fluid: null, diggable: true, climbable: false, boxes: [] });
    const ownMek = new (await import('../../src/server/mods/index')).BufWriter()
      .u8(5).i32(266).i32(101).i32(266).i32(0).i32(2).bool(false).build();
    (inst as any).onModChannel('MEK', ownMek);
    expect((inst.modState as any).size()).toBeGreaterThan(0);
    inst.world.applyUnload(266 >> 4, 266 >> 4);
    expect((inst.modState as any).size()).toBe(0);
  });

  it('recognizes adjacent stone_slab as a safe step-off floor during batch_blocks(dig)', async () => {
    const { deps, instanceId, inst } = makeTestEnv();
    const slabId = inst.items.vanillaIds().get('stone_slab') ?? 44;
    const slabKey = (x: number, y: number, z: number) => `${x},${y},${z}`;
    const slabs = new Set([slabKey(295, 104, 267), slabKey(296, 104, 267)]);
    inst.world.getState = (x, y, z) => (slabs.has(slabKey(x, y, z)) ? (slabId << 4) : 0);
    inst.world.getInfo = (x, y, z) => slabs.has(slabKey(x, y, z))
      ? { state: slabId << 4, id: slabId, meta: 0, known: true, color: '#888', name: 'minecraft:stone_slab', displayName: 'Slab', collision: 'partial', collisionSource: 'vanilla', fluid: null, diggable: true, climbable: false, boxes: [[0, 0, 0, 1, 0.5, 1]] }
      : { state: 0, id: 0, meta: 0, known: true, color: '#000', name: 'minecraft:air', displayName: 'Air', collision: 'none', collisionSource: 'vanilla', fluid: null, diggable: false, climbable: false, boxes: [] };
    inst.phys.pos = { x: 295.5, y: 104.5, z: 267.5 };
    inst.phys.flying = false;
    inst.goto = async (target) => {
      inst.phys.pos = { x: target.x + 0.5, y: target.y - 0.5, z: target.z + 0.5 };
    };
    inst.dig = async (pos) => {
      slabs.delete(slabKey(pos.x, pos.y, pos.z));
    };
    const res = await mcpBatchBlocks(deps, {
      instanceId,
      autoMove: true,
      actions: [{ op: 'dig', pos: { x: 295, y: 104, z: 267 } }],
    });
    expect(res.ok).toBe(true);
    expect(inst.phys.pos.x).toBeCloseTo(296.5, 1);
  });

  it('allows transfer_items into slot 0 of 10-slot Mod containers (AE2 ME Drive) and confirms server-normalized NBT', async () => {
    const { deps, instanceId, inst } = makeTestEnv();
    inst.items.setForgeItems(new Map([[510, 'appliedenergistics2:storage_cell_64k']]));

    // Simulate AE2 ME Drive (containerSlots=10, total 46 slots, playerStart=10)
    const driveSlots: any[] = new Array(46).fill({ blockId: -1 });
    driveSlots[10] = { blockId: 510, itemCount: 1, itemDamage: 0, nbtData: undefined }; // empty cell in player slot 10
    inst.inv.onWindowItems(0, new Array(46).fill({ blockId: -1 }));
    inst.inv.onSetSlot(0, 9, driveSlots[10]);
    inst.inv.onOpenWindow(5, 'fml:appliedenergistics2:272', 'AE2 ME 驱动器', 10, { x: 289, y: 100, z: 263 });
    inst.inv.onWindowItems(5, driveSlots);
    inst.inv.onSetSlot(-1, -1, { blockId: -1 });

    // Mock server window_click accepting click & normalizing NBT when cell lands in drive slot 0
    (inst.inv as any).send = (name: string, data: any) => {
      if (name !== 'window_click') return;
      queueMicrotask(() => {
        if (data.slot === 10) {
          inst.inv.onSetSlot(5, 10, { blockId: -1 });
          inst.inv.onSetSlot(-1, -1, { blockId: 510, itemCount: 1, itemDamage: 0 });
        } else if (data.slot === 0) {
          inst.inv.onSetSlot(5, 0, {
            blockId: 510,
            itemCount: 1,
            itemDamage: 0,
            nbtData: { type: 'compound', name: '', value: { ic: { type: 'int', value: 0 } } },
          });
          inst.inv.onSetSlot(-1, -1, { blockId: -1 });
        }
        inst.inv.onTransaction(data.windowId, data.action, true);
      });
    };

    const tr = (await mcpOperateWindow(deps, {
      instanceId,
      action: 'transfer_items',
      direction: 'to_container',
      useShiftClick: false,
      transfers: [{ itemReg: 'appliedenergistics2:storage_cell_64k', toSlot: 0 }],
    })) as any;
    expect(tr.result.ok).toBe(true);
    expect(tr.result.totalMovedCount).toBe(1);
    expect(tr.result.moved[0]).toMatchObject({ toSlot: 0, count: 1 });
  });

  it('keeps cursorKnown true after window_items(0) resync when cursor is empty (prevents stepDelayMs:0 creative race)', () => {
    const { inst } = makeTestEnv();
    inst.inv.onWindowItems(0, new Array(46).fill({ blockId: -1 }));
    // cursor is null -> window_items(0) should mark cursorKnown=true immediately
    expect(inst.inv.isReady().ok).toBe(true);
    expect(inst.inv.cursorKnown).toBe(true);
  });

  it('dynamically coordinates interleaved left-right scanline wall blocks to eliminate shuttle runs while respecting support', async () => {
    const { deps, instanceId, inst } = makeTestEnv();
    const stoneId = inst.items.vanillaIds().get('stone')!;
    inst.inv.onWindowItems(0, new Array(46).fill({ blockId: -1 }));
    inst.creativeSet = async (slot, item) => {
      inst.inv.player[slot] = item ? { id: item.id, damage: item.damage, count: item.count, nbt: item.nbt ?? null, nbtHash: null } : null;
      return { txId: 't1', status: 'done', reason: 'mocked' };
    };
    const worldBlocks = new Map<string, number>();
    const pk = (x: number, y: number, z: number) => `${x},${y},${z}`;
    for (let x = 278; x <= 296; x++) {
      for (let z = 275; z <= 293; z++) {
        worldBlocks.set(pk(x, 99, z), stoneId << 4);
      }
    }
    inst.world.getState = (x, y, z) => worldBlocks.get(pk(x, y, z)) ?? 0;
    inst.world.getInfo = (x, y, z) => {
      const st = worldBlocks.get(pk(x, y, z)) ?? 0;
      return st
        ? { state: st, id: st >> 4, meta: 0, known: true, color: '#888', name: 'minecraft:stone', displayName: 'Stone', collision: 'full', collisionSource: 'vanilla', fluid: null, diggable: true, climbable: false, boxes: [] }
        : { state: 0, id: 0, meta: 0, known: true, color: '#000', name: 'minecraft:air', displayName: 'Air', collision: 'none', collisionSource: 'vanilla', fluid: null, diggable: false, climbable: false, boxes: [] };
    };

    let gotoCalls = 0;
    const placedOrder: string[] = [];
    inst.phys.pos = { x: 280.5, y: 100, z: 289.5 };
    inst.goto = async (target) => {
      gotoCalls++;
      inst.phys.pos = { x: target.x + (target.x < 287 ? 1.5 : -1.5), y: 100, z: target.z + 0.5 };
    };
    inst.place = async (pos) => {
      // Ensure support exists at placement moment
      const supported = [[0, -1, 0], [0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]
        .some(([dx, dy, dz]) => (worldBlocks.get(pk(pos.x + dx!, pos.y + dy!, pos.z + dz!)) ?? 0) !== 0);
      expect(supported).toBe(true);
      worldBlocks.set(pk(pos.x, pos.y, pos.z), stoneId << 4);
      placedOrder.push(pk(pos.x, pos.y, pos.z));
    };

    // Pathological scanline input: alternates x=279 (West) and x=295 (East, 16 blocks away!) across z=289..291 and 5 vertical layers y=100..104
    const actions: any[] = [];
    for (let y = 100; y <= 104; y++) {
      for (let z = 291; z >= 289; z--) {
        actions.push({ op: 'place', pos: { x: 279, y, z }, itemReg: 'minecraft:stone', hotbarSlot: 8 });
        actions.push({ op: 'place', pos: { x: 295, y, z }, itemReg: 'minecraft:stone', hotbarSlot: 8 });
      }
    }

    const res = await mcpBatchBlocks(deps, { instanceId, actions, stepDelayMs: 0 });
    expect(res.ok).toBe(true);
    expect(res.succeeded).toBe(30);
    // Places ALL 15 blocks across all 5 vertical layers (y=100..104) on West wall from 1 spot BEFORE moving once to East wall!
    expect(gotoCalls).toBeLessThanOrEqual(2);
    expect(placedOrder.slice(0, 15).every((k) => k.startsWith('279,'))).toBe(true);
    expect(placedOrder.slice(15).every((k) => k.startsWith('295,'))).toBe(true);
  });

  it('updates support only near changed blocks in a long reversed bridge', async () => {
    const { deps, instanceId, inst } = makeTestEnv();
    const count = 240;
    const states = new Set([0]);
    let supportReads = 0;
    inst.inv.player[36] = { id: 1, damage: 0, count: 64, nbt: null, nbtHash: null };
    inst.world.getState = (x, y, z) => y === 90 && z === 0 && states.has(x) ? 16 : 0;
    inst.world.getInfo = (x, y, z) => {
      supportReads++;
      return inst.blocks.info(inst.world.getState(x, y, z)!);
    };
    inst.distTo = () => 2;
    inst.place = async pos => {
      if (!states.has(pos.x - 1)) throw new Error('missing support');
      states.add(pos.x);
    };
    const actions = Array.from({ length: count }, (_, i) => ({
      op: 'place' as const, itemReg: 'stone', face: 5, pos: { x: count - i, y: 90, z: 0 },
    }));
    const result = await mcpBatchBlocks(deps, { instanceId, actions, stepDelayMs: 0 });
    expect(result.succeeded).toBe(count);
    expect(supportReads).toBeLessThan(count * 20);
  });

  it('checks the acknowledged registry and legacy variant, allowing explicit ignoreMeta', async () => {
    const { deps, instanceId, inst } = makeTestEnv();
    inst.inv.player[36] = { id: 35, damage: 5, count: 8, nbt: null, nbtHash: null };
    let state = 0;
    inst.world.getState = () => state;
    inst.world.getInfo = () => inst.blocks.info(state);
    const run = (reply: number, ignoreMeta = false) => {
      state = 0;
      inst.place = async () => { state = reply; };
      return mcpBatchBlocks(deps, { instanceId, autoMove: false, actions: [
        { op: 'place', itemReg: 'wool', meta: 5, pos: { x: 268, y: 100, z: 267 }, ignoreMeta },
      ] });
    };
    expect((await run(3 << 4)).failed).toBe(1);
    expect((await run((35 << 4) | 2)).failed).toBe(1);
    expect((await run((35 << 4) | 2, true)).succeeded).toBe(1);
    expect((await run(3 << 4, true)).failed).toBe(1);
    expect((await run((35 << 4) | 5)).succeeded).toBe(1);
  });

  function pillarFixture() {
    const { deps, instanceId, inst } = makeTestEnv();
    const target = { x: 12, y: 104, z: 10 };
    const landing = { x: 13, y: 98, z: 10 };
    inst.gameMode = 0;
    inst.phys.pos = { x: 10.5, y: 98, z: 10.5 };
    inst.inv.player[36] = { id: 35, damage: 5, count: 8, nbt: null, nbtHash: null };
    inst.inv.player[37] = { id: 3, damage: 0, count: 8, nbt: null, nbtHash: null };
    const key = (p: Vec3) => [p.x, p.y, p.z].join(',');
    const states = new Map<string, number>();
    inst.world.getState = (x, y, z) => states.get(key({ x, y, z })) ?? (y === 97 ? 16 : 0);
    inst.world.getInfo = (x, y, z) => inst.blocks.info(inst.world.getState(x, y, z)!);
    const apply = (p: Vec3, state: number) => {
      states.set(key(p), state);
      inst.emit('blockchange', p.x, p.y, p.z, state);
    };
    inst.goto = async p => {
      if (key(p) === key(target)) throw new Error('walk blocked');
      inst.phys.pos = { x: p.x + 0.5, y: p.y, z: p.z + 0.5 };
    };
    inst.distTo = p => key(p) === key(target) && !states.has(key(landing)) ? 8 : 3;
    Object.defineProperty(inst, 'autoInput', {
      configurable: true,
      get: () => null,
      set: input => { if (input?.jump) inst.phys.pos.y += 1.1; },
    });
    let afterTarget = () => {};
    const place = async (p: Vec3) => {
      const held = inst.inv.player[36 + inst.inv.heldSlot]!;
      apply(p, held.id * 16 + held.damage);
      if (key(p) === key(target)) afterTarget();
    };
    inst.place = place;
    const dug: Vec3[] = [];
    inst.dig = async p => { dug.push(p); apply(p, 0); };
    const run = (selection: { itemReg?: string; meta?: number; hotbarSlot?: number } = { itemReg: 'minecraft:wool', meta: 5 }) => mcpBatchBlocks(deps, { instanceId, stepDelayMs: 0, actions: [
      { op: 'place', pos: target, ...selection },
    ] });
    return { deps, instanceId, inst, target, landing, apply, run, dug, onTarget: (f: () => void) => { afterTarget = f; } };
  }

  it('denies an unapproved scaffold at the real landing before any block is placed', async () => {
    const { deps, inst, landing, run, dug } = pillarFixture();
    const checked: Array<[Vec3, string]> = [];
    deps.mcp.ensureProtectedAreaApproved = async (_id, p, _dim, reg) => {
      checked.push([p, reg]);
      if (reg === 'minecraft:dirt') throw new Error('protected landing');
    };
    const res = await run();
    expect(checked).toContainEqual([landing, 'minecraft:dirt']);
    expect(res.failures[0]?.error).toContain('protected landing');
    expect(inst.world.getState(landing.x, landing.y, landing.z)).toBe(0);
    expect(dug).toEqual([]);
  });

  it('keeps a matching block observed while the scaffold placement itself failed', async () => {
    const { inst, landing, apply, run, dug } = pillarFixture();
    inst.place = async p => { apply(p, 3 << 4); throw new Error('server rejected the placement'); };
    const result = await run();
    expect(result.failed).toBe(1);
    expect(dug).toEqual([]);
    expect(result).toMatchObject({ scaffoldCleanupSkipped: [{ pos: landing }] });
  });

  it.each([{}, { hotbarSlot: 0 }])('restores the original stack displaced into main inventory (%o)', async selection => {
    const { inst, landing, target, run } = pillarFixture();
    inst.inv.settleMs = 0;
    inst.inv.allowResyncClick = false;
    const place = inst.place;
    inst.place = async (p, signal, opts) => {
      await place(p, signal, opts);
      if (p.x === landing.x) {
        inst.inv.player[9] = inst.inv.player[36]!;
        inst.inv.player[36] = null;
      }
    };
    const send = inst.send;
    inst.send = (name, p) => {
      if (name === 'window_click' && typeof p.windowId === 'number' && typeof p.action === 'number') {
        const { windowId, action } = p;
        queueMicrotask(() => inst.inv.onTransaction(windowId, action, true));
      }
      return send(name, p);
    };
    const result = await run(selection);
    expect(result.succeeded).toBe(1);
    expect(inst.world.getState(target.x, target.y, target.z)).toBe(35 * 16 + 5);
  });

  it.each(['unchanged', 'replaced', 'changed back', 'noDig'] as const)(
    'restores the requested stack after scaffolding and only removes the owned block (%s)', async mode => {
      const { deps, instanceId, inst, target, landing, run, onTarget, apply, dug } = pillarFixture();
      onTarget(() => {
        if (mode === 'replaced' || mode === 'changed back') apply(landing, 16);
        if (mode === 'changed back') apply(landing, 3 << 4);
        if (mode === 'noDig') mcpAnnotateKnowledge(deps, { instanceId, kind: 'hypothesis', reg: 'minecraft:dirt', noDig: true });
      });
      const res = await run();
      expect(inst.world.getState(target.x, target.y, target.z)).toBe((35 << 4) | 5);
      expect(res.succeeded).toBe(1);
      expect(dug).toEqual(mode === 'unchanged' ? [landing] : []);
      if (mode !== 'unchanged') expect(res).toMatchObject({ scaffoldCleanupSkipped: [{ pos: landing, reason: expect.any(String) }] });
    },
  );

  it('falls back to 3D creative flight (flyGoto) when ground A* cannot reach high spire blocks', async () => {
    const { deps, instanceId, inst } = makeTestEnv();
    const stoneId = inst.items.vanillaIds().get('stone')!;
    inst.inv.onWindowItems(0, new Array(46).fill({ blockId: -1 }));
    inst.allowFlying = true;
    inst.creativeSet = async (slot, item) => {
      inst.inv.player[slot] = item ? { id: item.id, damage: item.damage, count: item.count, nbt: item.nbt ?? null, nbtHash: null } : null;
      return { txId: 't1', status: 'done', reason: 'mocked' };
    };
    const pk = (x: number, y: number, z: number) => `${x},${y},${z}`;
    const worldBlocks = new Map<string, number>();
    // Ground floor at y=99 and an isolated 12-block-high pillar top at (280, 111, 280) with NO stairs!
    for (let x = 275; x <= 285; x++) {
      for (let z = 275; z <= 285; z++) worldBlocks.set(pk(x, 99, z), stoneId << 4);
    }
    for (let y = 100; y <= 111; y++) worldBlocks.set(pk(280, y, 280), stoneId << 4);

    inst.world.getState = (x, y, z) => worldBlocks.get(pk(x, y, z)) ?? 0;
    inst.world.getInfo = (x, y, z) => {
      const st = worldBlocks.get(pk(x, y, z)) ?? 0;
      return st
        ? { state: st, id: st >> 4, meta: 0, known: true, color: '#888', name: 'minecraft:stone', displayName: 'Stone', collision: 'full', collisionSource: 'vanilla', fluid: null, diggable: true, climbable: false, boxes: [] }
        : { state: 0, id: 0, meta: 0, known: true, color: '#000', name: 'minecraft:air', displayName: 'Air', collision: 'none', collisionSource: 'vanilla', fluid: null, diggable: false, climbable: false, boxes: [] };
    };
    inst.phys.pos = { x: 278.5, y: 100, z: 280.5 };
    let flew = false;
    inst.flyGoto = async (target) => {
      flew = true;
      inst.setFlying(true);
      inst.phys.pos = { x: target.x + 1.5, y: target.y - 1.0, z: target.z + 0.5 };
    };
    inst.place = async (pos) => {
      expect(inst.distTo(pos)).toBeLessThanOrEqual(4.5);
      worldBlocks.set(pk(pos.x, pos.y, pos.z), stoneId << 4);
    };

    const res = await mcpBatchBlocks(deps, {
      instanceId,
      actions: [
        { op: 'place', pos: { x: 280, y: 112, z: 280 }, itemReg: 'minecraft:stone', hotbarSlot: 8 },
        { op: 'place', pos: { x: 280, y: 113, z: 280 }, itemReg: 'minecraft:stone', hotbarSlot: 8 },
      ],
      stepDelayMs: 0,
    });
    expect(res.ok).toBe(true);
    expect(res.succeeded).toBe(2);
    expect(flew).toBe(true);
    expect(inst.phys.flying).toBe(true);
  });
});
