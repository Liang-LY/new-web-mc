import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { PlayerStatsTracker } from '../../src/server/instance/stats.js';
import {
  decodeBrandPayload,
  decodeMultiBlockChange1201,
  dimensionNumberOf,
  extractDimensionCodecs,
  modernInbound,
  modernOutbound,
  Proto1201State,
  resolveBlockEntityType1201,
  TO_SERVER_1201,
} from '../../src/server/instance/proto1201.js';

const require = createRequire(import.meta.url);
const mcData1201 = require('minecraft-data')('1.20.1');

describe('proto1201 boundary translations', () => {
  it('extracts 1.20.1 dimension_type bounds and maps dimension names', () => {
    const bounds = extractDimensionCodecs(mcData1201.loginPacket.dimensionCodec);
    expect(bounds.get('minecraft:overworld')).toEqual({ minY: -64, height: 384 });
    expect(bounds.get('minecraft:the_nether')).toEqual({ minY: 0, height: 256 });
    expect(bounds.get('minecraft:the_end')).toEqual({ minY: 0, height: 256 });
    expect(dimensionNumberOf('minecraft:overworld')).toBe(0);
    expect(dimensionNumberOf('minecraft:the_nether')).toBe(-1);
    expect(dimensionNumberOf('minecraft:the_end')).toBe(1);
    expect(dimensionNumberOf('mod:custom_dim')).toBeGreaterThanOrEqual(2);
  });

  it('translates outbound 1.20.1 packets with sequences, chat splits, brand, and sneaking', () => {
    const state = new Proto1201State();

    expect(modernOutbound('transaction', { windowId: 1, action: 1, accepted: true }, { state, sneaking: false })).toBeNull();

    const p1 = modernOutbound('block_place', { hand: 0, location: { x: 1, y: -60, z: 2 }, direction: 1, cursorX: 0.5, cursorY: 1, cursorZ: 0.5 }, { state, sneaking: false })!;
    expect(p1.name).toBe('block_place');
    expect(p1.data.insideBlock).toBe(false);
    expect(p1.data.sequence).toBe(1);

    const p2 = modernOutbound('block_dig', { status: 0, location: { x: 1, y: -60, z: 2 }, face: 1 }, { state, sneaking: false })!;
    expect(p2.data.sequence).toBe(2);

    const p3 = modernOutbound('use_item', { hand: 0 }, { state, sneaking: true })!;
    expect(p3.data.sequence).toBe(3);

    const ue = modernOutbound('use_entity', { target: 7, mouse: 1 }, { state, sneaking: true })!;
    expect(ue.data.sneaking).toBe(true);

    const msg = modernOutbound('chat', { message: 'hello world' }, { state, sneaking: false })!;
    expect(msg.name).toBe('chat_message');
    expect(msg.data.message).toBe('hello world');

    const cmd = modernOutbound('chat', { message: '/gamemode creative' }, { state, sneaking: false })!;
    expect(cmd.name).toBe('chat_command');
    expect(cmd.data.command).toBe('gamemode creative');

    const brand = modernOutbound('custom_payload', { channel: 'MC|Brand', data: Buffer.from([7, ...Buffer.from('vanilla')]) }, { state, sneaking: false })!;
    expect(brand.data.channel).toBe('minecraft:brand');

    expect(() => modernOutbound('nonexistent_packet', {}, { state, sneaking: false })).toThrow(/1\.20\.1 没有/);
    expect(TO_SERVER_1201.has('window_click')).toBe(true);
  });

  it('translates inbound 1.20.1 chat, open_window VarInt, spawn_entity, and multi_block_change', () => {
    const sys = modernInbound('system_chat', { content: '{"text":"Joined"}', isActionBar: false });
    expect(sys).toEqual({ name: 'chat', data: { message: '{"text":"Joined"}', position: 1 } });

    const ab = modernInbound('system_chat', { content: '{"text":"HP"}', isActionBar: true });
    expect(ab.data.position).toBe(2);

    const pc = modernInbound('player_chat', { plainMessage: 'hi', networkName: '{"text":"Alice"}' });
    expect(pc.name).toBe('chat');
    expect(JSON.parse(pc.data.message).translate).toBe('chat.type.text');

    const ow = modernInbound('open_window', { windowId: 3, inventoryType: 2, windowTitle: '{"text":"Chest"}' });
    expect(ow.data.inventoryType).toBe('minecraft:chest');
    expect(ow.data.slotCount).toBe(27);

    const bf = modernInbound('open_window', { windowId: 4, inventoryType: 9, windowTitle: '{"text":"Blast"}' });
    expect(bf.data.inventoryType).toBe('minecraft:blast_furnace');
    expect(bf.data.slotCount).toBe(3);

    const zombieId = mcData1201.entitiesByName.zombie.id;
    const itemId = mcData1201.entitiesByName.item.id;
    expect(modernInbound('spawn_entity', { entityId: 10, type: zombieId, x: 0, y: -59, z: 0, yaw: 0, pitch: 0 }).name).toBe('spawn_entity_living');
    expect(modernInbound('spawn_entity', { entityId: 11, type: itemId, x: 0, y: -59, z: 0, yaw: 0, pitch: 0 }).name).toBe('spawn_entity_item_1201');

    // multi_block_change: section (-1 chunk, cy=-4 -> y=-64, cz=1 -> z=16), record: stateId=126, lx=2, lz=3, ly=4
    const rec = (126 * 4096) + (2 * 256) + (3 * 16) + 4;
    expect(decodeMultiBlockChange1201({
      chunkCoordinates: { x: 1, y: -4, z: -1 },
      records: [rec],
    })).toEqual([[18, -60, -13, 126]]);

    expect(resolveBlockEntityType1201(1)).toBe('minecraft:chest');
    expect(resolveBlockEntityType1201(28)).toBe('minecraft:blast_furnace');

    const b = Buffer.from('vanilla', 'utf8');
    expect(decodeBrandPayload(Buffer.concat([Buffer.from([b.length]), b]))).toBe('vanilla');
  });

  it('normalizes 1.20.1 entity_update_attributes name -> key for PlayerStatsTracker', () => {
    const attrPkt = modernInbound('entity_update_attributes', {
      entityId: 1,
      properties: [
        { name: 'minecraft:generic.max_health', value: 24, modifiers: [] },
        { name: 'minecraft:generic.armor', value: 12, modifiers: [] },
      ],
    });
    expect(attrPkt.name).toBe('entity_update_attributes');
    const tracker = new PlayerStatsTracker();
    expect(tracker.onSelfAttributes(attrPkt.data.properties)).toBe(true);
    expect(tracker.maxHealth).toBe(24);
    expect(tracker.armor).toBe(12);
  });
});
