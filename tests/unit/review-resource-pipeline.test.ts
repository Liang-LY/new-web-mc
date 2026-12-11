import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { PNG } from 'pngjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ResourceReport } from '../../src/shared/messages';
import { newStore } from '../../src/server/resources/appearance';
import { importEntries, newImportMeta, sanitizeGuiPng } from '../../src/server/resources/importer';
import { LazyGuiMap, ResourceLibrary } from '../../src/server/resources/library';
import { ModMatcher } from '../../src/server/resources/modMatch';
import { json, png, solid, zip } from '../helpers/archive';

const dirs: string[] = [];
const makeDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-resource-pipeline-'));
  dirs.push(dir);
  return dir;
};
const openLibrary = (dir: string) => new ResourceLibrary(dir, { parsedIdleMs: 0, profileCache: false });
const packPath = (dir: string, id: string) => path.join(dir, 'packs', `${id}.json.gz`);
const report = (): ResourceReport => ({ status: 'running', source: null, textures: 0, langEntries: 0, skipped: 0, errors: [], colors: {} });

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('resource library publication', () => {
  it.each(['last', 'earlier', 'new batch', 'single import'])('can retry a failed save through %s', async (retry) => {
    const dir = makeDir();
    const lib = openLibrary(dir);
    const file = path.join(dir, 'upload');
    fs.writeFileSync(file, 'key=old');
    const old = (await lib.importFile(file, 'zh_cn.lang', 'first', 'shared')).pack;
    const before = lib.profile('shared');
    const earlier = lib.beginProfileBatch();
    const last = lib.beginProfileBatch();
    lib.remove('shared', old.id);
    fs.writeFileSync(file, 'key=new');
    const added = (await lib.importFile(file, 'zh_cn.lang', 'replacement', 'shared')).pack;
    earlier();

    // Fail only the atomic publication of the index. The saved subsets remain real files.
    const rename = fs.renameSync;
    const write = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('save failed'); })
      .mockImplementation(rename);
    expect(last).toThrow('save failed');
    expect(fs.existsSync(packPath(dir, old.id))).toBe(true);
    expect(lib.profile('shared')).toBe(before);
    expect(lib.meta(old.id)?.source).toBe('first');
    expect(lib.listIds('shared')).toEqual([old.id]);
    expect(lib.meta(added.id)).toBeUndefined();
    const diskBefore = openLibrary(dir).profile('shared');
    expect(diskBefore.packIds).toEqual([old.id]);
    expect(diskBefore.lang.get('key')).toBe('old');
    expect(diskBefore.errors).toEqual([]);

    if (retry === 'single import') await lib.importFile(file, 'zh_cn.lang', 'replacement', 'shared');
    else (retry === 'last' ? last : retry === 'earlier' ? earlier : lib.beginProfileBatch())();
    expect(write).toHaveBeenCalledTimes(2);
    expect(fs.existsSync(packPath(dir, old.id))).toBe(false);
    earlier();
    last();
    expect(write).toHaveBeenCalledTimes(2);
    expect(fs.existsSync(packPath(dir, old.id))).toBe(false);
    expect(lib.meta(old.id)).toBeUndefined();
    expect(lib.profile('shared').packIds).toEqual([added.id]);
    const diskAfter = openLibrary(dir).profile('shared');
    expect(diskAfter.packIds).toEqual([added.id]);
    expect(diskAfter.lang.get('key')).toBe('new');
    expect(diskAfter.errors).toEqual([]);
  });

  it('freezes managed metadata and instance lists even when a staged update reuses the existing pack ID', () => {
    const dir = makeDir();
    const lib = openLibrary(dir);
    const entries = new Map([['assets/minecraft/lang/zh_cn.lang', Buffer.from('key=value')]]);
    const old = lib.importManagedI18nPack(entries, 'old', 'first', 'shared', { targetVersion: 'old', domains: 1 });
    lib.reset('one', 'shared');
    const release = lib.beginProfileBatch();
    const next = lib.importManagedI18nPack(entries, 'new', 'second', 'shared', { targetVersion: 'new', domains: 2 });
    lib.remove('inst:one', old.id);
    expect(next.id).toBe(old.id);
    expect(next.name).toBe('new');
    expect(lib.profileFor('one').packIds).toEqual([old.id]);
    expect(lib.listIds('inst:one')).toEqual([old.id]);
    expect(lib.meta(old.id)).toMatchObject({ name: 'old', source: 'first', i18nManaged: { targetVersion: 'old' } });
    expect(lib.packs().map(p => p.name)).toEqual(['old']);
    release();
    expect(lib.profileFor('one').packIds).toEqual([]);
    expect(lib.meta(old.id)).toMatchObject({ name: 'new', source: 'second', i18nManaged: { targetVersion: 'new' } });
    expect(fs.existsSync(packPath(dir, old.id))).toBe(true);
  });

  it('identifies loose language files by normalized locale, format and content, and archives by raw content', async () => {
    const dir = makeDir();
    const lib = openLibrary(dir);
    const file = path.join(dir, 'upload');
    // Valid JSON and also contains a legacy key=value line.
    fs.writeFileSync(file, '{"message":"same=value"}');
    const inputs = ['en_us.lang', 'zh_cn.lang', 'en_us.json', 'zh_cn.json'];
    const added = await lib.importFiles(inputs.map(name => ({ file, name })), 'files', 'shared');
    expect(new Set(added.map(({ pack }) => pack.id)).size).toBe(4);
    expect((await lib.importFile(file, 'ZH_CN.JSON', 'repeat', 'shared')).isNew).toBe(false);
    const reopened = openLibrary(dir);
    expect(reopened.profile('shared').packIds).toHaveLength(4);
    expect(reopened.profile('shared').enLang.get('message')).toBe('same=value');
    const jar = zip([{ name: 'assets/minecraft/lang/en_us.lang', data: Buffer.from('key=other') }]);
    fs.writeFileSync(file, jar);
    expect((await lib.importFile(file, 'archive.zip', 'jar', 'shared')).pack.id)
      .toBe(crypto.createHash('sha256').update(jar).digest('hex'));
  });

  it('opens existing raw-hash language packs and reuses them only for their original locale and format', async () => {
    const dir = makeDir();
    const bytes = Buffer.from('key=old');
    const legacyId = crypto.createHash('sha256').update(bytes).digest('hex');
    fs.mkdirSync(path.join(dir, 'packs'));
    fs.writeFileSync(packPath(dir, legacyId), zlib.gzipSync(json({ v: 1, entries: { 'assets/minecraft/lang/en_us.lang': bytes.toString('base64') } })));
    fs.writeFileSync(path.join(dir, 'library.json'), json({ version: 1, packs: [{ id: legacyId, name: 'en_US.lang', format: 5 }], shared: [legacyId] }));
    const lib = openLibrary(dir);
    expect(lib.profile('shared').enLang.get('key')).toBe('old');
    const file = path.join(dir, 'upload');
    fs.writeFileSync(file, bytes);
    expect(await lib.importFile(file, 'en_us.LANG', 'test', 'shared')).toMatchObject({ pack: { id: legacyId }, isNew: false });
    const zh = await lib.importFile(file, 'zh_cn.lang', 'test', 'shared');
    expect(zh.pack.id).not.toBe(legacyId);
    expect(openLibrary(dir).profile('shared').packIds).toEqual([legacyId, zh.pack.id]);
  });

  it('recovers a faint texture omitted by a previous importer when the original archive is reimported', async () => {
    const dir = makeDir(), file = path.join(dir, 'glass.jar');
    const lang = 'assets/demo/lang/en_us.lang', glass = 'assets/demo/textures/block/glass.png';
    const text = Buffer.from('key=old');
    const jar = zip([{ name: lang, data: text }, { name: glass, data: png(1, 1, () => [12, 34, 56, 64]) }]);
    const id = crypto.createHash('sha256').update(jar).digest('hex');
    fs.mkdirSync(path.join(dir, 'packs'));
    fs.writeFileSync(file, jar);
    fs.writeFileSync(packPath(dir, id), zlib.gzipSync(json({ v: 1, entries: { [lang]: text.toString('base64') } })));
    fs.writeFileSync(path.join(dir, 'library.json'), json({ version: 1, shared: [id], packs: [{ id, name: 'glass.jar', format: 5, skipped: 1 }] }));
    const lib = openLibrary(dir);
    await lib.importFile(file, 'glass.jar', 'reimport', 'shared');
    expect(openLibrary(dir).meta(id)?.textures).toBe(1);
    expect((await openLibrary(dir).importFile(file, 'glass.jar', 'again', 'shared')).isNew).toBe(false);
  });
});

