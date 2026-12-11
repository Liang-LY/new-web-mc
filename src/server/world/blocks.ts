import { createRequire } from 'node:module';
import { VANILLA_1710_ALIASES, type NameResolver } from '../resources/names.js';
import type { MinecraftVersion } from '../../shared/types.js';
import { blockIdOf, blockMetaOf } from '../../shared/block-state.js';
import { versionSpecOf } from '../../shared/versions.js';
const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-var-requires
const mcData = require('minecraft-data')('1.12.2');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const mcData1201 = require('minecraft-data')('1.20.1');

export type Collision = 'none' | 'full' | 'partial' | 'unknown';
export interface BlockInfo {
  state: number;
  id: number;
  meta: number;
  name: string; // registry name without namespace for vanilla, full "mod:name" for mods
  displayName: string;
  known: boolean; // collision data is known (vanilla data or a user mark)
  collision: Collision;
  /** where `collision` comes from: vanilla data, the default for named mod blocks (full cube), a user mark, inferred resource model, or nothing */
  collisionSource: 'vanilla' | 'assumed' | 'inferred' | 'inferred_soft' | 'user' | 'unknown';
  boxes: number[][]; // [x0,y0,z0,x1,y1,z1] in block space; empty when none/unknown
  fluid: 'water' | 'lava' | 'mod_hazard' | null;
  /** a player could dig it: not air, not a fluid, not unbreakable (vanilla hardness null/negative: bedrock,
   * portals, command blocks); named or unknown mod blocks count as diggable. `*` in mine_area uses this. */
  diggable: boolean;
  climbable: boolean;
  color: string;
  /** precomputed hazard flag for pathfinding (fire, cactus, magma, berry bush, wither rose, etc.) */
  dangerCell?: boolean;
  /** precomputed thin mod conduit/cable heuristic when collisionSource === 'assumed' */
  thinConduitAssumed?: boolean;
}

type Shapes = { blocks: Record<string, number | number[]>; shapes: Record<string, number[][]> };

// Representative colours (substitute appearance when no texture pack is imported)
const COLORS: Record<string, string> = {
  stone: '#7d7d7d', grass: '#5d9b3a', grass_block: '#5d9b3a', dirt: '#86603f', cobblestone: '#6b6b6b', planks: '#a3844f', oak_planks: '#a3844f', bedrock: '#333333',
  sand: '#dbd3a0', gravel: '#857f7c', gold_ore: '#b5a764', iron_ore: '#a58b77', coal_ore: '#545454', copper_ore: '#7a6f62',
  deepslate: '#4a4a4e', cobbled_deepslate: '#46464a', deepslate_iron_ore: '#6e635a', deepslate_gold_ore: '#7d7349', deepslate_coal_ore: '#38383c', deepslate_diamond_ore: '#537b7d', deepslate_copper_ore: '#675e56',
  tuff: '#5c5e58', calcite: '#dfe0db', log: '#6b5433', oak_log: '#6b5433', leaves: '#3f7a2a', oak_leaves: '#3f7a2a', glass: '#c0e0f0',
  chest: '#a0712c', barrel: '#7c5c34', furnace: '#595959', lit_furnace: '#6b5a40', blast_furnace: '#505054', smoker: '#61594e',
  water: '#2f5fd0', flowing_water: '#2f5fd0', bubble_column: '#2f5fd0', lava: '#e0601a', flowing_lava: '#e0601a',
  tallgrass: '#6aa84f', short_grass: '#6aa84f', tall_grass: '#6aa84f', red_flower: '#c83232', yellow_flower: '#e0d040',
  torch: '#f0c040', crafting_table: '#8a6236', wool: '#e8e8e8', white_wool: '#e8e8e8', brick_block: '#96503c', bricks: '#96503c',
  stone_slab: '#a0a0a0', snow_layer: '#f5f8fa', snow: '#f5f8fa', ice: '#90b8f0', blue_ice: '#74a7fd', obsidian: '#1a1428', diamond_ore: '#7ccfd0',
  hopper: '#404040', iron_block: '#d8d8d8', gold_block: '#f0d040', stonebrick: '#7a7a7a', stone_bricks: '#7a7a7a', sandstone: '#d8cc98',
  cobweb: '#e0e0e0', slime_block: '#73c262', nether_portal: '#8a32d6',
};

