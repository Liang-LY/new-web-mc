import { describe, expect, it } from 'vitest';
import { FmlClientHandshake, FmlDecodeError, Reader, Writer, parseFmlRuntime } from '../../src/server/forge/fml';

const hs = (w: Writer) => w.buf();
describe('FML|HS handshake (1.12.2) – pure state machine', () => {
  it('full handshake: hello -> modlist -> registries -> acks -> done', () => {
    const c = new FmlClientHandshake([{ modid: 'minecraft', version: '1.12.2' }, { modid: 'FML', version: '8.0.99.99' }, { modid: 'forge', version: '14.23.5.2860' }]);
    let ev = c.handle('FML|HS', hs(new Writer().u8(0).u8(2).i32(0)));
    const sends = ev.filter((e) => e.kind === 'send') as any[];
    expect(sends.map((s) => s.channel)).toEqual(['REGISTER', 'FML|HS', 'FML|HS']);
    expect([...sends[1].data]).toEqual([1, 2]); // ClientHello v2
    expect(sends[2].data[0]).toBe(2); // ModList
    ev = c.handle('FML|HS', hs(new Writer().u8(2).varint(1).str('examplemod').str('1.0')));
    expect(c.serverMods).toEqual([{ modid: 'examplemod', version: '1.0' }]);
    expect((ev[0] as any).data).toEqual(Buffer.from([0xff, 2]));
    c.handle('FML|HS', hs(new Writer().u8(3).bool(true).str('minecraft:blocks').varint(2).str('minecraft:stone').varint(1).str('examplemod:machine').varint(300).varint(0).varint(0)));
    ev = c.handle('FML|HS', hs(new Writer().u8(3).bool(false).str('minecraft:items').varint(1).str('examplemod:dust').varint(4100).varint(0).varint(0)));
    expect(c.registries.get('minecraft:blocks')!.get(300)).toBe('examplemod:machine');
    expect((ev.find((e) => e.kind === 'send') as any).data).toEqual(Buffer.from([0xff, 3]));
    ev = c.handle('FML|HS', Buffer.from([0xff, 2]));
    expect((ev[0] as any).data).toEqual(Buffer.from([0xff, 4]));
    ev = c.handle('FML|HS', Buffer.from([0xff, 3]));
    expect((ev[0] as any).data).toEqual(Buffer.from([0xff, 5]));
    expect(ev.some((e) => e.kind === 'done')).toBe(true);
  });
  it('truncated / malformed messages throw decode errors (never silently accepted)', () => {
    const c = new FmlClientHandshake([]);
    expect(() => c.handle('FML|HS', Buffer.from([2, 5]))).toThrow(FmlDecodeError); // modlist says 5 entries, none present
    expect(() => c.handle('FML|HS', Buffer.from([]))).toThrow(FmlDecodeError);
    expect(() => new Reader(Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0x01])).varint()).toThrow(FmlDecodeError);
    expect(() => new Reader(new Writer().varint(999999).buf()).count(10)).toThrow(FmlDecodeError);
  });
  it('reset and unknown discriminators are reported as errors', () => {
    const c = new FmlClientHandshake([]);
    expect(c.handle('FML|HS', Buffer.from([0xfe])).some((e) => e.kind === 'error')).toBe(true);
    expect(c.handle('FML|HS', Buffer.from([9])).some((e) => e.kind === 'error')).toBe(true);
    expect(c.handle('OTHER', Buffer.from([0]))).toEqual([]);
  });
  it('一个注册表拆成多个 RegistryData 包时必须合并（大型 mod 包）', () => {
    const c = new FmlClientHandshake([]);
    c.handle('FML|HS', hs(new Writer().u8(3).bool(true).str('minecraft:items').varint(2)
      .str('minecraft:stone').varint(1).str('minecraft:dirt').varint(3).varint(0)));
    c.handle('FML|HS', hs(new Writer().u8(3).bool(true).str('minecraft:items').varint(1)
      .str('thaumcraft:ingot').varint(4100).varint(0)));
    const ev = c.handle('FML|HS', hs(new Writer().u8(3).bool(false).str('minecraft:items').varint(1)
      .str('botania:petal').varint(47918).varint(0)));
    const reg = c.registries.get('minecraft:items')!;
    expect(reg.size).toBe(4); // 三块合并，而不是只剩最后一块
    expect(reg.get(1)).toBe('minecraft:stone');
    expect(reg.get(4100)).toBe('thaumcraft:ingot');
    expect(reg.get(47918)).toBe('botania:petal'); // 高 ID（报文里是负数）
    expect((ev.find((e) => e.kind === 'registry') as any).ids.size).toBe(4);

    // 服务器重置握手后注册表清空，不把上一轮的 ID 带过来
    c.handle('FML|HS', Buffer.from([0xfe]));
    expect(c.registries.size).toBe(0);
  });
  it('OpenGui runtime message', () => {
    const g = parseFmlRuntime(new Writer().u8(1).i32(7).str('examplemod').i32(2).i32(3).i32(6).i32(-6).buf());
    expect(g).toEqual({ windowId: 7, modId: 'examplemod', guiId: 2, x: 3, y: 6, z: -6 });
    expect(parseFmlRuntime(Buffer.from([2]))).toBeNull();
    expect(() => parseFmlRuntime(Buffer.from([1, 0, 0]))).toThrow(FmlDecodeError);
  });
});
