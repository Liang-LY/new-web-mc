import { describe, expect, it, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { PNG } from 'pngjs';
import { LIMITS, importArchive, safeResolve, blockstateChoice, representativeTexture, textureKey } from '../../src/server/resources/importer';
import { loadConfig } from '../../src/server/config';
import type { ResourceReport } from '../../src/shared/messages';

/** Minimal ZIP writer (deflate) for tests. `declaredSize` lets us forge a lying header. */
function zip(entries: { name: string; data: Buffer }[]) {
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
function png(r: number, g: number, b: number) {
  const p = new PNG({ width: 16, height: 16 });
  for (let i = 0; i < p.data.length; i += 4) { p.data[i] = r; p.data[i + 1] = g; p.data[i + 2] = b; p.data[i + 3] = 255; }
  return PNG.sync.write(p);
}
const report = (): ResourceReport => ({ status: 'running', source: 't', textures: 0, langEntries: 0, skipped: 0, errors: [], colors: {} });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'res-'));

describe('resource import safety', () => {
  it('reads textures + lang from a jar without executing anything', async () => {
    const d = tmp(); const f = path.join(d, 'mod.jar');
    fs.writeFileSync(f, zip([
      { name: 'assets/examplemod/textures/blocks/machine.png', data: png(200, 10, 10) },
      { name: 'assets/examplemod/lang/en_us.lang', data: Buffer.from('tile.machine.name=Machine\nitem.dust.name=Dust\n') },
      { name: 'com/example/Evil.class', data: Buffer.from('CAFEBABE') },
    ]));
    const r = report(); const lang = new Map<string, string>();
    await importArchive(f, r, lang);
    expect(r.textures).toBe(1);
    expect(r.colors['examplemod:machine']).toBe('#c80a0a');
    expect(lang.get('item.dust.name')).toBe('Dust');
  });
  it('skips zip-bomb-like entries (huge / extreme compression ratio)', async () => {
    const d = tmp(); const f = path.join(d, 'bomb.zip');
    fs.writeFileSync(f, zip([
      { name: 'assets/x/lang/en_us.lang', data: Buffer.alloc(3 * 1024 * 1024, 0x61) },
      { name: 'assets/x/textures/blocks/ok.png', data: png(1, 2, 3) },
    ]));
    const r = report();
    await importArchive(f, r, new Map());
    expect(r.langEntries).toBe(0);
    expect(r.skipped).toBe(1);
    expect(r.textures).toBe(1);
  });
  it('archive containing a traversal entry name is refused as a whole', async () => {
    const d = tmp(); const f = path.join(d, 'evil.zip');
    fs.writeFileSync(f, zip([{ name: '../../assets/x/textures/blocks/a.png', data: png(1, 2, 3) }]));
    const r = report();
    await expect(importArchive(f, r, new Map())).rejects.toThrow(/invalid relative path/);
    expect(r.textures).toBe(0);
  });
  it('corrupt archive is reported, not crashing', async () => {
    const d = tmp(); const f = path.join(d, 'bad.jar');
    fs.writeFileSync(f, Buffer.from('not a zip'));
    await expect(importArchive(f, report(), new Map())).rejects.toBeTruthy();
  });
  it('path traversal outside authorised roots is refused (incl. symlinks)', () => {
    const root = tmp(); const outside = tmp();
    fs.writeFileSync(path.join(root, 'ok.zip'), 'x');
    fs.writeFileSync(path.join(outside, 'secret.zip'), 'x');
    expect(safeResolve([root], 0, 'ok.zip')).toBe(fs.realpathSync(path.join(root, 'ok.zip')));
    expect(() => safeResolve([root], 0, '../' + path.basename(outside) + '/secret.zip')).toThrow();
    expect(() => safeResolve([root], 0, path.join(outside, 'secret.zip'))).toThrow();
    // 'junction' = directory link that Windows allows without admin/Developer Mode (ignored on Linux/macOS)
    fs.symlinkSync(outside, path.join(root, 'link'), 'junction');
    expect(() => safeResolve([root], 0, 'link/secret.zip')).toThrow();
    expect(() => safeResolve([root], 3, 'ok.zip')).toThrow();
  });
  it('safeResolve: a sibling directory sharing the name prefix is outside; a drive/file-system root works as a root', () => {
    const root = tmp();
    const sibling = root + '2';
    fs.mkdirSync(sibling);
    fs.writeFileSync(path.join(sibling, 'secret.zip'), 'x');
    fs.writeFileSync(path.join(root, 'ok.zip'), 'x');
    expect(() => safeResolve([root], 0, '../' + path.basename(sibling) + '/secret.zip')).toThrow(/越界/);
    const real = fs.realpathSync(path.join(root, 'ok.zip'));
    const fsRoot = path.parse(real).root; // "C:\\" or "/": ends with a separator
    expect(safeResolve([fsRoot], 0, path.relative(fsRoot, real))).toBe(real);
  });
  it('total read budget: reading stops at the limit (not every remaining entry), the report says it is incomplete', async () => {
    const d = tmp(); const f = path.join(d, 'big.jar');
    const lang = (n: number) => Buffer.from(Array.from({ length: 80 }, (_, i) => `k${n}.${i}=${Math.random().toString(36)}`).join('\n'));
    fs.writeFileSync(f, zip(Array.from({ length: 6 }, (_, n) => ({ name: `assets/m${n}/lang/en_us.lang`, data: lang(n) }))));
    const saved = LIMITS.maxTotalRead;
    LIMITS.maxTotalRead = lang(0).length + 100; // room for the first entry only
    try {
      const r = report(); const l = new Map<string, string>();
      await importArchive(f, r, l);
      expect(r.errors.some((e) => e.includes('已停止读取其余条目'))).toBe(true);
      expect([...l.keys()].every((k) => k.startsWith('k0.'))).toBe(true);
      expect(l.size).toBe(80);
      expect(r.skipped).toBe(1); // only the entry that crossed the limit, the rest were never opened
    } finally { LIMITS.maxTotalRead = saved; }
  });
});

