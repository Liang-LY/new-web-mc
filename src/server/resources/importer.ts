import fs from 'node:fs';
import path from 'node:path';
import { crc32, inflateSync } from 'node:zlib';
import yauzl from 'yauzl';
import { PNG } from 'pngjs';
import type { ResourceReport } from '../../shared/messages.js';
import type { StaticRecipeHint } from '../mcp/knowledge.js';
import { parseModsToml } from '../forge/client-mods.js';
import { textureKey, toTile, type ElementJson, type FaceName, type ResourceStore } from './appearance.js';

export { textureKey };

// Reads textures/lang from a jar/zip WITHOUT executing anything. Hard limits against zip bombs,
// path traversal and unbounded memory. Only textures/blocks PNGs, lang files and blockstate/block-model JSON are read,
// plus textures/gui PNGs (machine window backgrounds; decoded and re-encoded, never passed through as-is), for
// inventory icons textures/items PNGs and item-model JSON, and the small mcmod.info (mod ids: which mod the asset
// domains of a jar belong to, for automatic name/texture matching - modMatch.ts).
export const LIMITS = {
  maxArchiveBytes: 512 * 1024 * 1024,
  maxEntries: 60000,
  maxEntryBytes: 2 * 1024 * 1024,
  maxTotalRead: 256 * 1024 * 1024,
  maxTextures: 20000,
  maxCompressionRatio: 200,
  maxGuiBytes: 512 * 1024,
  maxGuiTextures: 400,
  maxGuiSide: 1024,
};

/** block textures. 1.7.10 mods may use capitals in file names (legal there, e.g. Mekanism's SteelCasing.png); keys are
 *  lower-cased like the references (textureKey), e.g. "mekanism:steelcasing" */
const TEX_RE = /^assets\/([A-Za-z0-9_.-]+)\/textures\/blocks?\/([A-Za-z0-9_/.-]+)\.png$/i;
const LANG_RE = /^assets\/([A-Za-z0-9_.-]+)\/lang(?:_[A-Za-z0-9-]+)?\/(zh_cn|en_us)\.(lang|json|properties)$/i;
// Small JSON files used only to map block names -> texture names (never executed, size-limited like the rest).
const BS_RE = /^assets\/([A-Za-z0-9_.-]+)\/blockstates\/([A-Za-z0-9_/.-]+)\.json$/i;
const GUI_RE = /^assets\/([a-z0-9_.-]+)\/textures\/gui\/([a-z0-9_/.-]+)\.png$/;
/** the default player skins of the user's own client jar (model texture of the 3D player); stored like GUI images */
const SKIN_RE = /^assets\/(minecraft)\/textures\/(entity\/(?:steve|alex))\.png$/;
/** vanilla chest textures (chests are entity-rendered): inventory icons of chest items; stored like GUI images */
const CHEST_RE = /^assets\/(minecraft)\/textures\/(entity\/chest\/(?:normal|trapped|ender))\.png$/;
/** vanilla mob textures (3D mob models on the page, round 28); stored like GUI images */
const MOB_TEX = ['villager/villager', 'villager/farmer', 'villager/librarian', 'villager/priest', 'villager/smith', 'villager/butcher',
  'zombie/zombie', 'zombie_pigman', 'skeleton/skeleton', 'skeleton/wither_skeleton', 'creeper/creeper', 'spider/spider', 'spider/cave_spider',
  'enderman/enderman', 'slime/slime', 'slime/magmacube', 'pig/pig', 'cow/cow', 'cow/mooshroom', 'sheep/sheep', 'sheep/sheep_fur', 'chicken',
  'wolf/wolf', 'cat/ocelot', 'iron_golem', 'snowman', 'squid', 'bat', 'witch', 'blaze', 'ghast/ghast', 'silverfish'];
/** entity-rendered items (inventory icons: banners, shields, shulker boxes; skulls use the mob textures above) and the
 *  vanilla armor layers (armor worn by player models); stored like GUI images too */
const ENTITY_ITEM_TEX = ['banner_base', 'shield_base_nopattern', 'shulker\\/shulker_[a-z_]+'];
const MOB_RE = new RegExp(`^assets\\/(minecraft)\\/textures\\/((?:entity\\/(?:${[...MOB_TEX, ...ENTITY_ITEM_TEX].join('|')}))|(?:models\\/armor\\/[a-z]+_layer_[12]))\\.png$`);
export const SKIN_KEY = 'minecraft:entity/steve';
const MODEL_RE = /^assets\/([A-Za-z0-9_.-]+)\/models\/block\/([A-Za-z0-9_/.-]+)\.json$/i;
/** inventory icons: textures/items (1.7.10, 1.12.2) or textures/item (1.13+). 1.7.10 mods may use capitals in file names
 *  (legal there); keys are lower-cased like the references (textureKey), e.g. "items/iron_ingot", "mod:items/gear" */
const ITEM_TEX_RE = /^assets\/([A-Za-z0-9_.-]+)\/textures\/items?\/([A-Za-z0-9_/.-]+)\.png$/i;
const ITEM_MODEL_RE = /^assets\/([A-Za-z0-9_.-]+)\/models\/item\/([A-Za-z0-9_/.-]+)\.json$/i;
/** the jar's mod metadata (mcmod.info in 1.7..1.12, META-INF/mods.toml in 1.13+): mod ids only */
const MCMOD_RE = /^(?:mcmod\.info|META-INF\/mods\.toml)$/i;
const RECIPE_RE = /^(?:assets|data)\/([a-z0-9_.-]+)\/recipes\/([a-z0-9_/.-]+)\.json$/;
const MAX_JSON_BYTES = 256 * 1024;
const MAX_MCMOD_BYTES = 64 * 1024;
const MAX_RECIPE_BYTES = 32 * 1024;
const MAX_RECIPES = 2000;

