// Test-only builders: minimal zip writer (deflate) and PNG maker, for resource-import tests.
import zlib from 'node:zlib';
import { PNG } from 'pngjs';

export function zip(entries: { name: string; data: Buffer }[]): Buffer {
  const locals: Buffer[] = [], centrals: Buffer[] = [];
  let off = 0;
  for (const e of entries) {
    const comp = zlib.deflateRawSync(e.data, { level: 9 });
    const crc = zlib.crc32(e.data);
    const name = Buffer.from(e.name);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(e.data.length, 22); lh.writeUInt16LE(name.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(e.data.length, 24); ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(off, 42);
    locals.push(lh, name, comp); centrals.push(ch, name);
    off += 30 + name.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, end]);
}

/** w x h PNG filled by f(x, y) -> [r, g, b, a] */
export function png(w: number, h: number, f: (x: number, y: number) => number[]): Buffer {
  const p = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) p.data.set(f(x, y), (y * w + x) * 4);
  return PNG.sync.write(p);
}
export const solid = (r: number, g: number, b: number): Buffer => png(16, 16, () => [r, g, b, 255]);
export const json = (v: unknown): Buffer => Buffer.from(JSON.stringify(v));

/** a small mod jar: one cube_all block `<ns>:<block>` with a solid texture of colour rgb, a lang line and a class file */
export function modJar(ns: string, block: string, rgb: [number, number, number], langName: string, extra: { name: string; data: Buffer }[] = []): Buffer {
  return zip([
    { name: `assets/${ns}/textures/blocks/${block}.png`, data: solid(...rgb) },
    { name: `assets/${ns}/blockstates/${block}.json`, data: json({ forge_marker: 1, variants: { normal: { model: 'cube_all', textures: { all: `${ns}:blocks/${block}` } } } }) },
    { name: `assets/${ns}/lang/zh_cn.lang`, data: Buffer.from(`tile.${ns}.${block}.name=${langName}\n`) },
    { name: `com/example/${ns}/Main.class`, data: Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 52]) },
    ...extra,
  ]);
}
