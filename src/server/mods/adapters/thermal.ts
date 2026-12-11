// Thermal Expansion 5 & Thermal Dynamics adapter (MC 1.12.2 ordinals verified from JAR bytecode).
import { BufReader, gunzipBuffer, pipeSubBoxes } from '../codec.js';
import { facingNameOf } from '../registry.js';
import type { ModAdapter, ModBlockState, ModMetaNameEntry, ModTankView } from '../types.js';
import { nbtAsPlainObject } from './generic.js';

const MACHINE_TYPES = [
  'furnace', 'pulverizer', 'sawmill', 'smelter',
  'insolator', 'compactor', 'crucible', 'refinery',
  'transposer', 'charger', 'centrifuge', 'crafter',
  'brewer', 'enchanter', 'precipitator', 'extruder',
] as const;

const MACHINE_CN: Record<string, string> = {
  furnace: 'Redstone Furnace', pulverizer: 'Pulverizer', sawmill: 'Sawmill', smelter: 'Induction Smelter',
  insolator: 'Phytogenic Insolator', compactor: 'Compactor', crucible: 'Magma Crucible', refinery: 'Fractionating Still',
  transposer: 'Fluid Transposer', charger: 'Energetic Infuser', centrifuge: 'Centrifugal Separator', crafter: 'Sequential Fabricator',
  brewer: 'Alchemical Imbuer', enchanter: 'Arcane Ensorcellator', precipitator: 'Glacial Precipitator', extruder: 'Igneous Extruder',
};

const DYNAMO_TYPES = ['steam', 'magmatic', 'compression', 'reactant', 'enervation', 'numismatic'] as const;
const DYNAMO_CN: Record<string, string> = {
  steam: 'Steam Dynamo', magmatic: 'Magmatic Dynamo', compression: 'Compression Dynamo',
  reactant: 'Reactant Dynamo', enervation: 'Enervation Dynamo', numismatic: 'Numismatic Dynamo',
};

const DEVICE_TYPES = [
  'water_gen', 'nullifier', 'heat_sink', 'tapper',
  'fisher', 'item_buffer', 'fluid_buffer', 'lexicon',
  'xp_collector', 'diffuser', 'factorizer', 'mob_catcher',
  'item_collector', 'chunk_loader',
] as const;

const DEVICE_CN: Record<string, string> = {
  water_gen: 'Aqueous Accumulator', nullifier: 'Nullifier', heat_sink: 'Thermal Mediator', tapper: 'Arboreal Extractor',
  fisher: 'Aquatic Entangler', item_buffer: 'Item Allocator', fluid_buffer: 'Fluid Allocator', lexicon: 'Forge Lexicon',
  xp_collector: 'Insightful Condenser', diffuser: 'Decoctive Diffuser', factorizer: 'Factorizer', mob_catcher: 'Morbs Catcher',
  item_collector: 'Vacuumulator', chunk_loader: 'Chunk Loader',
};

const STORAGE_LANG_KEYS: Record<string, { langKey: string; fallback: string }> = {
  'thermalexpansion:cell': { langKey: 'tile.thermalexpansion.storage.cell.name', fallback: 'Energy Cell' },
  'thermalexpansion:tank': { langKey: 'tile.thermalexpansion.storage.tank.name', fallback: 'Portable Tank' },
  'thermalexpansion:cache': { langKey: 'tile.thermalexpansion.storage.cache.name', fallback: 'Cache' },
  'thermalexpansion:strongbox': { langKey: 'tile.thermalexpansion.storage.strongbox.name', fallback: 'Strongbox' },
};

const TEER_LABELS: Record<number, string> = {
  0: 'Basic', 1: 'Hardened', 2: 'Reinforced', 3: 'Signalum', 4: 'Resonant',
};

function buildMetaTable(
  prefix: string,
  names: readonly string[],
  fallbacks: Record<string, string>,
): Record<number, ModMetaNameEntry> {
  const out: Record<number, ModMetaNameEntry> = {};
  names.forEach((n, idx) => {
    out[idx] = { langKey: `${prefix}.${n}.name`, fallbackName: fallbacks[n] ?? n };
  });
  return out;
}

