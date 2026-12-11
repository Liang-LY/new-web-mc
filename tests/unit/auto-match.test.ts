// Automatic matching of mod names/textures (round 27, modMatch.ts): the correlations found in real 1.7.10 mods
// (Iron Chests 6.0.62 file names below are the real ones), the importer data it needs (lang keys per domain,
// mcmod.info, block textures with capitals), and how names, block looks, inventory icons and the user's switches use it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ModMatcher, coreName } from '../../src/server/resources/modMatch';
import { importEntries, isAssetEntry, mcmodIds, newImportMeta } from '../../src/server/resources/importer';
import { buildAppearance, lookFor, newStore } from '../../src/server/resources/appearance';
import { NameResolver } from '../../src/server/resources/names';
import { ResourceLibrary, SUBSET_FORMAT } from '../../src/server/resources/library';
import { ItemRegistry } from '../../src/server/world/blocks';
import type { ResourceReport } from '../../src/shared/messages';
import { json, solid, zip } from '../helpers/archive';

const TYPES = ['IRON', 'GOLD', 'DIAMOND', 'COPPER', 'SILVER', 'CRYSTAL', 'OBSIDIAN', 'DIRTCHEST9000'];
const ZH_TYPES = ['铁箱子', '金箱子', '钻石箱子', '铜箱子', '银箱子', '水晶箱子', '黑曜石箱子', '泥箱子9000!'];
const UPGRADES = ['ironGoldUpgrade', 'goldDiamondUpgrade', 'copperSilverUpgrade', 'silverGoldUpgrade', 'copperIronUpgrade', 'diamondCrystalUpgrade', 'woodIronUpgrade', 'woodCopperUpgrade', 'diamondObsidianUpgrade'];
const UP_KEYS = ['IRONGOLD', 'GOLDDIAMOND', 'COPPERSILVER', 'SILVERGOLD', 'COPPERIRON', 'DIAMONDCRYSTAL', 'WOODIRON', 'WOODCOPPER', 'DIAMONDOBSIDIAN'];
const ZH_UP = ['升级：铁>金', '升级：金>钻石', '升级：铜>银', '升级：银>金', '升级：铜>铁', '升级：钻石>水晶', '升级：木>铁', '升级：木>铜', '升级：钻石>黑曜石'];
const EN_LANG = [...TYPES.map((t, i) => `tile.ironchest:${t}.name=${['Iron', 'Gold', 'Diamond', 'Copper', 'Silver', 'Crystal', 'Obsidian'][i] ?? 'DirtChest 9000!'} Chest`), '',
  ...UP_KEYS.map((k) => `item.ironchest:${k}.name=${k} Upgrade`), '', 'book.ironchest:dirtchest9000.title=How to use your DirtChest 9000!'].join('\n');
const ZH_LANG = [...TYPES.map((t, i) => `tile.ironchest:${t}.name=${ZH_TYPES[i]}`), ...UP_KEYS.map((k, i) => `item.ironchest:${k}.name=${ZH_UP[i]}`)].join('\n');
const BLOCK = 'IronChest:BlockIronChest';

/** the resource entries of ironchest-1.7.10-6.0.62.742-universal.jar that matter here (real names, solid colours) */
function ironChestEntries(): [string, Buffer][] {
  const out: [string, Buffer][] = [['mcmod.info', json([{ modid: 'IronChest', name: 'Iron Chest', version: '6.0.62.742' }])]];
  TYPES.forEach((t, i) => { for (const f of ['top', 'front', 'side']) out.push([`assets/ironchest/textures/blocks/${t.toLowerCase()}_${f}.png`, solid(10 + i * 20, f === 'top' ? 200 : 100, f === 'front' ? 50 : 0)]); });
  UPGRADES.forEach((u, i) => out.push([`assets/ironchest/textures/items/${u}.png`, solid(250, i * 25, 0)]));
  out.push(['assets/ironchest/textures/model/ironchest.png', solid(1, 2, 3)], ['assets/ironchest/lang/en_US.lang', Buffer.from(EN_LANG)], ['assets/ironchest/lang/zh_CN.lang', Buffer.from(ZH_LANG)]);
  return out;
}
const report = (): ResourceReport => ({ status: 'running', source: 't', textures: 0, langEntries: 0, skipped: 0, errors: [], colors: {} });
function parse(entries: [string, Buffer][]) {
  const store = newStore(), lang = new Map<string, string>(), meta = newImportMeta();
  importEntries(entries, report(), lang, store, new Set(), meta);
  return { store, lang, meta };
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'automatch-'));

