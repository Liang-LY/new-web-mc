import crypto from 'node:crypto';
import type { ItemSpec, ItemStack, MinecraftVersion } from '../../shared/types.js';

/** Backend-internal stack: keeps raw NBT (needed to build byte-exact click packets). Never sent to browser. */
export interface InvItem extends ItemStack {
  nbt: unknown | null;
}
export type InvSlot = InvItem | null;

export interface LegacyWireSlot {
  blockId: number;
  itemCount?: number;
  extendedCount?: true;
  itemDamage?: number;
  nbtData?: unknown;
}

export interface FlattenedWireSlot {
  present: boolean;
  itemId?: number;
  itemCount?: number;
  nbtData?: unknown;
}

export type WireSlot = LegacyWireSlot | FlattenedWireSlot;

export class SlotFormatError extends Error {}

/**
 * Both short-based and extended protocols use -1 for empty slots. A legacy short can
 * also carry an unsigned ID below 65535 (e.g. -17918 represents item 47618).
 */
export function toInternalId(raw: number): number | null {
  if (!Number.isInteger(raw)) return null;
  if (raw === -1) return null; // 空槽由调用方处理
  if (raw >= 0 && raw <= 0x7fffffff) return raw;
  if (raw >= -32768 && raw < -1) return raw + 65536;
  return null;
}

/** Preserve compatibility with signed-short codecs. IDs at and above 65535 need the extended codec. */
export function toWireId(id: number): number {
  return id >= 32768 && id < 65535 ? id - 65536 : id;
}

function stable(v: unknown): string {
  if (typeof v === 'bigint') return JSON.stringify(v.toString());
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']';
  const o = v as Record<string, unknown>;
  return '{' + Object.keys(o).sort().map((k) => JSON.stringify(k) + ':' + stable(o[k])).join(',') + '}';
}

const nbtHashCache = new WeakMap<object, string>();

export function nbtHash(nbt: unknown): string | null {
  if (nbt === null || nbt === undefined) return null;
  if (typeof nbt === 'object') {
    const cached = nbtHashCache.get(nbt);
    if (cached !== undefined) return cached;
    const h = crypto.createHash('sha1').update(stable(nbt)).digest('hex').slice(0, 16);
    nbtHashCache.set(nbt, h);
    return h;
  }
  return crypto.createHash('sha1').update(stable(nbt)).digest('hex').slice(0, 16);
}

function unwrapLongScalar(v: unknown): number | string | null {
  if (typeof v === 'number' || typeof v === 'bigint') return typeof v === 'bigint' ? v.toString() : v;
  if (Array.isArray(v) && v.length === 2 && typeof v[0] === 'number' && typeof v[1] === 'number') {
    const big = (BigInt(v[0] | 0) << 32n) | BigInt(v[1] >>> 0);
    return big >= BigInt(Number.MIN_SAFE_INTEGER) && big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : big.toString();
  }
  return null;
}

