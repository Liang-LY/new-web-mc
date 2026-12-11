import { describe, expect, it } from 'vitest';
import { deflateSync } from 'node:zlib';
import { BlockRegistry, ItemRegistry } from '../../src/server/world/blocks.js';
import { World } from '../../src/server/world/world.js';
import { decodeLegacyBulk, decodeLegacyMapChunk } from '../../src/server/world/legacy-chunk.js';
import { Fml1710Handshake } from '../../src/server/forge/fml1710.js';
import { Reader, Writer } from '../../src/server/forge/fml.js';
import { legacyInbound, legacyOutbound, legacyPayload, legacyWindowType } from '../../src/server/instance/proto1710.js';
import { Inventory } from '../../src/server/inventory/inventory.js';
import { describeMachine } from '../../src/server/inventory/machines.js';
import { clientEnvelope, instanceConfigInput } from '../../src/shared/messages.js';
import { Instance } from '../../src/server/instance/instance.js';
import { packBlockState } from '../../src/shared/block-state.js';

const empty = { blockId: -1 };
const fullColumn = (id: number, meta = 0, add = 0) => {
  const raw = Buffer.alloc(4096 + 2048 * 3 + (add ? 2048 : 0) + 256);
  raw[0] = id & 255;
  raw[4096] = meta;
  if (add) raw[4096 + 2048 * 3] = add;
  return raw;
};

describe('independent 1.7.10/protocol-5 world and registries (synthetic packets)', () => {
  it('decodes compressed block ID, metadata, high-ID nibbles and has version-specific vanilla shapes', () => {
    const raw = fullColumn(44, 5, 1); // id 300:5 (not a 1.12 palette index)
    const sections = decodeLegacyMapChunk({ x: 0, z: 0, groundUp: true, bitMap: 1, addBitMap: 1, compressedChunkData: deflateSync(raw) }, true);
    expect(sections[0]![0]).toBe(300 * 16 + 5);
    const w = new World(0, new BlockRegistry('1.7.10'));
    w.applyLegacyChunk({ x: 0, z: 0, groundUp: true, bitMap: 1, addBitMap: 1, compressedChunkData: deflateSync(raw) }, true);
    expect(w.getState(0, 0, 0)).toBe(4805);
    expect(w.getState(1, 0, 0)).toBe(0);
    expect(w.getState(0, 16, 0)).toBe(0);
    expect(w.columnStatus(0, 0)).toBe('loaded');
    expect(new BlockRegistry().mcVersion).toBe('1.12.2');
    expect(new ItemRegistry('1.7.10').info(1).name).toBe('minecraft:stone');
  });

  it('decodes atomic bulk streams, supports partial updates and 1.7 empty-column unload', () => {
    const a = fullColumn(1), b = fullColumn(2, 3);
    const compressedChunkData = deflateSync(Buffer.concat([a, b]));
    const p = { skyLightSent: true, compressedChunkData, meta: [{ x: 0, z: 0, bitMap: 1, addBitMap: 0 }, { x: 1, z: 0, bitMap: 1, addBitMap: 0 }] };
    expect(decodeLegacyBulk(p)).toHaveLength(2);
    const w = new World(0, new BlockRegistry('1.7.10'));
    w.applyLegacyBulk(p);
    expect(w.getState(0, 0, 0)).toBe(16);
    expect(w.getState(16, 0, 0)).toBe(35);
    // A section 1 partial update must not clear section 0.
    const partial = Buffer.alloc(4096 + 2048 * 3); partial[0] = 5;
    w.applyLegacyChunk({ x: 0, z: 0, groundUp: false, bitMap: 2, addBitMap: 0, compressedChunkData: deflateSync(partial) }, true);
    expect(w.getState(0, 0, 0)).toBe(16);
    expect(w.getState(0, 16, 0)).toBe(80);
    w.applyLegacyChunk({ x: 0, z: 0, groundUp: true, bitMap: 0, addBitMap: 0, compressedChunkData: Buffer.alloc(0) }, true);
    expect(w.columnStatus(0, 0)).toBe('unloaded');
    expect(w.getState(0, 0, 0)).toBeUndefined();
  });

  it('keeps NotEnoughIDs blocks and metadata across full columns, deltas and bulk data', () => {
    const raw = Buffer.alloc(20480 + 256);
    raw.writeUInt16BE(10853, 0);
    raw.writeUInt16BE(48128, 8192);
    raw.writeUInt16BE(1, 2);
    const compressedChunkData = deflateSync(raw);
    const registry = new BlockRegistry('1.7.10');
    registry.setForgeBlocks(new Map([[1, 'minecraft:stone'], [10853, 'fixture:extended']]));
    const world = new World(0, registry);
    const chunk = { x: 1, z: 0, bitMap: 1, addBitMap: 0, compressedChunkData };
    world.applyLegacyChunk({ ...chunk, groundUp: true }, true, true);
    expect(world.getInfo(16, 0, 0)).toMatchObject({ id: 10853, meta: 48128, name: 'fixture:extended' });
    expect(world.getState(17, 0, 0)).toBe(16);
    world.setBlock(18, 0, 0, packBlockState(10853, 9));
    expect(world.getInfo(18, 0, 0)).toMatchObject({ id: 10853, meta: 9 });
    world.applyLegacyBulk({ skyLightSent: true, compressedChunkData, meta: [{ ...chunk, x: 2 }] }, true);
    expect(world.getState(32, 0, 0)).toBe(packBlockState(10853, 48128));
    expect(() => decodeLegacyMapChunk({ ...chunk, groundUp: true }, true)).toThrow();
  });

  it('rejects corruption/zip bombs without silently treating unknown columns as air', () => {
    const w = new World(0, new BlockRegistry('1.7.10'));
    expect(() => w.applyLegacyChunk({ x: 4, z: 2, groundUp: true, bitMap: 1, addBitMap: 2, compressedChunkData: deflateSync(fullColumn(1)) }, true)).toThrow();
    expect(w.columnStatus(4, 2)).toBe('error');
    expect(() => w.applyLegacyChunk({ x: 7, z: 7, groundUp: false, bitMap: 1, addBitMap: 0, compressedChunkData: deflateSync(fullColumn(1)) }, true)).toThrow();
    expect(w.columnStatus(7, 7)).toBe('unknown');
    expect(() => decodeLegacyBulk({ skyLightSent: true, meta: [{ x: 0, z: 0, bitMap: 1, addBitMap: 0 }], compressedChunkData: deflateSync(Buffer.alloc(2)) })).toThrow();
  });
});

