// Generic fallback adapter (priority -100): extracts common Forge TileEntity NBT fields and standard conduit hitboxes
// for any mod that does not yet have a dedicated adapter.
import { pipeSubBoxes } from '../codec.js';
import { facingNameOf } from '../registry.js';
import type { ModAdapter, ModTankView } from '../types.js';

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function unwrapVal(node: unknown): unknown {
  if (!node || typeof node !== 'object') return node;
  if (Buffer.isBuffer(node)) return node;
  if (Array.isArray(node)) return node.map((x) => unwrapVal(x));
  if ('type' in node && 'value' in node) {
    const { type, value } = node as { type: string; value: unknown };
    if (type === 'compound' && value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = unwrapVal(v);
      return out;
    }
    if (type === 'list') {
      const arr = value && typeof value === 'object' && 'value' in (value as object)
        ? (value as { value: unknown[] }).value
        : Array.isArray(value)
          ? value
          : [];
      return arr.map((x) => unwrapVal(x));
    }
    if (type === 'long' && Array.isArray(value) && value.length === 2) {
      const big = (BigInt(value[0]! | 0) << 32n) | BigInt(value[1]! >>> 0);
      return big >= BigInt(Number.MIN_SAFE_INTEGER) && big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : Number.MAX_SAFE_INTEGER;
    }
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) out[k] = unwrapVal(v);
  return out;
}

export function nbtAsPlainObject(raw: unknown): Record<string, unknown> {
  const unwrapped = unwrapVal(raw);
  return unwrapped && typeof unwrapped === 'object' && !Array.isArray(unwrapped)
    ? (unwrapped as Record<string, unknown>)
    : {};
}

const CONDUIT_RE = /(cable|pipe|duct|conduit|transmitter|cable_bus|wire|tube)$/i;

export const genericModAdapter: ModAdapter = {
  id: 'generic',
  name: 'Generic Forge NBT & Conduit Fallback',
  modIds: ['*'],
  channels: [],
  priority: -100,

  subBoxes(reg) {
    if (reg.startsWith('minecraft:')) return null;
    if (CONDUIT_RE.test(reg)) return pipeSubBoxes(0.22, 0.22);
    return null;
  },

  decodeTileEntity(ctx, te) {
    if (ctx.reg.startsWith('minecraft:')) return null;
    const o = nbtAsPlainObject(te.nbt);
    const keys = Object.keys(o).filter((k) => k !== 'x' && k !== 'y' && k !== 'z' && k !== 'id');
    if (!keys.length) return null;

    const energy = num(o.Energy) ?? num(o.ForgeEnergy) ?? num(o.energy) ?? num(o.energyStored) ?? num(o.EnergyStored);
    const maxEnergy = num(o.MaxEnergy) ?? num(o.maxEnergyStored) ?? num(o.MaxReceive);
    const rawFacing = num(o.Facing) ?? num(o.facing) ?? num(o.orientation);
    const facing = rawFacing !== undefined ? facingNameOf(rawFacing) : undefined;
    const temperature = num(o.Temperature) ?? num(o.temperature) ?? num(o.Heat) ?? num(o.heat);
    const active = typeof o.Active === 'boolean' ? o.Active
      : typeof o.isActive === 'boolean' ? o.isActive
      : typeof o.Active === 'number' ? o.Active !== 0
      : undefined;

    const tanks: Record<string, ModTankView> = {};
    if (typeof o.FluidName === 'string' && typeof o.Amount === 'number') {
      tanks.main = { name: o.FluidName, amount: o.Amount };
    }
    const tankNode = o.Tank && typeof o.Tank === 'object' ? (o.Tank as Record<string, unknown>) : null;
    if (tankNode && typeof tankNode.FluidName === 'string' && typeof tankNode.Amount === 'number') {
      tanks.tank = { name: tankNode.FluidName, amount: tankNode.Amount };
    }

    const extra: Record<string, unknown> = {};
    const burnTime = num(o.BurnTime) ?? num(o.CookTime) ?? num(o.Progress);
    if (burnTime !== undefined) extra.progress = burnTime;
    if (extra.progress === undefined && energy === undefined && facing === undefined && temperature === undefined && active === undefined && !Object.keys(tanks).length) {
      return null;
    }

    return {
      adapterId: 'generic',
      updatedAt: Date.now(),
      dim: ctx.dim,
      pos: ctx.pos,
      ...(facing ? { facing, facingId: rawFacing } : {}),
      ...(active !== undefined ? { active } : {}),
      ...(energy !== undefined ? { energy } : {}),
      ...(maxEnergy !== undefined ? { maxEnergy } : {}),
      ...(temperature !== undefined ? { temperature } : {}),
      ...(Object.keys(tanks).length ? { tanks } : {}),
      ...(Object.keys(extra).length ? { extra } : {}),
    };
  },
};
