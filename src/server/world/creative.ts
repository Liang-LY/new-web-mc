// Vanilla creative inventory (round 28): the tabs of the 1.7.10 / 1.12.2 client, each listing its items with their
// subtypes (all wool colours, every plank ...) in the client's order (item id order, subtypes in metadata order), plus
// the search tab (everything, mod items included) - so the web page can show the creative inventory like the game.
// This is a VANILLA data table (the client decides it in code: Block/Item.setCreativeTab + getSubItems); mods get no
// table (standing rule): their items are listed in the search tab only, metadata variants where the automatic name
// matching knows a variant family. Items that need NBT (1.12.2 potions, spawn eggs, enchanted books, tipped arrows)
// are left out: the creative action sets id + damage + count only.
import type { ItemRegistry } from './blocks.js';
import type { MinecraftVersion } from '../../shared/types.js';
import { versionSpecOf } from '../../shared/versions.js';
import type { CreativeItemView, CreativeTabView } from '../../shared/messages.js';

type Tab = 'buildingBlocks' | 'decorations' | 'redstone' | 'transportation' | 'misc' | 'food' | 'tools' | 'combat' | 'brewing' | 'materials';
/** vanilla tab order: top row, then bottom row (search and the survival inventory are added by the page / below) */
export const CREATIVE_TABS: readonly Tab[] = ['buildingBlocks', 'decorations', 'redstone', 'transportation', 'misc', 'food', 'tools', 'combat', 'brewing', 'materials'];
/** tab icons (registry name, metadata) like the client */
const TAB_ICON: Record<Tab | 'search' | 'inventory', [string, number]> = {
  buildingBlocks: ['brick_block', 0], decorations: ['double_plant', 5], redstone: ['redstone', 0], transportation: ['golden_rail', 0],
  misc: ['lava_bucket', 0], food: ['apple', 0], tools: ['iron_axe', 0], combat: ['golden_sword', 0], brewing: ['potion', 0],
  materials: ['stick', 0], search: ['compass', 0], inventory: ['chest', 0],
};
const TAB_ICON_FLATTENED: Record<Tab | 'search' | 'inventory', [string, number]> = {
  buildingBlocks: ['bricks', 0], decorations: ['peony', 0], redstone: ['redstone', 0], transportation: ['powered_rail', 0],
  misc: ['lava_bucket', 0], food: ['apple', 0], tools: ['iron_axe', 0], combat: ['golden_sword', 0], brewing: ['potion', 0],
  materials: ['stick', 0], search: ['compass', 0], inventory: ['chest', 0],
};
const COLORS16 = Array.from({ length: 16 }, (_, i) => i);
const w = (s: string) => s.trim().split(/\s+/);
/** registry names (both versions; a name that does not exist in a version is skipped) per tab */
const TAB_ITEMS: Record<Tab, string[]> = {
  buildingBlocks: w(`stone grass dirt cobblestone planks bedrock sand gravel gold_ore iron_ore coal_ore log sponge glass lapis_ore
    lapis_block sandstone wool gold_block iron_block stone_slab brick_block bookshelf mossy_cobblestone obsidian oak_stairs
    diamond_ore diamond_block stone_stairs redstone_ore ice snow clay pumpkin netherrack soul_sand glowstone lit_pumpkin
    stained_glass stonebrick melon_block brick_stairs stone_brick_stairs mycelium nether_brick nether_brick_stairs end_stone
    wooden_slab sandstone_stairs emerald_ore emerald_block spruce_stairs birch_stairs jungle_stairs cobblestone_wall quartz_ore
    quartz_block quartz_stairs stained_hardened_clay log2 acacia_stairs dark_oak_stairs prismarine sea_lantern hay_block
    hardened_clay coal_block packed_ice red_sandstone red_sandstone_stairs stone_slab2 purpur_block purpur_pillar purpur_stairs
    purpur_slab end_bricks magma nether_wart_block red_nether_brick bone_block concrete concrete_powder`),
  decorations: w(`sapling leaves web tallgrass deadbush yellow_flower red_flower brown_mushroom red_mushroom torch chest crafting_table
    furnace ladder snow_layer cactus jukebox fence monster_egg iron_bars glass_pane vine waterlily nether_brick_fence
    enchanting_table end_portal_frame dragon_egg ender_chest anvil stained_glass_pane leaves2 slime carpet double_plant
    spruce_fence birch_fence jungle_fence dark_oak_fence acacia_fence end_rod chorus_plant chorus_flower
    white_shulker_box orange_shulker_box magenta_shulker_box light_blue_shulker_box yellow_shulker_box lime_shulker_box
    pink_shulker_box gray_shulker_box silver_shulker_box cyan_shulker_box purple_shulker_box blue_shulker_box brown_shulker_box
    green_shulker_box red_shulker_box black_shulker_box white_glazed_terracotta orange_glazed_terracotta
    magenta_glazed_terracotta light_blue_glazed_terracotta yellow_glazed_terracotta lime_glazed_terracotta pink_glazed_terracotta
    gray_glazed_terracotta silver_glazed_terracotta cyan_glazed_terracotta purple_glazed_terracotta blue_glazed_terracotta
    brown_glazed_terracotta green_glazed_terracotta red_glazed_terracotta black_glazed_terracotta
    painting sign bed item_frame flower_pot skull armor_stand banner end_crystal`),
  redstone: w(`dispenser noteblock sticky_piston piston tnt lever stone_pressure_plate wooden_pressure_plate redstone_torch stone_button
    trapdoor fence_gate redstone_lamp tripwire_hook wooden_button trapped_chest light_weighted_pressure_plate
    heavy_weighted_pressure_plate daylight_detector redstone_block hopper dropper iron_trapdoor spruce_fence_gate birch_fence_gate
    jungle_fence_gate dark_oak_fence_gate acacia_fence_gate observer wooden_door iron_door redstone repeater comparator
    spruce_door birch_door jungle_door acacia_door dark_oak_door`),
  transportation: w(`golden_rail detector_rail rail activator_rail minecart saddle boat chest_minecart furnace_minecart carrot_on_a_stick
    tnt_minecart hopper_minecart elytra spruce_boat birch_boat jungle_boat acacia_boat dark_oak_boat`),
  misc: w(`beacon bucket water_bucket lava_bucket snowball milk_bucket paper book slime_ball bone ender_pearl ender_eye spawn_egg
    experience_bottle fire_charge writable_book map fireworks firework_charge iron_horse_armor golden_horse_armor
    diamond_horse_armor record_13 record_cat record_blocks record_chirp record_far record_mall record_mellohi record_stal
    record_strad record_ward record_11 record_wait`),
  food: w(`apple mushroom_stew bread porkchop cooked_porkchop golden_apple fish cooked_fish cooked_fished cake cookie melon beef
    cooked_beef chicken cooked_chicken rotten_flesh spider_eye carrot potato baked_potato poisonous_potato pumpkin_pie rabbit
    cooked_rabbit rabbit_stew mutton cooked_mutton chorus_fruit beetroot beetroot_soup`),
  tools: w(`iron_shovel iron_pickaxe iron_axe flint_and_steel wooden_shovel wooden_pickaxe wooden_axe stone_shovel stone_pickaxe
    stone_axe diamond_shovel diamond_pickaxe diamond_axe golden_shovel golden_pickaxe golden_axe wooden_hoe stone_hoe iron_hoe
    diamond_hoe golden_hoe compass fishing_rod clock shears lead name_tag`),
  combat: w(`bow arrow iron_sword wooden_sword stone_sword diamond_sword golden_sword leather_helmet leather_chestplate leather_leggings
    leather_boots chainmail_helmet chainmail_chestplate chainmail_leggings chainmail_boots iron_helmet iron_chestplate
    iron_leggings iron_boots diamond_helmet diamond_chestplate diamond_leggings diamond_boots golden_helmet golden_chestplate
    golden_leggings golden_boots spectral_arrow shield totem_of_undying`),
  brewing: w(`ghast_tear potion glass_bottle fermented_spider_eye blaze_powder magma_cream brewing_stand cauldron speckled_melon
    golden_carrot rabbit_foot dragon_breath`),
  materials: w(`coal diamond iron_ingot gold_ingot stick bowl string feather gunpowder wheat_seeds wheat flint leather brick clay_ball
    reeds egg glowstone_dust dye sugar pumpkin_seeds melon_seeds blaze_rod gold_nugget nether_wart emerald nether_star
    netherbrick quartz prismarine_shard prismarine_crystals rabbit_hide chorus_fruit_popped beetroot_seeds shulker_shell
    iron_nugget`),
};
const TAB_ITEMS_FLATTENED: Record<Tab, string[]> = {
  buildingBlocks: w(`stone granite polished_granite diorite polished_diorite andesite polished_andesite deepslate cobbled_deepslate polished_deepslate deepslate_bricks deepslate_tiles
    grass_block dirt coarse_dirt podzol cobblestone oak_planks spruce_planks birch_planks jungle_planks acacia_planks dark_oak_planks mangrove_planks cherry_planks bamboo_planks
    bedrock sand red_sand gravel gold_ore deepslate_gold_ore iron_ore deepslate_iron_ore copper_ore deepslate_copper_ore coal_ore deepslate_coal_ore oak_log spruce_log birch_log jungle_log acacia_log dark_oak_log
    sponge wet_sponge glass lapis_ore deepslate_lapis_ore lapis_block sandstone chiseled_sandstone cut_sandstone smooth_sandstone
    white_wool orange_wool magenta_wool light_blue_wool yellow_wool lime_wool pink_wool gray_wool light_gray_wool cyan_wool purple_wool blue_wool brown_wool green_wool red_wool black_wool
    gold_block iron_block copper_block raw_iron_block raw_copper_block raw_gold_block netherite_block stone_slab smooth_stone_slab oak_slab bricks bookshelf mossy_cobblestone obsidian
    oak_stairs diamond_ore deepslate_diamond_ore diamond_block cobblestone_stairs redstone_ore deepslate_redstone_ore ice snow_block clay pumpkin carved_pumpkin jack_o_lantern netherrack soul_sand soul_soil basalt smooth_basalt blackstone glowstone
    stone_bricks mossy_stone_bricks cracked_stone_bricks chiseled_stone_bricks melon brick_stairs stone_brick_stairs mycelium nether_bricks nether_brick_stairs end_stone end_stone_bricks
    sandstone_stairs emerald_ore deepslate_emerald_ore emerald_block spruce_stairs birch_stairs jungle_stairs cobblestone_wall nether_quartz_ore nether_gold_ore ancient_debris quartz_block quartz_stairs terracotta acacia_stairs dark_oak_stairs
    prismarine prismarine_bricks dark_prismarine sea_lantern hay_block coal_block packed_ice blue_ice red_sandstone purpur_block purpur_pillar purpur_stairs purpur_slab magma_block nether_wart_block bone_block tuff calcite white_concrete`),
  decorations: w(`oak_sapling spruce_sapling birch_sapling jungle_sapling acacia_sapling dark_oak_sapling oak_leaves spruce_leaves birch_leaves jungle_leaves acacia_leaves dark_oak_leaves cobweb grass fern dead_bush dandelion poppy blue_orchid allium azure_bluet red_tulip oxeye_daisy sunflower lilac rose_bush peony
    brown_mushroom red_mushroom torch soul_torch lantern soul_lantern chest crafting_table furnace blast_furnace smoker barrel cartography_table fletching_table smithing_table grindstone loom stonecutter ladder snow cactus jukebox oak_fence nether_brick_fence
    iron_bars glass_pane vine lily_pad enchanting_table end_portal_frame dragon_egg ender_chest anvil chipped_anvil damaged_anvil slime_block honey_block white_carpet end_rod chorus_plant chorus_flower
    shulker_box white_shulker_box white_glazed_terracotta painting oak_sign white_bed item_frame flower_pot skeleton_skull player_head creeper_head armor_stand white_banner end_crystal campfire soul_campfire`),
  redstone: w(`dispenser note_block sticky_piston piston tnt lever stone_pressure_plate oak_pressure_plate redstone_torch stone_button oak_trapdoor iron_trapdoor oak_fence_gate redstone_lamp tripwire_hook oak_button trapped_chest light_weighted_pressure_plate heavy_weighted_pressure_plate daylight_detector redstone_block hopper dropper observer oak_door iron_door redstone repeater comparator target`),
  transportation: w(`powered_rail detector_rail rail activator_rail minecart saddle oak_boat spruce_boat birch_boat jungle_boat acacia_boat dark_oak_boat chest_minecart furnace_minecart carrot_on_a_stick tnt_minecart hopper_minecart elytra`),
  misc: w(`beacon bucket water_bucket lava_bucket powder_snow_bucket milk_bucket snowball bone bone_meal paper book slime_ball ender_pearl ender_eye experience_bottle fire_charge writable_book map firework_rocket iron_horse_armor golden_horse_armor diamond_horse_armor music_disc_13 music_disc_cat music_disc_blocks music_disc_chirp music_disc_far music_disc_mall music_disc_mellohi music_disc_stal music_disc_strad music_disc_ward music_disc_11 music_disc_wait music_disc_pigstep music_disc_otherside`),
  food: w(`apple mushroom_stew bread porkchop cooked_porkchop golden_apple enchanted_golden_apple cod salmon tropical_fish pufferfish cooked_cod cooked_salmon cake cookie melon_slice dried_kelp sweet_berries glow_berries beef cooked_beef chicken cooked_chicken rotten_flesh spider_eye carrot potato baked_potato poisonous_potato pumpkin_pie rabbit cooked_rabbit rabbit_stew mutton cooked_mutton chorus_fruit beetroot beetroot_soup honey_bottle`),
  tools: w(`wooden_shovel wooden_pickaxe wooden_axe wooden_hoe stone_shovel stone_pickaxe stone_axe stone_hoe iron_shovel iron_pickaxe iron_axe iron_hoe golden_shovel golden_pickaxe golden_axe golden_hoe diamond_shovel diamond_pickaxe diamond_axe diamond_hoe netherite_shovel netherite_pickaxe netherite_axe netherite_hoe flint_and_steel compass recovery_compass fishing_rod clock spyglass shears brush lead name_tag`),
  combat: w(`bow crossbow arrow spectral_arrow trident wooden_sword stone_sword iron_sword golden_sword diamond_sword netherite_sword leather_helmet leather_chestplate leather_leggings leather_boots chainmail_helmet chainmail_chestplate chainmail_leggings chainmail_boots iron_helmet iron_chestplate iron_leggings iron_boots diamond_helmet diamond_chestplate diamond_leggings diamond_boots golden_helmet golden_chestplate golden_leggings golden_boots netherite_helmet netherite_chestplate netherite_leggings netherite_boots shield totem_of_undying`),
  brewing: w(`ghast_tear glass_bottle fermented_spider_eye blaze_powder magma_cream brewing_stand cauldron glistering_melon_slice golden_carrot rabbit_foot phantom_membrane dragon_breath`),
  materials: w(`coal charcoal diamond emerald lapis_lazuli amethyst_shard raw_iron raw_copper raw_gold iron_ingot copper_ingot gold_ingot netherite_scrap netherite_ingot stick bowl string feather gunpowder wheat_seeds wheat flint leather clay_ball sugar_cane egg glowstone_dust white_dye black_dye red_dye blue_dye green_dye yellow_dye sugar pumpkin_seeds melon_seeds blaze_rod gold_nugget iron_nugget nether_wart nether_star quartz prismarine_shard prismarine_crystals rabbit_hide popped_chorus_fruit beetroot_seeds shulker_shell`),
};
const r = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
/** 1.7.10 potions in the brewing tab (damage values: water bottle, then each effect normal / extended / II, then splash) */
const POTIONS_1710 = (() => {
  const base = [[8193, 8257, 8225], [8194, 8258, 8226], [8195, 8259], [8196, 8260, 8228], [8197, 8229], [8198, 8262], [8200, 8264],
    [8201, 8265, 8233], [8202, 8266], [8204, 8236], [8205, 8269], [8206, 8270]].flat();
  return [0, ...base, ...base.map((d) => d + 8191)];
})();
/** 1.7.10 spawn eggs: damage = entity id (the client's egg list) */
const EGGS_1710 = [50, 51, 52, 54, 55, 56, 57, 58, 59, 60, 61, 62, 65, 66, 90, 91, 92, 93, 94, 95, 96, 98, 100, 120];
/** subtypes (metadata) of items with variants; absent = [0]; [] = not listed in this version */
function subtypes(name: string, v: MinecraftVersion): number[] {
  const old = v === '1.7.10';
  switch (name) {
    case 'stone': return old ? [0] : r(0, 6);
    case 'dirt': return old ? [0, 2] : r(0, 2);
    case 'sponge': return old ? [0] : [0, 1];
    case 'planks': case 'sapling': case 'wooden_slab': case 'double_plant': return r(0, 5);
    case 'sand': case 'leaves2': case 'log2': case 'cobblestone_wall': case 'coal': case 'golden_apple': case 'cooked_fish': case 'cooked_fished': return [0, 1];
    case 'log': case 'leaves': case 'stonebrick': case 'fish': return r(0, 3);
    case 'sandstone': case 'red_sandstone': case 'quartz_block': case 'prismarine': case 'anvil': return r(0, 2);
    case 'tallgrass': return [1, 2];
    case 'red_flower': return r(0, 8);
    case 'stone_slab': return [0, 1, 3, 4, 5, 6, 7];
    case 'monster_egg': return r(0, 5);
    case 'wool': case 'carpet': case 'stained_glass': case 'stained_glass_pane': case 'stained_hardened_clay': case 'dye':
    case 'concrete': case 'concrete_powder': case 'bed': return old && name === 'bed' ? [0] : COLORS16;
    case 'banner': return COLORS16.slice().reverse();
    case 'skull': return old ? r(0, 4) : r(0, 5);
    case 'potion': return old ? POTIONS_1710 : [];
    case 'spawn_egg': return old ? EGGS_1710 : [];
    default: return [0];
  }
}

