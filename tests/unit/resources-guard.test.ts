import { describe, expect, it } from 'vitest';
import zlib from 'node:zlib';
import { PNG } from 'pngjs';
import { importEntries, pngSize } from '../../src/server/resources/importer';
import { buildAppearance, lookFor, newStore, textureKey } from '../../src/server/resources/appearance';
import type { ResourceReport } from '../../src/shared/messages';

const report = (): ResourceReport => ({ status: 'running', source: 't', textures: 0, langEntries: 0, skipped: 0, errors: [], colors: {} });
const png = (w: number, h: number, rgba = [200, 100, 50, 255]) => {
  const p = new PNG({ width: w, height: h });
  for (let i = 0; i < w * h; i++) p.data.set(rgba, i * 4);
  return PNG.sync.write(p);
};
/** a valid PNG header that DECLARES w x h (the pixel data would inflate to w*h*4 bytes) */
function bombHeader(w: number, h: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b: Buffer) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type: string, data: Buffer) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type, 'latin1'), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.alloc(1024))), chunk('IEND', Buffer.alloc(0))]);
}

describe('resource import guards and 1.12 name rules', () => {
  it('reads the PNG size from the header; a texture declaring a huge image is skipped without decoding it', () => {
    expect(pngSize(png(16, 32))).toEqual({ w: 16, h: 32 });
    expect(pngSize(Buffer.from('not a png at all, just text'))).toBeNull();
    const r = report();
    const store = newStore();
    importEntries([['assets/m/textures/blocks/bomb.png', bombHeader(40000, 40000)], ['assets/m/textures/gui/bomb.png', bombHeader(30000, 30000)], ['assets/m/textures/blocks/ok.png', png(16, 16)]], r, new Map(), store);
    expect(store.textures.has('m:ok')).toBe(true);
    expect(store.textures.has('m:bomb')).toBe(false);
    expect(store.gui.size).toBe(0);
    expect(r.textures).toBe(1);
    expect(r.skipped).toBe(2);
  });
  it('model/texture references are lower-cased like ResourceLocation (mod refs "SteelCasing" -> steelcasing.png)', () => {
    expect(textureKey('mekanism:blocks/SteelCasing')).toBe('mekanism:steelcasing');
    expect(textureKey('MyMod:Blocks/Foo')).toBe('mymod:foo');
    const store = newStore();
    const enc = (o: unknown) => Buffer.from(JSON.stringify(o));
    importEntries([
      ['assets/mymod/blockstates/salt.json', enc({ variants: { normal: { model: 'MyMod:Salt_Cube' } } })],
      ['assets/mymod/models/block/salt_cube.json', enc({ parent: 'block/cube_all', textures: { all: 'mymod:blocks/SaltBlock' } })],
      ['assets/mymod/textures/blocks/saltblock.png', png(16, 16, [240, 240, 240, 255])],
    ], report(), new Map(), store);
    const app = buildAppearance(store, 1);
    const l = lookFor(app, 'mymod:salt', 0);
    expect(l).not.toBeNull();
    expect(l!.faces.every((t) => t >= 0)).toBe(true);
  });
  it('mod registry name without a same-named blockstate: unique match ignoring "_" (generic, no mod tables)', () => {
    const store = newStore();
    const enc = (o: unknown) => Buffer.from(JSON.stringify(o));
    importEntries([
      ['assets/mymod/blockstates/plastic_block.json', enc({ variants: { normal: { model: 'cube_all', textures: { all: 'mymod:blocks/plastic' } } } })],
      ['assets/mymod/blockstates/a_b.json', enc({ variants: { normal: { model: 'cube_all', textures: { all: 'mymod:blocks/plastic' } } } })],
      ['assets/mymod/blockstates/ab.json', enc({ variants: { normal: { model: 'cube_all', textures: { all: 'mymod:blocks/plastic' } } } })],
      ['assets/mymod/textures/blocks/plastic.png', png(16, 16)],
    ], report(), new Map(), store);
    const app = buildAppearance(store, 1);
    expect(lookFor(app, 'mymod:plasticblock', 0)).not.toBeNull();
    expect(lookFor(app, 'mymod:ab', 0)).not.toBeNull(); // exact name wins
    expect(app.byNorm.has('mymod:ab')).toBe(false); // a_b and ab: ambiguous -> no fallback
    expect(lookFor(app, 'minecraft:plasticblock', 0)).toBeNull(); // vanilla names never use the fallback
  });
});
