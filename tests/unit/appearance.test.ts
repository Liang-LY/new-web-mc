import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { PNG } from 'pngjs';
import { importArchive } from '../../src/server/resources/importer';
import { buildAppearance, lookFor, newStore, rotateFaces, selectVariant, toTile, FACE_ORDER, TILE, type FaceName } from '../../src/server/resources/appearance';
import { findMapping, STATE_MAPPINGS } from '../../src/server/resources/stateMappings';
import { atlasRect, cornerTexel, faceIndexOf, FACE_INDEX } from '../../src/web/three/faceUV';
import type { ResourceReport } from '../../src/shared/messages';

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
/** w x h PNG filled by f(x, y) -> [r, g, b, a] */
function png(w: number, h: number, f: (x: number, y: number) => number[]) {
  const p = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) p.data.set(f(x, y), (y * w + x) * 4);
  return PNG.sync.write(p);
}
const solid = (r: number, g: number, b: number) => png(16, 16, () => [r, g, b, 255]);
const report = (): ResourceReport => ({ status: 'running', source: 't', textures: 0, langEntries: 0, skipped: 0, errors: [], colors: {} });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'look-'));
const json = (v: unknown) => Buffer.from(JSON.stringify(v));

it('uses a same-name block model when its blockstate is absent, with manual overrides by metadata', () => {
  const store = newStore();
  store.models.set('demo:machine', { parent: 'block/cube_all', textures: { all: 'demo:blocks/casing' } });
  store.textures.set('demo:casing', new Uint8Array(16 * 16 * 4).fill(255));
  store.textures.set('demo:custom', new Uint8Array(16 * 16 * 4).fill(120));
  const appearance = buildAppearance(store, 1, [], [{ block: 'demo:machine', meta: 3, faces: { side: 'demo:custom' } }]);
  const normal = lookFor(appearance, 'demo:machine', 0);
  const manual = lookFor(appearance, 'demo:machine', 3);
  expect(normal?.faces).toEqual(new Array(6).fill(0));
  expect(manual?.faces).toEqual(new Array(6).fill(1));
});

// same structure as Better Furnaces Reforged 1.12.2-1.5.5 (blockstates/iron_furnace.json, models/block/bforientable.json)
const FURNACE_BS = {
  forge_marker: 1,
  variants: {
    colored: {
      true: { model: 'examplemod:color_orientable', textures: { top: 'examplemod:blocks/colored_top', side: 'examplemod:blocks/colored_side', front: 'examplemod:blocks/colored_front' } },
      false: { model: 'examplemod:bforientable', textures: { top: 'examplemod:blocks/iron_top', side: 'examplemod:blocks/iron_side', front: 'examplemod:blocks/iron_front' } },
    },
    burning: { true: { textures: { overlay: 'examplemod:blocks/frontactive' } }, false: { textures: { overlay: 'examplemod:blocks/front' } } },
    facing: { north: {}, east: { y: 90 }, south: { y: 180 }, west: { y: 270 } },
  },
};
const face = (t: string) => ({ uv: [0, 0, 16, 16], texture: t, cullface: 'north' });
const BFORIENTABLE = {
  parent: 'block/cube',
  elements: [
    { from: [0, 0, 0], to: [16, 16, 16], faces: { down: face('#down'), up: face('#up'), north: face('#north'), south: face('#south'), west: face('#west'), east: face('#east') } },
    { from: [0, 0, 0], to: [16, 16, 16], faces: { north: face('#overlay') } },
  ],
  textures: { particle: '#front', down: '#top', up: '#top', north: '#front', east: '#side', south: '#side', west: '#side', overlay: '#overlay' },
};
const IRON_TOP = [90, 90, 90], IRON_SIDE = [150, 150, 150], IRON_FRONT = [200, 200, 200], FIRE = [255, 160, 0], CONDUCTOR = [240, 200, 60];