describe('importer data for matching', () => {
  it('keeps lang keys per asset domain in file order, mcmod.info mod ids, and 1.7.10 block textures with capitals', () => {
    const { store, lang, meta } = parse([...ironChestEntries(), ['assets/mekanism/textures/blocks/SteelCasing.png', solid(9, 9, 9)]]);
    expect(meta.langDomains.get('ironchest')!.slice(0, 3)).toEqual(['tile.ironchest:IRON.name', 'tile.ironchest:GOLD.name', 'tile.ironchest:DIAMOND.name']);
    expect(meta.langDomains.get('ironchest')!.length).toBe(18); // 8 tiles + 9 items + 1 book key, each once (en + zh)
    expect(meta.modIds).toEqual(['IronChest']);
    expect([...meta.domains].sort()).toEqual(['ironchest', 'mekanism']);
    expect(lang.get('tile.ironchest:GOLD.name')).toBe('金箱子');
    expect(store.textures.has('mekanism:steelcasing')).toBe(true); // capitals: accepted, key lower-cased
    expect(store.textures.has('ironchest:items/irongoldupgrade')).toBe(true);
    expect(isAssetEntry('mcmod.info')).toBe(true);
    expect(isAssetEntry('assets/ironchest/textures/model/ironchest.png')).toBe(false);
  });

  it('mcmod.info: both formats, junk ignored', () => {
    expect(mcmodIds(json({ modListVersion: 2, modList: [{ modid: 'TConstruct' }, { modid: 'TConstruct' }, { modid: 'bad id!' }] }))).toEqual(['TConstruct']);
    expect(mcmodIds(Buffer.from('not json'))).toEqual([]);
    expect(mcmodIds(json({ modid: 'x' }))).toEqual([]);
  });
});

describe('ModMatcher on the Iron Chests files', () => {
  const make = (extra: Partial<ConstructorParameters<typeof ModMatcher>[0]> = {}) => {
    const { store, lang, meta } = parse(ironChestEntries());
    return new ModMatcher({ lang, langDomains: meta.langDomains, textures: store.textures.keys(), ...extra });
  };

  it('upgrade items: registry name = item texture, lang key = registry name without the "Upgrade" every upgrade has', () => {
    const m = make();
    UPGRADES.forEach((u, i) => {
      expect(m.match(`IronChest:${u}`, 0, 'item')).toEqual({
        key: `item.ironchest:${UP_KEYS[i]}.name`, name: ZH_UP[i], faces: null, itemTexture: `ironchest:items/${u.toLowerCase()}`, how: 'pattern',
      });
    });
  });

  it('the block named like the mod: metadata n = n-th tile key in lang-file order (a guess), textures by the same name', () => {
    const m = make();
    TYPES.forEach((t, meta) => {
      const r = m.match(BLOCK, meta, 'block')!;
      const b = t.toLowerCase();
      expect(r).toMatchObject({ name: ZH_TYPES[meta], how: 'guess', faces: { top: `ironchest:${b}_top`, front: `ironchest:${b}_front`, side: `ironchest:${b}_side` } });
    });
    expect(m.match(BLOCK, 8, 'block')).toBeNull(); // no 9th key
    expect(m.match(BLOCK, null, 'block')).toBeNull(); // families need a metadata
    expect(m.atlasTextures()).toHaveLength(24);
  });

  it('manual looks name the block through their textures; switched-off entries and "off" get nothing automatic', () => {
    const manual = [{ block: BLOCK, meta: 3, faces: { top: 'ironchest:gold_top', side: 'ironchest:gold_side' } }];
    const m = make({ manual, off: [{ block: BLOCK, meta: 5 }, { block: 'IronChest:woodIronUpgrade', meta: null }] });
    expect(m.manualName(BLOCK, 3)).toBe('金箱子'); // the user said meta 3 looks like gold: its name follows
    expect(m.manualName(BLOCK, 4)).toBeNull();
    expect(m.match(BLOCK, 5, 'block')).toBeNull();
    expect(m.match(BLOCK, 5, 'block', true)!.name).toBe('水晶箱子'); // peek: what it would be
    expect(m.match('IronChest:woodIronUpgrade', 0, 'item')).toBeNull();
    expect(m.isOff('IronChest:woodIronUpgrade', 7)).toBe(true);
    expect(make({ enabled: false }).match(BLOCK, 1, 'block')).toBeNull();
  });
});