function pngChunk(type: string, data: Buffer): Buffer {
  const result = Buffer.alloc(12 + data.length);
  result.writeUInt32BE(data.length);
  result.write(type, 4, 4, 'ascii');
  data.copy(result, 8);
  result.writeUInt32BE(zlib.crc32(result.subarray(4, 8 + data.length)), 8 + data.length);
  return result;
}

// These fixtures have at most 9 pixels. Split IDAT also exercises joining a single zlib stream across chunks.
function samplePng(w: number, h: number, depth: number, type: number, interlace: number, scanlines: number[]) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(w);
  header.writeUInt32BE(h, 4);
  header[8] = depth;
  header[9] = type;
  header[12] = interlace;
  const data = zlib.deflateSync(Buffer.from(scanlines));
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'), pngChunk('IHDR', header),
    pngChunk('IDAT', data.subarray(0, 3)), pngChunk('IDAT', data.subarray(3)), pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

describe('validated PNG scanlines and representative colours', () => {
  it.each([
    ['one extra byte', samplePng(1, 1, 8, 6, 0, [0, 33, 44, 55, 255, 0])],
    ['one byte short', samplePng(1, 1, 8, 6, 0, [0, 33, 44, 55])],
    ['excess Adam7 byte', samplePng(1, 1, 1, 0, 1, [0, 128, 0])],
    ['invalid RGB bit depth', samplePng(1, 1, 1, 2, 0, [0, 128])],
  ] as const)('rejects %s before decoding block, item or GUI pixels', (_label, bytes) => {
    const read = vi.spyOn(PNG.sync, 'read');
    const r = report();
    const store = newStore();
    importEntries(['blocks', 'items', 'gui'].map(kind => [`assets/demo/textures/${kind}/a.png`, bytes]), r, new Map(), store);
    const meta = newImportMeta();
    importEntries([['assets/demo/textures/gui/lazy.png', bytes]], r, new Map(), store, undefined, meta, { lazyModGuiPackFile: 'subset' });
    expect(read).not.toHaveBeenCalled();
    expect([store.textures.size, store.gui.size, meta.lazyGui.size, r.skipped]).toEqual([0, 0, 0, 4]);
  });

  it('accepts a packed 3×3 Adam7 checkerboard and a 16-bit RGB scanline', () => {
    // Six nonempty Adam7 rows. Each row has a filter byte and one packed grayscale byte.
    const checker = samplePng(3, 3, 1, 0, 1, [0, 128, 0, 128, 0, 192, 0, 0, 0, 0, 0, 64]);
    const clean = sanitizeGuiPng(checker);
    expect(clean).toBeInstanceOf(Buffer);
    const image = PNG.sync.read(clean!);
    expect([...image.data].filter((_, i) => i % 4 === 0)).toEqual([255, 0, 255, 0, 255, 0, 255, 0, 255]);
    const rgb = samplePng(1, 1, 16, 2, 0, [0, 255, 255, 0, 0, 0, 0]);
    const r = report();
    const store = newStore();
    importEntries([['assets/demo/textures/blocks/check.png', checker], ['assets/demo/textures/items/rgb.png', rgb]], r, new Map(), store);
    expect(r.colors['demo:check']).toBe('#8e8e8e');
    expect([...store.textures.get('demo:items/rgb')!.slice(0, 4)]).toEqual([255, 0, 0, 255]);
  });

  it('uses alpha-weighted colour for faint pixels, keeps the opaque colour rule, and skips invisible tiles', () => {
    const faint = png(3, 1, x => [[240, 0, 0, 1], [0, 120, 0, 3], [0, 0, 255, 0]][x]!);
    const mixed = png(3, 1, x => [[240, 0, 0, 127], [0, 60, 0, 128], [0, 0, 100, 255]][x]!);
    const empty = png(1, 1, () => [100, 0, 100, 0]);
    const r = report();
    const store = newStore();
    importEntries([['assets/demo/textures/blocks/faint.png', faint], ['assets/demo/textures/items/faint.png', faint],
      ['assets/demo/textures/blocks/mixed.png', mixed], ['assets/demo/textures/blocks/empty.png', empty]], r, new Map(), store);
    expect(r.colors).toEqual({ 'demo:faint': '#3c5a00', 'demo:mixed': '#001e32' });
    expect([...store.textures.get('demo:items/faint')!.slice(0, 4)]).toEqual([240, 0, 0, 1]);
    expect(r.skipped).toBe(1);
  });

  it('retains the colour and alpha of a whole translucent glass tile', () => {
    const r = report(), store = newStore();
    importEntries([['assets/demo/textures/block/glass.png', png(16, 16, () => [12, 34, 56, 64])]], r, new Map(), store);
    expect(r.colors['demo:glass']).toBe('#0c2238');
    expect([...store.textures.get('demo:glass')!.slice(0, 4)]).toEqual([12, 34, 56, 64]);
  });
});