async function furnaceJar() {
  const d = tmp(); const f = path.join(d, 'furnaces.jar');
  fs.writeFileSync(f, zip([
    { name: 'assets/examplemod/textures/blocks/iron_top.png', data: solid(...(IRON_TOP as [number, number, number])) },
    { name: 'assets/examplemod/textures/blocks/iron_side.png', data: solid(...(IRON_SIDE as [number, number, number])) },
    { name: 'assets/examplemod/textures/blocks/iron_front.png', data: solid(...(IRON_FRONT as [number, number, number])) },
    // overlay: black furnace mouth in the lower half, transparent elsewhere; lit version: orange mouth
    { name: 'assets/examplemod/textures/blocks/front.png', data: png(16, 16, (_x, y) => (y >= 8 ? [0, 0, 0, 255] : [0, 0, 0, 0])) },
    { name: 'assets/examplemod/textures/blocks/frontactive.png', data: png(16, 16, (_x, y) => (y >= 8 ? [...FIRE, 255] : [0, 0, 0, 0])) },
    { name: 'assets/examplemod/textures/blocks/conductor.png', data: solid(...(CONDUCTOR as [number, number, number])) },
    { name: 'assets/examplemod/blockstates/iron_furnace.json', data: json(FURNACE_BS) },
    { name: 'assets/examplemod/blockstates/conductor.json', data: json({ forge_marker: 1, variants: { normal: { model: 'cube_all', textures: { all: 'examplemod:blocks/conductor' } } } }) },
    { name: 'assets/examplemod/models/block/bforientable.json', data: json(BFORIENTABLE) },
    { name: 'assets/examplemod/lang/zh_cn.lang', data: Buffer.from('tile.examplemod.iron_furnace.name=铁熔炉\n') },
    { name: 'assets/examplemod/lang/en_us.lang', data: Buffer.from('tile.examplemod.iron_furnace.name=Iron Furnace\n') },
  ]));
  const store = newStore(), lang = new Map<string, string>(), r = report();
  await importArchive(f, r, lang, store);
  return { store, lang, r };
}

/** RGBA of pixel (x, y) of tile t inside the decoded atlas */
function atlasPixel(img: PNG, cols: number, t: number, x: number, y: number) {
  const px = (t % cols) * TILE + x, py = Math.floor(t / cols) * TILE + y;
  const i = (py * img.width + px) * 4;
  return [...img.data.subarray(i, i + 4)];
}
const facesOf = (faces: number[]) => Object.fromEntries(FACE_ORDER.map((f, i) => [f, faces[i]])) as Record<FaceName, number>;

describe('real block looks: textures', () => {
  it('toTile: first frame of animation strips, box-filtered HD textures, upscaled small ones', () => {
    const strip = new PNG({ width: 16, height: 48 });
    for (let i = 0; i < strip.data.length; i += 4) strip.data.set(i < 16 * 16 * 4 ? [10, 20, 30, 255] : [250, 0, 0, 255], i);
    expect([...toTile(16, 48, strip.data)!.subarray(0, 4)]).toEqual([10, 20, 30, 255]);
    expect([...toTile(16, 48, strip.data)!.subarray(1020, 1024)]).toEqual([10, 20, 30, 255]); // never the second frame
    const hd = new PNG({ width: 32, height: 32 });
    for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) hd.data.set((x + y) % 2 ? [200, 0, 0, 255] : [0, 0, 100, 255], (y * 32 + x) * 4);
    expect([...toTile(32, 32, hd.data)!.subarray(0, 4)]).toEqual([100, 0, 50, 255]);
    const small = new PNG({ width: 8, height: 8 });
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) small.data.set(x < 4 ? [255, 255, 255, 255] : [0, 0, 0, 255], (y * 8 + x) * 4);
    const t = toTile(8, 8, small.data)!;
    expect(t[(0 * 16 + 7) * 4]).toBe(255);
    expect(t[(0 * 16 + 8) * 4]).toBe(0);
    expect(toTile(0, 0, new Uint8Array())).toBeNull();
  });
});