export interface LazyGuiRef {
  packFile: string;
  entryName: string;
}

/** where lang keys and textures came from (automatic mod matching, modMatch.ts) */
export interface ImportMeta {
  /** asset domain -> its lang keys in file order (en_us order preferred over zh_cn) */
  langDomains: Map<string, string[]>;
  /** en_us display strings preserved separately for semantic matching even when zh_cn overrides `lang` */
  enLang: Map<string, string>;
  /** asset domain -> its en_us lang keys in file order */
  langDomainsEn: Map<string, string[]>;
  /** mod ids from mcmod.info */
  modIds: string[];
  /** asset domains with textures or lang files */
  domains: Set<string>;
  /** keys sourced from .properties lang files (used to distinguish from .lang lore/config strings) */
  propKeys: Set<string>;
  /** static 1.12 recipe hints extracted from assets/<mod>/recipes/*.json */
  recipes: StaticRecipeHint[];
  /** non-vanilla GUI texture keys deferred to on-demand disk reads */
  lazyGui: Map<string, LazyGuiRef>;
  /** gui texture key -> archive entry name (used right after importFile writes the subset to demote mod GUIs) */
  guiEntryNames: Map<string, string>;
}
export const newImportMeta = (): ImportMeta => ({
  langDomains: new Map(),
  enLang: new Map(),
  langDomainsEn: new Map(),
  modIds: [],
  domains: new Set(),
  propKeys: new Set(),
  recipes: [],
  lazyGui: new Map(),
  guiEntryNames: new Map(),
});

/** mod ids of an mcmod.info (format 1: an array of mods; format 2: { modList: [...] }); bad JSON = none */
export function mcmodIds(buf: Buffer): string[] {
  let j: unknown;
  try { j = JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, '')); } catch { return []; }
  const list = Array.isArray(j) ? j : isObj(j) && Array.isArray(j.modList) ? j.modList : [];
  const out: string[] = [];
  for (const m of list.slice(0, 32)) {
    const id = isObj(m) ? m.modid : undefined;
    if (typeof id === 'string' && /^[A-Za-z0-9_.|:-]{1,64}$/.test(id) && !out.includes(id)) out.push(id);
  }
  return out;
}

type Json = unknown;
interface ModelJson { parent?: string; textures?: Record<string, string>; elements?: ElementJson[] }
const FACES: FaceName[] = ['down', 'up', 'north', 'south', 'west', 'east'];
const nums = (v: Json) => (Array.isArray(v) && v.length === 3 && v.every((x) => typeof x === 'number') ? (v as number[]) : undefined);
/** keep only the model fields the renderer needs, with bounded sizes (untrusted JSON) */
export function sanitizeModel(j: Record<string, Json>): ModelJson {
  const textures = isObj(j.textures) ? Object.fromEntries(Object.entries(j.textures).filter(([, v]) => typeof v === 'string').slice(0, 64)) as Record<string, string> : undefined;
  let elements: ElementJson[] | undefined;
  if (Array.isArray(j.elements)) {
    elements = [];
    for (const e of j.elements.slice(0, 64)) {
      if (!isObj(e)) continue;
      const faces: ElementJson['faces'] = {};
      if (isObj(e.faces)) for (const f of FACES) {
        const fj = e.faces[f];
        if (isObj(fj) && typeof fj.texture === 'string') faces[f] = { texture: fj.texture, ...(typeof fj.tintindex === 'number' ? { tintindex: fj.tintindex } : {}) };
      }
      elements.push({ from: nums(e.from), to: nums(e.to), faces });
    }
  }
  return { parent: typeof j.parent === 'string' ? j.parent : undefined, textures, elements };
}
const isObj = (v: Json): v is Record<string, Json> => !!v && typeof v === 'object' && !Array.isArray(v);
const first = (v: Json): Json => (Array.isArray(v) ? v[0] : v);
/** "ns:path" / "path" -> "ns:path" with minecraft as the default namespace */
const withNs = (ref: string, ns = 'minecraft') => (ref.includes(':') ? ref : `${ns}:${ref}`);