const cache = new WeakMap<object, { key: string; tabs: CreativeTabView[]; names: unknown; icons: unknown }>();
/** tab names when the lang files have none (itemGroup.<id>) */
const TAB_NAME: Record<string, string> = {
  buildingBlocks: '建筑方块', decorations: '装饰性方块', redstone: '红石', transportation: '交通运输', misc: '杂项', food: '食物',
  tools: '工具', combat: '战斗用品', brewing: '酿造', materials: '材料', search: '搜索物品', inventory: '生存模式物品栏',
};

/**
 * tabs for an instance's item registry (its version, the server's ids, the display names and icons of its resource
 * list). Cached per registry until the names/icons source changes.
 */
export function creativeTabs(items: ItemRegistry): CreativeTabView[] {
  const key = `${items.mcVersion}|${items.forgeActive}|${items.modEntries().length}`;
  const hit = cache.get(items);
  if (hit && hit.key === key && hit.names === items.names && hit.icons === items.icons) return hit.tabs;
  const v = items.mcVersion;
  const flat = versionSpecOf(v).isFlattened;
  const tabIconMap = flat ? TAB_ICON_FLATTENED : TAB_ICON;
  const tabItemMap = flat ? TAB_ITEMS_FLATTENED : TAB_ITEMS;
  const tabName = (id: string) => items.names?.lang.get(`itemGroup.${id}`) ?? TAB_NAME[id] ?? id;
  const idOf = items.vanillaIds();
  const view = (id: number, damage: number): CreativeItemView => {
    const i = items.info(id, damage);
    const icon = items.icon(id, damage);
    return { id, damage, name: i.displayName, registry: i.name, stack: i.stackSize, ...(icon ? { icon } : {}), ...(i.guess ? { guess: true } : {}) };
  };
  const tabs: CreativeTabView[] = [];
  const all: CreativeItemView[] = [];
  for (const t of CREATIVE_TABS) {
    const list: { id: number; name: string }[] = [];
    const ids = new Set<number>(); // two names of one item (1.7.10 Forge "cooked_fished" = minecraft-data "cooked_fish") count once
    for (const n of tabItemMap[t]) { const id = idOf.get(n); if (id !== undefined && !ids.has(id)) { ids.add(id); list.push({ id, name: n }); } }
    list.sort((a, b) => a.id - b.id);
    const out: CreativeItemView[] = [];
    for (const { id, name } of list) for (const d of (flat ? [0] : subtypes(name, v))) out.push(view(id, d));
    const [iconName, iconMeta] = tabIconMap[t];
    const iconId = idOf.get(iconName);
    tabs.push({ id: t, name: tabName(t), icon: iconId !== undefined ? items.icon(iconId, iconMeta) : undefined, items: out });
    all.push(...out);
  }
  // search tab: every vanilla entry above, then the server's mod items (variants when a family is known)
  const mods: CreativeItemView[] = [];
  for (const { id, name } of items.modEntries()) {
    const n = flat ? 1 : Math.max(1, Math.min(16, items.names?.matcher?.variantCount(name, items.isBlock(name) ? 'block' : 'item') ?? 1));
    for (let d = 0; d < n && mods.length < 4000; d++) mods.push(view(id, d));
  }
  const [sName, sMeta] = tabIconMap.search;
  const sId = idOf.get(sName);
  tabs.push({ id: 'search', name: tabName('search'), icon: sId !== undefined ? items.icon(sId, sMeta) : undefined, items: [...all, ...mods] });
  const cId = idOf.get(tabIconMap.inventory[0]);
  tabs.push({ id: 'inventory', name: tabName('inventory'), icon: cId !== undefined ? items.icon(cId, 0) : undefined, items: [] });
  cache.set(items, { key, tabs, names: items.names, icons: items.icons });
  return tabs;
}