describe('real block looks: blockstates, mappings, rotation', () => {
  it('Forge blockstate: property values chosen from decoded meta; defaults prefer boolean=false', () => {
    const v = selectVariant(FURNACE_BS, { facing: 'east', burning: 'true', colored: 'false' });
    expect(v.model).toBe('examplemod:bforientable');
    expect(v.textures.overlay).toBe('examplemod:blocks/frontactive');
    expect(v.textures.front).toBe('examplemod:blocks/iron_front');
    expect(v.y).toBe(90);
    const d = selectVariant(FURNACE_BS, null);
    expect(d.model).toBe('examplemod:bforientable');
    expect(d.textures.overlay).toBe('examplemod:blocks/front');
    expect(d.y).toBe(0);
    // "normal": { model, textures } is a complete variant, not a property map
    const n = selectVariant({ forge_marker: 1, variants: { normal: { model: 'cube_all', textures: { all: 'm:blocks/x' } } } }, null);
    expect(n.model).toBe('cube_all');
    expect(n.textures.all).toBe('m:blocks/x');
    // vanilla format with properties
    const van = selectVariant({ variants: { 'facing=north,lit=false': { model: 'a' }, 'facing=east,lit=false': { model: 'b', y: 90 } } }, { facing: 'east', lit: 'false' });
    expect(van).toMatchObject({ model: 'b', y: 90 });
  });
  it('no mod block is specially adapted: only vanilla blocks have state mappings', () => {
    expect(findMapping('betterfurnacesreforged:iron_furnace')).toBeUndefined();
    expect(findMapping('mekanism:machineblock')).toBeUndefined();
    expect(findMapping('furnace')!.decode(5)).toEqual({ facing: 'east' });
  });
  it('rotation: y=90 puts the model north face on the east side, x=90 turns up to north', () => {
    const base = { down: 'D', up: 'U', north: 'N', south: 'S', west: 'W', east: 'E' } as Record<FaceName, string>;
    expect(rotateFaces(base, 0, 90)).toMatchObject({ east: 'N', south: 'E', west: 'S', north: 'W', up: 'U', down: 'D' });
    expect(rotateFaces(base, 0, 270).west).toBe('N');
    expect(rotateFaces(base, 0, 180).south).toBe('N');
    expect(rotateFaces(base, 90, 0)).toMatchObject({ north: 'U', down: 'N', south: 'D', up: 'S', east: 'E' });
  });
});

