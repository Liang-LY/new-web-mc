// Minecraft Java 1.7.10 (protocol 5) translations at the instance boundary.
// All other versions keep the unmodified 1.12.2 send/receive path.
import { toWire, type InvSlot } from '../inventory/slots.js';
import { createRequire } from 'node:module';
import { packBlockState } from '../../shared/block-state.js';

/** client->server packet names of protocol 5 (minecraft-data 1.7.10). Writing any other name makes the serializer
 * emit a bare packet id 0 (keep_alive without its int) and the server kicks the player (round 30, real server). */
const TO_SERVER_1710 = new Set<string>(Object.values(
  createRequire(import.meta.url)('minecraft-data')('1.7.10').protocol.play.toServer.types.packet[1][0].type[1].mappings as Record<string, string>));

/** Forge 1.7 server->client custom_payload uses varshort, not the vanilla signed short.
 * Override only this packet's decoder; leave the entire 1.12.2 protocol untouched.
 * restBuffer is a built-in minecraft-protocol type, scoped to the framed packet.
 * multi_block_change: 1.7.10 S22PacketMultiBlockChange writes each record as writeShort(x << 12 | z << 8 | y)
 * then writeShort(blockId << 4 | meta), but minecraft-data 1.7 lists the fields in another order (blocks ended
 * up at wrong positions and the real changes were lost). NotEnoughIDs writes a 6-byte record
 * and widens block_change's metadata. Keep both payload tails intact for legacyInbound.
 */
export const legacyCustomPackets = {
  '1.7': {
    play: { toClient: { types: {
      packet_custom_payload: ['container', [
        { name: 'channel', type: 'string' },
        { name: 'data', type: 'restBuffer' },
      ]],
      packet_multi_block_change: ['container', [
        { name: 'chunkX', type: 'i32' },
        { name: 'chunkZ', type: 'i32' },
        { name: 'recordCount', type: 'i16' },
        { name: 'dataLength', type: 'i32' },
        { name: 'records', type: 'restBuffer' },
      ]],
      packet_block_change: ['container', [
        { name: 'location', type: 'position_ibi' },
        { name: 'type', type: 'varint' },
        { name: 'metadata', type: 'restBuffer' },
      ]],
    } } },
  },
};

/** Unframe one complete 1.7 plugin payload. 1.7 client->server continues using a signed short. */
export function legacyPayload(framed: Buffer): Buffer {
  if (!Buffer.isBuffer(framed) || framed.length < 2) throw new Error('插件消息缺少长度');
  const first = framed.readUInt16BE(0);
  const extended = !!(first & 0x8000);
  if (extended && framed.length < 3) throw new Error('插件消息 varshort 截断');
  const len = (first & 0x7fff) | (extended ? framed[2]! << 15 : 0);
  const at = extended ? 3 : 2;
  if (len > 1_048_575 || framed.length !== at + len) throw new Error(`插件消息长度不符 ${len} / ${framed.length - at}`);
  return framed.subarray(at);
}

const WINDOW_TYPES = [
  'minecraft:chest', 'minecraft:crafting_table', 'minecraft:furnace', 'minecraft:dispenser',
  'minecraft:enchanting_table', 'minecraft:brewing_stand', 'minecraft:villager', 'minecraft:beacon',
  'minecraft:anvil', 'minecraft:hopper', 'minecraft:dropper', 'EntityHorse',
] as const;
export function legacyWindowType(n: number): string { return WINDOW_TYPES[n] ?? `unknown:window_${n}`; }