function parseRecipeJson(id: string, packName: string, j: Json): StaticRecipeHint | null {
  if (!isObj(j)) return null;
  const res = isObj(j.result) ? j.result : null;
  const rawOut = res && typeof res.item === 'string'
    ? res.item.trim().slice(0, 128)
    : typeof j.result === 'string' ? j.result.trim().slice(0, 128) : '';
  if (!rawOut || /^\d+$/.test(rawOut)) return null;
  const outReg = withNs(rawOut);
  const meta = typeof res?.data === 'number' && Number.isInteger(res.data) && res.data >= 0 ? res.data : undefined;
  const count = typeof res?.count === 'number' && Number.isInteger(res.count) && res.count > 0 ? Math.min(res.count, 64)
    : typeof j.count === 'number' && Number.isInteger(j.count) && j.count > 0 ? Math.min(j.count, 64) : undefined;
  const type = typeof j.type === 'string' && j.type.trim() ? j.type.trim().slice(0, 80) : 'minecraft:crafting';

  const fmtIng = (v: Json): string | null => {
    if (Array.isArray(v)) {
      const parts = v.map(fmtIng).filter((x): x is string => !!x);
      return parts.length ? parts.slice(0, 4).join('|') : null;
    }
    if (!isObj(v)) return null;
    if (typeof v.ore === 'string' && v.ore.trim()) return `ore:${v.ore.trim().slice(0, 80)}`;
    if (typeof v.tag === 'string' && v.tag.trim()) return `tag:${withNs(v.tag.trim()).slice(0, 120)}`;
    if (typeof v.item === 'string') {
      const item = v.item.trim().slice(0, 120);
      if (!item || /^\d+$/.test(item)) return null;
      const nsItem = withNs(item);
      return typeof v.data === 'number' && Number.isInteger(v.data) && v.data >= 0 ? `${nsItem}@${v.data}` : nsItem;
    }
    return null;
  };

  const inputs: string[] = [];
  if (isObj(j.key)) {
    const keyMap = new Map<string, string>();
    for (const [k, val] of Object.entries(j.key)) {
      const tok = fmtIng(val);
      if (tok) keyMap.set(k, tok);
    }
    if (Array.isArray(j.pattern)) {
      for (const row of j.pattern.slice(0, 3)) {
        if (typeof row !== 'string') continue;
        for (const ch of row.slice(0, 3)) {
          if (ch === ' ') continue;
          const tok = keyMap.get(ch);
          if (tok && inputs.length < 9) inputs.push(tok);
        }
      }
    } else {
      for (const tok of keyMap.values()) if (inputs.length < 9) inputs.push(tok);
    }
  } else if (Array.isArray(j.ingredients)) {
    for (const ing of j.ingredients.slice(0, 9)) {
      const tok = fmtIng(ing);
      if (tok) inputs.push(tok);
    }
  } else if (j.ingredient !== undefined) {
    const tok = fmtIng(j.ingredient);
    if (tok) inputs.push(tok);
  }

  return {
    id,
    source: 'asset_recipe_json',
    packName: packName.slice(0, 120),
    type,
    inputs,
    output: { reg: outReg, ...(meta !== undefined ? { meta } : {}), ...(count !== undefined ? { count } : {}) },
  };
}

/** Pick the model name and the inline textures a blockstate file assigns to its default-looking state. */
export function blockstateChoice(bs: Json): { model: string | null; textures: Record<string, string> } {
  const textures: Record<string, string> = {};
  let model: string | null = null;
  if (!isObj(bs)) return { model, textures };
  const take = (v: Json) => {
    const o = first(v);
    if (!isObj(o)) return;
    if (typeof o.model === 'string' && !model) model = o.model;
    if (isObj(o.textures)) for (const [k, t] of Object.entries(o.textures)) if (typeof t === 'string' && !(k in textures)) textures[k] = t;
  };
  if (bs.forge_marker === 1) {
    // Forge format: defaults + per-property values. Prefer the "false" value of boolean properties
    // (burning=false, colored=false ...) because that is the usual default/placed state.
    // A value object with model/textures/... keys is a complete variant ("normal": { model, textures }).
    if (isObj(bs.defaults)) take(bs.defaults);
    if (isObj(bs.variants)) {
      for (const [prop, vals] of Object.entries(bs.variants)) {
        const full = prop.includes('=') || (isObj(vals) && Object.keys(vals).some((k) => ['model', 'textures', 'x', 'y', 'submodel'].includes(k)));
        if (prop === 'inventory' || full || !isObj(vals)) { if (full) take(vals); continue; }
        const keys = Object.keys(vals);
        const k = keys.includes('false') ? 'false' : keys[0];
        if (k !== undefined) take(vals[k]);
      }
    }
  } else if (isObj(bs.variants)) {
    const k = Object.keys(bs.variants).find((x) => x !== 'inventory') ?? Object.keys(bs.variants)[0];
    if (k !== undefined) take(bs.variants[k]);
  } else if (Array.isArray(bs.multipart)) {
    for (const part of bs.multipart) if (isObj(part) && part.apply) take(part.apply);
  }
  return { model, textures };
}

/** Choose the texture that best represents a block's look ("side" first, like the view from the ground). */
export function representativeTexture(textures: Record<string, string>): string | null {
  const resolve = (v: string | undefined) => {
    for (let i = 0; v && v.startsWith('#') && i < 8; i++) v = textures[v.slice(1)];
    return v && !v.startsWith('#') ? v : null;
  };
  for (const k of ['side', 'all', 'texture', 'end', 'top', 'front', 'particle']) {
    const r = resolve(textures[k]);
    if (r) return r;
  }
  for (const [k, v] of Object.entries(textures)) if (k !== 'overlay') { const r = resolve(v); if (r) return r; }
  return null;
}

/**
 * Three-tier generic collision classification from resource pack blockstates & block models (1.12.2):
 *  - `forge:fluid` -> `fluid_hazard` (treat as dangerous liquid, never stand on or enter)
 *  - `block/cross` / `block/tinted_cross` -> `assumed_none` (plants/flowers, passable with path penalty)
 *  - empty `elements: []` or `builtin/*` -> `unknown` (NEVER assumed passable, e.g. TESR blocks like chests/mana pools)
 */
