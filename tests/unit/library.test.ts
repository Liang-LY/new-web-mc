import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { EmptyResourcePackError, MAX_PACKS, ResourceLibrary, SUBSET_FORMAT } from '../../src/server/resources/library';
import { importArchive } from '../../src/server/resources/importer';
import { lookFor } from '../../src/server/resources/appearance';
import { json, modJar, png, solid, zip } from '../helpers/archive';

// Persistent resource library: survives restarts, accumulates imports, shared vs isolated per-instance lists.
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'reslib-'));
function write(dir: string, name: string, data: Buffer) { const f = path.join(dir, name); fs.writeFileSync(f, data); return f; }
const hex = (rgb: number[]) => '#' + rgb.map((c) => c.toString(16).padStart(2, '0')).join('');
const RED = [200, 30, 30] as [number, number, number], BLUE = [30, 30, 200] as [number, number, number], GREEN = [30, 200, 30] as [number, number, number];

async function setup() {
  const root = tmp();
  const dir = path.join(root, 'resources');
  const a = write(root, 'alpha.jar', modJar('alpha', 'ore', RED, '阿尔法矿'));
  const b = write(root, 'beta.jar', modJar('beta', 'stone', BLUE, '贝塔石'));
  return { root, dir, a, b, lib: new ResourceLibrary(dir) };
}