const FLATTENED_AIR = new Set(['air', 'cave_air', 'void_air']);
const SUBMERGED_PLANTS = new Set(['seagrass', 'tall_seagrass', 'kelp', 'kelp_plant']);

function isWaterloggedState(vb: any, meta: number): boolean {
  const states = vb?.states as { name: string; num_values: number }[] | undefined;
  if (!Array.isArray(states) || !states.length || meta < 0) return false;
  let stride = 1;
  for (let i = states.length - 1; i >= 0; i--) {
    const st = states[i]!;
    if (st.name === 'waterlogged') return (Math.floor(meta / stride) % st.num_values) === 0;
    stride *= Math.max(1, st.num_values || 1);
  }
  return false;
}

const CLIMBABLE_NAMES = new Set([
  'ladder', 'vine', 'scaffolding',
  'twisting_vines', 'twisting_vines_plant',
  'weeping_vines', 'weeping_vines_plant',
  'cave_vines', 'cave_vines_plant',
]);

const DANGER_CELL_NAMES = new Set([
  'fire', 'soul_fire', 'campfire', 'soul_campfire', 'cactus',
  'magma_block', 'magma', 'lava_cauldron', 'powder_snow', 'sweet_berry_bush', 'wither_rose',
]);

const THIN_CONDUIT_RE = /(cable|pipe|duct|conduit|transmitter|cable_bus|wire|tube)$/i;

function hashColor(name: string): string {
  let h = 2166136261;
  for (let i = 0; i < name.length; i++) h = Math.imul(h ^ name.charCodeAt(i), 16777619);
  const r = 90 + (h & 0x7f), g = 90 + ((h >> 8) & 0x7f), b = 90 + ((h >> 16) & 0x7f);
  return '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('');
}

export const UNKNOWN_COLOR = '#ff00ff';

/**
 * Per-instance block registry. Different servers (esp. Forge packs) assign different numeric
 * ids, so this is NOT global. Vanilla data is only trusted for ids that are vanilla on this server.
 */
export class BlockRegistry {
  readonly mcData: any;
  private readonly shapes: Shapes;
  readonly isFlattened: boolean;
  constructor(public readonly mcVersion: MinecraftVersion = '1.12.2') {
    this.isFlattened = versionSpecOf(mcVersion).isFlattened;
    this.mcData = require('minecraft-data')(mcVersion);
    this.shapes = this.mcData.blockCollisionShapes as Shapes;
  }
  private cache = new Map<number, BlockInfo>();
  /** id -> registry name from Forge registry sync (minecraft:blocks) */
  private forgeNames = new Map<number, string>();
  /** flattened blockStateId -> registry name if explicit state mappings are provided */
  private forgeStates = new Map<number, string>();
  private overrides = new Map<string, Collision>();
  private inferredSource: ReadonlyMap<string, 'fluid_hazard' | 'assumed_none' | 'unknown'> | undefined = undefined;
  private inferred = new Map<string, 'fluid_hazard' | 'assumed_none' | 'unknown'>();
  public forgeActive = false;

  setForgeBlocks(map: Map<number, string>) {
    this.forgeNames = map;
    if (this.isFlattened) this.forgeStates.clear();
    this.forgeActive = true;
    this.cache.clear();
  }
  setForgeBlockStates(map: Map<number, string>) {
    this.forgeStates = map;
    this.forgeActive = true;
    this.cache.clear();
  }
  hasVanillaBlock(name: string): boolean {
    return !!this.mcData.blocksByName[name.replace(/^minecraft:/, '')];
  }
  getInferredCollisions(): ReadonlyMap<string, 'fluid_hazard' | 'assumed_none' | 'unknown'> | undefined {
    return this.inferredSource;
  }
  setInferredCollisions(map?: ReadonlyMap<string, 'fluid_hazard' | 'assumed_none' | 'unknown'>) {
    this.inferredSource = map;
    this.inferred = map ? new Map(map) : new Map();
    this.cache.clear();
  }
  /** user marks for mod blocks (registry name "mod:block" -> solid / passable); vanilla blocks keep their data */
  setOverrides(o: Record<string, 'full' | 'none'> | undefined) {
    // (instances.json may be edited by hand: keep only well-formed entries)
    const ok = o && typeof o === 'object' ? Object.entries(o).filter(([k, v]) => k.includes(':') && !k.startsWith('minecraft:') && (v === 'full' || v === 'none')) : [];
    this.overrides = new Map(ok);
    this.cache.clear();
  }