const TE_META_NAMES: Record<string, Record<number, ModMetaNameEntry>> = {
  'thermalexpansion:machine': buildMetaTable('tile.thermalexpansion.machine', MACHINE_TYPES, MACHINE_CN),
  'thermalexpansion:dynamo': buildMetaTable('tile.thermalexpansion.dynamo', DYNAMO_TYPES, DYNAMO_CN),
  'thermalexpansion:device': buildMetaTable('tile.thermalexpansion.device', DEVICE_TYPES, DEVICE_CN),
  'thermalexpansion:cell': { 0: { langKey: STORAGE_LANG_KEYS['thermalexpansion:cell']!.langKey, fallbackName: STORAGE_LANG_KEYS['thermalexpansion:cell']!.fallback } },
  'thermalexpansion:tank': { 0: { langKey: STORAGE_LANG_KEYS['thermalexpansion:tank']!.langKey, fallbackName: STORAGE_LANG_KEYS['thermalexpansion:tank']!.fallback } },
  'thermalexpansion:cache': { 0: { langKey: STORAGE_LANG_KEYS['thermalexpansion:cache']!.langKey, fallbackName: STORAGE_LANG_KEYS['thermalexpansion:cache']!.fallback } },
  'thermalexpansion:strongbox': { 0: { langKey: STORAGE_LANG_KEYS['thermalexpansion:strongbox']!.langKey, fallbackName: STORAGE_LANG_KEYS['thermalexpansion:strongbox']!.fallback } },
};

function extractTank(obj: unknown): ModTankView | undefined {
  if (!obj || typeof obj !== 'object') return undefined;
  const t = obj as Record<string, unknown>;
  if (typeof t.FluidName === 'string' && typeof t.Amount === 'number') {
    return { name: t.FluidName, amount: t.Amount };
  }
  return undefined;
}

function maybeUnzipCofh(rawBuf: Buffer): Buffer {
  return rawBuf.length >= 2 && rawBuf[0] === 0x1f && rawBuf[1] === 0x8b ? gunzipBuffer(rawBuf) : rawBuf;
}