describe('resource library', () => {
  it('preserves manual looks and switches for opaque legacy registry names on disk', () => {
    const dir = tmp();
    const lib = new ResourceLibrary(dir);
    const block = 'BiblioCraft:Typesetting Machine';
    const item = 'ProjRed|Exploration:projectred.exploration.athame';
    const look = { block, meta: null, faces: { side: 'minecraft:stone' } };
    lib.setManualLook(look);
    lib.setManualItem({ item, meta: 0, tex: 'minecraft:items/diamond' });
    lib.setAutoOff(block, 3, true);
    const reloaded = new ResourceLibrary(dir);
    expect(reloaded.manualLooks()).toContainEqual(look);
    expect(reloaded.manualItems()).toContainEqual({ item, meta: 0, tex: 'minecraft:items/diamond' });
    expect(reloaded.autoState().off).toContainEqual({ block, meta: 3 });
  });

  it('profile batch keeps the old snapshot until one idempotent release', async () => {
    const { lib, a, b } = await setup();
    await lib.importFile(a, 'alpha.jar', 'test', 'shared');
    const before = lib.profile('shared');
    const release = lib.beginProfileBatch();
    await lib.importFile(b, 'beta.jar', 'test', 'shared');
    expect(lib.profile('shared')).toBe(before);
    release();
    release();
    const after = lib.profile('shared');
    expect(after.version).toBeGreaterThan(before.version);
    expect(after.packIds).toHaveLength(2);
  });

  it('profile batch rolls back its nesting depth when snapshot prewarming throws', () => {
    const { lib } = { lib: new ResourceLibrary(tmp()) };
    const original = lib.profile.bind(lib);
    (lib as any).profile = () => { throw new Error('prewarm failed'); };
    expect(() => lib.beginProfileBatch()).toThrow('prewarm failed');
    (lib as any).profile = original;
    const release = lib.beginProfileBatch();
    release();
    expect(lib.profile('shared').version).toBeGreaterThan(0);
  });

  it('saves imports to disk: a new library on the same directory (= backend restart) needs no re-upload', async () => {
    const { dir, a, lib } = await setup();
    const r = await lib.importFile(a, 'alpha.jar', 'test', 'shared');
    expect(r.isNew).toBe(true);
    const before = lib.profile('shared');
    expect(before.colors['alpha:ore']).toBe(hex(RED));
    expect(before.appearance?.png).toBeTruthy();

    fs.rmSync(a); // the uploaded file is gone, like the temp upload after import
    const again = new ResourceLibrary(dir);
    expect(again.errors).toEqual([]);
    const p = again.profile('shared');
    expect(p.packIds).toEqual([r.pack.id]);
    expect(p.colors['alpha:ore']).toBe(hex(RED));
    expect(p.lang.get('tile.alpha.ore.name')).toBe('阿尔法矿');
    expect(p.stats.textured).toBe(1);
    expect(p.appearance?.png?.equals(before.appearance!.png!)).toBe(true);
    expect(again.packs()[0]).toMatchObject({ name: 'alpha.jar', textures: 1, langEntries: 1 });
  });

  it('stores only the asset subset (no class files), gzip, named by sha256', async () => {
    const { dir, a, lib } = await setup();
    const { pack } = await lib.importFile(a, 'alpha.jar', 'test', 'shared');
    expect(pack.id).toMatch(/^[0-9a-f]{64}$/);
    const saved = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(dir, 'packs', `${pack.id}.json.gz`))).toString()) as { entries: Record<string, string> };
    const names = Object.keys(saved.entries).sort();
    expect(names).toEqual(['assets/alpha/blockstates/ore.json', 'assets/alpha/lang/zh_cn.lang', 'assets/alpha/textures/blocks/ore.png']);
  });

  it('imports accumulate instead of replacing the previous one', async () => {
    const { a, b, lib } = await setup();
    await lib.importFile(a, 'alpha.jar', 't', 'shared');
    await lib.importFile(b, 'beta.jar', 't', 'shared');
    const p = lib.profile('shared');
    expect(p.packIds).toHaveLength(2);
    expect(p.colors['alpha:ore']).toBe(hex(RED));
    expect(p.colors['beta:stone']).toBe(hex(BLUE));
    expect(p.stats.textured).toBe(2);
    expect(p.lang.get('tile.beta.stone.name')).toBe('贝塔石');
  });

  it('later packs override earlier ones; move changes the priority and is persisted', async () => {
    const { root, dir, lib } = await setup();
    const red = write(root, 'red.zip', modJar('same', 'block', RED, '红'));
    const blue = write(root, 'blue.zip', modJar('same', 'block', BLUE, '蓝'));
    const r = await lib.importFile(red, 'red.zip', 't', 'shared');
    await lib.importFile(blue, 'blue.zip', 't', 'shared');
    expect(lib.profile('shared').colors['same:block']).toBe(hex(BLUE)); // newest import wins
    expect(lib.profile('shared').lang.get('tile.same.block.name')).toBe('蓝');
    const v1 = lib.profile('shared').version;
    lib.move('shared', r.pack.id, 1); // red -> higher priority
    const p = lib.profile('shared');
    expect(p.colors['same:block']).toBe(hex(RED));
    expect(p.version).toBeGreaterThan(v1); // new atlas URL for the pages
    lib.move('shared', r.pack.id, 1); // already on top: no-op
    expect(new ResourceLibrary(dir).profile('shared').colors['same:block']).toBe(hex(RED));
  });

  it('the same file imported twice is stored once and moved to the top', async () => {
    const { root, a, b, lib } = await setup();
    const first = await lib.importFile(a, 'alpha.jar', 't', 'shared');
    await lib.importFile(b, 'beta.jar', 't', 'shared');
    const copy = write(root, 'alpha-copy.jar', fs.readFileSync(a));
    const again = await lib.importFile(copy, 'alpha-copy.jar', 't', 'shared');
    expect(again.isNew).toBe(false);
    expect(again.pack.id).toBe(first.pack.id);
    expect(lib.packs()).toHaveLength(2);
    expect(lib.profile('shared').packIds.at(-1)).toBe(first.pack.id);
  });

  it('isolated instances have their own list; shared instances follow the shared list', async () => {
    const { root, a, lib } = await setup();
    await lib.importFile(a, 'alpha.jar', 't', 'shared');
    expect(lib.keyFor('i1')).toBe('shared'); // no entry = shared
    lib.setMode('i1', 'isolated');
    expect(lib.keyFor('i1')).toBe('inst:i1');
    expect(lib.profileFor('i1').packIds).toEqual([]); // switching alone does not copy anything
    const g = write(root, 'gamma.jar', modJar('gamma', 'glass', GREEN, '伽马'));
    await lib.importFile(g, 'gamma.jar', 't', lib.keyFor('i1'));
    expect(lib.profileFor('i1').colors['gamma:glass']).toBe(hex(GREEN));
    expect(lib.profileFor('i1').colors['alpha:ore']).toBeUndefined();
    expect(lib.profileFor('i2').colors['gamma:glass']).toBeUndefined(); // other instance: shared
    expect(lib.profile('shared').colors['gamma:glass']).toBeUndefined();
    expect(lib.profileFor('i2').colors['alpha:ore']).toBe(hex(RED));
    // back to shared keeps the isolated list for later
    lib.setMode('i1', 'shared');
    expect(lib.profileFor('i1').colors['alpha:ore']).toBe(hex(RED));
    lib.setMode('i1', 'isolated');
    expect(lib.profileFor('i1').colors['gamma:glass']).toBe(hex(GREEN));
  });

  it('instance initialisation: empty, or a copy of the shared list (later shared changes do not leak in)', async () => {
    const { a, b, lib } = await setup();
    await lib.importFile(a, 'alpha.jar', 't', 'shared');
    lib.reset('i1', 'shared');
    expect(lib.mode('i1')).toBe('isolated');
    expect(lib.profileFor('i1').colors['alpha:ore']).toBe(hex(RED));
    await lib.importFile(b, 'beta.jar', 't', 'shared');
    expect(lib.profileFor('i1').colors['beta:stone']).toBeUndefined();
    lib.reset('i1', 'empty');
    expect(lib.mode('i1')).toBe('isolated');
    expect(lib.profileFor('i1').packIds).toEqual([]);
    expect(lib.profile('shared').packIds).toHaveLength(2);
  });

  it('remove drops a pack from one list; files of packs no list uses are deleted', async () => {
    const { dir, a, b, lib } = await setup();
    const pa = (await lib.importFile(a, 'alpha.jar', 't', 'shared')).pack;
    const pb = (await lib.importFile(b, 'beta.jar', 't', 'shared')).pack;
    lib.reset('i1', 'shared');
    const file = (id: string) => path.join(dir, 'packs', `${id}.json.gz`);
    lib.remove('shared', pa.id);
    expect(lib.profile('shared').colors['alpha:ore']).toBeUndefined();
    expect(fs.existsSync(file(pa.id))).toBe(true); // i1 still uses it
    lib.forgetInstance('i1'); // instance deleted
    expect(fs.existsSync(file(pa.id))).toBe(false);
    expect(lib.packs().map((p) => p.id)).toEqual([pb.id]);
    expect(() => lib.remove('shared', pa.id)).toThrow();
    expect(new ResourceLibrary(dir).packs().map((p) => p.id)).toEqual([pb.id]);
  });

  it('a damaged or missing pack file is reported and the other packs still work', async () => {
    const { dir, a, b, lib } = await setup();
    const pa = (await lib.importFile(a, 'alpha.jar', 't', 'shared')).pack;
    const pb = (await lib.importFile(b, 'beta.jar', 't', 'shared')).pack;
    fs.writeFileSync(path.join(dir, 'packs', `${pa.id}.json.gz`), 'not gzip');
    fs.rmSync(path.join(dir, 'packs', `${pb.id}.json.gz`));
    const again = new ResourceLibrary(dir);
    const p = again.profile('shared');
    expect(p.errors).toHaveLength(2);
    expect(p.errors.join()).toContain('alpha.jar');
    expect(p.errors.join()).toContain('重新导入');
    expect(p.appearance).toBeNull();
    // re-importing repairs it
    const c = path.join(path.dirname(dir), 'beta2.jar');
    fs.writeFileSync(c, fs.readFileSync(b));
    const fixed = await again.importFile(c, 'beta.jar', 't', 'shared');
    expect(fixed.isNew).toBe(true);
    const q = again.profile('shared');
    expect(q.colors['beta:stone']).toBe(hex(BLUE));
    expect(q.errors).toHaveLength(1); // alpha still damaged
    expect(new ResourceLibrary(dir).profile('shared').colors['beta:stone']).toBe(hex(BLUE));
  });

  it('a damaged library.json is quarantined, reported, and the library starts empty', async () => {
    const { dir, a, lib } = await setup();
    await lib.importFile(a, 'alpha.jar', 't', 'shared');
    fs.writeFileSync(path.join(dir, 'library.json'), '{ broken');
    const again = new ResourceLibrary(dir);
    expect(again.errors.length).toBe(1);
    expect(again.packs()).toEqual([]);
    expect(fs.readdirSync(dir).some((f) => f.startsWith('library.json') && f !== 'library.json')).toBe(true);
  });

  it('library.json content is validated: bad ids / unknown packs / bad instance ids are dropped', async () => {
    const { dir, a, lib } = await setup();
    const { pack } = await lib.importFile(a, 'alpha.jar', 't', 'shared');
    const j = JSON.parse(fs.readFileSync(path.join(dir, 'library.json'), 'utf8'));
    j.packs.push({ id: '../../evil', name: 'x' }, { id: 'f'.repeat(64) + '/..', name: 'y' });
    j.shared.push('../../evil', 'a'.repeat(64));
    j.instances['../x'] = { mode: 'isolated', packs: [pack.id] };
    j.instances.ok = { mode: 'weird', packs: [pack.id, 'nope'] };
    fs.writeFileSync(path.join(dir, 'library.json'), JSON.stringify(j));
    const again = new ResourceLibrary(dir);
    expect(again.packs().map((p) => p.id)).toEqual([pack.id]);
    expect(again.profile('shared').packIds).toEqual([pack.id]);
    expect(again.mode('ok')).toBe('shared');
    expect(again.isValidKey('inst:../x')).toBe(false);
    expect(() => again.listIds('inst:../x')).toThrow();
    expect(() => again.setMode('../x', 'isolated')).toThrow();
  });

  it('an archive without usable assets or with only mcmod.info/recipes is auto-discarded and nothing is stored', async () => {
    const { root, dir, lib } = await setup();
    const f = write(root, 'code-only.jar', zip([{ name: 'a/B.class', data: Buffer.from([0xca, 0xfe]) }, { name: 'assets/x/sounds/i.ogg', data: Buffer.from('OggS') }]));
    await expect(lib.importFile(f, 'code-only.jar', 't', 'shared')).rejects.toThrow(/没有找到可用的资源/);
    const libOnly = write(root, 'api-only.jar', zip([
      { name: 'mcmod.info', data: Buffer.from(JSON.stringify([{ modid: 'apilib', name: 'API Lib' }])) },
      { name: 'assets/apilib/recipes/none.json', data: Buffer.from(JSON.stringify({ type: 'minecraft:crafting_shaped', result: { item: 'apilib:foo' }, key: { A: { item: 'minecraft:iron_ingot' } }, pattern: ['A'] })) },
    ]));
    await expect(lib.importFile(libOnly, 'api-only.jar', 't', 'shared')).rejects.toBeInstanceOf(EmptyResourcePackError);
    expect(lib.packs()).toEqual([]);
    expect(fs.existsSync(path.join(dir, 'packs')) ? fs.readdirSync(path.join(dir, 'packs')) : []).toEqual([]);
  });

  it('refuses new packs beyond the limit (re-importing a known pack still works)', async () => {
    const { root, dir, a, lib } = await setup();
    const known = await lib.importFile(a, 'alpha.jar', 't', 'shared');
    const j = JSON.parse(fs.readFileSync(path.join(dir, 'library.json'), 'utf8'));
    for (let i = 1; i < MAX_PACKS; i++) { const id = i.toString(16).padStart(64, '0'); j.packs.push({ ...known.pack, id, name: `p${i}` }); j.shared.push(id); }
    fs.writeFileSync(path.join(dir, 'library.json'), JSON.stringify(j));
    const full = new ResourceLibrary(dir);
    expect(full.packs()).toHaveLength(MAX_PACKS);
    const n = write(root, 'new.jar', modJar('nn', 'b', GREEN, 'n'));
    await expect(full.importFile(n, 'new.jar', 't', 'shared')).rejects.toThrow(/最多/);
    await expect(full.importFile(a, 'alpha.jar', 't', 'shared')).resolves.toMatchObject({ isNew: false });
  });
});