  info(state: number): BlockInfo {
    let c = this.cache.get(state);
    if (!c) {
      c = this.compute(state);
      this.cache.set(state, c);
    }
    return c;
  }

  /** True for air states including flattened cave_air / void_air. */
  isAirState(state: number): boolean {
    if (state === 0) return true;
    if (!this.isFlattened) return blockIdOf(state) === 0;
    const vb = this.mcData.blocksByStateId?.[state];
    return !!vb && FLATTENED_AIR.has(vb.name);
  }

  /** Compare block identity modulo active/lit state variants cleanly for both legacy and flattened blocks. */
  sameBlockFamily(aState: number, bState: number): boolean {
    if (!this.isFlattened) return blockFamily(blockIdOf(aState)) === blockFamily(blockIdOf(bState));
    return this.info(aState).name === this.info(bState).name;
  }

  /** True if placed block state corresponds to the held item id cleanly across legacy and flattened registries. */
  matchesItem(blockState: number, itemId: number, items: ItemRegistry): boolean {
    if (!this.isFlattened) return blockIdOf(blockState) === itemId;
    const bName = this.info(blockState).name.replace(/^minecraft:/, '');
    const iName = items.info(itemId).name.replace(/^minecraft:/, '');
    return bName === iName || (bName === 'redstone_wire' && iName === 'redstone');
  }

  private compute(state: number): BlockInfo {
    let id: number;
    let meta: number;
    let vanillaName: string | null = null;
    let fullName: string | null = null;
    if (this.isFlattened) {
      const sb = this.mcData.blocksByStateId?.[state] ?? null;
      if (sb) {
        id = sb.id;
        meta = Math.max(0, state - (sb.minStateId ?? state));
        vanillaName = sb.name;
      } else if (this.forgeActive && this.forgeStates.has(state)) {
        id = state;
        meta = 0;
        fullName = this.forgeStates.get(state)!;
        if (fullName.startsWith('minecraft:')) vanillaName = fullName.slice(10);
      } else {
        id = state;
        meta = 0;
      }
    } else {
      id = blockIdOf(state);
      meta = blockMetaOf(state);
      if (this.forgeActive && this.forgeNames.has(id)) {
        fullName = this.forgeNames.get(id)!;
        if (fullName.startsWith('minecraft:')) vanillaName = fullName.slice(10);
      } else if (!this.forgeActive && this.mcData.blocks[id]) {
        vanillaName = this.mcData.blocks[id].name;
      } else if (this.forgeActive && id < 256 && this.mcData.blocks[id]) {
        // Forge keeps vanilla ids < 256 stable in 1.12
        vanillaName = this.mcData.blocks[id].name;
      }
    }
    const vb = vanillaName ? this.mcData.blocksByName[vanillaName] : null;
    const name = vanillaName ?? fullName ?? `unknown:${id}`;
    const displayName = vb?.displayName ?? fullName ?? (this.isFlattened ? `未知方块 #${state}` : `未知方块 #${id}:${meta}`);
    const ov = this.overrides.get(name);
    let collision: Collision = 'unknown';
    let boxes: number[][] = [];
    let known = false;
    let collisionSource: BlockInfo['collisionSource'] = 'unknown';
    const inf = !vanillaName && fullName ? this.inferred.get(fullName) : undefined;
    const pureFluid: BlockInfo['fluid'] = this.isFlattened
      ? (vb && (vb.name === 'water' || vb.name === 'bubble_column') ? 'water' : vb && vb.name === 'lava' ? 'lava' : null)
      : (vb && /water/.test(vb.name) ? 'water' : vb && /lava/.test(vb.name) ? 'lava' : null);
    let fluid: BlockInfo['fluid'] = pureFluid;
    if (ov && !vanillaName) {
      collision = ov;
      boxes = ov === 'full' ? [[0, 0, 0, 1, 1, 1]] : [];
      known = true;
      collisionSource = 'user';
    } else if (vb && this.shapes.blocks[vb.name] !== undefined) {
      collisionSource = 'vanilla';
      const s = this.shapes.blocks[vb.name]!;
      const idx = Array.isArray(s) ? (s[meta] ?? s[0]!) : s;
      boxes = this.shapes.shapes[String(idx)] ?? [];
      known = true;
      if (boxes.length === 0) collision = 'none';
      else if (boxes.length === 1 && boxes[0]!.join(',') === '0,0,0,1,1,1') collision = 'full';
      else collision = 'partial';
    } else if (inf === 'fluid_hazard') {
      collision = 'none';
      boxes = [];
      known = true;
      collisionSource = 'inferred';
      fluid = 'mod_hazard';
    } else if (inf === 'assumed_none') {
      collision = 'none';
      boxes = [];
      known = false;
      collisionSource = 'inferred_soft';
    } else if (inf === 'unknown') {
      collision = 'unknown';
      boxes = [];
      known = false;
      collisionSource = 'unknown';
    } else if (fullName && !vanillaName) {
      // named mod block without collision data: treated as a full cube (most mod machines/blocks are). Irregular ones
      // (cables, panels, plants) can be marked passable by the user. `known` stays false: it is an assumption.
      collision = 'full';
      boxes = [[0, 0, 0, 1, 1, 1]];
      collisionSource = 'assumed';
    }
    const isAir = id === 0 || (!!vb && this.isFlattened && FLATTENED_AIR.has(vb.name));
    if (isAir) { collision = 'none'; boxes = []; known = true; collisionSource = 'vanilla'; fluid = null; }
    if (!fluid && !isAir && this.isFlattened && vb && (SUBMERGED_PLANTS.has(vb.name) || (collision === 'none' && isWaterloggedState(vb, meta)))) {
      fluid = 'water';
    }
    const climbable = !!vb && CLIMBABLE_NAMES.has(vb.name);
    const diggable = !isAir && !pureFluid && (!vb || (typeof vb.hardness === 'number' && vb.hardness >= 0 && vb.diggable !== false));
    const color = !known ? UNKNOWN_COLOR : COLORS[name] ?? hashColor(name);
    const baseName = name.startsWith('minecraft:') ? name.slice(10) : name;
    const dangerCell = DANGER_CELL_NAMES.has(baseName);
    const thinConduitAssumed = collisionSource === 'assumed' && THIN_CONDUIT_RE.test(name);
    return { state, id, meta, name, displayName, known, collision, collisionSource, boxes, fluid, diggable, climbable, color, dangerCell, thinConduitAssumed };
  }

