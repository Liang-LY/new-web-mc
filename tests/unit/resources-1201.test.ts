import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { describe, expect, it } from 'vitest';
import { importArchive, newImportMeta } from '../../src/server/resources/importer.js';
import { buildAppearance, lookFor, newStore, textureKey } from '../../src/server/resources/appearance.js';
import { hasVanillaChinese, NameResolver } from '../../src/server/resources/names.js';
import type { ResourceReport } from '../../src/shared/messages.js';
import { zip } from '../helpers/archive.js';

function make16x16Png(r: number, g: number, b: number): Buffer {
  const png = new PNG({ width: 16, height: 16 });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = r; png.data[i + 1] = g; png.data[i + 2] = b; png.data[i + 3] = 255;
  }
  return PNG.sync.write(png);
}

describe('1.20.1 / 1.13+ resource importer and flattened name resolver', () => {
  it('imports textures/block, textures/item, lang/*.json, META-INF/mods.toml, and data/*/recipes/*.json', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc1201-res-'));
    try {
      const jarPath = path.join(dir, 'mod1201.jar');
      const pngBuf = make16x16Png(40, 120, 200);
      const buf = zip([
        { name: 'META-INF/mods.toml', data: Buffer.from('[[mods]]\nmodId="example1201"\nversion="1.0.0"\n') },
        { name: 'assets/example1201/textures/block/cobalt_ore.png', data: pngBuf },
        { name: 'assets/example1201/textures/item/cobalt_ingot.png', data: pngBuf },
        { name: 'assets/minecraft/lang/zh_cn.json', data: Buffer.from(JSON.stringify({
          'item.minecraft.iron_ingot': '铁锭',
          'block.minecraft.deepslate_iron_ore': '深层铁矿石',
        })) },
        { name: 'assets/example1201/lang/zh_cn.json', data: Buffer.from(JSON.stringify({
          'block.example1201.cobalt_ore': '钴矿石',
          'item.example1201.cobalt_ingot': '钴锭',
        })) },
        { name: 'data/example1201/recipes/cobalt_ingot_from_smelting.json', data: Buffer.from(JSON.stringify({
          type: 'minecraft:smelting',
          ingredient: { item: 'example1201:cobalt_ore' },
          result: 'example1201:cobalt_ingot',
        })) },
      ]);
      fs.writeFileSync(jarPath, buf);

      const report: ResourceReport = { status: 'running', source: 'test', textures: 0, langEntries: 0, skipped: 0, errors: [], colors: {} };
      const lang = new Map<string, string>();
      const store = newStore();
      const zhKeys = new Set<string>();
      const meta = newImportMeta();

      await importArchive(jarPath, report, lang, store, undefined, zhKeys, meta);

      expect(meta.modIds).toContain('example1201');
      expect(report.textures).toBe(1);
      expect(store.textures.has('example1201:cobalt_ore')).toBe(true);
      expect(store.textures.has('example1201:items/cobalt_ingot')).toBe(true);
      expect(hasVanillaChinese(lang)).toBe(true);
      expect(meta.recipes.length).toBe(1);
      expect(meta.recipes[0]!.output.reg).toBe('example1201:cobalt_ingot');
      expect(meta.recipes[0]!.inputs).toEqual(['example1201:cobalt_ore']);

      const resolver = new NameResolver(lang);
      expect(resolver.vanillaItem('iron_ingot', 0)).toBe('铁锭');
      expect(resolver.vanillaBlock('deepslate_iron_ore', 0)).toBe('深层铁矿石');
      expect(resolver.mod('example1201:cobalt_ingot', 'item')).toBe('钴锭');
      expect(resolver.mod('example1201:cobalt_ore', 'block')).toBe('钴矿石');

      expect(textureKey('minecraft:item/iron_ingot')).toBe('items/iron_ingot');
      expect(textureKey('mod:item/ingot')).toBe('mod:items/ingot');
      expect(textureKey('minecraft:block/stone')).toBe('stone');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips legacy 1.12.2 meta rotations when looking up flattened_json appearances', () => {
    const store = newStore();
    store.textures.set('oak_planks', new Uint8Array(16 * 16 * 4).fill(180));
    store.blockstates.set('minecraft:oak_stairs', {
      variants: {
        'facing=east,half=bottom,shape=straight': { model: 'minecraft:block/oak_stairs', y: 90 },
        'facing=west,half=top,shape=straight': { model: 'minecraft:block/oak_stairs', x: 180 },
      },
    });
    store.models.set('minecraft:oak_stairs', {
      parent: 'minecraft:block/cube_all',
      textures: { all: 'minecraft:block/oak_planks' },
    });
    const app = buildAppearance(store, 1);
    const flatLook = lookFor(app, 'oak_stairs', 42, 'flattened_json');
    expect(flatLook?.stateKnown).toBe(false);
    expect(flatLook?.faces).toEqual(app.looks.get('oak_stairs')!.def);
  });
});