describe('resource library: subset format 3 (player skin)', () => {
  it('a pack saved before skins were kept (format 2) is stored again from the file on re-import, and is not flagged as old for GUI', async () => {
    const root = tmp();
    const dir = path.join(root, 'resources');
    const skin = png(64, 64, (x, y) => [x, y, 5, 255]);
    const a = write(root, 'client.jar', modJar('alpha', 'ore', RED, '阿尔法矿', [{ name: 'assets/minecraft/textures/entity/steve.png', data: skin }]));
    const lib = new ResourceLibrary(dir);
    const { pack } = await lib.importFile(a, 'client.jar', 't', 'shared');
    expect(lib.profile('shared').gui.has('minecraft:entity/steve')).toBe(true);
    // turn the saved copy into what an older backend wrote: format 2, no skin entry
    const gzFile = path.join(dir, 'packs', `${pack.id}.json.gz`);
    const saved = JSON.parse(zlib.gunzipSync(fs.readFileSync(gzFile)).toString()) as { v: number; entries: Record<string, string> };
    delete saved.entries['assets/minecraft/textures/entity/steve.png'];
    fs.writeFileSync(gzFile, zlib.gzipSync(JSON.stringify(saved)));
    const libFile = path.join(dir, 'library.json');
    const lj = JSON.parse(fs.readFileSync(libFile, 'utf8'));
    lj.packs[0].format = 2;
    fs.writeFileSync(libFile, JSON.stringify(lj));
    const old = new ResourceLibrary(dir);
    expect(old.profile('shared').gui.has('minecraft:entity/steve')).toBe(false);
    expect(old.profile('shared').oldFormat).toBe(0); // has GUI textures already: no "re-import for GUI" warning
    const again = await old.importFile(a, 'client.jar', 't', 'shared');
    expect(again.isNew).toBe(true);
    expect(old.profile('shared').gui.has('minecraft:entity/steve')).toBe(true);
    expect(old.profile('shared').packIds).toEqual([pack.id]); // same pack, not a duplicate
    expect(old.profile('shared').stats).toMatchObject({ blockMatchHit: 1, blockMatchTotal: 1 });
  });
});