describe('real block looks: import -> atlas -> faces per state', () => {
  it('furnace: top/side/front textures per face, overlay composited on the front, rotated by facing, lit when burning', async () => {
    const { store, lang } = await furnaceJar();
    expect(lang.get('tile.examplemod.iron_furnace.name')).toBe('铁熔炉'); // zh_cn wins even though en_us came later
    // test-only mapping (the product maps vanilla blocks only): facing bits 2-3 in HORIZONTALS order, burning bit 0
    const H = ['south', 'west', 'north', 'east'];
    const mappings = [{ test: /^examplemod:iron_furnace$/, decode: (m: number) => ({ facing: H[(m >> 2) & 3]!, burning: String((m & 1) === 1), colored: String((m & 2) === 2) }), evidence: 'test' }];
    const app = buildAppearance(store, 1, mappings);
    expect(app.png).toBeTruthy();
    expect(app.mapped).toBe(1);
    const img = PNG.sync.read(app.png!);
    expect(img.width).toBe(app.cols * TILE);
    expect(img.height).toBe(app.rows * TILE);
    const px = (t: number, x: number, y: number) => atlasPixel(img, app.cols, t, x, y);

    const north = lookFor(app, 'examplemod:iron_furnace', 8)!;
    expect(north.stateKnown).toBe(true);
    const f8 = facesOf(north.faces);
    expect(px(f8.up, 3, 3)).toEqual([...IRON_TOP, 255]);
    expect(px(f8.down, 3, 3)).toEqual([...IRON_TOP, 255]);
    expect(px(f8.east, 3, 3)).toEqual([...IRON_SIDE, 255]);
    expect(px(f8.south, 3, 3)).toEqual([...IRON_SIDE, 255]);
    expect(px(f8.north, 3, 3)).toEqual([...IRON_FRONT, 255]); // base visible where the overlay is transparent
    expect(px(f8.north, 3, 12)).toEqual([0, 0, 0, 255]); // overlay drawn on top (furnace mouth)

    const f12 = facesOf(lookFor(app, 'examplemod:iron_furnace', 12)!.faces); // facing east
    expect(f12.east).toBe(f8.north);
    expect(px(f12.north, 3, 3)).toEqual([...IRON_SIDE, 255]);

    const f9 = facesOf(lookFor(app, 'examplemod:iron_furnace', 9)!.faces); // burning
    expect(px(f9.north, 3, 12)).toEqual([...FIRE, 255]);
    expect(px(f9.north, 3, 3)).toEqual([...IRON_FRONT, 255]);

    // cube_all parent is not inside the jar: built-in vanilla parent, same tile on all six faces
    const c = lookFor(app, 'examplemod:conductor', 0)!;
    expect(new Set(c.faces).size).toBe(1);
    expect(c.stateKnown).toBe(false); // no mapping -> default state, UI says so
    expect(px(c.faces[0]!, 5, 5)).toEqual([...CONDUCTOR, 255]);
    expect(lookFor(app, 'examplemod:unknown', 0)).toBeNull();
  });
  it('without a checked mapping every meta gets the default state (never a guessed facing)', async () => {
    const { store } = await furnaceJar();
    const app = buildAppearance(store, 2, []);
    const a = lookFor(app, 'examplemod:iron_furnace', 12)!;
    expect(a.stateKnown).toBe(false);
    expect(a.faces).toEqual(lookFor(app, 'examplemod:iron_furnace', 8)!.faces);
  });
  it('a blockstate with a single state (netherrack-like) is stateless: every meta looks the same, nothing to warn about', () => {
    const store = newStore();
    store.textures.set('m:rack', new Uint8Array(TILE * TILE * 4).fill(120));
    store.models.set('m:rack', { parent: 'block/cube_all', textures: { all: 'm:blocks/rack' } });
    store.blockstates.set('m:rack', { variants: { normal: { model: 'm:rack' } } });
    // Forge format: "inventory" is the item model, not a block state
    store.blockstates.set('m:forge', { forge_marker: 1, variants: { normal: [{ model: 'm:rack' }], inventory: [{ model: 'm:rack' }] } });
    store.blockstates.set('m:dir', { variants: { 'facing=north': { model: 'm:rack' }, 'facing=south': { model: 'm:rack', y: 180 } } });
    store.blockstates.set('m:prop', { forge_marker: 1, defaults: { model: 'm:rack' }, variants: { facing: { north: {}, south: { y: 180 } } } });
    const app = buildAppearance(store, 5, []);
    expect(lookFor(app, 'm:rack', 3)).toMatchObject({ stateKnown: false, stateless: true });
    expect(lookFor(app, 'm:forge', 0)!.stateless).toBe(true);
    expect(lookFor(app, 'm:dir', 0)!.stateless).toBe(false);
    expect(lookFor(app, 'm:prop', 0)!.stateless).toBe(false);
  });
  it('partly transparent textures (stained glass, ice, portal) are drawn blended; cut-out and opaque ones are not', () => {
    const store = newStore();
    const semi = new Uint8Array(TILE * TILE * 4);
    for (let k = 0; k < semi.length; k += 4) { semi[k] = 120; semi[k + 1] = 40; semi[k + 2] = 200; semi[k + 3] = 150; }
    const cut = new Uint8Array(TILE * TILE * 4);
    for (let k = 0; k < cut.length; k += 4) { cut[k + 1] = 200; cut[k + 3] = (k / 4) % 2 ? 255 : 0; }
    store.textures.set('m:semi', semi);
    store.textures.set('m:cut', cut);
    store.textures.set('m:solid', new Uint8Array(TILE * TILE * 4).fill(255));
    for (const n of ['semi', 'cut', 'solid']) {
      store.models.set(`m:${n}`, { parent: 'block/cube_all', textures: { all: `m:blocks/${n}` } });
      store.blockstates.set(`m:${n}`, { variants: { normal: { model: `m:${n}` } } });
    }
    const app = buildAppearance(store, 6, []);
    expect(lookFor(app, 'm:semi', 0)!.translucent).toBe(true);
    expect(lookFor(app, 'm:cut', 0)!.translucent).toBe(false);
    expect(lookFor(app, 'm:solid', 0)!.translucent).toBe(false);
  });
  it('faces referencing missing textures fall back to the representative texture; empty imports make no atlas', () => {
    const store = newStore();
    store.textures.set('m:side', new Uint8Array(TILE * TILE * 4).fill(200));
    store.blockstates.set('m:box', { variants: { normal: { model: 'm:box' } } });
    store.models.set('m:box', { parent: 'block/cube_bottom_top', textures: { side: 'm:blocks/side', top: 'm:blocks/missing', bottom: 'm:blocks/missing' } });
    const app = buildAppearance(store, 3, []);
    const f = facesOf(lookFor(app, 'm:box', 0)!.faces);
    expect(f.up).toBe(f.north);
    expect(buildAppearance(newStore(), 4, []).png).toBeNull();
  });
});

