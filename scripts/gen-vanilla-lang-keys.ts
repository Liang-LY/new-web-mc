// Generates src/server/resources/vanilla-lang-keys.json: Minecraft 1.12.2 item/block (+ metadata) -> translation key.
// Only KEYS are written (identifiers like "tile.stone.granite.name"), never Mojang's text: the names themselves come
// at runtime from lang files the user imports (e.g. zh_cn.lang), so no game text is shipped with this program.
//
// How: minecraft-data's English display names are looked up in the vanilla en_us.lang (read from a local
// minecraft_server/client 1.12.2 jar or an extracted en_us.lang) to find the key; names that differ in wording are
// covered by the MANUAL table below, and every key is checked to exist in en_us.lang.
//
//   node --import tsx scripts/gen-vanilla-lang-keys.ts path/to/en_us.lang
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const md = require('minecraft-data')('1.12.2');
type Entry = { id: number; name: string; displayName: string; variations?: { metadata: number; displayName: string }[] };

const file = process.argv[2];
if (!file) { console.error('usage: gen-vanilla-lang-keys.ts <en_us.lang>'); process.exit(2); }
const en = new Map<string, string>();
for (const l of fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) { const i = l.indexOf('='); if (i > 0) en.set(l.slice(0, i), l.slice(i + 1).trim()); }
const byVal = new Map<string, string[]>();
for (const [k, v] of en) {
  if (!/^(item|tile)\..*\.name$/.test(k)) continue;
  const lv = v.toLowerCase();
  if (!byVal.has(lv)) byVal.set(lv, []);
  byVal.get(lv)!.push(k);
}

const COLORS = ['white', 'orange', 'magenta', 'lightBlue', 'yellow', 'lime', 'pink', 'gray', 'silver', 'cyan', 'purple', 'blue', 'brown', 'green', 'red', 'black'];
const DYE_ORDER = [...COLORS].reverse(); // banner damage = dye damage (0 = black)
const metas = (list: string[], f: (x: string) => string) => Object.fromEntries(list.map((x, i) => [String(i), f(x)]));
/** keys whose English wording differs from minecraft-data's display names ("a|b" = name a + description b) */
const MANUAL: { items: Record<string, string | Record<string, string>>; blocks: Record<string, string | Record<string, string>> } = {
  items: {
    stone: metas(['stone', 'granite', 'graniteSmooth', 'diorite', 'dioriteSmooth', 'andesite', 'andesiteSmooth'], (x) => `tile.stone.${x}.name`),
    stonebrick: metas(['default', 'mossy', 'cracked', 'chiseled'], (x) => `tile.stonebricksmooth.${x}.name`),
    stone_slab: metas(['stone', 'sand', 'wood', 'cobble', 'brick', 'smoothStoneBrick', 'netherBrick', 'quartz'], (x) => `tile.stoneSlab.${x}.name`),
    stained_hardened_clay: metas(COLORS, (c) => `tile.clayHardenedStained.${c}.name`),
    hardened_clay: 'tile.clayHardened.name',
    sapling: metas(['oak', 'spruce', 'birch', 'jungle', 'acacia', 'big_oak'], (x) => `tile.sapling.${x}.name`),
    brown_mushroom: 'tile.mushroom.name', red_mushroom: 'tile.mushroom.name',
    brown_mushroom_block: 'tile.mushroom.name', red_mushroom_block: 'tile.mushroom.name',
    stone_button: 'tile.button.name', wooden_button: 'tile.button.name',
    monster_egg: metas(['stone', 'cobble', 'brick', 'mossybrick', 'crackedbrick', 'chiseledbrick'], (x) => `tile.monsterStoneEgg.${x}.name`),
    end_portal_frame: 'tile.endPortalFrame.name',
    daylight_detector: 'tile.daylightDetector.name',
    double_plant: metas(['sunflower', 'syringa', 'grass', 'fern', 'rose', 'paeonia'], (x) => `tile.doublePlant.${x}.name`),
    silver_glazed_terracotta: 'tile.glazedTerracottaSilver.name',
    concrete: metas(COLORS, (c) => `tile.concrete.${c}.name`),
    concrete_powder: metas(COLORS, (c) => `tile.concretePowder.${c}.name`),
    golden_apple: { 0: 'item.appleGold.name', 1: 'item.appleGold.name' },
    // round 30: minecraft-data has no metadata variants for cooked_fish; meta 1 is cooked salmon (vanilla ItemFishFood)
    cooked_fish: { 0: 'item.fish.cod.cooked.name', 1: 'item.fish.salmon.cooked.name' },
    boat: 'item.boat.oak.name',
    bed: metas(COLORS, (c) => `item.bed.${c}.name`),
    spawn_egg: 'item.monsterPlacer.name',
    flower_pot: 'item.flowerPot.name',
    banner: metas(DYE_ORDER, (c) => `item.banner.${c}.name`),
    ...Object.fromEntries(['13', 'cat', 'blocks', 'chirp', 'far', 'mall', 'mellohi', 'stal', 'strad', 'ward', '11', 'wait'].map((r) => [`record_${r}`, `item.record.name|item.record.${r}.desc`])),
  },
  blocks: {
    water: 'tile.water.name', flowing_water: 'tile.water.name', lava: 'tile.lava.name', flowing_lava: 'tile.lava.name',
    piston_head: 'tile.pistonBase.name',
    double_stone_slab: metas(['stone', 'sand', 'wood', 'cobble', 'brick', 'smoothStoneBrick', 'netherBrick', 'quartz'], (x) => `tile.stoneSlab.${x}.name`),
    double_wooden_slab: metas(['oak', 'spruce', 'birch', 'jungle', 'acacia', 'big_oak'], (x) => `tile.woodSlab.${x}.name`),
    double_stone_slab2: 'tile.stoneSlab2.red_sandstone.name',
    purpur_double_slab: 'tile.purpurSlab.name',
    redstone_wire: 'tile.redstoneDust.name',
    lit_furnace: 'tile.furnace.name',
    standing_sign: 'tile.sign.name', wall_sign: 'tile.sign.name',
    lit_redstone_ore: 'tile.oreRedstone.name',
    portal: 'tile.portal.name',
    melon_stem: 'tile.pumpkinStem.name',
    powered_comparator: 'item.comparator.name', unpowered_comparator: 'item.comparator.name',
    daylight_detector_inverted: 'tile.daylightDetector.name',
  },
};