  static vanillaBlockIdByName(name: string): number | null {
    const b = mcData.blocksByName[name.replace(/^minecraft:/, '')];
    return b ? b.id : null;
  }
}

export interface ItemInfo {
  name: string;
  displayName: string;
  stackSize: number;
  known: boolean;
  maxDurability?: number;
  /** mod item whose name comes from a guess (metadata variant by lang-file order, modMatch.ts) */
  guess?: boolean;
}

export class ItemRegistry {
  private readonly mcData: any;
  readonly isFlattened: boolean;
  constructor(public readonly mcVersion: MinecraftVersion = '1.12.2') {
    this.isFlattened = versionSpecOf(mcVersion).isFlattened;
    this.mcData = require('minecraft-data')(mcVersion);
  }
  private forgeNames = new Map<number, string>();
  /** registry names of the server's blocks (Forge registry sync): an item with such a name is a block item */
  private blockNames = new Set<string>();
  forgeActive = false;
  /** display names from the imported lang files (set by the gateway from the instance's resource list) */
  names: NameResolver | null = null;
  /** inventory icons of the instance's resources (set by the gateway): registry name + metadata -> icon key */
  icons: { icon(name: string, meta: number, block?: boolean): string | null } | null = null;
  private vanillaIdsCache: Map<string, number> | null = null;
  private vanillaIdsForgeActive = false;
  private modEntriesCache: { id: number; name: string }[] | null = null;
  private idByRegCache: Map<string, number> | null = null;
  private idByRegForgeActive = false;
  private infoCache = new Map<number, ItemInfo>();
  private infoCacheNames: NameResolver | null = null;
  private infoCacheForgeActive = false;
  private allCache: { id: number; name: string; displayName: string; source: 'vanilla' | 'forge-registry'; damage: number | null }[] | null = null;
  private allCacheNames: NameResolver | null = null;
  private allCacheForgeActive = false;