describe('GUI pack cache and per-namespace pattern learning', () => {
  it('reuses a decompressed pack across sync and async GUI reads, evicts least recently used packs and clears them', async () => {
    const dir = makeDir();
    const gui = new LazyGuiMap(1);
    const entries = { a: solid(25, 60, 90).toString('base64'), b: solid(90, 60, 25).toString('base64') };
    const files = ['first', 'second', 'third'].map(name => path.join(dir, name));
    for (const file of files) {
      fs.writeFileSync(file, zlib.gzipSync(json({ v: 1, entries })));
      for (const entryName of Object.keys(entries)) gui.setLazy(file + entryName, { packFile: file, entryName });
    }
    const read = vi.spyOn(fs.promises, 'readFile');
    const sync = vi.spyOn(fs, 'readFileSync');
    const [first, second, third] = files as [string, string, string];
    expect(await gui.getAsync(first + 'a')).toBeTruthy();
    expect(gui.get(first + 'b')).toBeTruthy();
    expect(sync).toHaveBeenCalledTimes(0);
    expect(gui.get(second + 'a')).toBeTruthy();
    expect(await gui.getAsync(first + 'a')).toBeTruthy();
    expect(await gui.getAsync(third + 'a')).toBeTruthy();
    expect(await gui.getAsync(second + 'b')).toBeTruthy();
    expect(read.mock.calls.map(([file]) => file)).toEqual([first, third, second]);
    gui.clear();
    gui.setLazy(second + 'a', { packFile: second, entryName: 'a' });
    expect(await gui.getAsync(second + 'a')).toBeTruthy();
    expect(read).toHaveBeenCalledTimes(4);
  });

  it('normalizes a texture basename a fixed number of times as distinct language families are added', () => {
    const original = String.prototype.toLowerCase;
    let count = 0;
    const measure = (families: number, variants: string[]) => {
      const keys = Array.from({ length: families }, (_, i) => variants.map(v => `tile.family${i}.${v}.name`)).flat();
      const matcher = new ModMatcher({ lang: new Map(keys.map(k => [k, '名称'])), langDomains: new Map([['demo', keys]]),
        textures: ['demo:unrelated_basename', 'demo:ore_copper', 'demo:ore_silver'] });
      count = 0;
      matcher.stats();
      return count;
    };
    const spy = vi.spyOn(String.prototype, 'toLowerCase').mockImplementation(function (this: string) {
      if (this === 'unrelated_basename') count++;
      return original.call(this);
    });
    try {
      const oneSingle = measure(1, ['copper']);
      const manySingle = measure(12, ['copper']);
      const oneMulti = measure(1, ['copper', 'silver']);
      const manyMulti = measure(12, ['copper', 'silver']);
      expect(oneSingle).toBeGreaterThan(0);
      expect(manySingle).toBe(oneSingle);
      expect(manyMulti).toBe(oneMulti);
    } finally {
      spy.mockRestore();
    }
  });
});
