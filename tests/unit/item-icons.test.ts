// Inventory icons (round 26): item textures + item models from the importer, icon resolution (vanilla metadata
// models, item models, block items as isometric cubes, 1.7.10 mod icons by file name), on-demand PNG rendering and
// the built-in vanilla packs below every resource list.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { PNG } from 'pngjs';
import { describe, expect, it } from 'vitest';
import { importEntries, isAssetEntry } from '../../src/server/resources/importer';
import { buildAppearance, newStore } from '../../src/server/resources/appearance';
import { ItemIcons } from '../../src/server/resources/itemIcons';
import { ResourceLibrary } from '../../src/server/resources/library';
import type { ResourceReport } from '../../src/shared/messages';

const png = (r: number, g: number, b: number) => {
  const p = new PNG({ width: 16, height: 16 });
  for (let i = 0; i < 256; i++) { p.data[i * 4] = r; p.data[i * 4 + 1] = g; p.data[i * 4 + 2] = b; p.data[i * 4 + 3] = 255; }
  return PNG.sync.write(p);
};
const json = (o: unknown) => Buffer.from(JSON.stringify(o));
const report = (): ResourceReport => ({ status: 'running', source: 't', textures: 0, langEntries: 0, skipped: 0, errors: [], colors: {} });
const tile = (r: number, g: number, b: number) => { const t = new Uint8Array(1024); for (let i = 0; i < 256; i++) t.set([r, g, b, 255], i * 4); return t; };
const pixel = (buf: Buffer, x: number, y: number) => { const p = PNG.sync.read(buf); const i = (y * p.width + x) * 4; return [...p.data.subarray(i, i + 4)]; };

describe('item textures + item models are imported', () => {
  it('reads textures/items (capitals allowed, keys lower-cased) and models/item; other folders stay ignored', () => {
    const store = newStore();
    importEntries([
      ['assets/minecraft/textures/items/iron_ingot.png', png(200, 200, 200)],
      ['assets/ironchest/textures/items/copperIronUpgrade.png', png(180, 90, 30)],
      ['assets/minecraft/models/item/iron_ingot.json', json({ parent: 'item/generated', textures: { layer0: 'items/iron_ingot' } })],
      ['assets/minecraft/sounds/x.ogg', Buffer.from('OggS')],
    ], report(), new Map(), store);
    expect([...store.textures.keys()].sort()).toEqual(['ironchest:items/copperironupgrade', 'items/iron_ingot']);
    expect(store.itemModels!.get('minecraft:iron_ingot')).toEqual({ parent: 'item/generated', textures: { layer0: 'items/iron_ingot' } });
    expect(isAssetEntry('assets/mod/textures/item/gear.png')).toBe(true);
    expect(isAssetEntry('assets/mod/models/item/gear.json')).toBe(true);
    expect(isAssetEntry('assets/mod/sounds/x.ogg')).toBe(false);
  });

  it('renders valid item PNGs with bytes after IEND and still rejects damaged PNGs', () => {
    const store = newStore();
    const good = png(100, 150, 200);
    const trailing = Buffer.from('pack metadata');
    const damaged = Buffer.from(good);
    damaged[damaged.length - 1] ^= 1;
    const r = report();
    importEntries([
      ['assets/demo/textures/items/gear.png', Buffer.concat([good, trailing])],
      ['assets/demo/textures/items/broken.png', Buffer.concat([damaged, trailing])],
      ['assets/demo/models/item/gear.json', json({ parent: 'item/generated', textures: { layer0: 'demo:items/gear' } })],
    ], r, new Map(), store);
    const icons = new ItemIcons(store, null);
    expect(icons.icon('demo:gear', 0)).toBe('f:demo:items/gear');
    expect(pixel(icons.render('f:demo:items/gear')!, 10, 10)).toEqual([100, 150, 200, 255]);
    expect(store.textures.has('demo:items/broken')).toBe(false);
    expect(r.skipped).toBe(1);
  });
});