/** Decode CoFH PacketTile byte payload (used in NBT `CoFH:data` and `CoFH` plugin channel). */
function decodeCofhPacket(
  rawBuf: Buffer,
  dim: number,
  fallbackPos: { x: number; y: number; z: number },
  reg: string,
  validateStructure = false,
): ModBlockState | null {
  try {
    const buf = maybeUnzipCofh(rawBuf);
    if (buf.length < 15) return null;
    if (validateStructure) {
      if (buf.length < 44) return null;
      if ((reg === 'thermalexpansion:machine' || reg === 'thermalexpansion:cell' || reg === 'thermalexpansion:device') && buf.length < 51) return null;
      if (reg === 'thermalexpansion:dynamo' && buf.length < 45) return null;
    }
    const r = new BufReader(buf);
    const readBool = () => {
      const b = r.u8();
      if (validateStructure && b > 1) throw new RangeError('bad bool');
      return b !== 0;
    };
    const disc = r.u8();
    const x = r.i32(), y = r.i32(), z = r.i32();
    const pos = { x, y, z };
    const nameLen = r.u16();
    if (validateStructure && nameLen > 128) return null;
    const customName = r.bytes(nameLen).toString('utf8');
    const isPowered = readBool();
    const rsMode = r.u8();
    const isActive = readBool();
    const accessMode = r.u8();
    if (validateStructure && (rsMode > 2 || accessMode > 3)) return null;
    r.uuid(); // owner UUID
    const ownerLen = r.u16();
    if (validateStructure && ownerLen > 64) return null;
    const ownerName = r.bytes(ownerLen).toString('utf8');
    const level = r.u8();
    if (validateStructure && level > 4) return null;
    const isCreative = readBool();
    const hasAutoInput = readBool();
    const hasAutoOutput = readBool();
    const hasRsControl = readBool();
    const enableAutoInput = readBool();
    const enableAutoOutput = readBool();

    let sideCache: number[] | undefined;
    let facingId: number | undefined;
    let energy: number | undefined;
    let extraTail: Record<string, unknown> = {};

    if (reg === 'thermalexpansion:machine') {
      sideCache = [...r.bytes(6)];
      facingId = r.u8();
      const eVal = r.remaining >= 4 ? r.i32() : undefined;
      if (eVal !== undefined && eVal >= 0) energy = eVal;
    } else if (reg === 'thermalexpansion:cell') {
      sideCache = [...r.bytes(6)];
      facingId = r.u8();
      const eVal = r.remaining >= 4 ? r.i32() : undefined;
      if (eVal !== undefined && eVal >= 0) energy = eVal;
      if (r.remaining >= 10) {
        extraTail = { enchantHolding: r.i16(), amountRecv: r.i32(), amountSend: r.i32() };
      }
    } else if (reg === 'thermalexpansion:device') {
      sideCache = [...r.bytes(6)];
      facingId = r.u8();
    } else if (reg === 'thermalexpansion:dynamo') {
      facingId = r.u8();
      const dynamoRsControl = r.remaining >= 1 ? readBool() : undefined;
      const augmentBoiler = r.remaining >= 1 ? readBool() : undefined;
      extraTail = {
        ...(dynamoRsControl !== undefined ? { dynamoRsControl } : {}),
        ...(augmentBoiler !== undefined ? { augmentBoiler } : {}),
      };
    } else if (reg === 'thermalexpansion:tank') {
      const enchantHolding = r.remaining >= 2 ? r.i16() : undefined;
      const lock = r.remaining >= 1 ? readBool() : undefined;
      extraTail = {
        ...(enchantHolding !== undefined ? { enchantHolding } : {}),
        ...(lock !== undefined ? { lock } : {}),
      };
    } else if (reg === 'thermalexpansion:cache') {
      const enchantHolding = r.remaining >= 2 ? r.i16() : undefined;
      facingId = r.remaining >= 1 ? r.u8() : undefined;
      const lock = r.remaining >= 1 ? readBool() : undefined;
      extraTail = {
        ...(enchantHolding !== undefined ? { enchantHolding } : {}),
        ...(lock !== undefined ? { lock } : {}),
      };
    } else if (reg === 'thermalexpansion:strongbox') {
      facingId = r.remaining >= 1 ? r.u8() : undefined;
      const enchantHolding = r.remaining >= 1 ? r.i8() : undefined;
      extraTail = { ...(enchantHolding !== undefined ? { enchantHolding } : {}) };
    } else if (r.remaining >= 7) {
      sideCache = [...r.bytes(6)];
      facingId = r.u8();
    }
    if (validateStructure && facingId !== undefined && facingId > 5) return null;

    const facing = facingId !== undefined ? facingNameOf(facingId) : undefined;
    const tier = isCreative ? 'Creative' : (TEER_LABELS[level] ?? level);

    return {
      adapterId: 'thermal',
      updatedAt: Date.now(),
      dim,
      pos: Number.isFinite(pos.x) ? pos : fallbackPos,
      kind: reg,
      ...(facing ? { facing, facingId } : {}),
      active: isActive,
      tier,
      ...(energy !== undefined ? { energy } : {}),
      extra: {
        disc,
        ...(customName ? { customName } : {}),
        isPowered,
        rsMode,
        accessMode,
        ...(ownerName ? { owner: ownerName } : {}),
        hasAutoInput,
        hasAutoOutput,
        hasRsControl,
        enableAutoInput,
        enableAutoOutput,
        ...(sideCache ? { sideCache } : {}),
        ...extraTail,
      },
    };
  } catch {
    return null;
  }
}