export function legacyOutbound(name: string, data: Record<string, unknown>, entityId: number, held: InvSlot, sneaking: boolean): { name: string; data: Record<string, unknown> } | null {
  switch (name) {
    case 'teleport_confirm': return null; // protocol 5 confirms by sending position_look, not a separate packet
    case 'settings': {
      const distance = Number(data.viewDistance ?? 6);
      const viewDistance = distance <= 2 ? 3 : distance <= 4 ? 2 : distance <= 8 ? 1 : 0;
      return { name, data: { locale: data.locale, viewDistance, chatFlags: data.chatFlags, chatColors: data.chatColors, difficulty: 0, showCape: true } };
    }
    case 'position': case 'position_look':
      // Protocol 5 wire order is X, FEET_Y, EYE_Y, Z. minecraft-data 1.7 names the
      // first slot `stance` and the second `y` (opposite to their actual semantics).
      // Sending them the other way leaves the server's hasMoved=false indefinitely:
      // it resends the same teleport every 20 ticks and ignores movement/interactions.
      return { name, data: { ...data, stance: Number(data.y), y: Number(data.y) + (sneaking ? 1.54 : 1.62) } };
    case 'arm_animation': return { name, data: { entityId, animation: 1 } };
    case 'block_place': {
      const coord = (v: unknown) => Math.min(15, Math.max(0, Math.floor(Number(v ?? 0) * 16)));
      return { name, data: {
        location: data.location, direction: data.direction, heldItem: toWire(held),
        cursorX: coord(data.cursorX), cursorY: coord(data.cursorY), cursorZ: coord(data.cursorZ),
      } };
    }
    case 'client_command':
      return { name, data: { payload: ({ 0: 'perform_respawn', 1: 'request_stats', 2: 'open_inventory_achievement' } as Record<number, string>)[Number(data.actionId)] ?? 'perform_respawn' } };
    // right-click in the air with an item (1.9+ use_item): the 1.7 client sends block_place at (-1, 255, -1) with
    // face 255 and the held item; the server then uses the item in hand (C08PacketPlayerBlockPlacement)
    case 'use_item':
      return { name: 'block_place', data: { location: { x: -1, y: 255, z: -1 }, direction: -1, heldItem: toWire(held), cursorX: 0, cursorY: 0, cursorZ: 0 } };
    default:
      if (!TO_SERVER_1710.has(name)) throw new Error(`1.7.10 没有 ${name} 数据包，未发送`);
      return { name, data };
  }
}

/** Reinterpret fields whose names or fixed-point units changed in 1.7, before the shared handlers. */
export function legacyInbound(name: string, p: any, extended = false): { name: string; data: any } {
  switch (name) {
    case 'update_attributes': return { name: 'entity_update_attributes', data: p };
    case 'block_change': {
      const data: Buffer = p.metadata;
      if (data.length !== (extended ? 2 : 1) || p.type < 0 || p.type > (extended ? 32767 : 4095)) {
        throw new Error('1.7.10 单个方块更新格式错误');
      }
      return { name, data: { location: p.location, type: packBlockState(p.type, extended ? data.readUInt16BE() : data[0]! & 15) } };
    }
    case 'multi_block_change': {
      const data: Buffer = p.records;
      const stride = extended ? 6 : 4;
      if (data.length !== p.dataLength || data.length !== p.recordCount * stride) {
        throw new Error('1.7.10 批量方块更新长度错误');
      }
      const records = [];
      for (let at = 0; at < data.length; at += stride) {
        const block = data.readUInt16BE(at + 2);
        if (extended && block > 32767) throw new Error(`NEID 方块 ID 越界 ${block}`);
        records.push({
          horizontalPos: data[at], y: data[at + 1],
          blockId: extended ? packBlockState(block, data.readUInt16BE(at + 4)) : block,
        });
      }
      return { name, data: { chunkX: p.chunkX, chunkZ: p.chunkZ, records } };
    }
    case 'open_window': return { name, data: { ...p, inventoryType: legacyWindowType(p.inventoryType) } };
    // In 1.7 the clientbound position Y is the eye/stance coordinate (server's
    // initial login log shows feet Y = packet Y - 1.62); our physics state stores feet.
    case 'position': return { name, data: { ...p, y: p.y - 1.62 } };
    case 'spawn_entity': case 'spawn_entity_living': case 'named_entity_spawn': case 'entity_teleport':
      return { name, data: { ...p, x: p.x / 32, y: p.y / 32, z: p.z / 32 } };
    // 1.7.10 equipment slots: 0 held, 1 boots, 2 leggings, 3 chestplate, 4 helmet -> 1.12.2 numbering (no off hand)
    case 'entity_equipment': return { name, data: { ...p, slot: p.slot === 0 ? 0 : p.slot + 1 } };
    case 'rel_entity_move': case 'entity_move_look':
      return { name, data: { ...p, dX: p.dX * 128, dY: p.dY * 128, dZ: p.dZ * 128 } };
    default: return { name, data: p };
  }
}