describe('Forge 1.7.10 handshake and plugin payload (synthetic, not real-server proof)', () => {
  it('handles the 1.7 single ModIdData with separate block/item prefixes and ordered ACKs', () => {
    const hs = new Fml1710Handshake([{ modid: 'mcp', version: '9.05' }, { modid: 'FML', version: '7.10.99.99' }]);
    const hello = hs.handle('FML|HS', new Writer().u8(0).u8(2).i32(0).buf());
    expect(hello.map((x) => x.kind)).toEqual(['send', 'send', 'send', 'state']);
    expect((hello[0] as any).data.toString()).toContain('FML|HS');
    expect((hello[1] as any).data).toEqual(Buffer.from([1, 2]));
    const modList = new Reader((hello[2] as any).data);
    expect(modList.u8()).toBe(2); expect(modList.varint()).toBe(2); expect(modList.str()).toBe('mcp');
    expect(hs.handle('FML|HS', new Writer().u8(2).varint(1).str('Forge').str('10.13.4.1614').buf())[0]).toMatchObject({ kind: 'send', data: Buffer.from([255, 2]) });
    const ids = new Writer().u8(3).varint(8)
      .str('\u0001minecraft:stone').varint(1).str('\u0001example:machine').varint(2000)
      .str('\u0002example:gear').varint(5000)
      // Real 1.7 Forge registry names preserve the mod ID's uppercase letters;
      // these generic shapes come from the independent Iron Chests test server.
      .str('\u0001IronChest:BlockIronChest').varint(165)
      .str('\u0002IronChest:ironGoldUpgrade').varint(4096)
      .str('\u0001BuildCraft|Factory:pumpBlock').varint(170)
      .str('\u0001BiblioCraft:Typesetting Machine').varint(171)
      .str('\u0002ProjRed|Exploration:projectred.exploration.athame').varint(5001)
      .varint(0).varint(0).buf();
    const events = hs.handle('FML|HS', ids);
    expect(events.filter((x) => x.kind === 'registry')).toHaveLength(2);
    expect(hs.registries.get('minecraft:blocks')?.get(2000)).toBe('example:machine');
    expect(hs.registries.get('minecraft:items')?.get(5000)).toBe('example:gear');
    expect(hs.registries.get('minecraft:blocks')?.get(165)).toBe('IronChest:BlockIronChest');
    expect(hs.registries.get('minecraft:items')?.get(4096)).toBe('IronChest:ironGoldUpgrade');
    expect(hs.registries.get('minecraft:blocks')?.get(170)).toBe('BuildCraft|Factory:pumpBlock');
    expect(hs.registries.get('minecraft:blocks')?.get(171)).toBe('BiblioCraft:Typesetting Machine');
    expect(hs.registries.get('minecraft:items')?.get(5001)).toBe('ProjRed|Exploration:projectred.exploration.athame');
    expect(events.find((x) => x.kind === 'send')).toMatchObject({ data: Buffer.from([255, 3]) });
    expect(hs.handle('FML|HS', Buffer.from([255, 2]))[0]).toMatchObject({ data: Buffer.from([255, 4]) });
    expect(hs.handle('FML|HS', Buffer.from([255, 3])).some((x) => x.kind === 'done')).toBe(true);
    expect(hs.phase).toBe('COMPLETE');
  });
  it('refuses unexpected phases/truncated registries rather than claiming ready', () => {
    const h = new Fml1710Handshake([]);
    expect(h.handle('FML|HS', Buffer.from([255, 3]))[0]?.kind).toBe('error');
    expect(h.phase).toBe('ERROR');
    const h2 = new Fml1710Handshake([]);
    h2.handle('FML|HS', new Writer().u8(0).u8(2).i32(0).buf());
    h2.handle('FML|HS', new Writer().u8(2).varint(0).buf());
    expect(h2.handle('FML|HS', Buffer.from([3, 1, 5]))[0]?.kind).toBe('error');
  });
  it('permits high block IDs only after a compatible NotEnoughIDs ModList', () => {
    for (const version of ['2.1.10', '1.4.3']) {
      const h = new Fml1710Handshake([]);
      h.handle('FML|HS', new Writer().u8(0).u8(2).i32(0).buf());
      h.handle('FML|HS', new Writer().u8(2).varint(1).str('neid').str(version).buf());
      const ids = new Writer().u8(3).varint(1).str('\u0001fixture:extended').varint(10853).buf();
      const events = h.handle('FML|HS', ids);
      if (version === '2.1.10') expect(h.registries.get('minecraft:blocks')?.get(10853)).toBe('fixture:extended');
      else expect(events[0]?.kind).toBe('error');
    }
  });
  it('unframes vanilla short and Forge extended varshort payloads with exact length checks', () => {
    expect(legacyPayload(Buffer.from([0, 2, 10, 20]))).toEqual(Buffer.from([10, 20]));
    const big = Buffer.alloc(32768, 9);
    expect(legacyPayload(Buffer.concat([Buffer.from([0x80, 0, 1]), big]))).toEqual(big);
    expect(() => legacyPayload(Buffer.from([0x80, 0]))).toThrow();
    expect(() => legacyPayload(Buffer.from([0, 4, 1]))).toThrow();
  });
});