describe('resource library: Round 3 variant expansion & vanilla texture refs', () => {
  it('keeps SUBSET_FORMAT at 5', () => {
    expect(SUBSET_FORMAT).toBe(5);
  });

  it('expands named non-directional blockstate variants (Forge property maps & vanilla variants) without overwriting exact keys or expanding flags', async () => {
    const root = tmp();
    const dir = path.join(root, 'resources');
    const jar = write(root, 'variants.jar', zip([
      { name: 'assets/vmod/textures/blocks/alloy_steel.png', data: solid(120, 120, 130) },
      { name: 'assets/vmod/textures/blocks/alloy_gold.png', data: solid(220, 190, 40) },
      { name: 'assets/vmod/textures/blocks/ore_copper.png', data: solid(180, 90, 40) },
      { name: 'assets/vmod/textures/blocks/ore_tin.png', data: solid(200, 210, 220) },
      { name: 'assets/vmod/textures/blocks/ore_tin_alt.png', data: solid(190, 200, 210) },
      // Forge marker blockstate with axis (skipped) + variant (expanded)
      { name: 'assets/vmod/blockstates/alloy_block.json', data: json({
        forge_marker: 1,
        defaults: { model: 'cube_all' },
        variants: {
          axis: { y: {}, x: { x: 90 } },
          variant: {
            steel: { textures: { all: 'vmod:blocks/alloy_steel' } },
            gold: { textures: { all: 'vmod:blocks/alloy_gold' } },
          },
        },
      }) },
      // Vanilla blockstate with facing + type, plus an exact blockstate that must NOT be overwritten
      { name: 'assets/vmod/blockstates/ore.json', data: json({
        variants: {
          'facing=south,type=copper': { model: 'cube_all', textures: { all: 'vmod:blocks/ore_copper' } },
          'facing=north,type=copper': { model: 'cube_all', textures: { all: 'vmod:blocks/ore_copper' } },
          'type=tin': { model: 'cube_all', textures: { all: 'vmod:blocks/ore_tin_alt' } },
        },
      }) },
      { name: 'assets/vmod/blockstates/ore_tin.json', data: json({
        variants: { normal: { model: 'cube_all', textures: { all: 'vmod:blocks/ore_tin' } } },
      }) },
      // Layered ore model (vanilla stone base + mod ore overlay): mod overlay must beat vanilla stone
      { name: 'assets/vmod/models/block/cube_overlayed.json', data: json({
        elements: [
          { from: [0, 0, 0], to: [16, 16, 16], faces: { up: { texture: '#base' }, down: { texture: '#base' }, north: { texture: '#base' }, east: { texture: '#base' } } },
          { from: [0, 0, 0], to: [16, 16, 16], faces: { up: { texture: '#overlay' }, down: { texture: '#overlay' }, north: { texture: '#overlay' }, east: { texture: '#overlay' } } },
        ],
      }) },
      { name: 'assets/vmod/blockstates/ore_boron.json', data: json({
        variants: { normal: { model: 'vmod:ore_boron' } },
      }) },
      { name: 'assets/vmod/models/block/ore_boron.json', data: json({
        parent: 'vmod:block/cube_overlayed',
        textures: { base: 'minecraft:blocks/stone', overlay: 'vmod:blocks/ore_copper' },
      }) },
      { name: 'assets/vmod/lang/en_us.lang', data: Buffer.from([
        'tile.vmod.alloy_block.steel.name=Steel Alloy Block',
        'tile.vmod.alloy_block.gold.name=Gold Alloy Block',
        'tile.vmod.ore.copper.name=Copper Ore',
        'tile.vmod.ore_tin.name=Tin Ore',
        'tile.vmod.ore_boron.name=Boron Ore',
      ].join('\n')) },
    ]));
    const lib = new ResourceLibrary(dir);
    await lib.importFile(jar, 'variants.jar', 't', 'shared');
    const prof = lib.profile('shared');
    expect(prof.matcher.match('vmod:alloy_block_steel', 0, 'block')?.faces).toMatchObject({ side: 'vmod:alloy_steel' });
    expect(prof.matcher.match('vmod:alloy_block_gold', 0, 'block')?.faces).toMatchObject({ side: 'vmod:alloy_gold' });
    expect(prof.matcher.match('vmod:ore_copper', 0, 'block')?.faces).toMatchObject({ side: 'vmod:ore_copper' });
    // Exact blockstate ore_tin keeps its own texture instead of being overwritten by ore.json's type=tin
    expect(prof.matcher.match('vmod:ore_tin', 0, 'block')?.faces).toMatchObject({ side: 'vmod:ore_tin' });
    // Layered ore prefers mod overlay over vanilla stone base
    expect(prof.matcher.match('vmod:ore_boron', 0, 'block')?.faces).toEqual({
      top: 'vmod:ore_copper', bottom: 'vmod:ore_copper', front: 'vmod:ore_copper', side: 'vmod:ore_copper',
    });
    // Directional property `axis` / `facing` was NOT expanded into bogus variants
    expect(prof.matcher.match('vmod:alloy_block_y', 0, 'block')).toBeNull();
    expect(prof.matcher.match('vmod:ore_north', 0, 'block')).toBeNull();
  });

  it('allows non-minecraft models referencing vanilla textures even without builtin vanilla loaded, without breaking appearance/icons', async () => {
    const root = tmp();
    const dir = path.join(root, 'resources');
    const jar = write(root, 'cfm-like.jar', zip([
      { name: 'assets/cfm/textures/blocks/mesh.png', data: solid(100, 100, 100) },
      { name: 'assets/cfm/blockstates/table_oak.json', data: json({
        variants: { normal: { model: 'cfm:table_oak' } },
      }) },
      { name: 'assets/cfm/models/block/table_oak.json', data: json({
        parent: 'block/cube_all',
        textures: { all: 'minecraft:blocks/planks_oak' },
      }) },
      { name: 'assets/cfm/models/item/table_oak.json', data: json({
        parent: 'item/generated',
        textures: { layer0: 'blocks/planks_oak' },
      }) },
      { name: 'assets/cfm/lang/en_us.lang', data: Buffer.from([
        'tile.table_oak.name=Oak Table',
        'item.table_oak.name=Oak Table',
      ].join('\n')) },
    ]));
    const lib = new ResourceLibrary(dir); // no builtinDir -> store.textures lacks 'planks_oak'
    await lib.importFile(jar, 'cfm-like.jar', 't', 'shared');
    const prof = lib.profile('shared');
    expect(prof.matcher.match('cfm:table_oak', 0, 'block')?.faces).toMatchObject({ side: 'planks_oak' });
    expect(prof.matcher.match('cfm:table_oak', 0, 'item')?.itemTexture).toBe('planks_oak');
    // Rendering without vanilla pack stays safe (no missing-tile crash)
    expect(() => lookFor(prof.appearance, 'cfm:table_oak', 0)).not.toThrow();
    expect(prof.icons.icon('cfm:table_oak', 0, false)).toBeNull();
  });

  it('isolates large lang-only CFPA packs from denominator inflation while applying excludedMods', async () => {
    const root = tmp();
    const dir = path.join(root, 'resources');
    try {
      const alphaJar = write(root, 'alpha.jar', zip([
        { name: 'assets/alpha/textures/blocks/ore.png', data: solid(200, 30, 30) },
        { name: 'assets/alpha/blockstates/ore.json', data: json({ variants: { normal: { model: 'alpha:ore' } } }) },
        { name: 'assets/alpha/models/block/ore.json', data: json({ parent: 'block/cube_all', textures: { all: 'alpha:blocks/ore' } }) },
        { name: 'assets/alpha/lang/en_us.lang', data: Buffer.from('tile.alpha.ore.name=Alpha Ore\n') },
      ]));
      const betaJar = write(root, 'beta.jar', zip([
        { name: 'assets/beta/textures/blocks/stone.png', data: solid(30, 30, 200) },
        { name: 'assets/beta/lang/en_us.lang', data: Buffer.from('tile.beta.stone.name=Beta Stone\n') },
      ]));
      // Simulate an untrimmed CFPA pack containing installed mods + 6 uninstalled mods + vanilla zh_cn
      const bigLangZip = write(root, 'cfpa-full.zip', zip([
        { name: 'assets/minecraft/lang/zh_cn.lang', data: Buffer.from('item.ingotIron.name=铁锭\n') },
        { name: 'assets/alpha/lang/zh_cn.lang', data: Buffer.from('tile.alpha.ore.name=阿尔法矿\n') },
        { name: 'assets/beta/lang/zh_cn.lang', data: Buffer.from('tile.beta.stone.name=贝塔石\n') },
        { name: 'assets/unused1/lang/zh_cn.lang', data: Buffer.from('tile.unused1.a.name=未安装1\n') },
        { name: 'assets/unused2/lang/zh_cn.lang', data: Buffer.from('tile.unused2.a.name=未安装2\n') },
        { name: 'assets/unused3/lang/zh_cn.lang', data: Buffer.from('tile.unused3.a.name=未安装3\n') },
        { name: 'assets/unused4/lang/zh_cn.lang', data: Buffer.from('tile.unused4.a.name=未安装4\n') },
        { name: 'assets/unused5/lang/zh_cn.lang', data: Buffer.from('tile.unused5.a.name=未安装5\n') },
        { name: 'assets/unused6/lang/zh_cn.lang', data: Buffer.from('tile.unused6.a.name=未安装6\n') },
      ]));

      const lib = new ResourceLibrary(dir);
      await lib.importFile(alphaJar, 'alpha.jar', 't', 'shared');
      await lib.importFile(betaJar, 'beta.jar', 't', 'shared');
      const before = lib.profile('shared');
      expect(before.stats.blockMatchTotal).toBe(2);

      const { pack } = await lib.importFile(bigLangZip, 'cfpa-full.zip', 't', 'shared');
      expect(pack.langOnly).toBe(true);
      const after = lib.profile('shared');
      // Denominator stays clean (no unused1..unused6 pollution!) while installed mods + vanilla get Chinese
      expect(after.stats.blockMatchTotal).toBe(2);
      expect(after.stats.vanillaZh).toBe(true);
      expect(after.lang.get('tile.alpha.ore.name')).toBe('阿尔法矿');
      expect(after.lang.get('tile.beta.stone.name')).toBe('贝塔石');
      expect(after.lang.has('tile.unused1.a.name')).toBe(false);

      // Excluding beta reverts beta back to its native en_us string while keeping alpha in Chinese
      lib.setI18nConfig({ excludeMods: ['beta'] });
      const excluded = lib.profile('shared');
      expect(excluded.lang.get('tile.alpha.ore.name')).toBe('阿尔法矿');
      expect(excluded.lang.get('tile.beta.stone.name')).toBe('Beta Stone');

      // importArchive with onlyDomains/onlyZh trims directly on disk
      const report = { status: 'running' as const, source: 'trim', textures: 0, langEntries: 0, skipped: 0, errors: [], colors: {} };
      const keep = new Map<string, Buffer>();
      const trimLang = new Map<string, string>();
      await importArchive(bigLangZip, report, trimLang, undefined, keep, undefined, undefined, {
        onlyZh: true,
        onlyDomains: new Set(['alpha', 'minecraft']),
      });
      expect([...keep.keys()].sort()).toEqual(['assets/alpha/lang/zh_cn.lang', 'assets/minecraft/lang/zh_cn.lang']);
      expect(report.skipped).toBe(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
