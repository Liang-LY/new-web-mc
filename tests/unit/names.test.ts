import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NameResolver, hasVanillaChinese } from '../../src/server/resources/names';
import { ItemRegistry } from '../../src/server/world/blocks';
import { ResourceLibrary } from '../../src/server/resources/library';
import { modJar } from '../helpers/archive';

// Display names from imported lang files: vanilla key table + generic (not mod-specific) key search for mods.
const lang = (o: Record<string, string>) => new Map(Object.entries(o));
const ZH = lang({
  'item.ingotIron.name': '铁锭', 'tile.cloth.red.name': '红色羊毛', 'tile.stone.granite.name': '花岗岩', 'tile.furnace.name': '熔炉',
  'item.record.name': '唱片', 'item.record.cat.desc': 'C418 - cat', 'tile.log.birch.name': '白桦木', 'tile.water.name': '水',
  'tile.betterfurnacesreforged.iron_furnace.name': '铁熔炉', 'item.EnrichedAlloy.name': '强化合金', 'tile.EnergyCube.name': '能量立方',
  'item.dupA.x_y.name': '甲', 'item.dupB.xy.name': '乙',
});

describe('NameResolver', () => {
  it('vanilla items by registry name + damage, incl. music disc description and facing-only metas', () => {
    const r = new NameResolver(ZH);
    expect(r.vanillaItem('iron_ingot', 0)).toBe('铁锭');
    expect(r.vanillaItem('wool', 14)).toBe('红色羊毛');
    expect(r.vanillaItem('stone', 1)).toBe('花岗岩');
    expect(r.vanillaItem('record_cat', 0)).toBe('唱片（C418 - cat）');
    expect(r.vanillaItem('furnace', 0)).toBe('熔炉'); // table only has facing metas 2..5, all the same key
    expect(r.vanillaItem('diamond', 0)).toBeNull(); // key not in the imported lang -> caller keeps the English name
    expect(r.vanillaItem('no_such_item', 0)).toBeNull();
  });

  it('vanilla block states: orientation bits are ignored, block-only ids (water, lit_furnace) resolve', () => {
    const r = new NameResolver(ZH);
    expect(r.vanillaBlock('log', 2 | 8)).toBe('白桦木'); // birch, axis bits set
    expect(r.vanillaBlock('water', 5)).toBe('水');
    expect(r.vanillaBlock('lit_furnace', 3)).toBe('熔炉');
  });

  it('mod names: exact <ns>.<path> key, then a unique case/underscore-insensitive match, else null', () => {
    const withVanilla = new NameResolver(new Map([
      ...ZH,
      ['tile.chest.name', '箱子'],
      ['tile.mushroom.name', '蘑菇'],
      ['item.book.name', '书'],
    ]));
    expect(withVanilla.mod('betterfurnacesreforged:iron_furnace', 'block')).toBe('铁熔炉');
    expect(withVanilla.mod('betterfurnacesreforged:iron_furnace', 'item')).toBe('铁熔炉'); // block item uses the tile key
    expect(withVanilla.mod('mekanism:enrichedalloy')).toBe('强化合金');
    expect(withVanilla.mod('mekanism:energycube', 'block')).toBe('能量立方');
    expect(withVanilla.mod('appliedenergistics2:chest', 'block')).toBeNull(); // never steals vanilla tile.chest.name
    expect(withVanilla.mod('botania:mushroom', 'block')).toBeNull();         // never steals vanilla tile.mushroom.name
    expect(withVanilla.mod('tconstruct:book', 'item')).toBeNull();           // never steals vanilla item.book.name
    const withLeaves = new NameResolver(new Map([
      ...ZH,
      ['tile.leaves.name', '树叶'],
      ['item.leaves.name', '树叶'],
    ]));
    expect(withLeaves.mod('forestry:leaves', 'item')).toBeNull();            // never steals vanilla item.leaves.name
    expect(withLeaves.mod('ic2:leaves', 'block')).toBeNull();                // never steals vanilla tile.leaves.name
    expect(withVanilla.mod('mekanism:machineblock')).toBeNull(); // meta-variant item: not guessable without mod code
    expect(withVanilla.mod('foo:xy')).toBeNull(); // ambiguous (two different names) -> no guess
    expect(withVanilla.mod('nocolon')).toBeNull();

    const flattened = new NameResolver(lang({
      'block.mod1201.cobalt_ore': '钴矿石',
      'item.mod1201.cobalt_ingot': '钴锭',
      'block.mod1201.cobalt_ore.tooltip': '不应该被当成方块名',
      'block.moda.gear': 'A齿轮',
    }));
    expect(flattened.mod('mod1201:CobaltOre', 'block')).toBe('钴矿石');
    expect(flattened.mod('mod1201:CobaltIngot', 'item')).toBe('钴锭');
    expect(flattened.mod('modb:gear', 'block')).toBeNull(); // never steals moda's flattened key

    // Cross-version priority: Chinese 1.20 flattened key beats native English 1.12 .name key and vice versa
    const mixed = new NameResolver(lang({
      'tile.alpha.ore.name': 'Alpha Ore',
      'block.alpha.ore': '阿尔法矿石',
      'item.beta.ingot.name': '贝塔锭',
      'item.beta.ingot': 'Beta Ingot',
      'block.minecraft.stone': 'Stone',
      'tile.stone.stone.name': '石头',
    }));
    expect(mixed.mod('alpha:ore', 'block')).toBe('阿尔法矿石');
    expect(mixed.mod('beta:ingot', 'item')).toBe('贝塔锭');
    expect(mixed.vanillaBlock('stone', 0)).toBe('石头');
  });

  it('item registry uses the resolver for inventory names; without it the old names stay', () => {
    const items = new ItemRegistry();
    const ingot = items.all().find((i) => i.name === 'minecraft:iron_ingot')!;
    expect(items.info(ingot.id).displayName).toBe('Iron Ingot');
    items.names = new NameResolver(ZH);
    expect(items.info(ingot.id).displayName).toBe('铁锭');
    items.setForgeItems(new Map([[4100, 'mekanism:enrichedalloy'], [4101, 'mekanism:machineblock']]));
    expect(items.info(4100).displayName).toBe('强化合金');
    expect(items.info(4101).displayName).toBe('mekanism:machineblock');
    expect(items.all().find((i) => i.id === 4100)?.displayName).toBe('强化合金');
  });

  it('all() exposes block-item metadata subtypes without internal/blockstate duplicates', () => {
    const items = new ItemRegistry();
    const all = items.all();
    const planks = all.filter((i) => i.name === 'minecraft:planks');
    expect(planks.map((p) => p.damage)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(planks.find((p) => p.damage === 1)?.displayName).toBe('Spruce Wood Planks');
    const stonebricks = all.filter((i) => i.name === 'minecraft:stonebrick');
    expect(stonebricks.map((p) => p.damage)).toEqual([0, 1, 2, 3]);
    expect(all.filter((i) => i.name === 'minecraft:spruce_door')).toHaveLength(1);
    expect(all.some((i) => i.name === 'minecraft:double_wooden_slab')).toBe(false);
    expect(all.some((i) => i.name === 'minecraft:double_stone_slab')).toBe(false);
  });

  it('detects whether the vanilla Chinese file is present', () => {
    expect(hasVanillaChinese(ZH)).toBe(true);
    expect(hasVanillaChinese(lang({ 'item.ingotIron.name': 'Iron Ingot' }))).toBe(false);
  });
});

describe('.lang import', () => {
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'langimp-'));

  it('imports a single zh_cn.lang as a pack; Chinese beats English regardless of pack order; survives restart', async () => {
    const root = tmp(), dir = path.join(root, 'resources');
    const zh = path.join(root, 'upload-1.zip'); // uploads are saved under a temp name; the original name decides the type
    fs.writeFileSync(zh, '# comment\nitem.ingotIron.name=铁锭\ntile.stone.stone.name=石头\n');
    const en = path.join(root, 'en.lang');
    fs.writeFileSync(en, 'item.ingotIron.name=Iron Ingot\nitem.diamond.name=Diamond\n');
    const lib = new ResourceLibrary(dir);
    const r = await lib.importFile(zh, 'zh_cn.lang', 't', 'shared');
    expect(r.isNew).toBe(true);
    await lib.importFile(en, 'en_us.lang', 't', 'shared'); // later pack, but English
    const p = lib.profile('shared');
    expect(p.lang.get('item.ingotIron.name')).toBe('铁锭');
    expect(p.lang.get('item.diamond.name')).toBe('Diamond');
    expect(p.stats.vanillaZh).toBe(true);
    const again = new ResourceLibrary(dir).profile('shared');
    expect(again.lang.get('item.ingotIron.name')).toBe('铁锭');
    expect(again.stats.vanillaZh).toBe(true);
  });

  it('rejects other .lang names and empty files; a mod jar still imports its zh_cn', async () => {
    const root = tmp(), dir = path.join(root, 'resources');
    const f = path.join(root, 'x');
    fs.writeFileSync(f, 'item.a.name=b\n');
    const lib = new ResourceLibrary(dir);
    await expect(lib.importFile(f, 'ja_jp.lang', 't', 'shared')).rejects.toThrow(/zh_cn\.lang/);
    fs.writeFileSync(f, '# nothing\n');
    await expect(lib.importFile(f, 'zh_cn.lang', 't', 'shared')).rejects.toThrow();
    const jar = path.join(root, 'm.jar');
    fs.writeFileSync(jar, modJar('alpha', 'ore', [1, 2, 3], '阿尔法矿'));
    await lib.importFile(jar, 'm.jar', 't', 'shared');
    expect(new NameResolver(lib.profile('shared').lang).mod('alpha:ore', 'block')).toBe('阿尔法矿');
    expect(lib.profile('shared').stats.vanillaZh).toBe(false);
  });

  it('prefers cross-version Chinese translation when matching tile.<mod>.<sub>.name keys', () => {
    const r = new NameResolver(lang({
      'tile.mekanism.basicblock.steel.name': 'Steel Block',
      'block.mekanism.basicblock.steel': '钢块',
    }));
    expect(r.modInfoWithKey('mekanism:basicblock.steel', 'block')).toMatchObject({ name: '钢块', key: 'block.mekanism.basicblock.steel' });
  });

  it('strips accidental single leading "=" typo in .lang values without breaking "===" dividers', async () => {
    const root = tmp(), dir = path.join(root, 'resources');
    const zh = path.join(root, 'zh.lang');
    fs.writeFileSync(zh, 'tile.BasicBlock.ThermalEvaporationValve.name==热力蒸馏阀门\nitem.sep.name====分隔符\n');
    const lib = new ResourceLibrary(dir);
    await lib.importFile(zh, 'zh_cn.lang', 't', 'shared');
    const prof = lib.profile('shared');
    expect(prof.lang.get('tile.BasicBlock.ThermalEvaporationValve.name')).toBe('热力蒸馏阀门');
    expect(prof.lang.get('item.sep.name')).toBe('===分隔符');
  });
});
