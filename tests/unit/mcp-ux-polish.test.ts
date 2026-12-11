import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { abortReasonError, ActionError, sleep } from '../../src/server/instance/actions';
import { Manager } from '../../src/server/instance/manager';
import { ensureHeldItem, mcpBatchBlocks, mcpInteractWorld, mcpMoveTo, mcpOperateWindow } from '../../src/server/mcp/actions';
import { KnowledgeStore } from '../../src/server/mcp/knowledge';
import { parseNbtInput } from '../../src/server/mcp/nbt';
import { inspectWindow, inspectWorld, resolveBlockDetail, resolveItemMeta, type McpDeps } from '../../src/server/mcp/views';
import { findPath } from '../../src/server/physics/pathfind';
import { NO_INPUT, physicsTick } from '../../src/server/physics/physics';
import { World } from '../../src/server/world/world';
import { ResourceLibrary } from '../../src/server/resources/library';
import { nbtHash } from '../../src/server/inventory/slots';

const dirs: string[] = [];
const disposers: Array<() => Promise<void> | void> = [];

function makeTestEnv(mcVersion: '1.12.2' | '1.20.1' = '1.12.2') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-ux-polish-'));
  dirs.push(dir);
  const mgr = new Manager(dir, 'Asia/Shanghai');
  const library = new ResourceLibrary(path.join(dir, 'resources'));
  const knowledge = new KnowledgeStore(dir);
  const cfg = mgr.create({
    mcVersion,
    name: 'PolishBot',
    host: '127.0.0.1',
    port: 25565,
    username: 'PolishBot',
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
  inst.gameMode = 0;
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

describe('MCP UX polish & survival/creative builder ergonomics', () => {
  it('preserves AbortSignal.reason in sleep and abortReasonError instead of swallowing as generic abort', async () => {
    const ac = new AbortController();
    const p = sleep(5000, ac.signal);
    ac.abort(new ActionError('看门狗超时打断 (3000ms)', 'timeout'));
    await expect(p).rejects.toMatchObject({
      message: '看门狗超时打断 (3000ms)',
      code: 'timeout',
    });

    const acStr = new AbortController();
    acStr.abort('外部手动急停原因');
    expect(abortReasonError(acStr.signal).message).toBe('外部手动急停原因');
  });

  it('auto-rays water_bucket / empty bucket on use_block, reports ok:false on no-op, and supports lookAt on use_item', async () => {
    const { deps, instanceId, inst, sent } = makeTestEnv();
    const stoneId = inst.items.vanillaIds().get('stone')!;
    const waterBlockId = inst.blocks.mcData.blocksByName.water?.id ?? 9;
    const waterBucketId = inst.items.vanillaIds().get('water_bucket')!;
    const bucketId = inst.items.vanillaIds().get('bucket')!;

    inst.inv.onWindowItems(0, new Array(46).fill({ blockId: -1 }));
    inst.inv.player[36] = { id: waterBucketId, damage: 0, count: 1, nbt: null, nbtHash: null };
    inst.inv.heldSlot = 0;

    const pk = (x: number, y: number, z: number) => `${x},${y},${z}`;
    const worldBlocks = new Map<string, number>([[pk(267, 99, 266), stoneId << 4]]);
    inst.world.getState = (x, y, z) => worldBlocks.get(pk(x, y, z)) ?? 0;
    inst.world.getInfo = (x, y, z) => {
      const st = worldBlocks.get(pk(x, y, z)) ?? 0;
      if (st === (waterBlockId << 4)) {
        return { state: st, id: waterBlockId, meta: 0, known: true, color: '#00f', name: 'minecraft:water', displayName: 'Water', collision: 'none', collisionSource: 'vanilla', fluid: 'water', diggable: false, climbable: false, boxes: [] };
      }
      return st
        ? { state: st, id: stoneId, meta: 0, known: true, color: '#888', name: 'minecraft:stone', displayName: 'Stone', collision: 'full', collisionSource: 'vanilla', fluid: null, diggable: true, climbable: false, boxes: [] }
        : { state: 0, id: 0, meta: 0, known: true, color: '#000', name: 'minecraft:air', displayName: 'Air', collision: 'none', collisionSource: 'vanilla', fluid: null, diggable: false, climbable: false, boxes: [] };
    };

    // 1) Obstructed/unacknowledged bucket click -> sends block_place + follow-up use_item, returns ok: false with hint
    const failRes = await mcpInteractWorld(deps, {
      instanceId,
      action: 'use_block',
      pos: { x: 267, y: 99, z: 266 },
      face: 1,
    });
    expect(sent.some((s) => s.name === 'block_place')).toBe(true);
    expect(sent.some((s) => s.name === 'use_item')).toBe(true);
    expect(failRes.ok).toBe(false);
    expect((failRes as any).hint).toContain('流体桶');

    // 2) Server places water on follow-up use_item -> returns ok: true and adjacentBlockNow shows water
    sent.length = 0;
    const origSend = inst.send.bind(inst);
    inst.send = (name: string, data: Record<string, unknown>) => {
      origSend(name, data);
      if (name === 'use_item') {
        worldBlocks.set(pk(267, 100, 266), waterBlockId << 4);
        inst.inv.player[36] = { id: bucketId, damage: 0, count: 1, nbt: null, nbtHash: null };
        inst.emit('block_change', { x: 267, y: 100, z: 266 }, 0, waterBlockId << 4);
        inst.inv.emit('slot', 36);
      }
      return true;
    };
    const okRes = await mcpInteractWorld(deps, {
      instanceId,
      action: 'use_block',
      pos: { x: 267, y: 99, z: 266 },
      face: 1,
    });
    expect(okRes.ok).toBe(true);
    expect((okRes as any).adjacentBlockNow?.reg).toBe('minecraft:water');

    // 3) Empty bucket right-clicking directly on water source block scoops via use_item instead of throwing "是液体"
    sent.length = 0;
    inst.send = (name: string, data: Record<string, unknown>) => {
      origSend(name, data);
      if (name === 'use_item') {
        worldBlocks.delete(pk(267, 100, 266));
        inst.inv.player[36] = { id: waterBucketId, damage: 0, count: 1, nbt: null, nbtHash: null };
        inst.emit('block_change', { x: 267, y: 100, z: 266 }, waterBlockId << 4, 0);
      }
      return true;
    };
    const scoopRes = await mcpInteractWorld(deps, {
      instanceId,
      action: 'use_block',
      pos: { x: 267, y: 100, z: 266 },
    });
    expect(scoopRes.ok).toBe(true);
    expect(sent.some((s) => s.name === 'use_item')).toBe(true);

    // 4) Cauldron with water_bucket does NOT fire extra use_item raycast
    const cauldronId = inst.blocks.mcData.blocksByName.cauldron?.id ?? 118;
    worldBlocks.set(pk(268, 99, 266), cauldronId << 4);
    const origGetInfo = inst.world.getInfo.bind(inst.world);
    inst.world.getInfo = (x, y, z) =>
      x === 268 && y === 99 && z === 266
        ? { state: cauldronId << 4, id: cauldronId, meta: 0, known: true, color: '#555', name: 'minecraft:cauldron', displayName: 'Cauldron', collision: 'partial', collisionSource: 'vanilla', fluid: null, diggable: true, climbable: false, boxes: [] }
        : origGetInfo(x, y, z);
    sent.length = 0;
    inst.send = origSend;
    await mcpInteractWorld(deps, {
      instanceId,
      action: 'use_block',
      pos: { x: 268, y: 99, z: 266 },
      face: 1,
    });
    expect(sent.some((s) => s.name === 'block_place')).toBe(true);
    expect(sent.some((s) => s.name === 'use_item')).toBe(false);

    // 5) use_item with lookAt computes yaw/pitch automatically
    sent.length = 0;
    await mcpInteractWorld(deps, {
      instanceId,
      action: 'use_item',
      lookAt: { x: 270, y: 101, z: 266 },
    });
    const lookPkt = sent.find((s) => s.name === 'look');
    expect(lookPkt).toBeDefined();
    expect(Number(lookPkt!.data.yaw)).toBeCloseTo(-90, 0);
  });

  it('skips rotated directional blocks idempotently without skipping mismatched block subtypes, and stacks partial blocks', async () => {
    const { deps, instanceId, inst } = makeTestEnv();
    inst.gameMode = 1;
    const anvilId = inst.blocks.mcData.blocksByName.anvil!.id;
    const stairsId = inst.blocks.mcData.blocksByName.oak_stairs!.id;
    const stonebrickId = inst.blocks.mcData.blocksByName.stonebrick!.id;
    const barsId = inst.blocks.mcData.blocksByName.iron_bars!.id;
    const barsItemId = inst.items.vanillaIds().get('iron_bars')!;

    inst.inv.onWindowItems(0, new Array(46).fill({ blockId: -1 }));
    inst.inv.player[36] = { id: barsItemId, damage: 0, count: 64, nbt: null, nbtHash: null };

    const pk = (x: number, y: number, z: number) => `${x},${y},${z}`;
    const worldBlocks = new Map<string, { state: number; id: number; meta: number; name: string; collision: 'full' | 'partial' }>([
      [pk(267, 100, 266), { state: (anvilId << 4) | 1, id: anvilId, meta: 1, name: 'minecraft:anvil', collision: 'partial' }],
      [pk(267, 100, 267), { state: (anvilId << 4) | 4, id: anvilId, meta: 4, name: 'minecraft:anvil', collision: 'partial' }],
      [pk(268, 100, 266), { state: (stairsId << 4) | 3, id: stairsId, meta: 3, name: 'minecraft:oak_stairs', collision: 'partial' }],
      [pk(268, 100, 267), { state: (stonebrickId << 4) | 1, id: stonebrickId, meta: 1, name: 'minecraft:stonebrick', collision: 'full' }],
      [pk(266, 100, 268), { state: barsId << 4, id: barsId, meta: 0, name: 'minecraft:iron_bars', collision: 'partial' }],
    ]);

    inst.world.getState = (x, y, z) => worldBlocks.get(pk(x, y, z))?.state ?? 0;
    inst.world.getInfo = (x, y, z) => {
      const b = worldBlocks.get(pk(x, y, z));
      if (!b) {
        return { state: 0, id: 0, meta: 0, known: true, color: '#000', name: 'minecraft:air', displayName: 'Air', collision: 'none', collisionSource: 'vanilla', fluid: null, diggable: false, climbable: false, boxes: [] };
      }
      return { state: b.state, id: b.id, meta: b.meta, known: true, color: '#888', name: b.name, displayName: b.name, collision: b.collision, collisionSource: 'vanilla', fluid: null, diggable: true, climbable: false, boxes: [] };
    };

    const origSend = inst.send.bind(inst);
    inst.send = (name: string, data: Record<string, unknown>) => {
      origSend(name, data);
      if (name === 'block_place') {
        worldBlocks.set(pk(266, 101, 268), { state: barsId << 4, id: barsId, meta: 0, name: 'minecraft:iron_bars', collision: 'partial' });
      }
      return true;
    };

    const res = await mcpBatchBlocks(deps, {
      instanceId,
      autoMove: false,
      stepDelayMs: 0,
      actions: [
        { op: 'place', pos: { x: 267, y: 100, z: 266 }, itemReg: 'minecraft:anvil', meta: 0 }, // skip (intact rotated @1)
        { op: 'place', pos: { x: 267, y: 100, z: 267 }, itemReg: 'minecraft:anvil', meta: 1 }, // skip (slightly damaged item meta=1 matches block @4!)
        { op: 'place', pos: { x: 267, y: 100, z: 266 }, itemReg: 'minecraft:anvil', meta: 2 }, // fail (very damaged item meta=2 != intact block @1!)
        { op: 'place', pos: { x: 268, y: 100, z: 266 }, itemReg: 'minecraft:oak_stairs', meta: 0 }, // skip (stairs facing)
        { op: 'place', pos: { x: 267, y: 100, z: 267 }, itemReg: 'minecraft:anvil', meta: 0 }, // fail (damaged tier @4 != intact @0)
        { op: 'place', pos: { x: 268, y: 100, z: 267 }, itemReg: 'minecraft:stonebrick', meta: 0 }, // fail (mossy @1 != normal @0)
        { op: 'place', pos: { x: 266, y: 101, z: 268 }, itemReg: 'minecraft:iron_bars', meta: 0 }, // succeed stacking on partial iron_bars without face!
      ],
    });

    expect(res.skipped).toBe(3);
    expect(res.succeeded).toBe(1);
    expect(res.failed).toBe(3);
  });

  it('protects hotbar tools/wrenches/food during survival inventory swap and auto-selects fastest tool on survival dig', async () => {
    const { deps, instanceId, inst } = makeTestEnv();
    inst.gameMode = 0; // Survival
    const pickaxeId = inst.items.vanillaIds().get('diamond_pickaxe')!;
    const shovelId = inst.items.vanillaIds().get('diamond_shovel')!;
    const swordId = inst.items.vanillaIds().get('diamond_sword')!;
    const axeId = inst.items.vanillaIds().get('diamond_axe')!;
    const beefId = inst.items.vanillaIds().get('cooked_beef')!;
    const bucketId = inst.items.vanillaIds().get('water_bucket')!;
    const dirtId = inst.items.vanillaIds().get('dirt')!;
    const stoneId = inst.items.vanillaIds().get('stone')!;
    const glowstoneId = inst.items.vanillaIds().get('glowstone')!;

    inst.items.setForgeItems(new Map([[4096, 'forestry:ffarm'], [4097, 'mekanism:configurator']]));
    inst.blocks.setForgeBlocks(new Map([[4096, 'forestry:ffarm']]));

    inst.inv.onWindowItems(0, new Array(46).fill({ blockId: -1 }));
    const ffarmNbt = parseNbtInput('{Block:0}');
    const ffarmHash = nbtHash(ffarmNbt);

    // Hotbar 0..5: glowstone + utility tools/wrench/food/bucket; Hotbar 6..8: NBT blocks (`forestry:ffarm`)
    inst.inv.player[36 + 0] = { id: glowstoneId, damage: 0, count: 16, nbt: null, nbtHash: null };
    inst.inv.player[36 + 1] = { id: swordId, damage: 0, count: 1, nbt: null, nbtHash: null };
    inst.inv.player[36 + 2] = { id: shovelId, damage: 0, count: 1, nbt: null, nbtHash: null };
    inst.inv.player[36 + 3] = { id: 4097, damage: 0, count: 1, nbt: null, nbtHash: null }; // mekanism:configurator
    inst.inv.player[36 + 4] = { id: pickaxeId, damage: 0, count: 1, nbt: null, nbtHash: null };
    inst.inv.player[36 + 5] = { id: beefId, damage: 0, count: 32, nbt: null, nbtHash: null };
    inst.inv.player[36 + 6] = { id: bucketId, damage: 0, count: 1, nbt: null, nbtHash: null };
    inst.inv.player[36 + 7] = { id: axeId, damage: 0, count: 1, nbt: null, nbtHash: null };
    inst.inv.player[36 + 8] = { id: 4096, damage: 0, count: 20, nbt: ffarmNbt, nbtHash: ffarmHash };
    // Main slot 9 holds dirt
    inst.inv.player[9] = { id: dirtId, damage: 0, count: 64, nbt: null, nbtHash: null };

    // Mock window-0 swap click
    inst.inv.click = async ({ slot }) => {
      const cur = inst.inv.cursor;
      inst.inv.cursor = inst.inv.player[slot] ?? null;
      inst.inv.player[slot] = cur;
      return { txId: 'swap', status: 'done' as const };
    };

    // Slot 0 has non-NBT block (glowstone), slots 1..7 have protected tools/food/bucket, slot 8 has NBT block -> picks slot 0 (non-NBT block) WITHOUT touching 1..7!
    await ensureHeldItem(inst, new AbortController().signal, { itemReg: 'minecraft:dirt', autoCreative: false });
    expect(inst.inv.heldSlot).toBe(0);
    expect(inst.inv.player[36 + 2]?.id).toBe(shovelId);
    expect(inst.inv.player[36 + 3]?.id).toBe(4097);
    expect(inst.inv.player[36 + 4]?.id).toBe(pickaxeId);
    expect(inst.inv.player[36 + 5]?.id).toBe(beefId);

    // Now even if slot 0 ALSO holds a tool (axe), ensureHeldItem swaps into slot 8 (NBT block) rather than evicting tools/food!
    inst.inv.player[36 + 0] = { id: axeId, damage: 0, count: 1, nbt: null, nbtHash: null };
    inst.inv.player[10] = { id: stoneId, damage: 0, count: 64, nbt: null, nbtHash: null };
    await ensureHeldItem(inst, new AbortController().signal, { itemReg: 'minecraft:stone', autoCreative: false });
    expect(inst.inv.heldSlot).toBe(8);
    expect(inst.inv.player[36 + 2]?.id).toBe(shovelId);
    expect(inst.inv.player[36 + 5]?.id).toBe(beefId);

    // Survival dig auto-switches from stone (slot 8) to diamond_pickaxe (slot 4) when breaking stone!
    const stoneBlockId = inst.blocks.mcData.blocksByName.stone!.id;
    let currentState = stoneBlockId << 4;
    inst.world.getState = (x, y, z) => (x === 267 && y === 100 && z === 266 ? currentState : 0);
    inst.world.getInfo = (x, y, z) =>
      x === 267 && y === 100 && z === 266 && currentState !== 0
        ? { state: currentState, id: stoneBlockId, meta: 0, known: true, color: '#888', name: 'minecraft:stone', displayName: 'Stone', collision: 'full', collisionSource: 'vanilla', fluid: null, diggable: true, climbable: false, boxes: [] }
        : { state: 0, id: 0, meta: 0, known: true, color: '#000', name: 'minecraft:air', displayName: 'Air', collision: 'none', collisionSource: 'vanilla', fluid: null, diggable: false, climbable: false, boxes: [] };
    inst.dig = async () => {
      currentState = 0;
    };

    const digRes = await mcpBatchBlocks(deps, {
      instanceId,
      autoMove: false,
      stepDelayMs: 0,
      actions: [{ op: 'dig', pos: { x: 267, y: 100, z: 266 } }],
    });
    expect(digRes.ok).toBe(true);
    expect(inst.inv.heldSlot).toBe(4); // auto-selected diamond_pickaxe!

    // Wood-like mod block (`storagedrawers:basicdrawers`) switches from diamond_pickaxe (slot 4) to diamond_axe (slot 7), NOT treating pickaxe as axe!
    const ironAxeId = inst.items.vanillaIds().get('iron_axe')!;
    inst.inv.player[36 + 0] = { id: ironAxeId, damage: 0, count: 1, nbt: null, nbtHash: null };
    inst.blocks.setForgeBlocks(new Map([[4096, 'forestry:ffarm'], [4098, 'storagedrawers:basicdrawers']]));
    expect(inst.bestHotbarToolForState(4098 << 4)).toBe(7);
  });

  it('escapes overhang ledge edge in findPath and auto-lands on ground after flyGoto unless land:false', async () => {
    const { deps, instanceId, inst } = makeTestEnv();
    const stoneId = inst.blocks.mcData.blocksByName.stone!.id;
    inst.world.columns.set(World.key(300 >> 4, 263 >> 4), {
      sections: Array(inst.world.sectionsCount).fill(null), receivedAt: 0,
    });
    for (let z = 263; z <= 265; z++) inst.world.setBlock(300, 100, z, stoneId << 4);

    // Player center at x=301.105 (air below 301,100,263!), supported by 300,100,263 via ±0.3 AABB
    const pr = findPath(inst.world, { x: 301.105, y: 101, z: 263.249 }, { x: 300, y: 101, z: 265 }, 0.5);
    expect(pr.ok).toBe(true);
    if (pr.ok) {
      expect(pr.path[0]).toEqual({ x: 301, y: 101, z: 263 });
      expect(pr.path[1]).toEqual({ x: 300, y: 101, z: 263 }); // steps safely onto supporting block first!
    }

    // move_to landing control
    inst.allowFlying = true;
    inst.goto = async () => {
      inst.setFlying(true);
      inst.phys.pos = { x: 300.5, y: 101.28, z: 265.5 };
      inst.phys.onGround = false;
    };
    const hoverRes = await mcpMoveTo(deps, { instanceId, pos: { x: 300, y: 101, z: 265 }, land: false });
    expect(hoverRes.flying).toBe(true);
    expect(hoverRes.onGround).toBe(false);

    vi.useFakeTimers();
    try {
      const landing = mcpMoveTo(deps, { instanceId, pos: { x: 300, y: 101, z: 265 } });
      for (let tick = 0; tick < 20; tick++) {
        await vi.advanceTimersByTimeAsync(50);
        physicsTick(inst.world, inst.phys, NO_INPUT);
      }
      expect(await landing).toMatchObject({ flying: false, onGround: true, pos: { y: 101 } });
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns inline slots on operate_window(open), compacts inspect_window/inspect_world, and resolves Botania flower names', async () => {
    const { deps, instanceId, inst } = makeTestEnv();
    (inst as any).fml = { serverMods: [{ modid: 'botania', version: 'r1.10' }, { modid: 'mekanism', version: '9.8.3' }], channels: ['FOR'] };
    inst.items.setForgeItems(new Map([[5001, 'botania:specialflower'], [5002, 'botania:floatingspecialflower']]));
    inst.blocks.setForgeBlocks(new Map([[5001, 'botania:specialflower'], [5002, 'botania:floatingspecialflower'], [5003, 'mekanism:transmitter']]));

    const prof = deps.library.profileFor(instanceId);
    prof.lang.set('tile.botania:flower.agricarnation.name', '农业康乃馨');

    const flowerNbt = parseNbtInput('{type:"agricarnation"}');
    const flowerSlot = { id: 5002, damage: 0, count: 4, nbt: flowerNbt, nbtHash: nbtHash(flowerNbt) };
    const resolvedItem = resolveItemMeta(inst, prof, flowerSlot, false);
    expect(resolvedItem.name).toBe('浮空农业康乃馨');

    // Placed block with TileEntity subTileName
    const pk = (x: number, y: number, z: number) => `${x},${y},${z}`;
    inst.world.getState = (x, y, z) => (y === 100 && z === 266 && x >= 270 && x <= 275 ? (x === 270 ? (5002 << 4) : (5003 << 4)) : 0);
    inst.world.getInfo = (x, y, z) => {
      if (x === 270 && y === 100 && z === 266) {
        return { state: 5002 << 4, id: 5002, meta: 0, known: true, color: '#0f0', name: 'botania:floatingspecialflower', displayName: 'Floating Flower', collision: 'partial', collisionSource: 'assumed', fluid: null, diggable: true, climbable: false, boxes: [] };
      }
      if (x >= 271 && x <= 275 && y === 100 && z === 266) {
        return { state: 5003 << 4, id: 5003, meta: 0, known: true, color: '#888', name: 'mekanism:transmitter', displayName: 'Universal Cable', collision: 'partial', collisionSource: 'assumed', fluid: null, diggable: true, climbable: false, boxes: [] };
      }
      return { state: 0, id: 0, meta: 0, known: true, color: '#000', name: 'minecraft:air', displayName: 'Air', collision: 'none', collisionSource: 'vanilla', fluid: null, diggable: false, climbable: false, boxes: [] };
    };
    inst.world.getBlockEntity = (x, y, z) =>
      x === 270 && y === 100 && z === 266
        ? { x, y, z, id: 'botania:floatingspecialflower', nbt: parseNbtInput('{subTileName:"agricarnation"}'), updatedAt: Date.now() }
        : undefined;

    const flowerBlock = resolveBlockDetail(deps, inst, prof, { x: 270, y: 100, z: 266 }) as any;
    expect(flowerBlock.name).toBe('浮空农业康乃馨');

    // Batch block inspect (>4 positions) omits verbose subBoxes unless includeSubBoxes:true
    const fivePipes = [271, 272, 273, 274, 275].map((x) => ({ x, y: 100, z: 266 }));
    const compactWorld = inspectWorld(deps, { instanceId, mode: 'block', positions: fivePipes }) as any;
    expect(compactWorld.blocks[0].hasSubBoxes).toBe(true);
    expect(compactWorld.blocks[0].subBoxes).toBeUndefined();

    const expandedWorld = inspectWorld(deps, { instanceId, mode: 'block', positions: fivePipes, includeSubBoxes: true }) as any;
    expect(expandedWorld.blocks[0].subBoxes).toHaveLength(7);

    // operate_window(open) returns inline containerNonEmpty + playerNonEmpty + playerSlotRange,
    // and inspect_window omits duplicate playerInventoryNonEmpty & truncates >64-char mod hex
    inst.inv.onWindowItems(0, new Array(46).fill({ blockId: -1 }));
    inst.inv.player[36] = flowerSlot;
    inst.openContainer = async (pos) => {
      inst.inv.onOpenWindow(3, 'minecraft:chest', '{"text":"树场物资箱"}', 27, { ...pos });
      const slots = new Array(63).fill({ blockId: -1 });
      slots[0] = { blockId: 5001, itemCount: 8, itemDamage: 0, nbtData: flowerNbt };
      slots[54] = { blockId: 5002, itemCount: 4, itemDamage: 0, nbtData: flowerNbt };
      inst.inv.onWindowItems(3, slots);
      if (inst.inv.open) inst.inv.open.origin = { ...pos };
    };
    inst.seenModChannels.add('FOR');
    inst.recentModMessages.push({
      t: Date.now(),
      channel: 'FOR',
      bytes: 60,
      hex: 'ab'.repeat(60),
    });

    const openRes = await mcpOperateWindow(deps, { instanceId, action: 'open', pos: { x: 270, y: 100, z: 266 } }) as any;
    expect(openRes.result.opened).toBe(true);
    expect(openRes.result.playerSlotRange).toEqual([27, 62]);
    expect(openRes.result.containerNonEmpty[0]).toMatchObject({ slot: 0, name: '农业康乃馨', count: 8 });
    expect(openRes.result.playerNonEmpty[0]).toMatchObject({ slot: 54, name: '浮空农业康乃馨', count: 4 });

    const winView = inspectWindow(deps, { instanceId });
    expect((winView as any).playerInventoryNonEmpty).toBeUndefined();
    expect(winView.modChannels?.recent[0]?.hex).toContain('truncated');

    const fullHexView = inspectWindow(deps, { instanceId, includeRawHex: true });
    expect(fullHexView.modChannels?.recent[0]?.hex).toBe('ab'.repeat(60));
  });
});