export function inferBlockCollision(
  blockstates: Map<string, Json>,
  models: Map<string, ModelJson>,
): Map<string, 'fluid_hazard' | 'assumed_none' | 'unknown'> {
  const out = new Map<string, 'fluid_hazard' | 'assumed_none' | 'unknown'>();
  for (const [block, bs] of blockstates) {
    const ns = block.split(':')[0]!;
    if (ns === 'minecraft') continue;
    const { model } = blockstateChoice(bs);
    const rawModel = model?.toLowerCase() ?? '';
    if (rawModel === 'forge:fluid' || rawModel === 'forge:block/fluid') {
      out.set(block, 'fluid_hazard');
      continue;
    }
    let m = model ? withNs(model.toLowerCase(), ns).replace(/:block\//, ':') : null;
    let isFluid = false, isCross = false, isEmptyOrBuiltin = false;
    for (let i = 0; m && i < 8; i++) {
      const bare = m.replace(/^minecraft:/, '');
      if (m === 'forge:fluid' || m === 'forge:block/fluid') { isFluid = true; break; }
      if (bare === 'cross' || bare === 'tinted_cross' || bare === 'block/cross' || bare === 'block/tinted_cross') { isCross = true; }
      if (bare.startsWith('builtin/')) { isEmptyOrBuiltin = true; }
      const mj = models.get(m);
      if (!mj) break;
      if (Array.isArray(mj.elements) && mj.elements.length === 0) { isEmptyOrBuiltin = true; }
      const pLower = mj.parent?.toLowerCase() ?? '';
      if (pLower === 'forge:fluid') { isFluid = true; break; }
      if (pLower.endsWith('block/cross') || pLower.endsWith('block/tinted_cross') || pLower === 'cross' || pLower === 'tinted_cross') { isCross = true; }
      if (pLower.startsWith('builtin/') || pLower.startsWith('minecraft:builtin/')) { isEmptyOrBuiltin = true; }
      m = mj.parent ? withNs(pLower, ns).replace(/:block\//, ':') : null;
    }
    if (isFluid) out.set(block, 'fluid_hazard');
    else if (isEmptyOrBuiltin) out.set(block, 'unknown');
    else if (isCross) out.set(block, 'assumed_none');
  }
  return out;
}

/** After an archive is read: give every block that has a blockstate the colour of its representative texture. */
export function mapBlockColors(blockstates: Map<string, Json>, models: Map<string, ModelJson>, colors: Record<string, string>): number {
  let mapped = 0;
  for (const [block, bs] of blockstates) {
    const ns = block.split(':')[0]!;
    const { model, textures } = blockstateChoice(bs);
    const all: Record<string, string> = {};
    // model parent chain (only models inside the same archive are known; child values win)
    const chain: ModelJson[] = [];
    // lower-cased like ResourceLocation (see textureKey)
    let m = model ? withNs(model.toLowerCase(), ns).replace(/:block\//, ':') : null;
    for (let i = 0; m && i < 8; i++) {
      const mj = models.get(m);
      if (!mj) break;
      chain.push(mj);
      m = mj.parent ? withNs(mj.parent.toLowerCase(), ns).replace(/:block\//, ':') : null;
    }
    for (const mj of chain.reverse()) Object.assign(all, mj.textures ?? {});
    Object.assign(all, textures); // blockstate inline textures override the model's
    const tex = representativeTexture(all);
    if (!tex) continue;
    const c = colors[textureKey(tex)];
    if (!c) continue;
    const key = ns === 'minecraft' ? block.slice(10) : block;
    colors[key] = c;
    mapped++;
  }
  return mapped;
}

export function safeResolve(roots: string[], rootIndex: number, rel: string): string {
  const root = roots[rootIndex];
  if (!root) throw new Error('资源根目录未授权（请在 .env 的 MC_RESOURCE_ROOTS 中配置）');
  if (rel.includes('\0')) throw new Error('非法路径');
  const full = path.resolve(root, rel);
  const realRoot = fs.realpathSync(root);
  const real = fs.realpathSync(full);
  // path.relative instead of a prefix test: correct for drive roots ("D:\\" already ends with a separator) and for
  // sibling names that share a prefix ("res" vs "res2"); realpath first so symlinks/junctions can't leave the root
  const r = path.relative(realRoot, real);
  if (r === '..' || r.startsWith('..' + path.sep) || path.isAbsolute(r)) throw new Error('路径越界（不在授权目录内）');
  return real;
}

/**
 * Width/height from the PNG header, read BEFORE decoding: a small PNG can declare a huge image whose pixel data
 * (zlib inside the PNG, not covered by the zip ratio check) inflates to gigabytes. null = not a PNG.
 */
export function pngSize(buf: Buffer): { w: number; h: number } | null {
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47 || buf.readUInt32BE(4) !== 0x0d0a1a0a || buf.toString('latin1', 12, 16) !== 'IHDR') return null;
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}

/** The PNG stream ends at IEND even when a pack appends unrelated data after it.
 * Walk the chunk lengths so the decoder still validates the complete image and its CRCs. */
const ADAM7 = [[0,0,8,8], [4,0,8,8], [0,4,4,8], [2,0,4,4], [0,2,2,4], [1,0,2,2], [0,1,1,2]] as const;
/** Size is checked by the caller. Bound the actual zlib output before pngjs opens it. */
function pngDatastream(buf: Buffer, w: number, h: number): Buffer | null {
  if (buf.length < 33 || buf.readUInt32BE(8) !== 13) return null;
  const depth = buf[24]!, type = buf[25]!, interlace = buf[28]!;
  const channels = [1, 0, 3, 1, 2, 0, 4][type];
  if (!channels || ![1, 2, 4, 8, 16].includes(depth) || (type === 3 && depth === 16)
    || (type !== 0 && type !== 3 && depth < 8) || buf[26] || buf[27] || interlace > 1) return null;
  let expected = 0;
  for (const [x, y, dx, dy] of interlace ? ADAM7 : [[0, 0, 1, 1]]) {
    if (w > x && h > y) expected += Math.ceil((h - y) / dy) * (1 + Math.ceil(Math.ceil((w - x) / dx) * channels * depth / 8));
  }
  const idat: Buffer[] = [];
  let at = 8;
  while (at + 12 <= buf.length) {
    const size = buf.readUInt32BE(at);
    const end = at + 12 + size;
    if (end > buf.length || crc32(buf.subarray(at + 4, end - 4)) !== buf.readUInt32BE(end - 4)) return null;
    const tag = buf.readUInt32BE(at + 4);
    if (tag === 0x49484452 && at !== 8) return null;
    if (tag === 0x49444154) idat.push(buf.subarray(at + 8, end - 4));
    if (tag === 0x49454e44) {
      if (size || !idat.length) return null;
      try {
        return inflateSync(Buffer.concat(idat), { maxOutputLength: expected }).length === expected ? buf.subarray(0, end) : null;
      } catch { return null; }
    }
    at = end;
  }
  return null;
}
/** block textures: up to 512 wide, animation strips up to 8192 high, at most 4M pixels (16 MB RGBA) */
const texSizeOk = (d: { w: number; h: number } | null) => !!d && d.w > 0 && d.h > 0 && d.w <= 512 && d.h <= 8192 && d.w * d.h <= 4 * 1024 * 1024;

/** decode once: average colour (fallback look) + 16x16 tile (real look) */
function readTexture(buf: Buffer): { color: string; tile: Uint8Array | null } | null {
  const d = pngSize(buf);
  if (!d || !texSizeOk(d)) return null;
  const stream = pngDatastream(buf, d.w, d.h);
  if (!stream) return null;
  const png = PNG.sync.read(stream);
  if (png.width > 512 || png.height > 8192) return null;
  let firstVisible = 0;
  while (firstVisible < png.data.length && png.data[firstVisible + 3] === 0) firstVisible += 4;
  if (firstVisible === png.data.length) return null;
  return { color: avgColor(png.data, firstVisible), tile: toTile(png.width, png.height, png.data) };
}

function avgColor(d: Buffer, firstVisible: number): string {
  let r = 0, g = 0, b = 0, n = 0;
  let softR = 0, softG = 0, softB = 0, weight = 0;
  for (let i = firstVisible; i < d.length; i += 4) {
    const alpha = d[i + 3]!;
    if (!alpha) continue;
    if (alpha < 128) {
      softR += d[i]! * alpha; softG += d[i + 1]! * alpha; softB += d[i + 2]! * alpha; weight += alpha;
      continue;
    }
    r += d[i]!; g += d[i + 1]!; b += d[i + 2]!; n++;
  }
  if (!n) {
    r = softR; g = softG; b = softB; n = weight;
  }
  const h = (v: number) => Math.round(v / n).toString(16).padStart(2, '0');
  return `#${h(r)}${h(g)}${h(b)}`;
}

/** Accumulator shared by archive reading and re-parsing saved asset subsets. */
interface Sink {
  report: ResourceReport;
  lang: Map<string, string>;
  store?: ResourceStore;
  blockstates: Map<string, Json>;
  models: Map<string, ModelJson>;
  /** accepted GUI textures so far */
  guiCount?: number;
  /** raw bytes of every entry that was accepted (the "asset subset" the resource library saves) */
  keep?: Map<string, Buffer>;
  /** lang keys that came from a zh_cn file (so a later en_us never replaces them) */
  zhKeys?: Set<string>;
  /** item models (inventory icons) and the number of item textures read */
  itemModels?: Map<string, ModelJson>;
  itemTextures?: number;
  /** lang keys per asset domain, mod ids, domains (optional: callers that do not need them pass nothing) */
  meta?: ImportMeta;
  /** accepted static recipe JSON count */
  recipeCount?: number;
  /** optional filter: restrict lang entries to specific asset domains */
  onlyDomains?: ReadonlySet<string>;
  /** optional filter: ingest zh_cn lang files only (used when trimming community translation packs) */
  onlyZh?: boolean;
  /** optional override for max accepted lang entries */
  maxLangEntries?: number;
  /** saved subset .json.gz path: keeps minecraft:* GUI resident while deferring <mod>:textures/gui/* to lazy disk reads */
  lazyModGuiPackFile?: string;
}

export interface ImportArchiveOptions {
  /** restrict lang entry ingestion to specific asset domains */
  onlyDomains?: ReadonlySet<string>;
  /** only ingest zh_cn lang files and ignore textures/models/recipes */
  onlyZh?: boolean;
  /** override the default 200000 lang entry limit */
  maxLangEntries?: number;
  /** saved subset .json.gz path: keeps minecraft:* GUI resident while deferring <mod>:textures/gui/* to lazy disk reads */
  lazyModGuiPackFile?: string;
}

export function sanitizeGuiPng(buf: Buffer): Buffer | null {
  const d = pngSize(buf);
  if (!d || !d.w || !d.h || d.w > LIMITS.maxGuiSide || d.h > LIMITS.maxGuiSide) return null;
  let png: PNG;
  const stream = pngDatastream(buf, d.w, d.h);
  if (!stream) return null;
  try { png = PNG.sync.read(stream); } catch { return null; }
  if (png.width > LIMITS.maxGuiSide || png.height > LIMITS.maxGuiSide || !png.width || !png.height) return null;
  const out = new PNG({ width: png.width, height: png.height });
  png.data.copy(out.data);
  return PNG.sync.write(out, { filterType: 0 });
}

function allowsFilteredEntry(name: string, sink: Sink): boolean {
  const lg = LANG_RE.exec(name);
  if (!lg) return !sink.onlyZh;
  if (sink.onlyZh && lg[2]!.toLowerCase() !== 'zh_cn') return false;
  if (sink.onlyDomains && !sink.onlyDomains.has(lg[1]!.toLowerCase())) return false;
  return true;
}

/** Entry names we read at all (textures/blocks+items, lang, blockstates, block/item models, GUI, mcmod.info, recipes); everything else is ignored. */
export function isAssetEntry(name: string): boolean {
  return TEX_RE.test(name) || LANG_RE.test(name) || BS_RE.test(name) || MODEL_RE.test(name) || GUI_RE.test(name) || SKIN_RE.test(name)
    || ITEM_TEX_RE.test(name) || ITEM_MODEL_RE.test(name) || CHEST_RE.test(name) || MCMOD_RE.test(name) || MOB_RE.test(name) || RECIPE_RE.test(name);
}

/** size/count checks that do not need the zip header (also applied to saved subsets, which could be edited on disk) */
function admit(name: string, size: number, sink: Sink): boolean {
  if (name.includes('..') || name.startsWith('/') || name.includes('\\')) return false;
  if (!isAssetEntry(name)) return false;
  if (!allowsFilteredEntry(name, sink)) return false;
  const json = BS_RE.test(name) || MODEL_RE.test(name) || ITEM_MODEL_RE.test(name);
  if (json && (size > MAX_JSON_BYTES || sink.blockstates.size + sink.models.size + (sink.itemModels?.size ?? 0) > LIMITS.maxTextures)) return false;
  if (RECIPE_RE.test(name) && (size > MAX_RECIPE_BYTES || (sink.recipeCount ?? 0) >= MAX_RECIPES)) return false;
  if (ITEM_TEX_RE.test(name) && (sink.itemTextures ?? 0) >= LIMITS.maxTextures) return false;
  if (size > LIMITS.maxEntryBytes) return false;
  if (MCMOD_RE.test(name) && size > MAX_MCMOD_BYTES) return false;
  if (TEX_RE.test(name) && sink.report.textures >= LIMITS.maxTextures) return false;
  if ((GUI_RE.test(name) || SKIN_RE.test(name) || CHEST_RE.test(name) || MOB_RE.test(name)) && (size > LIMITS.maxGuiBytes || (sink.guiCount ?? 0) >= LIMITS.maxGuiTextures)) return false;
  return true;
}

function processEntry(name: string, buf: Buffer, sink: Sink): boolean {
  const { report, lang, store } = sink;
  const tex = TEX_RE.exec(name), lg = LANG_RE.exec(name);
  const bsm = BS_RE.exec(name), mdm = MODEL_RE.exec(name), gui = GUI_RE.exec(name) ?? SKIN_RE.exec(name) ?? CHEST_RE.exec(name) ?? MOB_RE.exec(name);
  const itex = ITEM_TEX_RE.exec(name), imm = ITEM_MODEL_RE.exec(name), rm = RECIPE_RE.exec(name);
  const domain = (tex ?? itex ?? lg ?? rm ?? bsm ?? mdm ?? imm)?.[1]?.toLowerCase();
  if (domain) sink.meta?.domains.add(domain);
  let accepted = false;
  try {
    if (gui) {
      const guiNs = gui[1]!.toLowerCase();
      const guiKey = `${guiNs}:${gui[2]}`;
      // Guardrail 4: minecraft:* GUI/entity/armor/chest/skin PNGs always stay resident in RAM for sync icon & HUD rendering.
      if (guiNs !== 'minecraft' && sink.lazyModGuiPackFile && sink.meta) {
        const d = pngSize(buf);
        if (!d || !d.w || !d.h || d.w > LIMITS.maxGuiSide || d.h > LIMITS.maxGuiSide || !pngDatastream(buf, d.w, d.h)) { report.skipped++; return false; }
        sink.guiCount = (sink.guiCount ?? 0) + 1;
        sink.meta.lazyGui.set(guiKey, { packFile: sink.lazyModGuiPackFile, entryName: name });
        sink.meta.guiEntryNames.set(guiKey, name);
        store?.gui.delete(guiKey);
        accepted = true;
      } else {
        const clean = sanitizeGuiPng(buf);
        if (!clean) { report.skipped++; return false; }
        sink.guiCount = (sink.guiCount ?? 0) + 1;
        store?.gui.set(guiKey, clean);
        sink.meta?.lazyGui.delete(guiKey);
        sink.meta?.guiEntryNames.set(guiKey, name);
        accepted = true;
      }
    } else if (tex) {
      const t = readTexture(buf);
      const tDom = tex[1]!.toLowerCase();
      const key = (tDom === 'minecraft' ? tex[2]! : `${tDom}:${tex[2]}`).toLowerCase();
      if (t) { report.colors[key] = t.color; report.textures++; if (t.tile) store?.textures.set(key, t.tile); accepted = true; } else report.skipped++;
    } else if (bsm || mdm) {
      let j: Json = null;
      try { j = JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, '')); } catch { report.skipped++; return false; }
      if (bsm && j) { sink.blockstates.set(`${bsm[1]!.toLowerCase()}:${bsm[2]!.toLowerCase()}`, j); accepted = true; }
      if (mdm && isObj(j)) { sink.models.set(`${mdm[1]!.toLowerCase()}:${mdm[2]!.toLowerCase()}`, sanitizeModel(j)); accepted = true; }
    } else if (itex) {
      const t = readTexture(buf);
      const iDom = itex[1]!.toLowerCase();
      const key = (iDom === 'minecraft' ? `items/${itex[2]}` : `${iDom}:items/${itex[2]}`).toLowerCase();
      if (t?.tile) { sink.itemTextures = (sink.itemTextures ?? 0) + 1; store?.textures.set(key, t.tile); accepted = true; } else report.skipped++;
    } else if (imm) {
      let j: Json = null;
      try { j = JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, '')); } catch { report.skipped++; return false; }
      if (isObj(j)) { (sink.itemModels ??= new Map()).set(`${imm[1]!.toLowerCase()}:${imm[2]!.toLowerCase()}`, sanitizeModel(j)); accepted = true; }
    } else if (MCMOD_RE.test(name)) {
      if (sink.meta) {
        const ids = name.toLowerCase().endsWith('.toml') ? parseModsToml(buf).map((m) => m.modid) : mcmodIds(buf);
        for (const id of ids) if (!sink.meta.modIds.includes(id)) sink.meta.modIds.push(id);
      }
      accepted = true;
    } else if (rm) {
      let j: Json = null;
      try { j = JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, '')); } catch { report.skipped++; return false; }
      const hint = parseRecipeJson(`${rm[1]}:${rm[2]}`, sink.report.source ?? '', j);
      if (hint) {
        sink.recipeCount = (sink.recipeCount ?? 0) + 1;
        if (sink.meta && sink.meta.recipes.length < MAX_RECIPES) sink.meta.recipes.push(hint);
        accepted = true;
      }
    } else if (lg) {
      const lDom = lg[1]!.toLowerCase();
      const zh = lg[2]!.toLowerCase() === 'zh_cn';
      const fmt = lg[3]!.toLowerCase();
      const isJson = fmt === 'json';
      const isProps = fmt === 'properties';
      let order: string[] | undefined, seen: Set<string> | undefined;
      let enOrder: string[] | undefined, enSeen: Set<string> | undefined;
      if (sink.meta) {
        order = sink.meta.langDomains.get(lDom) ?? [];
        sink.meta.langDomains.set(lDom, order);
        seen = new Set(order);
        if (!zh) {
          enOrder = sink.meta.langDomainsEn.get(lDom) ?? [];
          sink.meta.langDomainsEn.set(lDom, enOrder);
          enSeen = new Set(enOrder);
        }
      }
      const langCap = sink.maxLangEntries ?? 200000;
      const addEntry = (k: string, val: string) => {
        if (!k || k.length > 200 || lang.size >= langCap) return;
        const cleanVal = val.trim().replace(/^=(?=[^\s=])/, '').trim().slice(0, 120);
        if (order && seen && !seen.has(k) && order.length < langCap) { order.push(k); seen.add(k); }
        if (!zh && sink.meta) {
          if (enOrder && enSeen && !enSeen.has(k) && enOrder.length < langCap) { enOrder.push(k); enSeen.add(k); }
          if (sink.meta.enLang.size < langCap) sink.meta.enLang.set(k, cleanVal);
        }
        if (zh || !(sink.zhKeys ? sink.zhKeys.has(k) : lang.has(k))) lang.set(k, cleanVal);
        if (zh) sink.zhKeys?.add(k);
        report.langEntries++;
      };
      const beforeLang = report.langEntries;
      if (isJson) {
        let j: Json = null;
        try { j = JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, '')); } catch { report.skipped++; return false; }
        if (isObj(j)) {
          for (const [k, v] of Object.entries(j)) if (typeof v === 'string') addEntry(k.trim(), v);
        }
      } else if (isProps) {
        const unescapeProp = (s: string) => s.replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
        for (const line of buf.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
          const trimmed = line.trimStart();
          if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) continue;
          const eq = trimmed.indexOf('=');
          const col = trimmed.indexOf(':');
          const sep = eq >= 0 && (col < 0 || eq < col) ? eq : col;
          if (sep <= 0) continue;
          const rawK = trimmed.slice(0, sep).trim();
          const rawV = unescapeProp(trimmed.slice(sep + 1));
          if (!rawK) continue;
          const k = rawK.startsWith(`${lDom}.`) ? rawK : `${lDom}.${rawK}`;
          sink.meta?.propKeys.add(k);
          addEntry(k, rawV);
        }
      } else {
        for (const line of buf.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
          const i = line.indexOf('=');
          if (i <= 0 || line.startsWith('#')) continue;
          addEntry(line.slice(0, i).trim(), line.slice(i + 1));
        }
      }
      accepted = report.langEntries > beforeLang;
    }
  } catch (e4) { report.errors.push(`${name}: ${(e4 as Error).message}`); report.skipped++; accepted = false; }
  if (report.errors.length > 50) report.errors.length = 50;
  return accepted;
}