describe('real block looks: texture orientation on faces', () => {
  it('side faces upright and read left->right from outside; top face has north at the top', () => {
    const north = [0, 0, -1], south = [0, 0, 1], east = [1, 0, 0], west = [-1, 0, 0], up = [0, 1, 0];
    expect(cornerTexel(north, [0, 1, 0])).toEqual([1, 0]); // viewer north of the block sees x=0 on the right
    expect(cornerTexel(south, [0, 1, 1])).toEqual([0, 0]);
    expect(cornerTexel(east, [1, 0, 0])).toEqual([1, 1]);
    expect(cornerTexel(west, [0, 0, 0])).toEqual([0, 1]);
    expect(cornerTexel(up, [0, 1, 0])).toEqual([0, 0]);
    expect(faceIndexOf(north)).toBe(FACE_INDEX.north);
    expect(faceIndexOf(east)).toBe(FACE_INDEX.east);
    const [u0, v0, u1, v1] = atlasRect(65, 64, 2);
    expect(u0).toBeGreaterThan(1 / 64); expect(u1).toBeLessThan(2 / 64);
    expect(v0).toBeGreaterThan(0.5); expect(v1).toBeLessThan(1);
  });
});

// Real mod jar (the one installed on the local Forge test server). Skipped when it is not present.
const REAL_JAR = process.env.MC_TEST_MOD_JAR ?? path.resolve('test-env/forge-1.12.2/mods/BetterFurnacesReforged-1.12.2-1.5.5.jar');
describe.skipIf(!fs.existsSync(REAL_JAR))('real block looks: Better Furnaces Reforged 1.12.2-1.5.5 jar (not specially adapted)', () => {
  it('textures come from the real jar; the state is not claimed, every meta uses the default look', async () => {
    const store = newStore(), r = report();
    await importArchive(REAL_JAR, r, new Map(), store);
    const app = buildAppearance(store, 1);
    expect(app.mapped).toBe(0);
    expect(app.textured).toBeGreaterThan(0);
    for (const b of ['iron', 'gold', 'diamond']) {
      const l = lookFor(app, `betterfurnacesreforged:${b}_furnace`, 8)!;
      expect(l.stateKnown).toBe(false);
      expect(lookFor(app, `betterfurnacesreforged:${b}_furnace`, 9)!.faces).toEqual(l.faces);
    }
  });
});