describe('ModMatcher: generic rules', () => {
  const lang = (lines: string[]) => new Map(lines.map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)] as [string, string]));
  const matcher = (domain: string, lines: string[], textures: string[], modDomains?: Map<string, string[]>) => {
    const l = lang(lines);
    return new ModMatcher({ lang: l, langDomains: new Map([[domain, [...l.keys()]]]), textures, modDomains });
  };

  it('generic words are ignored at either end of a name', () => {
    expect(coreName('BlockIronChest')).toBe('ironchest');
    expect(coreName('oreBlock')).toBe('ore');
    expect(coreName('tile.BlockController')).toBe('controller');
    expect(coreName('Block')).toBe('block');
  });

  it('uses the full registry path when several texture folders have the same base name', () => {
    const m = matcher('demo', [], ['demo:machine/startup_top', 'demo:machine/startup_side', 'demo:decor/startup', 'demo:items/tools/gear', 'demo:items/parts/gear']);
    expect(m.match('demo:machine/startup', 0, 'block')?.faces).toEqual({ top: 'demo:machine/startup_top', side: 'demo:machine/startup_side' });
    expect(m.match('demo:decor/startup', 0, 'block')?.faces).toEqual({ side: 'demo:decor/startup' });
    expect(m.match('demo:startup', 0, 'block')).toBeNull();
    expect(m.match('demo:parts/gear', 0, 'item')?.itemTexture).toBe('demo:items/parts/gear');
  });

  it('exact names, families tile.<Family>.<X> (by file order), per-family patterns, lower-cased capital textures', () => {
    const m = matcher('mekanism', [
      'tile.BasicBlock.OsmiumBlock.name=锇块', 'tile.BasicBlock.BronzeBlock.name=青铜块', 'tile.BasicBlock.RefinedObsidian.name=精致黑曜石',
      'item.EnrichedAlloy.name=强化合金', 'tile.PlasticBlock.name=塑料块',
    ], ['mekanism:osmiumblock', 'mekanism:bronzeblock', 'mekanism:refinedobsidian', 'mekanism:plasticblock', 'mekanism:items/enrichedalloy']);
    expect(m.match('Mekanism:BasicBlock', 1, 'block')).toMatchObject({ name: '青铜块', how: 'guess', faces: { side: 'mekanism:bronzeblock' } });
    expect(m.match('Mekanism:PlasticBlock', 0, 'block')).toMatchObject({ name: '塑料块', how: 'exact', faces: { side: 'mekanism:plasticblock' } });
    expect(m.match('Mekanism:EnrichedAlloy', 0, 'item')).toMatchObject({ name: '强化合金', how: 'exact', itemTexture: 'mekanism:items/enrichedalloy' });
    expect(m.match('Mekanism:BasicBlock', 3, 'block')).toBeNull();
  });

  it('a mod id different from its asset domain is linked by mcmod.info; "compressed_<name>" learned inside the family', () => {
    const lines = ['StorageMetals.Cobalt.name=钴块', 'StorageMetals.Ardite.name=阿迪特块', 'StorageMetals.AlBrass.name=铝黄铜块',
      'item.tconstruct.Materials.CobaltIngot.name=钴锭', 'item.tconstruct.Materials.ArditeIngot.name=阿迪特锭'];
    const textures = ['tinker:compressed_cobalt', 'tinker:compressed_ardite', 'tinker:compressed_alubrass',
      'tinker:items/materials/material_cobaltingot', 'tinker:items/materials/material_arditeingot'];
    expect(matcher('tinker', lines, textures).match('TConstruct:StorageMetals', 0, 'block')).toBeNull(); // no link to "tinker"
    const m = matcher('tinker', lines, textures, new Map([['tconstruct', ['tinker']]]));
    expect(m.match('TConstruct:StorageMetals', 1, 'block')).toMatchObject({ name: '阿迪特块', how: 'guess', faces: { side: 'tinker:compressed_ardite' } });
    expect(m.match('TConstruct:StorageMetals', 2, 'block')).toMatchObject({ name: '铝黄铜块', faces: null }); // AlBrass vs alubrass: no texture
    expect(m.match('TConstruct:Materials', 0, 'item')).toMatchObject({ name: '钴锭', how: 'guess', itemTexture: 'tinker:items/materials/material_cobaltingot' }); // "material_<name>" x2
  });

  it('no guess when names are ambiguous; a block never takes an item.* name; vanilla names are never matched', () => {
    const m = matcher('foo', ['tile.foo.x_y.name=甲', 'tile.foo.xy.name=乙', 'item.foo.manual.smeltery.name=冶炼手册'], ['foo:x_y', 'foo:xy', 'foo:items/manual_smeltery']);
    expect(m.match('foo:xy', 0, 'block')).toBeNull();
    expect(m.match('foo:smeltery', 0, 'block')).toBeNull();
    expect(m.match('minecraft:stone', 0, 'block')).toBeNull();
  });

  it('does not turn the language order of a large item family into metadata', () => {
    const keys = Array.from({ length: 130 }, (_, i) => `item.demo.material.variant${i}.name=材料 ${i}`);
    const m = matcher('demo', keys, ['demo:items/variant128']);
    expect(m.match('demo:material', 128, 'item')).toBeNull();
    expect(m.match('demo:material', 5, 'item')).toBeNull();
    expect(m.variantCount('demo:material', 'item')).toBe(1);
  });
});