function finish(sink: Sink) {
  if (sink.meta) {
    for (const [dom, enOrder] of sink.meta.langDomainsEn) {
      const existing = sink.meta.langDomains.get(dom) ?? [];
      const enSet = new Set(enOrder);
      const merged = [...enOrder];
      for (const k of existing) if (!enSet.has(k)) merged.push(k);
      sink.meta.langDomains.set(dom, merged);
    }
  }
  sink.report.blocks = (sink.report.blocks ?? 0) + mapBlockColors(sink.blockstates, sink.models, sink.report.colors);
  if (sink.store) {
    for (const [k, v] of sink.blockstates) sink.store.blockstates.set(k, v);
    for (const [k, v] of sink.models) sink.store.models.set(k, v);
    for (const [k, v] of sink.itemModels ?? []) sink.store.itemModels?.set(k, v);
  }
}

/**
 * `store` (optional) collects blockstates, models and 16x16 texture tiles for real block looks (appearance.ts).
 * `keep` (optional) receives the raw bytes of the accepted asset entries (saved by the resource library).
 */
export async function importArchive(file: string, report: ResourceReport, lang: Map<string, string>, store?: ResourceStore, keep?: Map<string, Buffer>, zhKeys?: Set<string>, meta?: ImportMeta, opts?: ImportArchiveOptions): Promise<void> {
  const st = fs.statSync(file);
  if (!st.isFile()) throw new Error('不是文件');
  if (st.size > LIMITS.maxArchiveBytes) throw new Error('文件过大');
  let totalRead = 0, entries = 0, over = false;
  const sink: Sink = { report, lang, store, blockstates: new Map(), models: new Map(), keep, zhKeys, meta, ...opts };
  await new Promise<void>((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true, validateEntrySizes: true, strictFileNames: false }, (err, zip) => {
      if (err || !zip) return reject(err ?? new Error('无法打开压缩包'));
      zip.on('error', reject);
      zip.on('end', () => resolve());
      zip.on('entry', (entry: yauzl.Entry) => {
        entries++;
        if (entries > LIMITS.maxEntries) { zip.close(); return reject(new Error('条目过多')); }
        const name = entry.fileName;
        if ((!isAssetEntry(name) || !allowsFilteredEntry(name, sink)) && !(name.includes('..') || name.startsWith('/') || name.includes('\\'))) return zip.readEntry();
        if (!admit(name, entry.uncompressedSize, sink) || (entry.compressedSize > 0 && entry.uncompressedSize / entry.compressedSize > LIMITS.maxCompressionRatio)) {
          report.skipped++; return zip.readEntry();
        }
        zip.openReadStream(entry, (e2, stream) => {
          if (e2 || !stream) { report.errors.push(`${name}: ${e2?.message}`); return zip.readEntry(); }
          const chunks: Buffer[] = [];
          let size = 0;
          stream.on('data', (c: Buffer) => {
            size += c.length; totalRead += c.length;
            if (totalRead > LIMITS.maxTotalRead) { over = true; stream.destroy(new Error('超出总读取上限')); return; }
            if (size > LIMITS.maxEntryBytes) { stream.destroy(new Error('超出单个条目上限')); return; }
            chunks.push(c);
          });
          stream.on('error', (e3) => {
            report.errors.push(`${name}: ${e3.message}`); report.skipped++;
            if (!over) return zip.readEntry();
            // total budget used up: stop reading instead of opening every remaining entry; what was read is kept
            report.errors.push(`总读取量超过 ${LIMITS.maxTotalRead >> 20} MB，已停止读取其余条目（结果不完整）`);
            zip.close(); resolve();
          });
          stream.on('end', () => {
            const buf = Buffer.concat(chunks);
            if (processEntry(name, buf, sink)) keep?.set(name, buf);
            zip.readEntry();
          });
        });
      });
      zip.readEntry();
    });
  });
  finish(sink);
}