  private invalidateCaches() {
    this.vanillaIdsCache = null;
    this.modEntriesCache = null;
    this.idByRegCache = null;
    this.infoCache.clear();
    this.allCache = null;
  }

  icon(id: number, damage = 0): string | undefined {
    const i = this.info(id, damage);
    return i.name.startsWith('unknown:') ? undefined : this.icons?.icon(i.name, this.isFlattened ? 0 : damage, this.isBlock(i.name)) ?? undefined;
  }
  setForgeItems(m: Map<number, string>) {
    this.forgeNames = m;
    this.forgeActive = true;
    this.invalidateCaches();
  }
  setForgeBlockNames(names: Iterable<string>) {
    this.blockNames = new Set(names);
    this.infoCache.clear();
  }
  /** O(1) lookup of numeric item id by registry name ("minecraft:stone", "stone", or "mod:item"). */
  idByName(regName: string): number | undefined {
    if (!this.idByRegCache || this.idByRegForgeActive !== this.forgeActive) {
      const m = new Map<string, number>();
      for (const [shortName, id] of this.vanillaIds()) {
        m.set('minecraft:' + shortName, id);
      }
      for (const e of this.modEntries()) {
        if (!m.has(e.name)) m.set(e.name, e.id);
      }
      this.idByRegCache = m;
      this.idByRegForgeActive = this.forgeActive;
    }
    const full = regName.includes(':') ? regName : 'minecraft:' + regName;
    return this.idByRegCache.get(full);
  }
  /** vanilla registry names (without "minecraft:") -> this server's item id (the Forge registry when present) */
  vanillaIds(): Map<string, number> {
    if (this.vanillaIdsCache && this.vanillaIdsForgeActive === this.forgeActive) return this.vanillaIdsCache;
    const m = new Map<string, number>();
    if (this.forgeActive) {
      // the server's registry decides (minecraft-data 1.7.10 also lists a few 1.8 blocks, e.g. slime = 165, whose ids
      // a mod may own on a real server: Iron Chests has 165)
      for (const [id, name] of this.forgeNames) if (name.startsWith('minecraft:')) m.set(name.slice(10), id);
      this.vanillaIdsCache = m;
      this.vanillaIdsForgeActive = this.forgeActive;
      return m;
    }
    // vanilla 1.7.10: blocks 0-164 and 170-175, items 256-422 and the records (the 1.8 entries of minecraft-data left out)
    const ok = (id: number) => this.mcVersion !== '1.7.10' || id <= 164 || (id >= 170 && id <= 175) || (id >= 256 && id <= 422) || (id >= 2256 && id <= 2267);
    if (!this.isFlattened) {
      for (const b of this.mcData.blocksArray as { id: number; name: string }[]) if (ok(b.id)) m.set(b.name, b.id);
    }
    for (const it of this.mcData.itemsArray as { id: number; name: string }[]) if (ok(it.id)) m.set(it.name, it.id);
    this.vanillaIdsCache = m;
    this.vanillaIdsForgeActive = this.forgeActive;
    return m;
  }
  /** mod items of the server's registry (Forge), id order */
  modEntries(): { id: number; name: string }[] {
    if (this.modEntriesCache) return this.modEntriesCache;
    this.modEntriesCache = [...this.forgeNames].filter(([, n]) => !n.startsWith('minecraft:')).sort((a, b) => a[0] - b[0]).map(([id, name]) => ({ id, name }));
    return this.modEntriesCache;
  }
  /** vanilla: minecraft-data; mods: the server's block registry (undefined = not known yet) */
  isBlock(name: string): boolean | undefined {
    if (name.startsWith('minecraft:')) return !!this.mcData.blocksByName[name.slice(10)];
    return this.blockNames.size ? this.blockNames.has(name) : undefined;
  }
  info(id: number, damage = 0): ItemInfo {
    if (this.infoCacheNames !== this.names || this.infoCacheForgeActive !== this.forgeActive) {
      this.infoCache.clear();
      this.infoCacheNames = this.names;
      this.infoCacheForgeActive = this.forgeActive;
    }
    const cacheableId = Number.isInteger(id) && id >= 0 && id < 0x100000;
    const cacheableDmg = Number.isInteger(damage) && damage >= -32768 && damage < 0x100000 - 32768;
    const rawKey = cacheableId && cacheableDmg ? id * 0x100000 + (damage + 32768) : -1;
    if (rawKey >= 0) {
      const hit = this.infoCache.get(rawKey);
      if (hit) return hit;
    }

    let vanilla: string | null = null;
    let full: string | null = null;
    if (this.forgeActive && this.forgeNames.has(id)) {
      full = this.forgeNames.get(id)!;
      if (full.startsWith('minecraft:')) vanilla = VANILLA_1710_ALIASES[full.slice(10)] ?? full.slice(10); // cooked_fished
    } else if (this.isFlattened) {
      if (this.mcData.items[id]) vanilla = this.mcData.items[id].name;
    } else if (this.mcData.items[id] || this.mcData.blocks[id]) {
      vanilla = (this.mcData.items[id] ?? this.mcData.blocks[id]).name;
    }
    const v = vanilla ? this.mcData.itemsByName[vanilla] ?? (!this.isFlattened ? this.mcData.blocksByName[vanilla] : null) : null;
    if (v) {
      const normZero = this.isFlattened || (!!v.maxDurability && !v.variations?.length);
      const normKey = cacheableId ? (normZero ? id * 0x100000 + 32768 : rawKey) : -1;
      if (normZero && normKey >= 0 && damage !== 0) {
        const hit = this.infoCache.get(normKey);
        if (hit) return hit;
      }
      const lookupMeta = normZero ? 0 : damage;
      const variation = !normZero ? v.variations?.find((x: { metadata: number }) => x.metadata === damage) : undefined;
      const t = this.names?.vanillaItem(v.name, lookupMeta);
      const res: ItemInfo = { name: 'minecraft:' + v.name, displayName: t ?? variation?.displayName ?? v.displayName, stackSize: v.stackSize ?? 64, known: true, maxDurability: v.maxDurability };
      if (normKey >= 0) {
        if (this.infoCache.size >= 32768) this.infoCache.clear();
        this.infoCache.set(normKey, res);
      }
      return res;
    }
    if (full) {
      const normKey = cacheableId ? (this.isFlattened ? id * 0x100000 + 32768 : rawKey) : -1;
      if (this.isFlattened && normKey >= 0 && damage !== 0) {
        const hit = this.infoCache.get(normKey);
        if (hit) return hit;
      }
      const mi = this.names?.modInfo(full, this.isBlock(full) ? 'block' : 'item', this.isFlattened ? 0 : damage);
      const res: ItemInfo = { name: full, displayName: mi?.name ?? full, stackSize: 64, known: false, ...(mi?.how === 'guess' ? { guess: true } : {}) };
      if (normKey >= 0) {
        if (this.infoCache.size >= 32768) this.infoCache.clear();
        this.infoCache.set(normKey, res);
      }
      return res;
    }
    const res: ItemInfo = { name: `unknown:${id}`, displayName: `未知物品 #${id}:${damage}`, stackSize: 64, known: false };
    if (rawKey >= 0) {
      if (this.infoCache.size >= 32768) this.infoCache.clear();
      this.infoCache.set(rawKey, res);
    }
    return res;
  }
  /** vanilla items/blocks + forge names; used by the item library search */
  all(): { id: number; name: string; displayName: string; source: 'vanilla' | 'forge-registry'; damage: number | null }[] {
    if (this.allCache && this.allCacheNames === this.names && this.allCacheForgeActive === this.forgeActive) {
      return this.allCache;
    }
    const out: { id: number; name: string; displayName: string; source: 'vanilla' | 'forge-registry'; damage: number | null }[] = [];
    for (const it of this.mcData.itemsArray as { id: number; name: string; displayName: string; variations?: { metadata: number; displayName: string }[] }[]) {
      if (!this.isFlattened && it.variations?.length) {
        for (const v of it.variations) {
          out.push({ id: it.id, name: 'minecraft:' + it.name, displayName: this.names?.vanillaItem(it.name, v.metadata) ?? v.displayName, source: 'vanilla', damage: v.metadata });
        }
        continue;
      }
      if (!this.isFlattened) {
        const blk = this.mcData.blocks[it.id] as { variations?: { metadata: number; displayName: string }[] } | undefined;
        if (blk?.variations?.length) {
          const distinct = new Map<string, { metadata: number; displayName: string }>();
          for (const v of blk.variations) {
            if (/^(Top Half\b|Upper\b.*Slab$)/i.test(v.displayName)) continue;
            const key = v.displayName.replace(/^(Lower|Upper) half,\s*/i, '').trim();
            if (!distinct.has(key)) distinct.set(key, v);
          }
          if (distinct.size > 1) {
            for (const v of distinct.values()) {
              out.push({ id: it.id, name: 'minecraft:' + it.name, displayName: this.names?.vanillaItem(it.name, v.metadata) ?? v.displayName, source: 'vanilla', damage: v.metadata });
            }
            continue;
          }
        }
      }
      out.push({ id: it.id, name: 'minecraft:' + it.name, displayName: this.names?.vanillaItem(it.name, 0) ?? it.displayName, source: 'vanilla', damage: null });
    }
    for (const [id, name] of this.forgeNames) if (!name.startsWith('minecraft:')) out.push({ id, name, displayName: this.names?.mod(name, 'item') ?? name, source: 'forge-registry', damage: null });
    this.allCache = out;
    this.allCacheNames = this.names;
    this.allCacheForgeActive = this.forgeActive;
    return out;
  }
}