// ---------------------------------------------------------------- vanilla meta mappings (real-server evidence)
describe('vanilla meta mappings: checked against the real Forge 1.12.2 server', () => {
  const ev = JSON.parse(fs.readFileSync(path.join(__dirname, '../fixtures/forge-1.12.2-meta-evidence.json'), 'utf8')) as {
    rows: { block: string; props: Record<string, string>; id: number; meta: number }[];
  };
  /** properties that are not stored in meta (server resets / neighbour-dependent) and not needed by the model */
  const NOT_IN_META = new Set(['triggered']);

  it('every recorded state decodes from the meta the server sent (187 states, 31 blocks)', () => {
    expect(ev.rows.length).toBeGreaterThanOrEqual(180);
    const bad: string[] = [];
    for (const r of ev.rows) {
      const m = findMapping(r.block);
      if (!m) { bad.push(`${r.block}: no mapping`); continue; }
      const d = m.decode(r.meta);
      for (const [k, v] of Object.entries(r.props)) {
        if (NOT_IN_META.has(k)) continue;
        if (d?.[k] !== v) bad.push(`${r.block} meta ${r.meta}: ${k}=${d?.[k]} (server: ${v})`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('only blocks with evidence are claimed; unobserved meta values decode to null (default look)', () => {
    const recorded = new Set(ev.rows.map((r) => r.block));
    for (const m of STATE_MAPPINGS) {
      if (m.test.source.includes(':')) continue; // mod blocks: javap evidence
      const names = m.registry ?? m.test.source.replace(/^\^\(|\)\$$/g, '').split('|');
      // at least one registry name of every vanilla mapping was placed on the real server
      expect(names.some((n) => recorded.has(n)), m.test.source).toBe(true);
      expect(m.evidence).toMatch(/真实 Forge 1\.12\.2 服务器/);
      if (m.file) expect(m.evidence).toMatch(/待导入原版客户端 jar 后验收/);
    }
    expect(findMapping('planks')!.decode(6)).toBeNull();
    expect(findMapping('stone')!.decode(7)).toBeNull();
    expect(findMapping('stone_slab')!.decode(2)).toBeNull(); // wood_old: not observed
    expect(findMapping('observer')!.decode(8)).toBeNull(); // powered bit: not observed
    expect(findMapping('furnace')!.decode(0)).toBeNull(); // vertical facing: not a real furnace state
    expect(findMapping('grass')).toBeUndefined();
    expect(findMapping('examplemod:wool')).toBeUndefined(); // namespaced names are never vanilla mappings
  });

  const lime = [80, 200, 40], quartzTop = [240, 235, 225], quartzSide = [200, 195, 190], stoneC = [128, 128, 128], graniteC = [150, 100, 80];
  const fill = (c: number[]) => { const a = new Uint8Array(TILE * TILE * 4); for (let i = 0; i < a.length; i += 4) a.set([...c, 255], i); return a; };
  function vanillaStore() {
    const store = newStore();
    store.textures.set('wool_colored_lime', fill(lime));
    store.blockstates.set('minecraft:lime_wool', { variants: { normal: { model: 'lime_wool' } } });
    store.models.set('minecraft:lime_wool', { parent: 'block/cube_all', textures: { all: 'blocks/wool_colored_lime' } });
    // white_wool.json deliberately missing
    store.textures.set('quartz_block_lines_top', fill(quartzTop));
    store.textures.set('quartz_block_lines', fill(quartzSide));
    store.blockstates.set('minecraft:quartz_column', { variants: { 'axis=y': { model: 'quartz_column' }, 'axis=z': { model: 'quartz_column', x: 90 }, 'axis=x': { model: 'quartz_column', x: 90, y: 90 } } });
    store.models.set('minecraft:quartz_column', { parent: 'block/cube_column', textures: { end: 'blocks/quartz_block_lines_top', side: 'blocks/quartz_block_lines' } });
    store.textures.set('stone', fill(stoneC));
    store.textures.set('stone_granite', fill(graniteC));
    store.blockstates.set('minecraft:stone', { variants: { normal: { model: 'stone' } } });
    store.models.set('minecraft:stone', { parent: 'block/cube_all', textures: { all: 'blocks/stone' } });
    store.blockstates.set('minecraft:granite', { variants: { normal: { model: 'granite' } } });
    store.models.set('minecraft:granite', { parent: 'block/cube_all', textures: { all: 'blocks/stone_granite' } });
    return store;
  }

  it('property-named files: wool meta 5 draws lime_wool.json; a missing white_wool.json gives no look (not lime)', () => {
    const app = buildAppearance(vanillaStore(), 1);
    const img = PNG.sync.read(app.png!);
    const l = lookFor(app, 'minecraft:wool', 5)!;
    expect(l.stateKnown).toBe(true);
    expect(atlasPixel(img, app.cols, l.faces[0]!, 4, 4)).toEqual([...lime, 255]);
    expect(lookFor(app, 'minecraft:wool', 0)).toBeNull(); // strict: fallback colour, never another colour's texture
    expect(lookFor(app, 'minecraft:carpet', 5)).toBeNull(); // lime_carpet.json not imported
  });

  it('quartz lines use quartz_column.json rotated by axis; stone variants read their own files', () => {
    const app = buildAppearance(vanillaStore(), 1);
    const img = PNG.sync.read(app.png!);
    const px = (t: number) => atlasPixel(img, app.cols, t, 4, 4);
    const y = facesOf(lookFor(app, 'quartz_block', 2)!.faces); // lines_y
    expect(px(y.up)).toEqual([...quartzTop, 255]);
    expect(px(y.north)).toEqual([...quartzSide, 255]);
    const z = facesOf(lookFor(app, 'quartz_block', 4)!.faces); // lines_z: ends face north/south
    expect(px(z.north)).toEqual([...quartzTop, 255]);
    expect(px(z.up)).toEqual([...quartzSide, 255]);
    const x = facesOf(lookFor(app, 'quartz_block', 3)!.faces); // lines_x: ends face east/west
    expect(px(x.east)).toEqual([...quartzTop, 255]);
    expect(lookFor(app, 'quartz_block', 0)).toBeNull(); // quartz_block.json not imported
    expect(px(lookFor(app, 'stone', 0)!.faces[0]!)).toEqual([...stoneC, 255]);
    expect(px(lookFor(app, 'stone', 1)!.faces[0]!)).toEqual([...graniteC, 255]); // granite, not the stone file's default
    expect(lookFor(app, 'stone', 3)).toBeNull(); // diorite.json not imported
  });
});

describe('player skin from an imported client jar (synthetic content)', () => {
  it('keeps the default skin (decoded + re-encoded) under the skin key; other entity textures and oversize images are ignored', async () => {
    // (round 28: vanilla MOB textures are kept too, for the 3D mob models - pig.png below; other entity textures are not)
    const d = tmp(); const f = path.join(d, 'client.jar');
    fs.writeFileSync(f, zip([
      { name: 'assets/minecraft/textures/entity/steve.png', data: png(64, 64, (x, y) => [x * 4, y * 4, 7, 255]) },
      { name: 'assets/minecraft/textures/entity/pig/pig.png', data: png(64, 32, () => [1, 2, 3, 255]) },
      { name: 'assets/minecraft/textures/entity/arrow.png', data: png(32, 32, () => [1, 2, 3, 255]) },
      { name: 'assets/othermod/textures/entity/steve.png', data: png(64, 64, () => [9, 9, 9, 255]) },
    ]));
    const store = newStore(), r = report();
    await importArchive(f, r, new Map(), store);
    expect([...store.gui.keys()]).toEqual(['minecraft:entity/steve', 'minecraft:entity/pig/pig']);
    const img = PNG.sync.read(store.gui.get('minecraft:entity/steve')!);
    expect([img.width, img.height]).toEqual([64, 64]);
    expect([...img.data.subarray((10 * 64 + 20) * 4, (10 * 64 + 20) * 4 + 4)]).toEqual([80, 40, 7, 255]);
    // a huge "skin" is refused by the same side limit as GUI images
    const f2 = path.join(d, 'big.jar');
    fs.writeFileSync(f2, zip([{ name: 'assets/minecraft/textures/entity/steve.png', data: png(2048, 16, () => [0, 0, 0, 255]) }]));
    const store2 = newStore();
    await importArchive(f2, report(), new Map(), store2);
    expect(store2.gui.size).toBe(0);
  });
});
