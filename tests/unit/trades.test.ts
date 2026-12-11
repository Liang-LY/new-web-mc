// Villager trade list (MC|TrList) for both protocol versions: synthetic payloads in the exact wire layout of
// each version (1.12.2 has use counters after every trade, 1.7.10 not; 1.7.10 slots carry gzip NBT).
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { parseTradeList } from '../../src/server/inventory/trades';

const i32 = (n: number) => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; };
const i16 = (n: number) => { const b = Buffer.alloc(2); b.writeInt16BE(n); return b; };
const u8 = (n: number) => Buffer.from([n & 255]);
const str = (s: string) => Buffer.concat([i16(Buffer.byteLength(s)), Buffer.from(s)]);
/** 1.12.2 slot: short id, byte count, short damage, NBT (TAG_End = none) */
const slot112 = (id: number, count: number) => Buffer.concat([i16(id), u8(count), i16(0), u8(0)]);
/** 1.7.10 slot: short id, byte count, short damage, short gzip length (-1 = none) + gzip NBT */
const slot17 = (id: number, count: number, nbt?: Buffer) =>
  Buffer.concat([i16(id), u8(count), i16(0), ...(nbt ? [i16(gzipSync(nbt).length), gzipSync(nbt)] : [i16(-1)])]);
/** NBT {display:{Name:"<name>"}} */
const named = (name: string) => Buffer.concat([u8(10), str(''), u8(10), str('display'), u8(8), str('Name'), str(name), u8(0), u8(0)]);

describe('villager trade list (MC|TrList)', () => {
  it('1.12.2: optional second payment, disabled flag and use counters after every trade', () => {
    const data = Buffer.concat([i32(7), u8(2),
      slot112(296, 20), slot112(388, 1), u8(0), u8(0), i32(3), i32(7),
      slot112(388, 5), slot112(403, 1), u8(1), slot112(340, 1), u8(1), i32(7), i32(7)]);
    const r = parseTradeList(data, '1.12.2');
    expect(r.windowId).toBe(7);
    expect(r.trades.map((t) => [t.in1?.id, t.in1?.count, t.in2?.id ?? null, t.out?.id, t.disabled, t.uses, t.maxUses]))
      .toEqual([[296, 20, null, 388, false, 3, 7], [388, 5, 340, 403, true, 7, 7]]);
  });

  it('1.7.10: no counters, 1.7.10 slot encoding including gzip NBT', () => {
    const data = Buffer.concat([i32(3), u8(2),
      slot17(3, 1), slot17(388, 1), u8(0), u8(0),
      slot17(4, 2), slot17(264, 1, named('Probe')), u8(1), slot17(3, 1), u8(0)]);
    const r = parseTradeList(data, '1.7.10');
    expect(r.windowId).toBe(3);
    expect(r.trades.map((t) => [t.in1?.id, t.in1?.count, t.in2?.id ?? null, t.out?.id, t.disabled, t.uses, t.maxUses]))
      .toEqual([[3, 1, null, 388, false, null, null], [4, 2, 3, 264, false, null, null]]);
    const nbt = r.trades[1]!.out!.nbt as { value: { display: { value: { Name: { value: string } } } } };
    expect(nbt.value.display.value.Name.value).toBe('Probe');
    expect(r.trades[1]!.out!.nbtHash).toBeTruthy();
  });

  it('rejects truncated or oversized lists instead of guessing', () => {
    expect(() => parseTradeList(Buffer.concat([i32(3), u8(1), slot17(3, 1)]), '1.7.10')).toThrow();
    expect(() => parseTradeList(Buffer.concat([i32(3), u8(1), slot112(3, 1), slot112(388, 1), u8(0), u8(0), i32(1)]), '1.12.2')).toThrow(/截断/);
    expect(() => parseTradeList(Buffer.from([0, 0]), '1.12.2')).toThrow(/截断/);
    expect(() => parseTradeList(Buffer.concat([i32(1), u8(200)]), '1.7.10')).toThrow(/上限/);
  });
});
