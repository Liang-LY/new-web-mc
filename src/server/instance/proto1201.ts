// Minecraft Java 1.20.1 (protocol 763) protocol boundary module.
// Isolates 1.20.1 packet serialization differences from high-level business logic.
import { createRequire } from 'node:module';
import { entityName1201 } from '../world/blocks.js';

const require = createRequire(import.meta.url);
const mcData1201 = require('minecraft-data')('1.20.1');

export const TO_SERVER_1201 = new Set<string>(
  Object.values(mcData1201.protocol.play.toServer.types.packet[1][0].type[1].mappings as Record<string, string>),
);

export const MENU_TYPES_1201: Record<number, { type: string; slotCount: number }> = {
  0: { type: 'minecraft:chest', slotCount: 9 },
  1: { type: 'minecraft:chest', slotCount: 18 },
  2: { type: 'minecraft:chest', slotCount: 27 },
  3: { type: 'minecraft:chest', slotCount: 36 },
  4: { type: 'minecraft:chest', slotCount: 45 },
  5: { type: 'minecraft:chest', slotCount: 54 },
  6: { type: 'minecraft:dispenser', slotCount: 9 },
  7: { type: 'minecraft:anvil', slotCount: 3 },
  8: { type: 'minecraft:beacon', slotCount: 1 },
  9: { type: 'minecraft:blast_furnace', slotCount: 3 },
  10: { type: 'minecraft:brewing_stand', slotCount: 5 },
  11: { type: 'minecraft:crafting_table', slotCount: 10 },
  12: { type: 'minecraft:enchanting_table', slotCount: 2 },
  13: { type: 'minecraft:furnace', slotCount: 3 },
  14: { type: 'minecraft:grindstone', slotCount: 3 },
  15: { type: 'minecraft:hopper', slotCount: 5 },
  16: { type: 'minecraft:lectern', slotCount: 1 },
  17: { type: 'minecraft:loom', slotCount: 4 },
  18: { type: 'minecraft:villager', slotCount: 3 },
  19: { type: 'minecraft:shulker_box', slotCount: 27 },
  20: { type: 'minecraft:smithing', slotCount: 4 },
  21: { type: 'minecraft:smoker', slotCount: 3 },
  22: { type: 'minecraft:cartography_table', slotCount: 3 },
  23: { type: 'minecraft:stonecutter', slotCount: 2 },
};

export const BLOCK_ENTITY_TYPES_1201: readonly string[] = [
  'minecraft:furnace',
  'minecraft:chest',
  'minecraft:trapped_chest',
  'minecraft:ender_chest',
  'minecraft:jukebox',
  'minecraft:dispenser',
  'minecraft:dropper',
  'minecraft:sign',
  'minecraft:hanging_sign',
  'minecraft:mob_spawner',
  'minecraft:piston',
  'minecraft:brewing_stand',
  'minecraft:enchanting_table',
  'minecraft:end_portal',
  'minecraft:beacon',
  'minecraft:skull',
  'minecraft:daylight_detector',
  'minecraft:hopper',
  'minecraft:comparator',
  'minecraft:banner',
  'minecraft:structure_block',
  'minecraft:end_gateway',
  'minecraft:command_block',
  'minecraft:shulker_box',
  'minecraft:bed',
  'minecraft:conduit',
  'minecraft:barrel',
  'minecraft:smoker',
  'minecraft:blast_furnace',
  'minecraft:lectern',
  'minecraft:bell',
  'minecraft:jigsaw',
  'minecraft:campfire',
  'minecraft:beehive',
  'minecraft:sculk_sensor',
  'minecraft:calibrated_sculk_sensor',
  'minecraft:sculk_catalyst',
  'minecraft:sculk_shrieker',
  'minecraft:chiseled_bookshelf',
  'minecraft:brushable_block',
  'minecraft:decorated_pot',
];

export interface DimensionBounds {
  minY: number;
  height: number;
}

export class Proto1201State {
  sequence = 0;
  tabTxId = 0;
  dimBounds = new Map<string, DimensionBounds>([
    ['minecraft:overworld', { minY: -64, height: 384 }],
    ['minecraft:overworld_caves', { minY: -64, height: 384 }],
    ['minecraft:the_nether', { minY: 0, height: 256 }],
    ['minecraft:the_end', { minY: 0, height: 256 }],
  ]);