/** the most specific key among the candidates, tile.* preferred for blocks and item.* for items */
function pick(name: string | undefined, block: boolean): string | null {
  const cands = name === undefined ? undefined : byVal.get(name.trim().toLowerCase());
  if (!cands?.length) return null;
  const pref = block ? 'tile.' : 'item.';
  const sorted = [...cands].sort((a, b) => Number(b.startsWith(pref)) - Number(a.startsWith(pref)) || b.split('.').length - a.split('.').length || a.localeCompare(b));
  return sorted[0]!;
}
const exists = (k: string) => k.split('|').every((p) => en.has(p));
const dropped: string[] = [];
function clean(v: string | Record<string, string>, what: string): string | Record<string, string> | null {
  if (typeof v === 'string') { if (exists(v)) return v; dropped.push(`${what}: ${v}`); return null; }
  const o: Record<string, string> = {};
  for (const [m, k] of Object.entries(v)) { if (exists(k)) o[m] = k; else dropped.push(`${what}:${m}: ${k}`); }
  return Object.keys(o).length ? o : null;
}

function table(list: Entry[], isBlock: (e: Entry) => boolean, manual: Record<string, string | Record<string, string>>) {
  const out: Record<string, string | Record<string, string>> = {};
  let exact = 0, miss = 0;
  for (const e of list) {
    const block = isBlock(e);
    if (manual[e.name]) { const c = clean(manual[e.name]!, e.name); if (c) out[e.name] = c; continue; }
    // block items: minecraft-data often has the variants only on the block entry (wool colours, log types ...)
    const vars = e.variations?.length ? e.variations : e.id < 256 && md.blocksByName[e.name]?.variations?.length ? md.blocksByName[e.name].variations as Entry['variations'] : undefined;
    if (vars?.length) {
      const o: Record<string, string> = {};
      for (const v of vars) { const k = pick(v.displayName, block); if (k) { o[String(v.metadata)] = k; exact++; } else miss++; }
      // the item's own name as default ("*") for variants that only differ in orientation/state
      const def = pick(e.displayName, block);
      if (def && !Object.values(o).includes(def)) o['*'] = def;
      else if (def && Object.keys(o).length < vars.length) o['*'] = def;
      if (Object.keys(o).length) out[e.name] = o;
    } else {
      const k = pick(e.displayName, block);
      if (k) { out[e.name] = k; exact++; } else miss++;
    }
  }
  return { out, exact, miss };
}

const items = table(md.itemsArray as Entry[], (e) => e.id < 256, MANUAL.items); // item ids < 256 are block items
// blocks: only those whose key differs from the item of the same name (or that have no item)
const blocksAll = table((md.blocksArray as Entry[]).filter((b) => !md.itemsByName[b.name] || MANUAL.blocks[b.name]), () => true, MANUAL.blocks);
const res = {
  _comment: 'Minecraft 1.12.2 translation KEYS only (no game text). Generated by scripts/gen-vanilla-lang-keys.ts from minecraft-data + en_us.lang. "a|b" = name a with description b.',
  items: items.out,
  blocks: blocksAll.out,
};
const target = path.resolve('src/server/resources/vanilla-lang-keys.json');
fs.writeFileSync(target, JSON.stringify(res, null, 0) + '\n');
console.log(`items: ${Object.keys(items.out).length} entries (${items.exact} matched, ${items.miss} unmatched); blocks: ${Object.keys(blocksAll.out).length} (${blocksAll.miss} unmatched); dropped manual keys: ${dropped.length ? dropped.join(', ') : 'none'}`);