describe('network exposure config', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; });
  it('defaults to loopback without token', () => {
    delete process.env.MC_BIND; delete process.env.MC_ACCESS_TOKEN;
    expect(loadConfig(tmp()).bind).toBe('127.0.0.1');
  });
  it('refuses non-loopback bind without a strong token', () => {
    process.env.MC_BIND = '0.0.0.0'; process.env.MC_ACCESS_TOKEN = 'short';
    expect(() => loadConfig(tmp())).toThrow(/MC_ACCESS_TOKEN/);
    process.env.MC_ACCESS_TOKEN = 'a-very-long-random-token-123';
    expect(loadConfig(tmp()).bind).toBe('0.0.0.0');
  });
});

describe('resource import: block colours via blockstate -> model -> texture', () => {
  it('Forge-format blockstate (forge_marker) maps the block to its side texture, preferring boolean=false values', async () => {
    // Same structure as a real 1.12 mod furnace: textures inline in property values, colored=true listed first.
    const bs = {
      forge_marker: 1,
      variants: {
        colored: {
          true: { model: 'examplemod:colored_model', textures: { side: 'examplemod:blocks/colored_side' } },
          false: { model: 'examplemod:orientable', textures: { top: 'examplemod:blocks/iron_top', side: 'examplemod:blocks/iron_side', front: 'examplemod:blocks/iron_front' } },
        },
        burning: { true: { textures: { overlay: 'examplemod:blocks/frontactive' } }, false: { textures: { overlay: 'examplemod:blocks/front' } } },
        facing: { north: {}, east: { y: 90 } },
      },
    };
    expect(blockstateChoice(bs).textures.side).toBe('examplemod:blocks/iron_side');
    const d = tmp(); const f = path.join(d, 'mod.jar');
    fs.writeFileSync(f, zip([
      { name: 'assets/examplemod/textures/blocks/iron_side.png', data: png(100, 110, 120) },
      { name: 'assets/examplemod/textures/blocks/colored_side.png', data: png(250, 0, 0) },
      { name: 'assets/examplemod/blockstates/iron_furnace.json', data: Buffer.from(JSON.stringify(bs)) },
    ]));
    const r = report();
    await importArchive(f, r, new Map());
    expect(r.colors['examplemod:iron_furnace']).toBe('#646e78');
    expect(r.blocks).toBe(1);
    expect(r.colors['examplemod:iron_side']).toBe('#646e78'); // texture keys stay available
  });
  it('vanilla-format blockstate: model parent chain inside the jar and #references are resolved', async () => {
    const d = tmp(); const f = path.join(d, 'mod2.jar');
    fs.writeFileSync(f, zip([
      { name: 'assets/examplemod/textures/blocks/crate.png', data: png(10, 200, 30) },
      { name: 'assets/examplemod/blockstates/crate.json', data: Buffer.from(JSON.stringify({ variants: { 'facing=north': [{ model: 'examplemod:crate' }], inventory: { model: 'examplemod:other' } } })) },
      { name: 'assets/examplemod/models/block/crate.json', data: Buffer.from(JSON.stringify({ parent: 'examplemod:block/base', textures: { tex: 'examplemod:blocks/crate' } })) },
      { name: 'assets/examplemod/models/block/base.json', data: Buffer.from(JSON.stringify({ parent: 'block/cube', textures: { side: '#tex', particle: '#side' } })) },
      { name: 'assets/examplemod/blockstates/pipe.json', data: Buffer.from(JSON.stringify({ multipart: [{ apply: { model: 'examplemod:crate' } }] })) },
      { name: 'assets/examplemod/blockstates/broken.json', data: Buffer.from('{ not json') },
      { name: 'assets/examplemod/blockstates/nothing.json', data: Buffer.from(JSON.stringify({ variants: { normal: { model: 'examplemod:missing' } } })) },
    ]));
    const r = report();
    await importArchive(f, r, new Map());
    expect(r.colors['examplemod:crate']).toBe('#0ac81e');
    expect(r.colors['examplemod:pipe']).toBe('#0ac81e');
    expect(r.colors['examplemod:nothing']).toBeUndefined(); // no model/texture known -> keeps fallback look
    expect(r.blocks).toBe(2);
    expect(r.skipped).toBeGreaterThanOrEqual(1); // broken JSON counted, not thrown
    expect(r.errors).toEqual([]);
  });
  it('helpers: representative texture order, cycles and texture keys', () => {
    expect(representativeTexture({ top: 'a:blocks/t', side: 'a:blocks/s' })).toBe('a:blocks/s');
    expect(representativeTexture({ particle: '#x', x: '#particle' })).toBeNull(); // reference cycle terminates
    expect(representativeTexture({ overlay: 'a:blocks/o', layer0: 'a:blocks/l' })).toBe('a:blocks/l');
    expect(textureKey('minecraft:blocks/stone')).toBe('stone');
    expect(textureKey('blocks/stone')).toBe('stone');
    expect(textureKey('mod:block/x_side')).toBe('mod:x_side');
  });
  it('oversized blockstate JSON is skipped', async () => {
    const d = tmp(); const f = path.join(d, 'big.jar');
    fs.writeFileSync(f, zip([{ name: 'assets/examplemod/blockstates/huge.json', data: Buffer.from(JSON.stringify({ variants: { a: { model: 'x'.repeat(300 * 1024) } } })) }]));
    const r = report();
    await importArchive(f, r, new Map());
    expect(r.skipped).toBe(1);
    expect(r.blocks ?? 0).toBe(0);
  });
});
