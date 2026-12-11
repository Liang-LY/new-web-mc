// Applied Energistics 2 (1.12.2 / AE2 UEL v0.56.7) adapter:
// cable_bus sub-hitboxes, PartType/MaterialType metaNames (verified via javap),
// AE2 plugin channel ME Storage Grid decoder (PacketMEInventoryUpdate / UPDATE_HAND) & PacketInventoryAction encoder.
import { BufReader, BufWriter, gunzipBuffer, pipeSubBoxes } from '../codec.js';
import { FACING_NAMES } from '../registry.js';
import type { ModAdapter, ModMetaNameEntry } from '../types.js';
import { nbtAsPlainObject } from './generic.js';

export type Ae2MeAction = 'pickup' | 'split' | 'shift' | 'single';

export interface Ae2WireItem {
  reg: string;
  damage: number;
  count: number;
  countRequestable: number;
  craftable: boolean;
  tag: Record<string, unknown> | null;
  rawNbtBytes?: Buffer | null;
  rawBytes: Buffer;
}

export type Ae2DecodedPacket =
  | { kind: 'me_inventory_update'; ref: number; items: Ae2WireItem[] }
  | { kind: 'update_hand'; item: Ae2WireItem | null };

const AE2_PKT_INVENTORY_ACTION = 2;
const AE2_PKT_ME_INVENTORY_UPDATE = 3;
const AE2_PKT_TARGET_ITEM = 17;

const AE2_ACTION_ORDINALS: Record<Ae2MeAction, number> = {
  pickup: 0, // PICKUP_OR_SET_DOWN
  split: 1, // SPLIT_OR_PLACE_SINGLE
  shift: 3, // SHIFT_CLICK
  single: 10, // PICKUP_SINGLE
};
const AE2_ACTION_UPDATE_HAND = 11;

function readAePacketValue(type: number, r: BufReader): number {
  if (type === 0) return r.i8() + 128;
  if (type === 1) return r.i16() + 32768;
  if (type === 2) return r.i32() + 2147483648;
  const big = r.i64();
  return big >= BigInt(Number.MIN_SAFE_INTEGER) && big <= BigInt(Number.MAX_SAFE_INTEGER)
    ? Number(big)
    : Number.MAX_SAFE_INTEGER;
}

function readAeItemStack(r: BufReader, buf: Buffer): Ae2WireItem | null {
  const start = r.offset;
  const flags = r.u8();
  const stackType = (flags & 12) >> 2;
  const reqType = (flags & 48) >> 4;
  const craftable = (flags & 64) > 0;
  const nbtStart = r.offset;
  const nbt = r.readNbtTag(24);
  const nbtEnd = r.offset;
  const count = readAePacketValue(stackType, r);
  const countRequestable = readAePacketValue(reqType, r);
  const end = r.offset;
  if (!nbt || typeof nbt.id !== 'string' || !nbt.id) return null;
  const damage = typeof nbt.Damage === 'number' ? nbt.Damage : 0;
  const tag = nbt.tag && typeof nbt.tag === 'object' ? (nbt.tag as Record<string, unknown>) : null;
  return {
    reg: nbt.id.includes(':') ? nbt.id : `minecraft:${nbt.id}`,
    damage,
    count,
    countRequestable,
    craftable,
    tag,
    rawNbtBytes: tag ? Buffer.from(buf.subarray(nbtStart, nbtEnd)) : null,
    rawBytes: Buffer.from(buf.subarray(start, end)),
  };
}

/** Decode AE2 1.12.2 plugin channel packets relevant to live ME Terminals (`PacketMEInventoryUpdate`, `UPDATE_HAND`). */
export function decodeAe2Packet(data: Buffer): Ae2DecodedPacket | null {
  if (data.length < 5) return null;
  try {
    const r = new BufReader(data);
    const packetId = r.i32();
    if (packetId === AE2_PKT_ME_INVENTORY_UPDATE) {
      const ref = r.i8();
      const gz = data.subarray(r.offset);
      if (gz.length < 2) return { kind: 'me_inventory_update', ref, items: [] };
      const raw = gunzipBuffer(gz);
      const ir = new BufReader(raw);
      const items: Ae2WireItem[] = [];
      let guard = 0;
      while (ir.remaining > 0 && ++guard <= 8192) {
        const it = readAeItemStack(ir, raw);
        if (it) items.push(it);
      }
      return { kind: 'me_inventory_update', ref, items };
    }
    if (packetId === AE2_PKT_INVENTORY_ACTION) {
      const actionOrd = r.i32();
      if (actionOrd !== AE2_ACTION_UPDATE_HAND) return null;
      r.i32(); // slot
      r.i64(); // id
      const hasItem = r.bool();
      const item = hasItem && r.remaining > 0 ? readAeItemStack(r, data) : null;
      return { kind: 'update_hand', item };
    }
    return null;
  } catch {
    return null;
  }
}

