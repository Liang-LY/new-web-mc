// Which armor slot of the player window an item may go into (5 head, 6 chest, 7 legs, 8 feet), like the vanilla
// ContainerPlayer armor slots: ItemArmor by its armor type, plus pumpkin and skulls on the head (1.7.10 Item.isValidArmor,
// 1.12.2 EntityLiving.getSlotForItemStack) and the elytra on the chest (1.12.2). Mod items: a registry name ending in
// helmet/chestplate/leggings/boots (or starting with it, e.g. ItemHelmetX) is taken as that piece (a guess, the server decides); anything else is unknown and
// the click is not predicted (the settle resync after every accepted click shows what the server did).
import { DEFAULT_MC_VERSION, versionSpecOf, type MinecraftVersion } from './versions.js';

export const ARMOR_SLOTS = [5, 6, 7, 8] as const;
const PIECES: [RegExp, number][] = [[/helmet$/, 5], [/chestplate$/, 6], [/leggings$/, 7], [/boots$/, 8]];
const VANILLA_MATERIALS = ['leather', 'chainmail', 'iron', 'golden', 'diamond', 'netherite'];
const HEAD_ITEMS = new Set([
  'pumpkin', 'carved_pumpkin', 'skull', 'turtle_helmet',
  'skeleton_skull', 'wither_skeleton_skull', 'zombie_head', 'creeper_head', 'player_head', 'dragon_head', 'piglin_head',
]);

/** 5..8, null = never an armor item (known vanilla item), undefined = not known (mod item) */
export function armorSlotFor(regName: string | null | undefined, mcVersion: MinecraftVersion = DEFAULT_MC_VERSION): number | null | undefined {
  if (!regName) return undefined;
  const i = regName.indexOf(':');
  const ns = i > 0 ? regName.slice(0, i).toLowerCase() : 'minecraft';
  const path = (i > 0 ? regName.slice(i + 1) : regName).toLowerCase();
  if (ns === 'minecraft') {
    if (HEAD_ITEMS.has(path)) return 5;
    if (path === 'elytra' && versionSpecOf(mcVersion).hasElytra) return 6;
    const m = /^([a-z]+)_(helmet|chestplate|leggings|boots)$/.exec(path);
    if (m && VANILLA_MATERIALS.includes(m[1]!)) return PIECES.find(([re]) => re.test(path))![1];
    return null;
  }
  // "..._helmet" / "BootsOfX" / "ItemHelmetThaumium": the piece as the last word, or the first one (after "item");
  // words split at separators and camel case, so "bootstrap" is no boots
  const words = (i > 0 ? regName.slice(i + 1) : regName).replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z]+/).filter(Boolean);
  const first = words[0] === 'item' ? words[1] : words[0], last = words.at(-1);
  for (const [re, slot] of PIECES) { const w = re.source.slice(0, -1); if (first === w || last === w) return slot; }
  return undefined;
}

/** vanilla armor texture of an item for the 3D player model: models/armor/<material>_layer_<1|2>, or null */
export function armorTexture(regName: string | null | undefined): { tex: string; layer: 1 | 2; tint?: number } | null {
  if (!regName) return null;
  const path = regName.replace(/^minecraft:/, '').toLowerCase();
  const m = /^(leather|chainmail|iron|golden|diamond|netherite)_(helmet|chestplate|leggings|boots)$/.exec(path);
  if (!m) return null;
  const mat = m[1] === 'golden' ? 'gold' : m[1]!;
  const layer = m[2] === 'leggings' ? 2 : 1;
  // undyed leather armor colour (ItemArmor.getColor without NBT); a dyed colour is in the item NBT (not read)
  return { tex: `minecraft:models/armor/${mat}_layer_${layer}`, layer, ...(mat === 'leather' ? { tint: 0xa06540 } : {}) };
}
