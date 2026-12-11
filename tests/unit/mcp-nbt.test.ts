import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { nbtHash } from '../../src/server/inventory/slots';
import { parseNbtInput, simplifyNbt } from '../../src/server/mcp/nbt';

const require = createRequire(import.meta.url);
const prismarineNbt = require('prismarine-nbt');

describe('MCP generic NBT compact serializer', () => {
  it('unwraps prismarine-nbt compounds, lists, and 64-bit longs cleanly', () => {
    const raw = {
      type: 'compound',
      name: '',
      value: {
        Energy: { type: 'int', value: 40000 },
        mana: { type: 'int', value: 250000 },
        SmallLong: { type: 'long', value: [0, 12345] },
        HugeLong: { type: 'long', value: [0x20000000, 1] },
        Aspects: {
          type: 'list',
          value: {
            type: 'compound',
            value: [
              { type: 'compound', value: { key: { type: 'string', value: 'ignis' }, amount: { type: 'int', value: 12 } } },
            ],
          },
        },
      },
    };
    expect(simplifyNbt(raw)).toEqual({
      Energy: 40000,
      mana: 250000,
      SmallLong: 12345,
      HugeLong: String((BigInt(0x20000000) << 32n) | 1n),
      Aspects: [{ key: 'ignis', amount: 12 }],
    });
  });

  it('folds oversized primitive arrays and limits depth/keys', () => {
    const bigComp: Record<string, { type: string; value: number }> = {};
    for (let i = 0; i < 45; i++) bigComp[`k${i}`] = { type: 'int', value: i };
    const raw = {
      type: 'compound',
      value: {
        BigBytes: { type: 'byteArray', value: new Array(2048).fill(1) },
        SmallInts: { type: 'intArray', value: [1, 2, 3] },
        Nested: { type: 'compound', value: { a: { type: 'compound', value: { b: { type: 'compound', value: { c: { type: 'int', value: 9 } } } } } } },
        ...bigComp,
      },
    };
    const out = simplifyNbt(raw, { maxDepth: 3, maxKeys: 10 }) as Record<string, unknown>;
    expect(out.BigBytes).toBe('<ByteArray:2048>');
    expect(out.SmallInts).toEqual([1, 2, 3]);
    expect(out.__truncatedKeys).toBe(38);
    expect((out.Nested as any).a.b).toMatch(/^<Compound:/);
  });

  it('decodes readable text for 1.12 JSON signs/books and preserves 1.7.10 plain strings', () => {
    const raw = {
      type: 'compound',
      value: {
        Text1: { type: 'string', value: '{"text":"魔力池 #1","extra":[{"text":" [满]"}]}' },
        Text2: { type: 'string', value: 'Plain 1.7.10 Sign' },
        pages: {
          type: 'list',
          value: {
            type: 'string',
            value: ['{"text":"Page 1 rule"}', 'Plain book page 2'],
          },
        },
      },
    };
    expect(simplifyNbt(raw)).toEqual({
      Text1: '魔力池 #1 [满]',
      Text2: 'Plain 1.7.10 Sign',
      pages: ['Page 1 rule', 'Plain book page 2'],
    });
  });
});

describe('parseNbtInput SNBT and object normalization', () => {
  it('parses SNBT strings with suffixes, typed arrays, and nested compounds for creative items', () => {
    const snbt = '{mekData:{stored:{gasName:"fusionFuelDT",amount:10}},flag:true,lvl:2s,energy:9007199254740993L,ratio:0.75f,arr:[I;1,2,3],tags:[B;1b,0b]}';
    const root = parseNbtInput(snbt);
    expect(root.type).toBe('compound');
    expect(root.value.mekData?.type).toBe('compound');
    expect(root.value.flag).toEqual({ type: 'byte', value: 1 });
    expect(root.value.lvl).toEqual({ type: 'short', value: 2 });
    expect(root.value.ratio).toEqual({ type: 'float', value: 0.75 });
    expect(root.value.arr).toEqual({ type: 'intArray', value: [1, 2, 3] });
    expect(root.value.tags).toEqual({ type: 'byteArray', value: [1, 0] });

    // nbtHash uses JSON.stringify and must not throw on 64-bit longs
    expect(typeof nbtHash(root)).toBe('string');

    // prismarine-nbt roundtrip must succeed cleanly
    const encoded = prismarineNbt.writeUncompressed(root);
    const decoded = prismarineNbt.parseUncompressed(encoded);
    expect(simplifyNbt(decoded)).toEqual({
      mekData: { stored: { gasName: 'fusionFuelDT', amount: 10 } },
      flag: 1,
      lvl: 2,
      energy: '9007199254740993',
      ratio: 0.75,
      arr: [1, 2, 3],
      tags: [1, 0],
    });
  });

  it('normalizes plain JS objects and rejects empty or invalid SNBT syntax', () => {
    const fromObj = parseNbtInput({ mekData: { stored: { gasName: 'tritium', amount: 10 } }, count: 2n });
    expect(fromObj.type).toBe('compound');
    expect(typeof nbtHash(fromObj)).toBe('string');
    expect(() => parseNbtInput('')).toThrow();
    expect(() => parseNbtInput('{broken: [1, "str"]}')).toThrow();
    expect(() => parseNbtInput('{a:1} trailing')).toThrow();
  });
});