/** Encode AE2 `PacketTargetItemStack` (id=17) using exact lossless `AEItemStack` wire bytes (or empty for null target). */
export function encodeAe2TargetItem(rawBytes: Buffer | null): Buffer {
  const w = new BufWriter().i32(AE2_PKT_TARGET_ITEM);
  if (rawBytes && rawBytes.length > 0) w.bytes(rawBytes);
  return w.build();
}

/** Encode AE2 `PacketInventoryAction` (id=2) targeting the virtual ME storage grid (`slot = -1`). */
export function encodeAe2InventoryAction(action: Ae2MeAction, slot = -1): Buffer {
  return new BufWriter()
    .i32(AE2_PKT_INVENTORY_ACTION)
    .i32(AE2_ACTION_ORDINALS[action])
    .i32(slot)
    .i64(0n)
    .bool(false)
    .build();
}

const pm = (langKey: string, fallbackName: string): ModMetaNameEntry => ({ langKey, fallbackName });

/** Verified against AE2 UEL v0.56.7 `PartType` & `MaterialType` bytecode. */
const AE2_META_NAMES: Record<string, Record<number, ModMetaNameEntry>> = {
  'appliedenergistics2:part': {
    16: pm('item.appliedenergistics2.multi_part.cable_glass.name', 'ME Glass Cable - Fluix'),
    36: pm('item.appliedenergistics2.multi_part.cable_covered.name', 'ME Covered Cable - Fluix'),
    56: pm('item.appliedenergistics2.multi_part.cable_smart.name', 'ME Smart Cable - Fluix'),
    76: pm('item.appliedenergistics2.multi_part.cable_dense_smart.name', 'ME Dense Smart Cable - Fluix'),
    80: pm('item.appliedenergistics2.multi_part.toggle_bus.name', 'ME Toggle Bus'),
    100: pm('item.appliedenergistics2.multi_part.inverted_toggle_bus.name', 'ME Inverted Toggle Bus'),
    120: pm('item.appliedenergistics2.multi_part.cable_anchor.name', 'Cable Anchor'),
    140: pm('item.appliedenergistics2.multi_part.quartz_fiber.name', 'Quartz Fiber'),
    160: pm('item.appliedenergistics2.multi_part.monitor.name', 'Illuminated Panel'),
    180: pm('item.appliedenergistics2.multi_part.semi_dark_monitor.name', 'Semi-Dark Illuminated Panel'),
    200: pm('item.appliedenergistics2.multi_part.dark_monitor.name', 'Dark Illuminated Panel'),
    220: pm('item.appliedenergistics2.multi_part.storage_bus.name', 'ME Storage Bus'),
    221: pm('item.appliedenergistics2.multi_part.fluid_storage_bus.name', 'ME Fluid Storage Bus'),
    240: pm('item.appliedenergistics2.multi_part.import_bus.name', 'ME Import Bus'),
    241: pm('item.appliedenergistics2.multi_part.fluid_import_bus.name', 'ME Fluid Import Bus'),
    260: pm('item.appliedenergistics2.multi_part.export_bus.name', 'ME Export Bus'),
    261: pm('item.appliedenergistics2.multi_part.fluid_export_bus.name', 'ME Fluid Export Bus'),
    280: pm('item.appliedenergistics2.multi_part.level_emitter.name', 'ME Level Emitter'),
    300: pm('item.appliedenergistics2.multi_part.annihilation_plane.name', 'ME Annihilation Plane'),
    320: pm('item.appliedenergistics2.multi_part.formation_plane.name', 'ME Formation Plane'),
    340: pm('item.appliedenergistics2.multi_part.pattern_terminal.name', 'ME Pattern Terminal'),
    360: pm('item.appliedenergistics2.multi_part.crafting_terminal.name', 'ME Crafting Terminal'),
    380: pm('item.appliedenergistics2.multi_part.terminal.name', 'ME Terminal'),
    400: pm('item.appliedenergistics2.multi_part.storage_monitor.name', 'ME Storage Monitor'),
    420: pm('item.appliedenergistics2.multi_part.conversion_monitor.name', 'ME Conversion Monitor'),
    440: pm('item.appliedenergistics2.multi_part.interface.name', 'ME Interface (Part)'),
    441: pm('item.appliedenergistics2.multi_part.fluid_interface.name', 'ME Fluid Interface (Part)'),
    460: pm('item.appliedenergistics2.multi_part.p2p_tunnel_me.name', 'ME P2P Tunnel'),
    461: pm('item.appliedenergistics2.multi_part.p2p_tunnel_redstone.name', 'Redstone P2P Tunnel'),
    462: pm('item.appliedenergistics2.multi_part.p2p_tunnel_items.name', 'Item P2P Tunnel'),
    463: pm('item.appliedenergistics2.multi_part.p2p_tunnel_fluids.name', 'Fluid P2P Tunnel'),
    469: pm('item.appliedenergistics2.multi_part.p2p_tunnel_fe.name', 'FE P2P Tunnel'),
    480: pm('item.appliedenergistics2.multi_part.interface_terminal.name', 'ME Interface Terminal'),
    516: pm('item.appliedenergistics2.multi_part.cable_dense_covered.name', 'ME Dense Covered Cable - Fluix'),
    520: pm('item.appliedenergistics2.multi_part.fluid_terminal.name', 'ME Fluid Terminal'),
  },
  'appliedenergistics2:material': {
    0: pm('item.appliedenergistics2.material.certus_quartz_crystal.name', 'Certus Quartz Crystal'),
    1: pm('item.appliedenergistics2.material.certus_quartz_crystal_charged.name', 'Charged Certus Quartz Crystal'),
    2: pm('item.appliedenergistics2.material.certus_quartz_dust.name', 'Certus Quartz Dust'),
    3: pm('item.appliedenergistics2.material.nether_quartz_dust.name', 'Nether Quartz Dust'),
    5: pm('item.appliedenergistics2.material.silicon.name', 'Silicon'),
    7: pm('item.appliedenergistics2.material.fluix_crystal.name', 'Fluix Crystal'),
    8: pm('item.appliedenergistics2.material.fluix_dust.name', 'Fluix Dust'),
    9: pm('item.appliedenergistics2.material.fluix_pearl.name', 'Fluix Pearl'),
    22: pm('item.appliedenergistics2.material.logic_processor.name', 'Logic Processor'),
    23: pm('item.appliedenergistics2.material.calculation_processor.name', 'Calculation Processor'),
    24: pm('item.appliedenergistics2.material.engineering_processor.name', 'Engineering Processor'),
    25: pm('item.appliedenergistics2.material.basic_card.name', 'Basic Card'),
    26: pm('item.appliedenergistics2.material.card_redstone.name', 'Redstone Card'),
    27: pm('item.appliedenergistics2.material.card_capacity.name', 'Capacity Card'),
    28: pm('item.appliedenergistics2.material.advanced_card.name', 'Advanced Card'),
    29: pm('item.appliedenergistics2.material.card_fuzzy.name', 'Fuzzy Card'),
    30: pm('item.appliedenergistics2.material.card_speed.name', 'Acceleration Card'),
    31: pm('item.appliedenergistics2.material.card_inverter.name', 'Inverter Card'),
    35: pm('item.appliedenergistics2.material.cell1k_part.name', '1k ME Storage Component'),
    36: pm('item.appliedenergistics2.material.cell4k_part.name', '4k ME Storage Component'),
    37: pm('item.appliedenergistics2.material.cell16k_part.name', '16k ME Storage Component'),
    38: pm('item.appliedenergistics2.material.cell64k_part.name', '64k ME Storage Component'),
    39: pm('item.appliedenergistics2.material.empty_storage_cell.name', 'ME Storage Housing'),
    41: pm('item.appliedenergistics2.material.wireless.name', 'Wireless Receiver'),
    42: pm('item.appliedenergistics2.material.wireless_booster.name', 'Wireless Booster'),
    43: pm('item.appliedenergistics2.material.formation_core.name', 'Formation Core'),
    44: pm('item.appliedenergistics2.material.annihilation_core.name', 'Annihilation Core'),
    47: pm('item.appliedenergistics2.material.singularity.name', 'Singularity'),
    48: pm('item.appliedenergistics2.material.quantum_entangled_singularity.name', 'Quantum Entangled Singularity'),
    52: pm('item.appliedenergistics2.material.blank_pattern.name', 'Blank Pattern'),
    53: pm('item.appliedenergistics2.material.card_crafting.name', 'Crafting Card'),
    54: pm('item.appliedenergistics2.material.fluid_cell1k_part.name', '1k ME Fluid Storage Component'),
    55: pm('item.appliedenergistics2.material.fluid_cell4k_part.name', '4k ME Fluid Storage Component'),
    56: pm('item.appliedenergistics2.material.fluid_cell16k_part.name', '16k ME Fluid Storage Component'),
    57: pm('item.appliedenergistics2.material.fluid_cell64k_part.name', '64k ME Fluid Storage Component'),
    58: pm('item.appliedenergistics2.material.card_pattern_expansion.name', 'Pattern Expansion Card'),
    59: pm('item.appliedenergistics2.material.card_quantum_link.name', 'Quantum Link Card'),
    60: pm('item.appliedenergistics2.material.card_magnet.name', 'Magnet Card'),
    61: pm('item.appliedenergistics2.material.card_sticky.name', 'Sticky Card'),
  },
};

