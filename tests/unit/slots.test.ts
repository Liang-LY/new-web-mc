import { describe, expect, it } from 'vitest';
import { fromWire, matches, nbtHash, SlotFormatError, toInternalId, toWire, toWireId, sameItem } from '../../src/server/inventory/slots';

describe('protocol slot conversion (1.12.2)', () => {
  it('empty slot (-1) is null', () => {
    expect(fromWire({ blockId: -1 })).toBeNull();
  });
  it('count 0 is treated as empty like vanilla', () => {
    expect(fromWire({ blockId: 4, itemCount: 0, itemDamage: 0 })).toBeNull();
  });
  it('keeps id, count, metadata', () => {
    const s = fromWire({ blockId: 35, itemCount: 12, itemDamage: 14 })!;
    expect(s).toMatchObject({ id: 35, count: 12, damage: 14, nbtHash: null });
  });
  it.each([
    [{ blockId: 1.5, itemCount: 1 }],
    [{ blockId: 1, itemCount: 200 }],
    [{ blockId: 1 }],
    [{ blockId: 1, itemCount: 1, itemDamage: 0.5 }],
  ])('malformed slot throws instead of becoming empty: %j', (w) => {
    expect(() => fromWire(w as any)).toThrow(SlotFormatError);
  });
  it('missing slot throws', () => {
    expect(() => fromWire(undefined)).toThrow(SlotFormatError);
  });
  it('NBT hash is stable across key order and distinguishes content', () => {
    const a = { type: 'compound', value: { display: { type: 'compound', value: { Name: { type: 'string', value: 'X' } } }, x: { type: 'int', value: 1 } } };
    const b = { value: { x: { value: 1, type: 'int' }, display: { value: { Name: { value: 'X', type: 'string' } }, type: 'compound' } }, type: 'compound' };
    const c = { type: 'compound', value: { display: { type: 'compound', value: { Name: { type: 'string', value: 'Y' } } } } };
    expect(nbtHash(a)).toBe(nbtHash(b));
    expect(nbtHash(a)).not.toBe(nbtHash(c));
    const s = fromWire({ blockId: 276, itemCount: 1, itemDamage: 0, nbtData: a })!;
    expect(s.nbtSummary).toContain('X');
  });
  it('round trip preserves NBT bytes-relevant data', () => {
    const nbt = { type: 'compound', name: '', value: { a: { type: 'int', value: 3 } } };
    const s = fromWire({ blockId: 1, itemCount: 2, itemDamage: 3, nbtData: nbt });
    expect(toWire(s)).toEqual({ blockId: 1, itemCount: 2, itemDamage: 3, nbtData: nbt });
    expect(toWire(null)).toEqual({ blockId: -1 });
  });

  it('高 ID 物品：报文里的负数换回无符号 ID，写回时再变回负数', () => {
    // 47918 (large mod pack item) is sent as a signed short
    const wire = -17618;
    expect(toInternalId(wire)).toBe(47918);
    const s = fromWire({ blockId: wire, itemCount: 1, itemDamage: 0 })!;
    expect(s.id).toBe(47918);
    expect(toWire(s)).toEqual({ blockId: wire, itemCount: 1, itemDamage: 0 });
    expect(toWireId(47918)).toBe(-17618);
    // 原版小 ID 不受影响，-1 仍是空槽
    expect(toInternalId(35)).toBe(35);
    expect(toInternalId(-1)).toBeNull();
    expect(toWireId(35)).toBe(35);
    expect(toWireId(32767)).toBe(32767);
    expect(toWireId(32768)).toBe(-32768);
    // VarInt IDs above the short limit stay positive, including 65535 (not the empty slot).
    expect(toWireId(65535)).toBe(65535);
    expect(toInternalId(70000)).toBe(70000);
    expect(toWireId(70000)).toBe(70000);
    expect(toInternalId(0x80000000)).toBeNull();
    expect(toInternalId(-40000)).toBeNull();
  });
  it('item matching distinguishes metadata and NBT and gives meaningful nbtSummary', () => {
    const plain = fromWire({ blockId: 35, itemCount: 1, itemDamage: 14 });
    const withEmptyNbt = fromWire({ blockId: 35, itemCount: 1, itemDamage: 14, nbtData: { type: 'compound', value: {} } });
    const mekNbt = fromWire({
      blockId: 6082,
      itemCount: 1,
      itemDamage: 0,
      nbtData: { type: 'compound', value: { mekData: { type: 'compound', value: { stored: { type: 'compound', value: { gasName: { type: 'string', value: 'fusionFuelDT' }, amount: { type: 'int', value: 10 } } } } } } },
    })!;
    expect(withEmptyNbt?.nbtSummary).toBeUndefined();
    expect(mekNbt.nbtSummary).toContain('fusionFuelDT:10');
    expect(matches(plain, { id: 35, damage: 14 })).toBe(true);
    expect(matches(plain, { id: 35, damage: 1 })).toBe(false);
    expect(matches(plain, { id: 35, damage: null })).toBe(true);
    expect(matches(plain, { id: 35, damage: 14 })).toBe(true);
    expect(matches(plain, { id: 35, damage: 1 })).toBe(false);
    expect(matches(plain, { id: 35, damage: null })).toBe(true);
    expect(matches(withEmptyNbt, { id: 35, damage: 14, nbtHash: null })).toBe(false);
    expect(sameItem(plain, withEmptyNbt)).toBe(false);
    const bookNbt = fromWire({
      blockId: 403,
      itemCount: 1,
      itemDamage: 0,
      nbtData: { type: 'compound', value: { StoredEnchantments: { type: 'list', value: { type: 'compound', value: [{}] } } } },
    })!;
    expect(bookNbt.nbtSummary).toBe('附魔×1');

    const badTink = fromWire({
      blockId: 4762,
      itemCount: 1,
      itemDamage: 0,
      nbtData: { type: 'compound', value: { TinkerData: { type: 'compound', value: { Materials: { type: 'string', value: 'bad' } } } } },
    })!;
    expect(badTink.nbtSummary).toBe('NBT(TinkerData)');

    const longGas = fromWire({
      blockId: 6082,
      itemCount: 1,
      itemDamage: 0,
      nbtData: { type: 'compound', value: { mekData: { type: 'compound', value: { stored: { type: 'compound', value: { gasName: { type: 'string', value: 'deuterium' }, amount: { type: 'long', value: [0, 500] } } } } } } },
    })!;
    expect(longGas.nbtSummary).toBe('deuterium:500');
  });
});