/** Re-parse a saved asset subset (same rules and limits as reading the archive; nothing is executed). */
export function importEntries(entries: Iterable<[string, Buffer]>, report: ResourceReport, lang: Map<string, string>, store?: ResourceStore, zhKeys?: Set<string>, meta?: ImportMeta, opts?: ImportArchiveOptions): void {
  const sink: Sink = { report, lang, store, blockstates: new Map(), models: new Map(), zhKeys, meta, ...opts };
  let n = 0, total = 0;
  for (const [name, buf] of entries) {
    if (++n > LIMITS.maxEntries) { report.errors.push('条目过多'); break; }
    total += buf.length;
    if (total > LIMITS.maxTotalRead) { report.errors.push('超出读取上限'); break; }
    if (!allowsFilteredEntry(name, sink)) continue;
    if (!admit(name, buf.length, sink)) { report.skipped++; continue; }
    processEntry(name, buf, sink);
  }
  finish(sink);
}

export async function importPath(target: string, report: ResourceReport, lang: Map<string, string>, store?: ResourceStore) {
  const st = fs.statSync(target);
  const files: string[] = [];
  if (st.isDirectory()) {
    for (const f of fs.readdirSync(target)) if (/\.(jar|zip)$/i.test(f)) files.push(path.join(target, f));
  } else files.push(target);
  for (const f of files.slice(0, 500)) {
    try { await importArchive(f, report, lang, store); } catch (e) { report.errors.push(`${path.basename(f)}: ${(e as Error).message}`); }
  }
}