function nbtSummary(nbt: unknown): string | undefined {
  try {
    const root = (nbt as { value?: Record<string, { value?: unknown }> })?.value;
    if (!root) return undefined;
    const keys = Object.keys(root);
    if (keys.length === 0) return undefined;
    const parts: string[] = [];
    const display = root.display?.value as Record<string, { value?: unknown }> | undefined;
    if (display?.Name?.value) parts.push(String(display.Name.value).slice(0, 40));
    const ench = (root.ench?.value ?? root.Enchantments?.value ?? root.StoredEnchantments?.value) as { value?: unknown[] } | undefined;
    if (Array.isArray(ench?.value) && ench.value.length) parts.push(`附魔×${ench.value.length}`);
    const mekData = root.mekData?.value as Record<string, { value?: unknown }> | undefined;
    const mekStored = mekData?.stored?.value as Record<string, { value?: unknown }> | undefined;
    if (mekStored?.gasName?.value) {
      const gasAmt = unwrapLongScalar(mekStored.amount?.value) ?? String(mekStored.amount?.value ?? 0);
      parts.push(`${String(mekStored.gasName.value)}:${gasAmt}`);
    }
    if (root.FluidName?.value) parts.push(`${String(root.FluidName.value)}:${String(unwrapLongScalar(root.Amount?.value) ?? root.Amount?.value ?? 0)}mB`);
    const tinkMat = (root.TinkerData?.value as Record<string, { value?: unknown }> | undefined)?.Materials?.value as { value?: unknown[] } | undefined;
    if (Array.isArray(tinkMat?.value) && tinkMat.value.length) parts.push(`匠魂(${tinkMat.value.slice(0, 3).join('/')})`);
    const engRaw = root.Energy?.value ?? root.energy?.value ?? root.storedEnergy?.value ?? mekData?.electricityStored?.value;
    const eng = unwrapLongScalar(engRaw);
    if ((typeof eng === 'number' && eng > 0) || (typeof eng === 'string' && eng !== '0')) parts.push(`${eng}E`);
    if (parts.length) return parts.join(' ');
    return `NBT(${keys.slice(0, 2).join(',')}${keys.length > 2 ? ',…' : ''})`;
  } catch {
    return '含NBT';
  }
}

function readNbtDamage(nbt: unknown): number {
  const dmg = (nbt as { value?: { Damage?: { value?: unknown } } } | null)?.value?.Damage?.value;
  return typeof dmg === 'number' && Number.isInteger(dmg) && dmg >= 0 ? dmg : 0;
}

/**
 * Strict conversion from protocol slot to internal slot. Malformed data throws instead of silently
 * becoming an empty slot (an empty slot is a *claim* about the server state).
 */
export function fromWire(w: WireSlot | null | undefined, format?: 'legacy' | 'flattened'): InvSlot {
  if (!w || typeof w !== 'object') throw new SlotFormatError('slot 缺失');
  const isFlat = format === 'flattened' || 'present' in w;
  if (isFlat) {
    const fw = w as FlattenedWireSlot;
    if (typeof fw.present !== 'boolean') throw new SlotFormatError('flattened slot 缺少 present');
    if (!fw.present) return null;
    if (!Number.isInteger(fw.itemId) || (fw.itemId as number) < 0 || (fw.itemId as number) > 0x7fffffff) {
      throw new SlotFormatError(`物品ID非法: ${String(fw.itemId)}`);
    }
    const count = fw.itemCount ?? NaN;
    if (!Number.isInteger(count) || count < 0 || count > 127) {
      throw new SlotFormatError(`物品数量非法: ${String(fw.itemCount)}`);
    }
    if (count === 0) return null;
    const nbt = fw.nbtData ?? null;
    const damage = readNbtDamage(nbt);
    return { id: fw.itemId as number, count, damage, nbt, nbtHash: nbtHash(nbt), nbtSummary: nbt ? nbtSummary(nbt) : undefined };
  }
  const lw = w as LegacyWireSlot;
  if (!Number.isInteger(lw.blockId)) throw new SlotFormatError(`物品ID非整数: ${String(lw.blockId)}`);
  if (lw.blockId === -1) return null;
  const id = toInternalId(lw.blockId);
  if (id === null) throw new SlotFormatError(`物品ID越界: ${lw.blockId}`);
  const count = lw.itemCount ?? NaN;
  if (!Number.isInteger(count) || count < 0 || count > (lw.extendedCount ? 0x7fffffff : 127)) {
    throw new SlotFormatError(`物品数量非法: ${String(lw.itemCount)}`);
  }
  if (count === 0) return null; // vanilla treats count 0 as EMPTY
  const damage = lw.itemDamage ?? 0;
  if (!Number.isInteger(damage)) throw new SlotFormatError(`metadata非法: ${String(lw.itemDamage)}`);
  const nbt = lw.nbtData ?? null;
  return { id, count, damage, nbt, nbtHash: nbtHash(nbt), nbtSummary: nbt ? nbtSummary(nbt) : undefined };
}