describe('legacy client packets, inventory and version guard', () => {
  it('normalizes protocol 5 position/interaction packets without changing the 1.12.2 wire format', () => {
    expect(legacyOutbound('position_look', { x: 1, y: 64, z: 1, onGround: false }, 3, null, false)?.data).toMatchObject({ stance: 64, y: 65.62 });
    expect(legacyOutbound('teleport_confirm', { teleportId: 7 }, 3, null, false)).toBeNull();
    expect(legacyOutbound('block_place', { location: { x: 0, y: 63, z: 0 }, direction: 1, cursorX: 0.5, cursorY: 1, cursorZ: 0 }, 3, null, false)?.data)
      .toMatchObject({ heldItem: { blockId: -1 }, cursorX: 8, cursorY: 15, cursorZ: 0 });
    expect(legacyOutbound('arm_animation', { hand: 0 }, 3, null, false)?.data).toEqual({ entityId: 3, animation: 1 });
    expect(legacyOutbound('client_command', { actionId: 0 }, 3, null, false)?.data).toEqual({ payload: 'perform_respawn' });
    expect(legacyInbound('block_change', { type: 2, metadata: Buffer.from([5]) }).data.type).toBe(37);
    // raw 1.7.10 record (x=1, z=3, y=5, block 4, meta 2); wire-level parsing: proto1710-multiblock.test.ts
    expect(legacyInbound('multi_block_change', { chunkX: 0, chunkZ: 0, recordCount: 1, dataLength: 4, records: Buffer.from([19, 5, 0, 66]) }).data.records[0])
      .toMatchObject({ horizontalPos: 19, y: 5, blockId: 66 });
    expect(legacyInbound('named_entity_spawn', { x: 320, y: 2048, z: -32 }).data).toMatchObject({ x: 10, y: 64, z: -1 });
    expect(legacyInbound('position', { x: 1, y: 67.62, z: 1 }).data.y).toBeCloseTo(66);
    expect(legacyWindowType(2)).toBe('minecraft:furnace');
  });
  it('has only 45 player slots, hides unsupported 1.12 machine layouts, and preserves old config defaults', async () => {
    const sent: unknown[] = [];
    const inv = new Inventory((n, d) => sent.push([n, d]), () => 64, undefined, '1.7.10');
    inv.onWindowItems(0, Array.from({ length: 45 }, () => empty));
    expect(inv.view().player.slots).toHaveLength(45);
    expect((await inv.click({ windowId: 0, gen: inv.playerGen, slot: 45, button: 0, mode: 0, source: 'manual' })).status).toBe('rejected');
    expect(sent).toHaveLength(0);
    const state = { props: new Map<number, number>(), mod: null };
    const ctx = { slots: Array(5).fill(null), itemReg: () => 'minecraft:stone', blockReg: null, xpLevel: null, creative: false };
    expect(describeMachine('minecraft:brewing_stand', state, ctx, '1.7.10').layout).toBeNull();
    expect(describeMachine('minecraft:brewing_stand', state, ctx, '1.12.2').layout).not.toBeNull();
    const cfg = { name: 'x', host: '127.0.0.1', port: 25566, username: 'Probe1710', auth: 'offline', adapter: 'forge', autoReconnect: false, reconnectMaxAttempts: 0, reconnectBaseDelaySec: 2, viewDistance: 6, simulator: false };
    expect(instanceConfigInput.parse(cfg).mcVersion).toBe('1.12.2');
    expect(instanceConfigInput.parse({ ...cfg, mcVersion: '1.7.10' }).mcVersion).toBe('1.7.10');
    expect(instanceConfigInput.safeParse({ ...cfg, mcVersion: '1.7.10', adapter: 'vanilla' }).success).toBe(false);
    expect(clientEnvelope.safeParse({ v: 1, rid: 'case17', msg: { type: 'blocks.collision',
      instanceId: 'case17', reg: 'IronChest:BlockIronChest', mode: 'none' } }).success).toBe(true);
    expect(clientEnvelope.safeParse({ v: 1, msg: { type: 'blocks.collision', instanceId: 'case17',
      reg: 'BuildCraft|Factory:pumpBlock', mode: 'none' } }).success).toBe(true);
    expect(clientEnvelope.safeParse({ v: 1, msg: { type: 'resources.looks.set',
      block: 'BiblioCraft:Typesetting Machine', meta: null, faces: { side: 'minecraft:stone' } } }).success).toBe(true);
    expect(clientEnvelope.safeParse({ v: 1, msg: { type: 'resources.looks.set',
      block: 'BiblioCraft:Typesetting\nMachine', meta: null, faces: { side: 'minecraft:stone' } } }).success).toBe(false);
    expect(clientEnvelope.safeParse({ v: 1, rid: 'vanilla', msg: { type: 'blocks.collision',
      instanceId: 'case17', reg: 'minecraft:chest', mode: 'none' } }).success).toBe(false);
  });

  it('sends 1.7 and 1.12 server-side sneaking/sprinting actions once per transition (synthetic)', () => {
    for (const mcVersion of ['1.7.10', '1.12.2'] as const) {
      const i = new Instance({ id: `actions-${mcVersion}`, name: 'actions', host: '127.0.0.1', port: 25566,
        mcVersion, username: 'Probe1710', auth: 'offline', adapter: 'forge', autoReconnect: false,
        reconnectMaxAttempts: 0, reconnectBaseDelaySec: 2, viewDistance: 6, simulator: false });
      const sent: Array<[string, Record<string, unknown>]> = [];
      i.conn = 'ready'; i.spawned = true; i.entityId = 42;
      i.client = { write: (name: string, data: Record<string, unknown>) => sent.push([name, data]) };
      i.claimControl('browser');
      i.manualInput = { forward: true, back: false, left: false, right: false, jump: false, sneak: true, sprint: true };
      (i as any).syncEntityActions(); (i as any).syncEntityActions();
      expect(sent.map(([, data]) => data.actionId)).toEqual(['start_sneaking']);
      i.manualInput.sneak = false;
      (i as any).syncEntityActions();
      expect(sent.map(([, data]) => data.actionId)).toEqual(['start_sneaking', 'stop_sneaking', 'start_sprinting']);
      i.releaseControl('browser');
      (i as any).syncEntityActions();
      expect(sent.map(([, data]) => data.actionId)).toEqual(['start_sneaking', 'stop_sneaking', 'start_sprinting', 'stop_sprinting']);
      expect(sent.every(([name, data]) => name === 'entity_action' && data.entityId === 42 && data.jumpBoost === 0)).toBe(true);
    }
  });

  it('detects a server window instead of reporting an ambiguous block placement timeout (synthetic)', async () => {
    const i = new Instance({ id: 'legacy-place-gui', name: 'place', host: '127.0.0.1', port: 25566,
      mcVersion: '1.7.10', username: 'Probe1710', auth: 'offline', adapter: 'forge', autoReconnect: false,
      reconnectMaxAttempts: 0, reconnectBaseDelaySec: 2, viewDistance: 6, simulator: false });
    i.conn = 'ready'; i.spawned = true; i.phys.pos = { x: 218.7, y: 65, z: 255.3 };
    (i.world as any).getInfo = (x: number, y: number, z: number) =>
      x === 219 && y === 67 && z === 254 ? { id: 58, collision: 'full' } : { id: 0, collision: 'none' };
    (i.world as any).getState = () => 0;
    i.client = { write: (name: string) => {
      if (name === 'block_place') i.inv.onOpenWindow(2, 'minecraft:crafting_table', '合成', 10, { x: 219, y: 67, z: 254 });
    } };
    await expect(i.place({ x: 219, y: 68, z: 254 }, new AbortController().signal)).rejects.toThrow(/打开了界面/);
    expect(i.inv.open?.type).toBe('minecraft:crafting_table');
  });

  it('translates 1.7 window title keys only when the server marks them as translation keys', () => {
    const i = new Instance({ id: 'legacy-window-title', name: 'legacy', host: '127.0.0.1', port: 25566,
      mcVersion: '1.7.10', username: 'Probe1710', auth: 'offline', adapter: 'forge', autoReconnect: false,
      reconnectMaxAttempts: 0, reconnectBaseDelaySec: 2, viewDistance: 6, simulator: false });
    (i as any).onPacket('open_window', { windowId: 2, inventoryType: 0, windowTitle: 'container.chest',
      useProvidedTitle: false, slotCount: 27 });
    expect(i.inv.open).toMatchObject({ type: 'minecraft:chest', title: '箱子', containerSlots: 27 });
    (i as any).onPacket('open_window', { windowId: 3, inventoryType: 0, windowTitle: 'container.chest',
      useProvidedTitle: true, slotCount: 27 });
    expect(i.inv.open?.title).toBe('container.chest');
  });
});
