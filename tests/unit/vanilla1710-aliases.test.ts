import { describe, expect, it } from 'vitest';
import { NameResolver } from '../../src/server/resources/names';
import { META_MODELS } from '../../src/server/resources/itemIcons';
import { ItemRegistry } from '../../src/server/world/blocks';

// Round 30, real Forge 1.7.10 creative inventory: 350:0/1 showed "minecraft:cooked_fished" without a name or icon
// (the 1.7.10 registry name; 1.12.2 calls it cooked_fish), and cooked salmon had the cooked cod key.
describe('1.7.10 vanilla name differences', () => {
  const zh = new NameResolver(new Map([['item.fish.cod.cooked.name', '熟鱼'], ['item.fish.salmon.cooked.name', '熟鲑鱼']]));
  it('cooked fish: 1.7.10 cooked_fished and 1.12.2 cooked_fish, cod (0) and salmon (1)', () => {
    for (const n of ['cooked_fish', 'cooked_fished']) {
      expect(zh.vanillaItem(n, 0)).toBe('熟鱼');
      expect(zh.vanillaItem(n, 1)).toBe('熟鲑鱼');
    }
  });
  it('cooked fish icons use the 1.12.2 item models for both registry names', () => {
    for (const n of ['minecraft:cooked_fish', 'minecraft:cooked_fished']) {
      expect(META_MODELS[n]!(0)).toBe('cooked_cod');
      expect(META_MODELS[n]!(1)).toBe('cooked_salmon');
      expect(META_MODELS[n]!(2)).toBeNull();
    }
  });
  it('Forge 1.7.10 item registry: 350 = minecraft:cooked_fished gets the vanilla name (not the raw registry name)', () => {
    const items = new ItemRegistry('1.7.10');
    items.names = zh;
    items.setForgeItems(new Map([[350, 'minecraft:cooked_fished'], [4096, 'IronChest:ironGoldUpgrade']]));
    expect(items.info(350, 0)).toMatchObject({ name: 'minecraft:cooked_fish', displayName: '熟鱼', known: true });
    expect(items.info(350, 1)).toMatchObject({ name: 'minecraft:cooked_fish', displayName: '熟鲑鱼', known: true });
  });
});