export const thermalAdapter: ModAdapter = {
  id: 'thermal',
  name: 'Thermal Expansion & Dynamics',
  modIds: ['thermalexpansion', 'thermaldynamics', 'thermalfoundation'],
  channels: ['CoFH'],
  priority: 10,
  metaNames: TE_META_NAMES,

  resolveBlockName(ctx) {
    const storage = STORAGE_LANG_KEYS[ctx.reg];
    if (!storage) return null;
    const base = ctx.lang.get(storage.langKey) ?? storage.fallback;
    const o = ctx.tileEntity ? nbtAsPlainObject(ctx.tileEntity.nbt) : {};
    const lvl = typeof o.Level === 'number' ? o.Level : ctx.meta;
    const isCreative = o.Creative === 1 || o.Creative === true || lvl >= 32000;
    const tierLabel = isCreative ? 'Creative' : (TEER_LABELS[lvl] ?? `Tier ${lvl}`);
    return `${base} (${tierLabel})`;
  },

  subBoxes(reg) {
    if (reg.startsWith('thermaldynamics:duct_')) {
      return pipeSubBoxes(0.24, 0.24);
    }
    return null;
  },

  extractPacketPos(channel, data) {
    if (channel !== 'CoFH') return null;
    try {
      const buf = maybeUnzipCofh(data);
      if (buf.length < 13) return null;
      return { pos: { x: buf.readInt32BE(1), y: buf.readInt32BE(5), z: buf.readInt32BE(9) } };
    } catch {
      return null;
    }
  },

  decodeChannel(ctx, channel, data) {
    if (channel !== 'CoFH') return null;
    try {
      const buf = maybeUnzipCofh(data);
      if (buf.length < 15) return null;
      const pos = { x: buf.readInt32BE(1), y: buf.readInt32BE(5), z: buf.readInt32BE(9) };
      const info = ctx.world.getBlockInfo(pos);
      if (!info) return null;
      const reg = info.name.includes(':') ? info.name : `minecraft:${info.name}`;
      if (reg.startsWith('thermaldynamics:duct_') || (!reg.startsWith('thermalexpansion:') && !reg.startsWith('thermaldynamics:') && !reg.startsWith('cofh:'))) return null;
      return decodeCofhPacket(buf, ctx.dim, pos, reg, true);
    } catch {
      return null;
    }
  },

  windowHints(ctx) {
    if (ctx.reg !== 'thermalexpansion:machine') return null;
    return ['查看 containerSlots / playerSlotRange 确认输入与副产物实际窗口槽位号'];
  },

  decodeTileEntity(ctx, te) {
    if (!ctx.reg.startsWith('thermalexpansion:') && !ctx.reg.startsWith('thermaldynamics:') && !ctx.reg.startsWith('cofh:')) return null;
    const o = nbtAsPlainObject(te.nbt);

    const cofhRaw = Array.isArray(o['CoFH:data'])
      ? Buffer.from((o['CoFH:data'] as number[]).map((b) => b & 0xff))
      : Buffer.isBuffer(o['CoFH:data'])
        ? o['CoFH:data']
        : null;
    const decodedPkt = cofhRaw ? decodeCofhPacket(cofhRaw, ctx.dim, ctx.pos, ctx.reg) : null;

    const energy = typeof o.Energy === 'number' ? o.Energy : decodedPkt?.energy;
    const maxEnergy = typeof o.MaxEnergy === 'number' ? o.MaxEnergy : typeof o.EnergyMax === 'number' ? o.EnergyMax : undefined;
    const facingId = typeof o.Facing === 'number' ? o.Facing : decodedPkt?.facingId;
    const facing = facingId !== undefined ? facingNameOf(facingId) : decodedPkt?.facing;
    const active = typeof o.Active === 'number' ? o.Active !== 0 : typeof o.Active === 'boolean' ? o.Active : decodedPkt?.active;
    const level = typeof o.Level === 'number' ? o.Level : undefined;
    const isCreative = o.Creative === 1 || o.Creative === true || (level !== undefined && level >= 32000);
    const tier = isCreative ? 'Creative' : level !== undefined ? (TEER_LABELS[level] ?? level) : decodedPkt?.tier;

    const tanks: Record<string, ModTankView> = {};
    const mainTank = extractTank(o) ?? extractTank(o.Tank);
    if (mainTank) tanks.main = mainTank;
    const tankA = extractTank(o.TankA);
    if (tankA) tanks.tankA = tankA;
    const tankB = extractTank(o.TankB);
    if (tankB) tanks.tankB = tankB;

    const extra: Record<string, unknown> = { ...(decodedPkt?.extra ?? {}) };
    if (Array.isArray(o.SideCache)) extra.sideCache = o.SideCache;
    if (typeof o.RSMode === 'number') extra.rsMode = o.RSMode;
    if (typeof o.ProcRem === 'number') extra.procRemaining = o.ProcRem;
    if (Array.isArray(o.Augments)) extra.augments = o.Augments.length;

    return {
      adapterId: 'thermal',
      updatedAt: Date.now(),
      dim: ctx.dim,
      pos: ctx.pos,
      kind: ctx.reg,
      ...(facing ? { facing, facingId } : {}),
      ...(active !== undefined ? { active } : {}),
      ...(tier !== undefined ? { tier } : {}),
      ...(energy !== undefined ? { energy } : {}),
      ...(maxEnergy !== undefined ? { maxEnergy } : {}),
      ...(Object.keys(tanks).length ? { tanks } : {}),
      ...(Object.keys(extra).length ? { extra } : {}),
    };
  },
};