export const AE2_GUI_LABELS: Record<number, { name: string; isItemTerminal?: boolean }> = {
  2: { name: 'AE2 量子连接舱' },
  4: { name: 'AE2 ME 箱子', isItemTerminal: true },
  5: { name: 'AE2 无线访问点' },
  6: { name: 'AE2 ME 终端', isItemTerminal: true },
  7: { name: 'AE2 便携元件', isItemTerminal: true },
  8: { name: 'AE2 无线终端', isItemTerminal: true },
  9: { name: 'AE2 无线合成终端', isItemTerminal: true },
  10: { name: 'AE2 无线样板终端', isItemTerminal: true },
  11: { name: 'AE2 无线流体终端' },
  17: { name: 'AE2 ME 驱动器' },
  31: { name: 'AE2 ME 安全终端' },
  32: { name: 'AE2 合成终端', isItemTerminal: true },
  33: { name: 'AE2 样板终端', isItemTerminal: true },
  34: { name: 'AE2 扩展处理样板终端', isItemTerminal: true },
};

export function parseAe2WindowInfo(windowType: string): { guiId: number; ordinal: number; name: string; isItemTerminal: boolean } | null {
  const m = /^fml:appliedenergistics2:(\d+)$/.exec(windowType);
  if (!m) return null;
  const guiId = Number(m[1]);
  const ordinal = guiId >> 4;
  const info = AE2_GUI_LABELS[ordinal];
  return {
    guiId,
    ordinal,
    name: info?.name ?? `AE2 窗口 #${guiId}`,
    isItemTerminal: !!info?.isItemTerminal,
  };
}