describe('names, looks, icons and switches use the matcher', () => {
  const setup = (opts: { manual?: { block: string; meta: number | null; faces: Record<string, string> }[]; off?: { block: string; meta: number | null }[] } = {}) => {
    const { store, lang, meta } = parse(ironChestEntries());
    const matcher = new ModMatcher({ lang, langDomains: meta.langDomains, textures: store.textures.keys(), manual: opts.manual, off: opts.off });
    const app = buildAppearance(store, 1, undefined, opts.manual ?? [], matcher);
    return { store, lang, matcher, app };
  };

  it('lookFor: automatic faces (marked), manual looks win, switched-off metadata stays without look', () => {
    const iron = { top: 'ironchest:iron_top', side: 'ironchest:iron_side', front: 'ironchest:iron_front' };
    const { app } = setup({ manual: [{ block: BLOCK, meta: 1, faces: iron }], off: [{ block: BLOCK, meta: 2 }] });
    const iron0 = lookFor(app, BLOCK, 0)!;
    expect(iron0.auto).toBe('guess');
    expect(new Set(iron0.faces).size).toBe(3); // top, front, side
    const manual = lookFor(app, BLOCK, 1)!;
    expect(manual.auto).toBeUndefined();
    expect(manual.faces).toEqual(iron0.faces); // meta 0 is iron by the guess, meta 1 iron by the user
    expect(lookFor(app, BLOCK, 2)).toBeNull();
    expect(lookFor(app, BLOCK, 3)!.faces).not.toEqual(iron0.faces);
    expect(lookFor(app, 'Other:Thing', 0)).toBeNull();
    expect(app.texTile!.size).toBe(24);
  });

  it('NameResolver: exact lang first, then the manual look, then automatic matching (how is reported)', () => {
    const { lang, matcher } = setup({ manual: [{ block: BLOCK, meta: 1, faces: { side: 'ironchest:obsidian_side' } }] });
    const r = new NameResolver(lang, matcher);
    expect(r.modInfo(BLOCK, 'block', 1)).toEqual({ name: '黑曜石箱子', how: 'manual' });
    expect(r.modInfo(BLOCK, 'block', 2)).toEqual({ name: '钻石箱子', how: 'guess' });
    expect(r.modInfo('IronChest:copperIronUpgrade', 'item', 0)).toEqual({ name: '升级：铜>铁', how: 'pattern' });
    expect(r.mod(BLOCK, 'block')).toBeNull(); // no metadata: no variant guess
    expect(new NameResolver(lang).mod(BLOCK, 'block', 1)).toBeNull(); // without a matcher: as before
  });

  it('item registry: block items take tile names and are flagged as guesses; plain items get item names and icons', () => {
    const { lang, matcher } = setup();
    const items = new ItemRegistry('1.7.10');
    items.names = new NameResolver(lang, matcher);
    items.setForgeItems(new Map([[165, BLOCK], [4096, 'IronChest:ironGoldUpgrade']]));
    items.setForgeBlockNames([BLOCK]);
    expect(items.info(165, 4)).toMatchObject({ displayName: '银箱子', guess: true });
    expect(items.info(4096, 0)).toMatchObject({ displayName: '升级：铁>金' });
    expect(items.info(4096, 0).guess).toBeUndefined();
  });

  it('library: switches persist, profiles carry the matcher; re-importing an older pack stores format 5', async () => {
    const root = tmp(), dir = path.join(root, 'resources');
    const jar = path.join(root, 'ironchest.jar');
    fs.writeFileSync(jar, zip(ironChestEntries().map(([name, data]) => ({ name, data }))));
    const lib = new ResourceLibrary(dir);
    const { pack } = await lib.importFile(jar, 'ironchest-1.7.10-6.0.62.742-universal.jar', 't', 'shared');
    expect(pack.format).toBe(SUBSET_FORMAT);
    expect(SUBSET_FORMAT).toBe(5);
    let p = lib.profile('shared');
    expect(p.stats.autoMatch).toBe(true);
    expect(p.matcher.match(BLOCK, 6, 'block')!.name).toBe('黑曜石箱子');
    expect(lookFor(p.appearance, BLOCK, 6)!.auto).toBe('guess');
    expect(p.icons.icon(BLOCK, 6, true)).toMatch(/^b:/); // block item: small cube from the automatic look
    expect(p.icons.icon('IronChest:woodCopperUpgrade', 0, false)).toBe('f:ironchest:items/woodcopperupgrade');
    lib.setAutoOff(BLOCK, 6, true);
    lib.setAutoOff(BLOCK, 6, true); // twice = once
    expect(lib.autoState().off).toEqual([{ block: BLOCK, meta: 6 }]);
    p = lib.profile('shared');
    expect(lookFor(p.appearance, BLOCK, 6)).toBeNull();
    lib.setAutoEnabled(false);
    const again = new ResourceLibrary(dir);
    expect(again.autoState()).toEqual({ enabled: false, off: [{ block: BLOCK, meta: 6 }] });
    expect(again.profile('shared').matcher.match(BLOCK, 1, 'block')).toBeNull();
    expect(again.profile('shared').stats.autoMatch).toBe(false);
    again.setAutoEnabled(true);
    again.setAutoOff(BLOCK, 6, false);
    expect(new ResourceLibrary(dir).autoState()).toEqual({ enabled: true, off: [] });
    expect(() => again.setAutoOff('no namespace', 0, true)).toThrow();
    // hand-edited junk in library.json is dropped
    const file = path.join(dir, 'library.json');
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    j.autoOff = [{ block: 'x:y', meta: 99 }, 'junk', { block: 'a:b', meta: null }, { block: 'a:b', meta: null }];
    j.autoMatch = 'yes';
    fs.writeFileSync(file, JSON.stringify(j));
    expect(new ResourceLibrary(dir).autoState()).toEqual({ enabled: true, off: [{ block: 'a:b', meta: null }] });
  });
});