/** vanilla hostile mobs (minecraft-data category "Hostile mobs"); mod mobs are not included */
export const HOSTILE_MOBS: ReadonlySet<string> = new Set<string>([
  ...(mcData.entitiesArray as { name: string; category?: string }[]).filter((e) => e.category === 'Hostile mobs').map((e) => e.name),
  ...(mcData1201.entitiesArray as { name: string; category?: string }[]).filter((e) => e.category === 'Hostile mobs').map((e) => e.name),
]);
/** living-entity and object ids share numbers (1.7.10: 90 = Pig AND Fishing Float): look each up in its own list */
function entityIn(d: any, kind: 'mob' | 'object', type: number): string | undefined {
  const own = kind === 'mob' ? d.mobs?.[type] : d.objects?.[type];
  if (own?.name) return own.name;
  const e = (d.entitiesArray as { id: number; name: string; type?: string }[] | undefined)?.find((x) => x.id === type && x.type === kind);
  return e?.name;
}
export function entityName1201(type: number, version: MinecraftVersion = '1.20.1'): { name: string; type: string } | null {
  const d = version === '1.20.1' ? mcData1201 : require('minecraft-data')(version);
  const e = d.entities?.[type];
  return e ? { name: String(e.name), type: String(e.type ?? 'other') } : null;
}
export function mobName(type: number, version: MinecraftVersion = '1.12.2'): string {
  const d = version === '1.12.2' ? mcData : version === '1.20.1' ? mcData1201 : require('minecraft-data')(version);
  if (versionSpecOf(version).hasMergedSpawnEntity) return d.entities?.[type]?.name ?? `entity_${type}`;
  return entityIn(d, 'mob', type) ?? `entity_${type}`;
}
export function objectName(type: number, version: MinecraftVersion = '1.12.2'): string {
  const d = version === '1.12.2' ? mcData : version === '1.20.1' ? mcData1201 : require('minecraft-data')(version);
  if (versionSpecOf(version).hasMergedSpawnEntity) return d.entities?.[type]?.name ?? `object_${type}`;
  return entityIn(d, 'object', type) ?? `object_${type}`;
}

/** Vanilla 1.12 swaps the block id of some blocks when they change activity (a burning furnace is
 *  `lit_furnace` 62, an idle one `furnace` 61). For target validation these are the SAME block: a machine
 *  that starts working must not look like "the target was replaced". Maps an id to its family id. */
const LIT_VARIANTS: Record<number, number> = {
  62: 61, // lit_furnace -> furnace
  74: 73, // lit_redstone_ore -> redstone_ore
  76: 75, // redstone_torch (on) -> unlit_redstone_torch
  94: 93, // powered_repeater -> unpowered_repeater
  124: 123, // lit_redstone_lamp -> redstone_lamp
  150: 149, // powered_comparator -> unpowered_comparator
  178: 151, // daylight_detector_inverted -> daylight_detector
};
export function blockFamily(blockId: number): number {
  return LIT_VARIANTS[blockId] ?? blockId;
}