describe('icon resolution + rendering', () => {
  const store = () => {
    const s = newStore();
    s.textures.set('items/iron_ingot', tile(200, 200, 200));
    s.textures.set('items/dye_powder_blue', tile(30, 60, 200));
    s.textures.set('ironchest:items/copperironupgrade', tile(180, 90, 30));
    s.textures.set('othermod:items/biggear', tile(90, 90, 90));
    s.textures.set('dup:items/a_b', tile(1, 1, 1));
    s.textures.set('dup:items/ab', tile(2, 2, 2));
    s.textures.set('top', tile(0, 200, 0));
    s.textures.set('side', tile(100, 100, 100));
    s.textures.set('front', tile(200, 0, 0));
    s.itemModels!.set('minecraft:iron_ingot', { parent: 'item/generated', textures: { layer0: 'items/iron_ingot' } });
    s.itemModels!.set('minecraft:dye_blue', { parent: 'item/generated', textures: { layer0: 'items/dye_powder_blue' } });
    s.itemModels!.set('minecraft:skull_zombie', { parent: 'builtin/entity' });
    s.itemModels!.set('minecraft:furnace', { parent: 'block/orientable' });
    return s;
  };
  const icons = () => {
    const s = store();
    const app = buildAppearance(s, 1, undefined, [{ block: 'minecraft:furnace', meta: null, faces: { top: 'top', side: 'side', front: 'front' } }]);
    return new ItemIcons(s, app);
  };

  it('flat items from the item model, vanilla metadata models, 1.7.10 mod icons by file name', () => {
    const i = icons();
    expect(i.icon('minecraft:iron_ingot', 0)).toBe('f:items/iron_ingot');
    expect(i.icon('minecraft:dye', 4)).toBe('f:items/dye_powder_blue'); // dye metadata 4 = blue
    expect(i.icon('IronChest:copperIronUpgrade', 0)).toBe('f:ironchest:items/copperironupgrade');
    expect(i.icon('OtherMod:big_gear', 0)).toBe('f:othermod:items/biggear'); // ignoring case / "_"
    expect(i.icon('dup:ab', 0)).toBe('f:dup:items/ab'); // exact name wins
    expect(i.icon('dup:A_B_', 0)).toBeNull(); // two textures match ignoring "_": no guess
    expect(i.icon('minecraft:skull', 2)).toBeNull(); // entity-rendered, no texture
    expect(i.icon('nomod:nothing', 0)).toBeNull();
    const p = i.render('f:items/iron_ingot')!;
    expect(PNG.sync.read(p).width).toBe(32);
    expect(pixel(p, 5, 30)).toEqual([200, 200, 200, 255]);
    expect(i.render('f:items/not_handed_out')).toBeNull();
  });

  it('block items are drawn from the block look as an isometric cube (top, left = north/front, right = east)', () => {
    const i = icons();
    const k = i.icon('minecraft:furnace', 0)!;
    expect(k.startsWith('b:')).toBe(true);
    const p = i.render(k)!;
    expect(pixel(p, 16, 6)).toEqual([0, 200, 0, 255]); // top face
    expect(pixel(p, 6, 20)).toEqual([160, 0, 0, 255]); // front on the left, shaded 0.8
    expect(pixel(p, 26, 20)).toEqual([62, 62, 62, 255]); // side on the right, shaded 0.62
    expect(pixel(p, 1, 30)[3]).toBe(0); // transparent outside the cube
  });

  it('does not use blockstate appearances as icons for items absent from the block registry', () => {
    const s = store();
    const name = 'demo:material';
    const i = new ItemIcons(s, buildAppearance(s, 1, undefined, [{ block: name, meta: null, faces: { side: 'side' } }]));
    expect(i.icon(name, 128, true)).toMatch(/^b:/);
    expect(i.icon(name, 128, false)).toBeNull();
  });
});

describe('vanilla block items with per-metadata item models', () => {
  it('flowers / panes use their own item model, a block item without block look is drawn from its block model', () => {
    const s = newStore();
    s.textures.set('flower_houstonia', tile(250, 250, 250));
    s.textures.set('stone', tile(120, 120, 120));
    s.textures.set('items/totem', tile(220, 200, 60));
    s.itemModels!.set('minecraft:houstonia', { parent: 'item/generated', textures: { layer0: 'blocks/flower_houstonia' } });
    s.itemModels!.set('minecraft:stone_monster_egg', { parent: 'block/stone' });
    s.itemModels!.set('minecraft:totem', { parent: 'item/generated', textures: { layer0: 'items/totem' } });
    s.models.set('minecraft:stone', { parent: 'block/cube_all', textures: { all: 'blocks/stone' } });
    const i = new ItemIcons(s, buildAppearance(s, 1, undefined, []));
    expect(i.icon('minecraft:red_flower', 3)).toBe('f:flower_houstonia'); // red_flower 3 = azure bluet (houstonia)
    expect(i.icon('minecraft:totem_of_undying', 0)).toBe('f:items/totem');
    const k = i.icon('minecraft:monster_egg', 0)!; // stone monster egg: no block look, parent block model stone
    expect(k.startsWith('c:')).toBe(true);
    expect(pixel(i.render(k)!, 16, 6)).toEqual([120, 120, 120, 255]);
    expect(pixel(i.render(k)!, 26, 20)).toEqual([74, 74, 74, 255]); // right face shaded 0.62
  });
});