describe('upgraded ModMatcher algorithms', () => {
  it('supports 1.13+ flattened keys, reversed token order and directory disambiguation', () => {
    const lang = new Map<string, string>([
      ['block.mod1201.cobalt_ore', '钴矿石'],
      ['item.mod1201.cobalt_ingot', '钴锭'],
      ['tile.mod1201.ore_copper.name', 'Copper Ore'],
      ['tile.mod1201.storage.copper.name', 'Copper Block'],
      ['tile.mod1201.machine_furnace.name', 'Machine Furnace'],
      ['item.dice.poem0', 'Not An Item'],
    ]);
    const enLang = new Map<string, string>([
      ['block.mod1201.cobalt_ore', 'Cobalt Ore'],
      ['item.mod1201.cobalt_ingot', 'Cobalt Ingot'],
      ['tile.mod1201.ore_copper.name', 'Copper Ore'],
      ['tile.mod1201.storage.copper.name', 'Copper Block'],
      ['tile.mod1201.machine_furnace.name', 'Machine Furnace'],
    ]);
    const m = new ModMatcher({
      lang,
      enLang,
      langDomains: new Map([['mod1201', [...lang.keys()]]]),
      textures: [
        'mod1201:cobalt_ore',
        'mod1201:items/cobalt_ingot',
        'mod1201:ore/copper',
        'mod1201:storage/copper',
        'mod1201:machine_furnace_front_off',
        'mod1201:machine_furnace_front_on',
      ],
    });
    expect(m.match('mod1201:cobalt_ore', 0, 'block')).toMatchObject({ name: '钴矿石', faces: { side: 'mod1201:cobalt_ore' }, how: 'exact' });
    expect(m.match('mod1201:cobalt_ingot', 0, 'item')).toMatchObject({ name: '钴锭', itemTexture: 'mod1201:items/cobalt_ingot', how: 'exact' });
    expect(m.match('mod1201:copper_ore', 0, 'block')).toMatchObject({ name: 'Copper Ore', how: 'exact' });
    expect(m.match('mod1201:storage.copper', 0, 'block')?.faces).toEqual({ side: 'mod1201:storage/copper' });
    expect(m.match('mod1201:machine_furnace', 0, 'block')?.faces).toEqual({ front: 'mod1201:machine_furnace_front_off' });
    expect(m.match('mod1201:dice.poem0', 0, 'item')).toBeNull();
  });

  it('orders multi-meta families by en_us order even when zh_cn appears earlier in the zip', () => {
    const entries: [string, Buffer][] = [
      // zh_cn reversed alphabetically and listed BEFORE en_us!
      ['assets/ordmod/lang/zh_cn.lang', Buffer.from('tile.ordmod.chest.GOLD.name=金箱子\ntile.ordmod.chest.IRON.name=铁箱子\n')],
      ['assets/ordmod/lang/en_us.lang', Buffer.from('tile.ordmod.chest.IRON.name=Iron Chest\ntile.ordmod.chest.GOLD.name=Gold Chest\n')],
      ['assets/ordmod/textures/blocks/iron.png', solid(200, 200, 200)],
      ['assets/ordmod/textures/blocks/gold.png', solid(240, 200, 40)],
    ];
    const { store, lang, meta } = parse(entries);
    const m = new ModMatcher({ lang, enLang: meta.enLang, langDomains: meta.langDomains, textures: store.textures.keys() });
    expect(m.match('ordmod:chest', 0, 'block')?.name).toBe('铁箱子');
    expect(m.match('ordmod:chest', 1, 'block')?.name).toBe('金箱子');
  });

  it('enforces token boundaries in short-word learnPatterns and uses TF-IDF peel-off safely', () => {
    const entries = ['tile.tin.name', 'tile.ice.name', 'tile.steel.name'];
    const lang = new Map<string, string>([
      ['tile.tin.name', '锡块'],
      ['tile.ice.name', '冰块'],
      ['tile.steel.name', '钢块'],
      ['item.demo.alloy_plate_heavy.name', 'Heavy Alloy Plate'],
    ]);
    const m = new ModMatcher({
      lang,
      enLang: new Map([['item.demo.alloy_plate_heavy.name', 'Heavy Alloy Plate']]),
      langDomains: new Map([['demo', [...entries, 'item.demo.alloy_plate_heavy.name']]]),
      textures: [
        'demo:heating',      // contains "tin" across word split -> MUST NOT match "tin"
        'demo:service',      // contains "ice" inside word -> MUST NOT match "ice"
        'demo:steel',
        'demo:items/heavy_plate_alloy', // word-reordered item texture matched via tokenKey / TF-IDF
      ],
    });
    expect(m.match('demo:tin', 0, 'block')?.faces).toBeNull();
    expect(m.match('demo:ice', 0, 'block')?.faces).toBeNull();
    expect(m.match('demo:alloy_plate_heavy', 0, 'item')).toMatchObject({ itemTexture: 'demo:items/heavy_plate_alloy' });
  });

  it('supports .properties lang dirs, numeric/qualifier shared fallbacks, clean subdir reps and model hints', () => {
    const entries: [string, Buffer][] = [
      ['assets/ic2/lang_ic2/en_us.properties', Buffer.from('resource.copper_ore=Copper Ore\ncable.tooltip.loss=Loss\ningot.bronze=Bronze Ingot\n')],
      ['assets/ic2/lang_ic2/zh_cn.properties', Buffer.from('resource.copper_ore=\\u94dc\\u77ff\\u77f3\ningot.bronze=\\u9752\\u94dc\\u952d\n')],
      ['assets/ic2/textures/blocks/copper_ore.png', solid(180, 100, 40)],
      ['assets/ic2/textures/items/bronze.png', solid(200, 140, 60)],
    ];
    const parsedIc2 = parse(entries);
    const ic2m = new ModMatcher({ lang: parsedIc2.lang, enLang: parsedIc2.meta.enLang, langDomains: parsedIc2.meta.langDomains, propKeys: parsedIc2.meta.propKeys, textures: parsedIc2.store.textures.keys() });
    expect(ic2m.match('ic2:copper_ore', 0, 'block')).toMatchObject({ name: '铜矿石', faces: { side: 'ic2:copper_ore' } });
    expect(ic2m.match('ic2:bronze', 0, 'item')).toMatchObject({ name: '青铜锭', itemTexture: 'ic2:items/bronze' });

    const lang = new Map<string, string>([
      ['tile.chisel.andesite.name', 'Andesite'],
      ['item.botania:petal0.name', 'White Petal'],
      ['item.botania:petal1.name', 'Orange Petal'],
      ['item.thaumcraft:thaumonomicon.normal.name', 'Thaumonomicon'],
      ['tile.fancy.custom_bench.name', 'Custom Bench'],
    ]);
    const m = new ModMatcher({
      lang,
      enLang: lang,
      langDomains: new Map([
        ['chisel', ['tile.chisel.andesite.name']],
        ['botania', ['item.botania:petal0.name', 'item.botania:petal1.name']],
        ['thaumcraft', ['item.thaumcraft:thaumonomicon.normal.name']],
        ['fancy', ['tile.fancy.custom_bench.name']],
      ]),
      textures: [
        'chisel:andesite/andesite-ctm',
        'chisel:andesite/andesite',
        'botania:items/petal',
        'thaumcraft:items/thaumonomicon',
        'fancy:bench_alt_skin',
      ],
      modelBlocks: new Map([['fancy:custom_bench', { side: 'fancy:bench_alt_skin' }]]),
    });
    expect(m.match('chisel:andesite', 0, 'block')?.faces).toEqual({ side: 'chisel:andesite/andesite' });
    expect(m.match('botania:petal0', 0, 'item')?.itemTexture).toBe('botania:items/petal');
    expect(m.match('botania:petal1', 0, 'item')?.itemTexture).toBe('botania:items/petal');
    expect(m.match('thaumcraft:thaumonomicon.normal', 0, 'item')?.itemTexture).toBe('thaumcraft:items/thaumonomicon');
    expect(m.match('fancy:custom_bench', 0, 'block')?.faces).toEqual({ side: 'fancy:bench_alt_skin' });
    expect(m.stats()).toEqual({ blockMatched: 2, blockTotal: 2, itemMatched: 3, itemTotal: 3 });
  });

  it('filters fake-denominator keys (item_group, material.*, journal, hypernet, drill.mineral, %s, trailing colon) while keeping legitimate dot-names', () => {
    const lang = new Map<string, string>([
      ['item_group.demo.main', 'Demo Tab'],
      ['material.tin.name', 'Tin'],
      ['modifier.demo.heavy.name', 'Heavy'],
      ['structure.twilight_portal.name', 'Twilight Portal'],
      ['demo.journal.intro.name', 'Intro'],
      ['amulet.enchantment.fire.name', 'Fire Aspect'],
      ['demo.hypernet.node.name', 'HyperNet Node'],
      ['ie.drill.mineral.name', 'Coal Vein'],
      ['demo.tooltip.cost.name', 'Cost %s'],
      ['demo.label.power.name', 'Power:'],
      ['demo.label.cn.name', '能量：'],
      ['StorageMetals.Cobalt.name', '钴块'],
      ['tile.demo.template_block.name', '%s Block'],
    ]);
    const m = new ModMatcher({
      lang,
      enLang: lang,
      langDomains: new Map([['demo', [...lang.keys()]]]),
      textures: ['demo:cobalt', 'demo:template_block', 'demo:fire', 'demo:node', 'demo:tin', 'demo:heavy', 'demo:twilight_portal'],
    });
    expect(m.match('demo:main', 0, 'item')).toBeNull();
    expect(m.match('demo:intro', 0, 'item')).toBeNull();
    expect(m.match('demo:heavy', 0, 'item')).toBeNull();
    expect(m.match('demo:twilight_portal', 0, 'block')?.key).toBeNull();
    expect(m.match('demo:fire', 0, 'item')).toBeNull();
    expect(m.match('demo:fire', 0, 'block')?.key).toBeNull();
    expect(m.match('demo:node', 0, 'block')?.key).toBeNull();
    expect(m.match('demo:tin', 0, 'block')?.key).toBeNull();
    expect(m.match('demo:cobalt', 0, 'block')?.key).toBe('StorageMetals.Cobalt.name');
    expect(m.match('demo:StorageMetals', 0, 'block')).toMatchObject({ key: 'StorageMetals.Cobalt.name', name: '钴块', faces: { side: 'demo:cobalt' } });
    expect(m.match('demo:template_block', 0, 'block')).toMatchObject({ key: 'tile.demo.template_block.name', faces: { side: 'demo:template_block' } });
    // Only StorageMetals.Cobalt.name (block+item) and tile.demo.template_block.name (block) remain
    expect(m.stats()).toEqual({ blockMatched: 2, blockTotal: 2, itemMatched: 0, itemTotal: 1 });
  });

  it('Pass 1d matches via en_us display names and item subdir reps while guarding against stop-word/duplicate/short noise', () => {
    const lang = new Map<string, string>([
      ['item.bl.tool_a.name', '彼岸战斧'],
      ['item.bl.weapon_b.name', '烈焰之剑'],
      ['tile.bl.blk_c.name', '钴之方块'],
      ['tile.bl.noise_stop.name', 'The Block'],
      ['tile.bl.noise_qual.name', 'Normal'],
      ['tile.bl.noise_short.name', 'Ab'],
      ['tile.bl.dup_a.name', 'Mystery Chest'],
      ['tile.bl.dup_b.name', 'Mystery Chest'],
      ['item.bl.cat_tools.name', 'Tools'],
    ]);
    const enLang = new Map<string, string>([
      ['item.bl.tool_a.name', '§aBetween Axe'],
      ['item.bl.weapon_b.name', 'Sword of Flame'],
      ['tile.bl.blk_c.name', 'Block of Cobalt'],
      ['tile.bl.noise_stop.name', 'The Block'],
      ['tile.bl.noise_qual.name', 'Normal'],
      ['tile.bl.noise_short.name', 'Ab'],
      ['tile.bl.dup_a.name', 'Mystery Chest'],
      ['tile.bl.dup_b.name', 'Mystery Chest'],
      ['item.bl.cat_tools.name', 'Tools'],
    ]);
    const m = new ModMatcher({
      lang,
      enLang,
      langDomains: new Map([['bl', [...lang.keys()]]]),
      textures: [
        'bl:items/betweenaxe/betweenaxe_0',
        'bl:items/betweenaxe/betweenaxe_ctm',
        'bl:items/flame_sword',
        'bl:cobalt',
        'bl:block',
        'bl:normal',
        'bl:ab',
        'bl:mystery_chest',
        'bl:items/tools/iron_pickaxe',
        'bl:items/tools/diamond_sword',
      ],
    });
    expect(m.match('bl:tool_a', 0, 'item')).toMatchObject({ name: '彼岸战斧', itemTexture: 'bl:items/betweenaxe/betweenaxe_0', how: 'pattern' });
    expect(m.match('bl:weapon_b', 0, 'item')).toMatchObject({ name: '烈焰之剑', itemTexture: 'bl:items/flame_sword', how: 'pattern' });
    expect(m.match('bl:blk_c', 0, 'block')).toMatchObject({ name: '钴之方块', faces: { side: 'bl:cobalt' }, how: 'pattern' });
    expect(m.match('bl:noise_stop', 0, 'block')?.faces).toBeNull();
    expect(m.match('bl:noise_qual', 0, 'block')?.faces).toBeNull();
    expect(m.match('bl:noise_short', 0, 'block')?.faces).toBeNull();
    expect(m.match('bl:dup_a', 0, 'block')?.faces).toBeNull();
    expect(m.match('bl:dup_b', 0, 'block')?.faces).toBeNull();
    expect(m.match('bl:cat_tools', 0, 'item')?.itemTexture).toBeNull();
  });

  it('strips glued leading/trailing block/item/tile affixes in fallbackForms without breaking short stems or exact matches', () => {
    const lang = new Map<string, string>([
      ['tile.glued.blockarkenium.name', 'Arkenium Block'],
      ['tile.glued.bloodstone.name', 'Bloodstone'],
      ['item.glued.itemwand.name', 'Wand'],
      ['item.glued.crystal.name', 'Crystal'],
      ['tile.glued.tileset.name', 'Tile Set'],
      ['tile.glued.projectile.name', 'Projectile'],
      ['tile.glued.iron.name', 'Iron'],
      ['tile.glued.blockiron.name', 'Iron Block'],
    ]);
    const m = new ModMatcher({
      lang,
      enLang: lang,
      langDomains: new Map([['glued', [...lang.keys()]]]),
      textures: [
        'glued:arkenium',
        'glued:blockbloodstone',
        'glued:items/wand',
        'glued:items/crystalitem',
        'glued:set',
        'glued:projec',
        'glued:iron',
        'glued:blockiron',
      ],
    });
    expect(m.match('glued:blockarkenium', 0, 'block')).toMatchObject({ faces: { side: 'glued:arkenium' }, how: 'pattern' });
    expect(m.match('glued:bloodstone', 0, 'block')).toMatchObject({ faces: { side: 'glued:blockbloodstone' }, how: 'pattern' });
    expect(m.match('glued:itemwand', 0, 'item')).toMatchObject({ itemTexture: 'glued:items/wand', how: 'pattern' });
    expect(m.match('glued:crystal', 0, 'item')).toMatchObject({ itemTexture: 'glued:items/crystalitem', how: 'pattern' });
    expect(m.match('glued:tileset', 0, 'block')?.faces).toBeNull(); // "set" < 4 chars
    expect(m.match('glued:projectile', 0, 'block')?.faces).toBeNull(); // *tile suffix is not stripped
    expect(m.match('glued:iron', 0, 'block')).toMatchObject({ faces: { side: 'glued:iron' }, how: 'exact' });
    expect(m.match('glued:blockiron', 0, 'block')).toMatchObject({ faces: { side: 'glued:blockiron' }, how: 'exact' });
  });

  it('Pass 0 handles expanded modelBlocks/modelItems variant keys, enTk, and vanilla texture refs in atlasTextures', () => {
    const lang = new Map<string, string>([
      ['tile.cfm.table.oak.name', 'Oak Table'],
      ['tile.cfm.chair.oak.name', 'Oak Chair'],
      ['tile.cfm.fancy_lamp.name', 'Golden Lamp'],
      ['item.cfm.wrench.oak.name', 'Oak Wrench'],
    ]);
    const m = new ModMatcher({
      lang,
      enLang: lang,
      langDomains: new Map([['cfm', [...lang.keys()]]]),
      textures: ['cfm:chair_oak_tex', 'cfm:items/wrench_oak_tex'],
      modelBlocks: new Map([
        ['cfm:table/oak', { top: 'planks_oak', side: 'planks_oak' }],
        ['cfm:chair/oak', { side: 'cfm:chair_oak_tex' }],
        ['cfm:lamp_golden', { side: 'glowstone' }],
        ['cfm:lamp/golden', { side: 'glowstone' }], // distinct LookFaces object ref with identical faces
      ]),
      modelItems: new Map([
        ['cfm:wrench/oak', 'cfm:items/wrench_oak_tex'],
      ]),
    });
    expect(m.match('cfm:table.oak', 0, 'block')).toMatchObject({ name: 'Oak Table', faces: { top: 'planks_oak', side: 'planks_oak' }, how: 'exact' });
    expect(m.match('cfm:chair.oak', 0, 'block')).toMatchObject({ name: 'Oak Chair', faces: { side: 'cfm:chair_oak_tex' }, how: 'exact' });
    expect(m.match('cfm:fancy_lamp', 0, 'block')).toMatchObject({ name: 'Golden Lamp', faces: { side: 'glowstone' }, how: 'exact' });
    expect(m.match('cfm:wrench.oak', 0, 'item')).toMatchObject({ name: 'Oak Wrench', itemTexture: 'cfm:items/wrench_oak_tex', how: 'exact' });
    expect(m.atlasTextures()).toEqual(expect.arrayContaining(['planks_oak', 'glowstone', 'cfm:chair_oak_tex']));
  });

  it('ignores .short.name alias keys so multi-meta variant tables do not misalign', () => {
    const lang = new Map<string, string>([
      ['tile.MachineBlock.EnrichmentChamber.name', '富集仓'],
      ['tile.MachineBlock.RotaryCondensentrator.name', '回旋式气液转换机'],
      ['tile.MachineBlock.RotaryCondensentrator.short.name', '气液转换机'],
      ['tile.MachineBlock.ElectricPump.name', '电动泵'],
    ]);
    const m = new ModMatcher({
      lang,
      langDomains: new Map([['mekanism', [...lang.keys()]]]),
      textures: [],
    });
    expect(m.match('mekanism:machineblock', 2, 'block')?.name).toBe('电动泵');
  });
});