export const ae2Adapter: ModAdapter = {
  id: 'ae2',
  name: 'Applied Energistics 2',
  modIds: ['appliedenergistics2'],
  channels: ['AE2'],
  priority: 10,
  metaNames: AE2_META_NAMES,

  subBoxes(reg, _meta, state) {
    if (reg === 'appliedenergistics2:cable_bus') {
      const partSides: Record<string, { connected: boolean; mode?: string }> = {};
      if (state?.parts?.length) {
        for (const p of state.parts) {
          partSides[p.side] = { connected: true, mode: p.item.replace(/^appliedenergistics2:/, '') };
        }
      }
      return pipeSubBoxes(0.22, 0.22, Object.keys(partSides).length ? partSides : undefined);
    }
    return null;
  },

  decodeTileEntity(ctx, te) {
    if (!ctx.reg.startsWith('appliedenergistics2:')) return null;
    const o = nbtAsPlainObject(te.nbt);
    const energy = typeof o.internalCurrentPower === 'number' ? o.internalCurrentPower : typeof o.storedEnergy === 'number' ? o.storedEnergy : undefined;
    const maxEnergy = typeof o.internalMaxPower === 'number' ? o.internalMaxPower : undefined;

    const parts: Array<{ side: string; item: string; meta?: number }> = [];
    for (let i = 0; i < 6; i++) {
      const p = o[`def:${i}`] as Record<string, unknown> | undefined;
      if (p && typeof p.id === 'string') {
        parts.push({ side: FACING_NAMES[i]!, item: p.id, meta: typeof p.Damage === 'number' ? p.Damage : undefined });
      }
    }
    const center = o['def:6'] as Record<string, unknown> | undefined;
    if (center && typeof center.id === 'string') {
      parts.push({ side: 'center', item: center.id, meta: typeof center.Damage === 'number' ? center.Damage : undefined });
    }

    const extra: Record<string, unknown> = {};
    if (typeof o.forward === 'string') extra.forward = o.forward;
    if (typeof o.up === 'string') extra.up = o.up;
    if (typeof o.isPowered === 'boolean' || typeof o.isPowered === 'number') extra.powered = Boolean(o.isPowered);

    return {
      adapterId: 'ae2',
      updatedAt: Date.now(),
      dim: ctx.dim,
      pos: ctx.pos,
      kind: ctx.reg,
      ...(energy !== undefined ? { energy } : {}),
      ...(maxEnergy !== undefined ? { maxEnergy } : {}),
      ...(parts.length ? { parts } : {}),
      ...(Object.keys(extra).length ? { extra } : {}),
    };
  },
};