describe('vanilla chests (entity-rendered in vanilla)', () => {
  it('are drawn from the chest entity texture: lid top, lid + base front, lid + base side', () => {
    const p = new PNG({ width: 64, height: 64 });
    const fill = (u: number, v: number, w: number, h: number, c: number[]) => {
      for (let y = v; y < v + h; y++) for (let x = u; x < u + w; x++) p.data.set([...c, 255], (y * 64 + x) * 4);
    };
    fill(14, 0, 14, 14, [0, 200, 0]); // lid top
    fill(14, 14, 14, 5, [200, 0, 0]); // lid front
    fill(14, 33, 14, 10, [200, 0, 0]); // base front
    fill(0, 14, 14, 5, [0, 0, 200]); // lid side
    fill(0, 33, 14, 10, [0, 0, 200]); // base side
    const s = newStore();
    s.gui.set('minecraft:entity/chest/normal', PNG.sync.write(p));
    const i = new ItemIcons(s, null);
    const k = i.icon('minecraft:chest', 0)!;
    expect(k).toBe('k:minecraft:entity/chest/normal');
    expect(i.icon('minecraft:ender_chest', 0)).toBeNull(); // its texture is not there
    const r = i.render(k)!;
    expect(pixel(r, 16, 6)).toEqual([0, 200, 0, 255]);
    expect(pixel(r, 6, 24)).toEqual([160, 0, 0, 255]);
    expect(pixel(r, 26, 24)).toEqual([0, 0, 124, 255]);
    const st = newStore();
    importEntries([['assets/minecraft/textures/entity/chest/normal.png', PNG.sync.write(p)]], report(), new Map(), st);
    expect([...st.gui.keys()]).toEqual(['minecraft:entity/chest/normal']);
  });
});

describe('built-in packs', () => {
  const pack = (entries: Record<string, Buffer>) => zlib.gzipSync(JSON.stringify({ v: 1, entries: Object.fromEntries(Object.entries(entries).map(([k, v]) => [k, v.toString('base64')])) }));
  it('sit below every list in file name order, bring textures + Chinese names, and can be switched off', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'builtin-'));
    const bdir = path.join(base, 'builtin');
    fs.mkdirSync(bdir);
    fs.writeFileSync(path.join(bdir, '10-vanilla-1.7.10.json.gz'), pack({ 'assets/minecraft/textures/items/apple.png': png(10, 10, 10), 'assets/minecraft/lang/zh_cn.lang': Buffer.from('item.apple.name=苹果1.7\nitem.bread.name=面包\n') }));
    fs.writeFileSync(path.join(bdir, '20-vanilla-1.12.2.json.gz'), pack({ 'assets/minecraft/textures/items/apple.png': png(250, 20, 20), 'assets/minecraft/lang/zh_cn.lang': Buffer.from('item.apple.name=苹果\n') }));
    const lib = new ResourceLibrary(path.join(base, 'res'), { builtinDir: bdir });
    const prof = lib.profile('shared');
    expect(prof.builtin).toEqual(['vanilla-1.7.10', 'vanilla-1.12.2']);
    expect(prof.lang.get('item.apple.name')).toBe('苹果'); // 1.12.2 over 1.7.10
    expect(prof.lang.get('item.bread.name')).toBe('面包');
    expect(prof.stats.itemTextures).toBe(1);
    expect(prof.stats.textures).toBe(0);
    const k = prof.icons.icon('minecraft:apple', 0)!;
    expect(pixel(prof.icons.render(k)!, 0, 0)).toEqual([250, 20, 20, 255]);
    expect(new ResourceLibrary(path.join(base, 'res2')).profile('shared').builtin).toEqual([]);
  });
});