  updateDimensionCodec(codecNbt: unknown) {
    const parsed = extractDimensionCodecs(codecNbt);
    for (const [k, b] of parsed) this.dimBounds.set(k, b);
  }

  boundsFor(dimType?: string | null): DimensionBounds {
    if (dimType && this.dimBounds.has(dimType)) return this.dimBounds.get(dimType)!;
    if (dimType === 'minecraft:the_nether' || dimType === 'minecraft:the_end') return { minY: 0, height: 256 };
    return { minY: -64, height: 384 };
  }
}

export function extractDimensionCodecs(codecNbt: unknown): Map<string, DimensionBounds> {
  const out = new Map<string, DimensionBounds>();
  try {
    const root = (codecNbt as { value?: Record<string, any> } | null)?.value;
    let raw = root?.['minecraft:dimension_type']?.value?.value;
    while (raw && !Array.isArray(raw) && typeof raw === 'object' && 'value' in raw) raw = raw.value;
    if (!Array.isArray(raw)) return out;
    for (const entry of raw) {
      const name = entry?.name?.value;
      const el = entry?.element?.value;
      const minY = el?.min_y?.value;
      const height = el?.height?.value;
      if (typeof name === 'string' && Number.isInteger(minY) && Number.isInteger(height) && height > 0) {
        out.set(name, { minY, height });
      }
    }
  } catch { /* fall back to standard 1.20.1 defaults */ }
  return out;
}

export function dimensionNumberOf(name: string | number | undefined | null): number {
  if (typeof name === 'number' && Number.isInteger(name)) return name;
  const s = String(name ?? 'minecraft:overworld');
  if (s === 'minecraft:overworld' || s === 'minecraft:overworld_caves') return 0;
  if (s === 'minecraft:the_nether') return -1;
  if (s === 'minecraft:the_end') return 1;
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619) | 0;
  const n = ((h % 10000) + 10000) % 10000 + 2;
  return n;
}

export function resolveBlockEntityType1201(typeNum: number): string | null {
  return Number.isInteger(typeNum) && typeNum >= 0 && typeNum < BLOCK_ENTITY_TYPES_1201.length
    ? BLOCK_ENTITY_TYPES_1201[typeNum]!
    : null;
}

export function decodeMultiBlockChange1201(p: {
  chunkCoordinates?: { x?: number; y?: number; z?: number };
  records?: number[];
}): [number, number, number, number][] {
  const cc = p.chunkCoordinates;
  if (!cc || typeof cc.x !== 'number' || typeof cc.y !== 'number' || typeof cc.z !== 'number') return [];
  const cx = cc.x * 16, cy = cc.y * 16, cz = cc.z * 16;
  const out: [number, number, number, number][] = [];
  for (const r of Array.isArray(p.records) ? p.records : []) {
    if (typeof r !== 'number' || !Number.isFinite(r) || r < 0) continue;
    const stateId = Math.floor(r / 4096);
    const lx = Math.floor(r / 256) & 15;
    const lz = Math.floor(r / 16) & 15;
    const ly = r & 15;
    out.push([cx + lx, cy + ly, cz + lz, stateId]);
  }
  return out;
}

function safeJsonParse(raw: unknown, fallbackText: string): unknown {
  if (typeof raw !== 'string') return { text: fallbackText };
  try { return JSON.parse(raw); } catch { return { text: raw || fallbackText }; }
}

