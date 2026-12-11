// Round 28: vanilla creative tabs (1.7.10 / 1.12.2), crosshair names of vanilla blocks, mob types / metadata, mob
// textures in the importer, and the vanilla box-model geometry used for the 3D mob models.
import { describe, expect, it } from 'vitest';
import { creativeTabs } from '../../src/server/world/creative';
import { ItemRegistry, mobName, objectName } from '../../src/server/world/blocks';
import { mobLook } from '../../src/server/world/mobMeta';
import { NameResolver } from '../../src/server/resources/names';
import { ModMatcher } from '../../src/server/resources/modMatch';
import { importEntries, isAssetEntry, newImportMeta } from '../../src/server/resources/importer';
import { newStore } from '../../src/server/resources/appearance';
import { boxGeometry, hasMobModel } from '../../src/web/three/mobModels';
import type { ResourceReport } from '../../src/shared/messages';
import { solid } from '../helpers/archive';

const tab = (tabs: ReturnType<typeof creativeTabs>, id: string) => tabs.find((t) => t.id === id)!;

describe('creative inventory tabs like the client', () => {
  it('1.7.10: tab order, item id order, subtypes, damage potions and spawn eggs, no 1.8+ variants', () => {
    const tabs = creativeTabs(new ItemRegistry('1.7.10'));
    expect(tabs.map((t) => t.id)).toEqual(['buildingBlocks', 'decorations', 'redstone', 'transportation', 'misc', 'food', 'tools', 'combat', 'brewing', 'materials', 'search', 'inventory']);
    const bb = tab(tabs, 'buildingBlocks').items;
    expect(bb[0]).toMatchObject({ id: 1, damage: 0, registry: 'minecraft:stone' });
    expect(bb.filter((x) => x.id === 1)).toHaveLength(1); // no granite/diorite/andesite in 1.7.10
    expect(bb.filter((x) => x.id === 35).map((x) => x.damage)).toEqual([...Array(16).keys()]); // wool
    expect(bb.filter((x) => x.id === 3).map((x) => x.damage)).toEqual([0, 2]); // dirt + podzol (coarse dirt is 1.8)
    expect(bb.every((x, i) => i === 0 || bb[i - 1]!.id <= x.id)).toBe(true);
    expect(tab(tabs, 'decorations').items.filter((x) => x.registry === 'minecraft:red_flower')).toHaveLength(9);
    expect(tab(tabs, 'brewing').items.some((x) => x.registry === 'minecraft:potion' && x.damage === 8193)).toBe(true);
    expect(tab(tabs, 'misc').items.some((x) => x.registry === 'minecraft:spawn_egg' && x.damage === 120)).toBe(true);
    expect(tab(tabs, 'food').items.filter((x) => x.id === 350).map((x) => x.damage)).toEqual([0, 1]); // cooked fish/salmon, listed once
    expect(tab(tabs, 'search').items.some((x) => x.id >= 165 && x.id <= 169)).toBe(false); // minecraft-data's 1.8 blocks (slime ...) are not 1.7.10
    expect(tab(tabs, 'search').items.length).toBe(tabs.slice(0, 10).reduce((n, t) => n + t.items.length, 0));
    expect(tab(tabs, 'inventory').items).toEqual([]);
  });

  it('1.12.2: new blocks and variants, NBT-only items left out, stack sizes; mod items (and variants) only in search', () => {
    const items = new ItemRegistry('1.12.2');
    const tabs = creativeTabs(items);
    expect(tab(tabs, 'buildingBlocks').items.filter((x) => x.id === 1).map((x) => x.damage)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(tab(tabs, 'buildingBlocks').items.some((x) => x.registry === 'minecraft:concrete' && x.damage === 15)).toBe(true);
    expect(tab(tabs, 'decorations').items.some((x) => x.registry === 'minecraft:white_shulker_box')).toBe(true);
    expect(tab(tabs, 'brewing').items.some((x) => x.registry === 'minecraft:potion')).toBe(false);
    expect(tab(tabs, 'misc').items.some((x) => x.registry === 'minecraft:spawn_egg')).toBe(false);
    expect(tab(tabs, 'tools').items.find((x) => x.registry === 'minecraft:iron_shovel')!.stack).toBe(1);
    // a Forge server: server ids + a mod block whose lang family has 3 variants
    const lang = new Map([['tile.foo:A.name', 'A'], ['tile.foo:B.name', 'B'], ['tile.foo:C.name', 'C']]);
    const m = new ModMatcher({ lang, langDomains: new Map([['foo', [...lang.keys()]]]), textures: ['foo:a', 'foo:b', 'foo:c'] });
    const forge = new ItemRegistry('1.12.2');
    forge.names = new NameResolver(lang, m);
    forge.setForgeItems(new Map([[1, 'minecraft:stone'], [4000, 'Foo:BlockFoo']]));
    forge.setForgeBlockNames(['minecraft:stone', 'Foo:BlockFoo']);
    const ft = creativeTabs(forge);
    // Forge: only what the server's registry has (no minecraft-data ids that a mod may own)
    expect([...new Set(ft.slice(0, 10).flatMap((t) => t.items).map((x) => x.registry))]).toEqual(['minecraft:stone']); // its 7 variants
    const mods = tab(ft, 'search').items.filter((x) => x.id === 4000);
    expect(mods.map((x) => [x.damage, x.name, x.guess])).toEqual([[0, 'A', true], [1, 'B', true], [2, 'C', true]]);
    expect(ft.slice(0, 10).some((t) => t.items.some((x) => x.id === 4000))).toBe(false);
  });
});

describe('crosshair names of vanilla blocks', () => {
  it('block registry names come without "minecraft:": they still get the Chinese name', () => {
    const r = new NameResolver(new Map([['tile.stone.stone.name', '石头'], ['tile.chest.name', '箱子']]));
    expect(r.blockInfo('stone', 0)).toEqual({ name: '石头', how: 'lang' });
    expect(r.blockInfo('minecraft:stone', 0)).toEqual({ name: '石头', how: 'lang' });
    expect(r.blockInfo('chest', 3)?.name).toBe('箱子');
    expect(r.blockInfo('mod:thing', 0)).toBeNull();
  });
});

describe('mobs: types and metadata', () => {
  it('living entity and object ids are looked up in their own lists (1.7.10 90 = Pig, not Fishing Float)', () => {
    expect(mobName(90, '1.7.10')).toBe('Pig');
    expect(objectName(90, '1.7.10')).toBe('Fishing Float');
    expect(mobName(120, '1.7.10')).toBe('Villager');
    expect(mobName(90, '1.12.2')).toBe('pig');
    expect(mobName(120, '1.12.2')).toBe('villager');
  });

  it('look fields per protocol version', () => {
    expect(mobLook('1.7.10', 'Sheep', [{ key: 16, value: 0x1e }, { key: 12, value: -24000 }])).toEqual({ color: 14, sheared: true, baby: true });
    expect(mobLook('1.7.10', 'Villager', [{ key: 16, value: 3 }])).toEqual({ profession: 3 });
    expect(mobLook('1.7.10', 'Skeleton', [{ key: 13, value: 1 }])).toEqual({ wither: true });
    expect(mobLook('1.7.10', 'Zombie', [{ key: 12, value: 1 }])).toEqual({ baby: true });
    expect(mobLook('1.12.2', 'villager', [{ key: 13, value: 2 }, { key: 12, value: false }])).toEqual({ profession: 2, baby: false });
    expect(mobLook('1.12.2', 'slime', [{ key: 12, value: 4 }])).toEqual({ size: 4 });
    expect(mobLook('1.12.2', 'sheep', [{ key: 13, value: 5 }], { baby: true })).toEqual({ baby: true, color: 5, sheared: false });
  });

  it('mob textures are imported (stored like GUI images); other entity textures stay out', () => {
    const report: ResourceReport = { status: 'running', source: 't', textures: 0, langEntries: 0, skipped: 0, errors: [], colors: {} };
    const store = newStore();
    importEntries([['assets/minecraft/textures/entity/villager/farmer.png', solid(1, 2, 3)], ['assets/minecraft/textures/entity/arrow.png', solid(1, 2, 3)]], report, new Map(), store, new Set(), newImportMeta());
    expect([...store.gui.keys()]).toEqual(['minecraft:entity/villager/farmer']);
    expect(isAssetEntry('assets/minecraft/textures/entity/sheep/sheep_fur.png')).toBe(true);
    expect(isAssetEntry('assets/mod/textures/entity/villager/farmer.png')).toBe(false);
  });
});

describe('vanilla box models', () => {
  it('ModelBox UVs and faces: the front (vanilla z-min) faces +Z with UV (u+d, v+d) .. (u+d+w, v+d+h)', () => {
    const g = boxGeometry({ uv: [0, 0], o: [-4, -8, -4], s: [8, 8, 8] }, 64, 64);
    const pos = g.getAttribute('position'), uv = g.getAttribute('uv');
    expect(pos.count).toBe(24);
    // quad 4 = front: its 4 vertices are at z = +4 (three.js), first vertex gets (u2, v1)
    for (let i = 16; i < 20; i++) expect(pos.getZ(i)).toBe(4);
    expect([uv.getX(16), uv.getY(16)]).toEqual([16 / 64, 8 / 64]);
    expect([uv.getX(17), uv.getY(17)]).toEqual([8 / 64, 8 / 64]);
    // top (vanilla y-min = up) is at three.js y = +8
    for (let i = 8; i < 12; i++) expect(pos.getY(i)).toBe(8);
    const m = boxGeometry({ uv: [0, 0], o: [-4, -8, -4], s: [8, 8, 8], mirror: true }, 64, 64);
    expect([m.getAttribute('uv').getX(16), m.getAttribute('uv').getY(16)]).toEqual([16 / 64, 16 / 64]); // reversed corners
  });

  it('models exist for the usual vanilla mobs under both versions\' names', () => {
    for (const t of ['Villager', 'villager', 'Sheep', 'Pig', 'Cow', 'Chicken', 'Zombie', 'Skeleton', 'Creeper', 'Spider', 'PigZombie', 'zombie_pigman', 'VillagerGolem', 'Ozelot', 'MushroomCow', 'LavaSlime', 'magma_cube', 'witch'])
      expect(hasMobModel(t)).toBe(true);
    expect(hasMobModel('EntityHorse')).toBe(false); // no model yet: plain box
  });
});