export function toWire(s: InvSlot, format: 'legacy' | 'flattened' = 'legacy'): WireSlot {
  if (format === 'flattened') {
    if (!s) return { present: false };
    const nbt = s.nbt ?? (s.damage > 0 ? { type: 'compound', name: '', value: { Damage: { type: 'int', value: s.damage } } } : undefined);
    return { present: true, itemId: s.id, itemCount: s.count, ...(nbt ? { nbtData: nbt } : {}) };
  }
  if (!s) return { blockId: -1 };
  const w: LegacyWireSlot = { blockId: toWireId(s.id), itemCount: s.count, itemDamage: s.damage };
  if (s.nbt) w.nbtData = s.nbt;
  return w;
}

type NbtTags = Record<string, { value?: unknown } | undefined>;

/** The slot damage is also used for variants. Interpret it as wear only with a known durability format. */
export function itemDurability(s: InvItem, item: { name: string; maxDurability?: number }, version: MinecraftVersion): ItemStack['durability'] {
  const root = (s.nbt as { value?: NbtTags } | null)?.value;
  if (root?.Unbreakable?.value) return undefined;

  let max: unknown = item.maxDurability;
  let wear: unknown = s.damage;
  let broken = false;
  if (item.name.toLowerCase().startsWith('tconstruct:')) {
    // 1.7.10 keeps exact wear in InfiTool. In 1.12.2, Stats supplies the cap and slot damage supplies wear.
    const legacy = version === '1.7.10';
    const stats = (legacy ? root?.InfiTool?.value : root?.Stats?.value) as NbtTags | undefined;
    max = (legacy ? stats?.TotalDurability : stats?.Durability)?.value;
    if (legacy) wear = stats?.Damage?.value ?? 0;
    broken = stats?.Broken?.value === 1;
  }
  if (typeof max !== 'number' || !Number.isSafeInteger(max) || max <= 0 ||
      typeof wear !== 'number' || !Number.isSafeInteger(wear) || wear < 0) return undefined;
  return { remaining: broken ? 0 : Math.max(0, max - wear), max };
}

export function toView(
  s: InvSlot,
  nameOf?: (id: number, damage: number) => string,
  iconOf?: (id: number, damage: number) => string | undefined,
  guessOf?: (id: number, damage: number) => boolean,
  durabilityOf?: (s: InvItem) => ItemStack['durability'],
  isBlockOf?: (id: number) => boolean | undefined,
): ItemStack | null {
  if (!s) return null;
  const icon = iconOf?.(s.id, s.damage);
  const guess = guessOf?.(s.id, s.damage);
  const durability = durabilityOf?.(s);
  const isBlock = isBlockOf?.(s.id);
  return {
    id: s.id,
    count: s.count,
    damage: s.damage,
    nbtHash: s.nbtHash,
    nbtSummary: s.nbtSummary,
    name: nameOf?.(s.id, s.damage),
    ...(icon ? { icon } : {}),
    ...(guess ? { guess: true } : {}),
    ...(durability ? { durability } : {}),
    ...(isBlock !== undefined ? { isBlock } : {}),
  };
}

export function sameItem(a: InvSlot, b: InvSlot): boolean {
  if (!a || !b) return false;
  return a.id === b.id && a.damage === b.damage && a.nbtHash === b.nbtHash;
}

export function matches(s: InvSlot, spec: ItemSpec): boolean {
  if (!s) return false;
  if (s.id !== spec.id) return false;
  if (spec.damage !== null && s.damage !== spec.damage) return false;
  if (spec.nbtHash !== undefined && s.nbtHash !== spec.nbtHash) return false;
  return true;
}

export function clone(s: InvSlot): InvSlot {
  return s ? { ...s } : null;
}
export function withCount(s: InvItem, count: number): InvSlot {
  return count <= 0 ? null : { ...s, count };
}