export function modernOutbound(
  name: string,
  data: Record<string, unknown>,
  ctx: { state: Proto1201State; sneaking: boolean; hasSequence?: boolean },
): { name: string; data: Record<string, unknown> } | null {
  const useSeq = ctx.hasSequence !== false;
  let outName = name;
  let outData = data;
  switch (name) {
    case 'transaction':
      return null;
    case 'settings':
      outData = { ...data, enableTextFiltering: false, enableServerListing: true };
      break;
    case 'custom_payload':
      if (data.channel === 'MC|Brand') outData = { ...data, channel: 'minecraft:brand' };
      break;
    case 'chat': {
      const text = String(data.message ?? '');
      const timestamp = BigInt(Date.now());
      if (text.startsWith('/')) {
        outName = 'chat_command';
        outData = { command: text.slice(1), timestamp, salt: 0n, argumentSignatures: [], messageCount: 0, acknowledged: Buffer.alloc(3) };
      } else {
        outName = 'chat_message';
        outData = { message: text, timestamp, salt: 0n, signature: undefined, offset: 0, acknowledged: Buffer.alloc(3) };
      }
      break;
    }
    case 'block_place':
      outData = { ...data, insideBlock: false, ...(useSeq ? { sequence: ++ctx.state.sequence } : {}) };
      break;
    case 'block_dig':
      outData = { ...data, ...(useSeq ? { sequence: ++ctx.state.sequence } : {}) };
      break;
    case 'use_item':
      outData = { hand: data.hand ?? 0, ...(useSeq ? { sequence: ++ctx.state.sequence } : {}) };
      break;
    case 'use_entity':
      outData = { ...data, sneaking: ctx.sneaking };
      break;
    case 'tab_complete':
      outData = { transactionId: ++ctx.state.tabTxId, text: String(data.text ?? '') };
      break;
    case 'client_command': {
      const mapped = ({ 0: 'perform_respawn', 1: 'request_stats' } as Record<number, string>)[Number(data.actionId)];
      outData = { actionId: mapped ?? (typeof data.actionId === 'string' ? data.actionId : 'perform_respawn') };
      break;
    }
    case 'abilities':
      outData = { flags: Number(data.flags ?? 0) & 2 };
      break;
  }
  if (!TO_SERVER_1201.has(outName)) {
    throw new Error(`1.20.1 没有 ${outName} 数据包，未发送`);
  }
  return { name: outName, data: outData };
}

export function modernInbound(name: string, p: any): { name: string; data: any } {
  switch (name) {
    case 'system_chat':
      return { name: 'chat', data: { message: p.content, position: p.isActionBar ? 2 : 1 } };
    case 'player_chat': {
      const msg = p.unsignedChatContent
        ? p.unsignedChatContent
        : JSON.stringify({
            translate: 'chat.type.text',
            with: [safeJsonParse(p.networkName, 'Player'), { text: String(p.plainMessage ?? '') }],
          });
      return { name: 'chat', data: { message: msg, position: 0 } };
    }
    case 'profileless_chat':
      return { name: 'chat', data: { message: p.message, position: 1 } };
    case 'action_bar':
      return { name: 'chat', data: { message: p.text, position: 2 } };
    case 'open_window': {
      const resolved = MENU_TYPES_1201[Number(p.inventoryType)];
      return {
        name: 'open_window',
        data: {
          ...p,
          inventoryType: resolved?.type ?? `unknown:menu_${p.inventoryType}`,
          slotCount: resolved?.slotCount ?? 0,
        },
      };
    }
    case 'tab_complete':
      return {
        name: 'tab_complete',
        data: {
          ...p,
          matches: Array.isArray(p.matches)
            ? p.matches.map((m: any) => (typeof m === 'string' ? m : String(m?.match ?? '')))
            : [],
        },
      };
    case 'entity_update_attributes':
      return {
        name,
        data: {
          ...p,
          properties: Array.isArray(p.properties)
            ? p.properties.map((prop: any) => ({ ...prop, key: prop?.key ?? prop?.name }))
            : [],
        },
      };
    case 'spawn_entity': {
      const ent = entityName1201(Number(p.type), '1.20.1');
      if (ent?.name === 'item') return { name: 'spawn_entity_item_1201', data: p };
      if (ent && ['mob', 'animal', 'hostile', 'passive', 'water_creature', 'ambient', 'living'].includes(ent.type)) {
        return { name: 'spawn_entity_living', data: { ...p, headPitch: p.headPitch ?? p.yaw } };
      }
      return { name: 'spawn_entity', data: p };
    }
    default:
      return { name, data: p };
  }
}

export function decodeBrandPayload(data: Buffer): string {
  if (!Buffer.isBuffer(data) || !data.length) return '';
  let len = 0, shift = 0, pos = 0;
  while (pos < Math.min(data.length, 5)) {
    const b = data[pos++]!;
    len |= (b & 0x7f) << shift;
    if (!(b & 0x80)) return data.subarray(pos, pos + len).toString('utf8').slice(0, 60);
    shift += 7;
  }
  return data.toString('utf8').slice(0, 60);
}
