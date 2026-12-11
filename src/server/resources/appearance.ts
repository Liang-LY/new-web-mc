// Real block looks from imported resources (mod jars / resource packs / a client jar the user imports).
//
// blockstate (+ meta -> properties from ./stateMappings) -> model parent chain -> full-cube elements ->
// per-face texture layers (#references resolved, overlays alpha-composited, vanilla tint baked) -> rotated by the
// variant's x/y -> one 16x16 tile per distinct face look, packed into a PNG atlas that the page loads.
//
// Nothing is executed; only the JSON/PNG data read by importer.ts (with its size limits) is used.
// Known simplifications (documented in OPEN_ISSUES): only full-cube elements are used (other shapes fall back
// to the largest element's faces), face "uv" sub-rectangles/rotations and uvlock are ignored, mod tint handlers
// (code) cannot be known, vanilla tint uses the plains colours.
// Mod blocks without any blockstate/model file (1.7.10 mods draw them in code) get textures the user assigns (manual
// looks, ../../shared/looks.ts; they replace the imported look for the named metadata) or, without one, the textures
// automatic matching finds by name (modMatch.ts; round 27): lookFor returns those with `auto` = how they were found.
import { PNG } from 'pngjs';
import { findMapping, type StateMapping, STATE_MAPPINGS } from './stateMappings.js';
import type { LookFaces, ManualLook } from '../../shared/looks.js';
import type { MatchHow, ModMatcher } from './modMatch.js';

export type FaceName = 'down' | 'up' | 'north' | 'south' | 'west' | 'east';
/** order of the 6 tile indices sent to the page */
export const FACE_ORDER: readonly FaceName[] = ['down', 'up', 'north', 'south', 'west', 'east'];
export const TILE = 16;
export const ATLAS_COLS = 128;
export const MAX_TILES = ATLAS_COLS * ATLAS_COLS;

export interface FaceJson { texture?: string; tintindex?: number }
export interface ElementJson { from?: number[]; to?: number[]; faces?: Partial<Record<FaceName, FaceJson>> }
export interface ModelJson { parent?: string; textures?: Record<string, string>; elements?: ElementJson[] }

export interface ResourceStore {
  blockstates: Map<string, unknown>;
  /** "ns:path" below models/block/ */
  models: Map<string, ModelJson>;
  /** texture key (see textureKey) -> 16x16 RGBA */
  textures: Map<string, Uint8Array>;
  /** GUI textures: "ns:path below textures/gui" -> re-encoded PNG (machine windows) */
  gui: Map<string, Buffer>;
  /** item models: "ns:path" below models/item/ (inventory icons, itemIcons.ts) */
  itemModels?: Map<string, ModelJson>;
}
export const newStore = (): ResourceStore => ({ blockstates: new Map(), models: new Map(), textures: new Map(), gui: new Map(), itemModels: new Map() });

type Json = unknown;
const isObj = (v: Json): v is Record<string, Json> => !!v && typeof v === 'object' && !Array.isArray(v);
const first = (v: Json): Json => (Array.isArray(v) ? v[0] : v);

/**
 * "ns:blocks/iron_side" -> "ns:iron_side"; vanilla without namespace ("stone").
 * Lower-cased like Minecraft 1.11+ ResourceLocation (namespace AND path): mods reference "mekanism:blocks/SteelCasing"
 * while the file in the jar is steelcasing.png (a file name with capitals could not be loaded by the game at all).
 */
export function textureKey(ref: string): string {
  const low = ref.toLowerCase();
  const full = low.includes(':') ? low : `minecraft:${low}`;
  const i = full.indexOf(':');
  const ns = full.slice(0, i), p = full.slice(i + 1).replace(/^blocks?\//, '').replace(/^item\//, 'items/');
  return ns === 'minecraft' ? p : `${ns}:${p}`;
}
/** block registry name -> key used by the renderer ("stone", "mod:machine") */
export const blockKey = (block: string) => (block.startsWith('minecraft:') ? block.slice(10) : block);

// ------------------------------------------------------------------ textures
/** Any PNG -> 16x16 RGBA tile: animation strips use their first frame, HD textures are box-filtered down. */
export function toTile(w: number, h: number, data: Uint8Array): Uint8Array | null {
  if (w <= 0 || h <= 0 || data.length < w * h * 4) return null;
  const fh = h > w && h % w === 0 ? w : h;
  const out = new Uint8Array(TILE * TILE * 4);
  for (let ty = 0; ty < TILE; ty++) {
    const y0 = Math.floor((ty * fh) / TILE), y1 = Math.max(y0 + 1, Math.floor(((ty + 1) * fh) / TILE));
    for (let tx = 0; tx < TILE; tx++) {
      const x0 = Math.floor((tx * w) / TILE), x1 = Math.max(x0 + 1, Math.floor(((tx + 1) * w) / TILE));
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
        const i = (y * w + x) * 4, al = data[i + 3]!;
        r += data[i]! * al; g += data[i + 1]! * al; b += data[i + 2]! * al; a += al; n++;
      }
      const o = (ty * TILE + tx) * 4;
      const outA = Math.round(a / n);
      if (outA > 0 && a > 0) { out[o] = Math.round(r / a); out[o + 1] = Math.round(g / a); out[o + 2] = Math.round(b / a); }
      out[o + 3] = outA;
    }
  }
  return out;
}

// ------------------------------------------------------------------ blockstates
const VARIANT_KEYS = new Set(['model', 'textures', 'x', 'y', 'uvlock', 'weight', 'submodel', 'transform', 'custom', 'smooth_lighting', 'gui3d']);
/** Forge format: an object is a complete variant (not a property->values map) when it has variant keys */
const isVariantDef = (v: Record<string, Json>) => Object.keys(v).some((k) => VARIANT_KEYS.has(k));

function keyMatches(key: string, props: Record<string, string>): boolean {
  return key.split(',').every((kv) => { const [k, v] = kv.split('='); return k !== undefined && v !== undefined && props[k] === v; });
}

export interface VariantChoice { model: string | null; textures: Record<string, string>; x: number; y: number }

/** The model/textures/rotation a blockstate file gives to the state with `props` (null = default-looking state). */
export function selectVariant(bs: Json, props: Record<string, string> | null): VariantChoice {
  const c: VariantChoice = { model: null, textures: {}, x: 0, y: 0 };
  const take = (v: Json) => {
    const o = first(v);
    if (!isObj(o)) return;
    if (typeof o.model === 'string') c.model = o.model;
    if (isObj(o.textures)) for (const [k, t] of Object.entries(o.textures)) if (typeof t === 'string') c.textures[k] = t;
    if (typeof o.x === 'number') c.x = o.x;
    if (typeof o.y === 'number') c.y = o.y;
  };
  if (!isObj(bs)) return c;
  if (bs.forge_marker === 1) {
    if (isObj(bs.defaults)) take(bs.defaults);
    const full: [string, Json][] = [];
    let hadProps = false;
    for (const [prop, vals] of Object.entries(isObj(bs.variants) ? bs.variants : {})) {
      if (prop === 'inventory') continue;
      if (!isObj(vals) || prop.includes('=') || isVariantDef(vals)) { full.push([prop, vals]); continue; }
      hadProps = true;
      const keys = Object.keys(vals);
      const want = props?.[prop];
      const k = want !== undefined && keys.includes(want) ? want : keys.includes('false') ? 'false' : keys[0];
      if (k !== undefined) take(vals[k]);
    }
    const hit = (props && full.find(([k]) => k.includes('=') && keyMatches(k, props))) ?? (!hadProps ? full.find(([k]) => k === 'normal') ?? full[0] : undefined);
    if (hit) take(hit[1]);
  } else if (isObj(bs.variants)) {
    const keys = Object.keys(bs.variants).filter((k) => k !== 'inventory');
    const k = (props ? keys.find((x) => keyMatches(x, props)) : undefined) ?? keys.find((x) => x === 'normal' || x === '') ?? keys[0];
    if (k !== undefined) take(bs.variants[k]);
  } else if (Array.isArray(bs.multipart)) {
    // approximation: the first unconditional part (or the first part) — multipart shapes are not combined
    const part = bs.multipart.find((p) => isObj(p) && !p.when && p.apply) ?? bs.multipart.find((p) => isObj(p) && p.apply);
    if (isObj(part)) take(part.apply);
  }
  return c;
}

// ------------------------------------------------------------------ models
const FULL_ELEMENT: ElementJson[] = [{ from: [0, 0, 0], to: [16, 16, 16], faces: Object.fromEntries(FACE_ORDER.map((f) => [f, { texture: `#${f}` }])) }];
const sides = (s: string) => ({ north: s, south: s, west: s, east: s });
/** vanilla parents most mod blocks use; only consulted when the imported resources don't contain them */
const BUILTIN: Record<string, ModelJson> = {
  'minecraft:cube': { elements: FULL_ELEMENT },
  'minecraft:cube_all': { parent: 'block/cube', textures: { particle: '#all', down: '#all', up: '#all', ...sides('#all') } },
  'minecraft:cube_mirrored_all': { parent: 'block/cube', textures: { particle: '#all', down: '#all', up: '#all', ...sides('#all') } },
  'minecraft:cube_column': { parent: 'block/cube', textures: { particle: '#side', down: '#end', up: '#end', ...sides('#side') } },
  'minecraft:cube_bottom_top': { parent: 'block/cube', textures: { particle: '#side', down: '#bottom', up: '#top', ...sides('#side') } },
  'minecraft:cube_top': { parent: 'block/cube', textures: { particle: '#side', down: '#side', up: '#top', ...sides('#side') } },
  'minecraft:orientable': { parent: 'block/cube', textures: { particle: '#front', down: '#top', up: '#top', north: '#front', south: '#side', west: '#side', east: '#side' } },
  'minecraft:orientable_with_bottom': { parent: 'block/cube', textures: { particle: '#front', down: '#bottom', up: '#top', north: '#front', south: '#side', west: '#side', east: '#side' } },
  'minecraft:leaves': { textures: { particle: '#all' }, elements: [{ from: [0, 0, 0], to: [16, 16, 16], faces: Object.fromEntries(FACE_ORDER.map((f) => [f, { texture: '#all', tintindex: 0 }])) }] },
};

function modelCandidates(ref0: string, ns: string): string[] {
  const ref = ref0.toLowerCase(); // ResourceLocation lower-cases (see textureKey)
  const norm = (r: string) => { const i = r.indexOf(':'); return `${r.slice(0, i)}:${r.slice(i + 1).replace(/^block\//, '')}`; };
  return ref.includes(':') ? [norm(ref)] : [norm(`minecraft:${ref}`), norm(`${ns}:${ref}`)];
}

export function resolveModel(store: Pick<ResourceStore, 'models'>, ref: string, ns: string): { textures: Record<string, string>; elements: ElementJson[] | null; found: boolean } {
  const chain: ModelJson[] = [];
  const seen = new Set<string>();
  let cur: string | undefined = ref;
  let curNs = ns;
  for (let i = 0; cur && i < 16; i++) {
    let m: ModelJson | undefined;
    for (const k of modelCandidates(cur, curNs)) {
      if (seen.has(k)) { m = undefined; break; }
      m = store.models.get(k) ?? BUILTIN[k];
      if (m) { seen.add(k); curNs = k.slice(0, k.indexOf(':')); break; }
    }
    if (!m) break;
    chain.push(m);
    cur = m.parent;
  }
  const textures: Record<string, string> = {};
  for (const m of [...chain].reverse()) Object.assign(textures, m.textures ?? {});
  const withEl = chain.find((m) => Array.isArray(m.elements) && m.elements.length);
  return { textures, elements: withEl?.elements ?? null, found: chain.length > 0 };
}

export function resolveRef(ref: string, textures: Record<string, string>): string | null {
  let v: string | undefined = ref;
  for (let i = 0; v && v.startsWith('#') && i < 10; i++) v = textures[v.slice(1)];
  return v && !v.startsWith('#') ? v : null;
}

/** representative texture when a model has no usable elements (same priority as the colour fallback) */
export function representativeTexture(textures: Record<string, string>): string | null {
  for (const k of ['side', 'all', 'texture', 'end', 'top', 'front', 'particle']) {
    const r = textures[k] !== undefined ? resolveRef(textures[k]!, textures) : null;
    if (r) return r;
  }
  for (const [k, v] of Object.entries(textures)) if (k !== 'overlay') { const r = resolveRef(v, textures); if (r) return r; }
  return null;
}

interface Layer { tex: string; tint: boolean }
type FaceLayers = Record<FaceName, Layer[]>;
const emptyFaces = (): FaceLayers => ({ down: [], up: [], north: [], south: [], west: [], east: [] });

const isFull = (e: ElementJson) => !!e.from && !!e.to && e.from.every((v) => v <= 0) && e.to.every((v) => v >= 16);
const volume = (e: ElementJson) => (e.from && e.to ? e.to.reduce((p, v, i) => p * Math.max(0, v - (e.from![i] ?? 0)), 1) : 0);

/** full-cube elements in order = base + overlays; otherwise the largest element (approximate shape) */
export function faceLayers(elements: ElementJson[], textures: Record<string, string>): { faces: FaceLayers; approxShape: boolean } | null {
  let use = elements.filter(isFull);
  let approxShape = false;
  if (!use.length) {
    const big = [...elements].sort((a, b) => volume(b) - volume(a))[0];
    if (!big) return null;
    use = [big];
    approxShape = true;
  }
  const faces = emptyFaces();
  for (const e of use) for (const f of FACE_ORDER) {
    const fj = e.faces?.[f];
    if (!fj?.texture) continue;
    const t = resolveRef(fj.texture, textures);
    if (t) faces[f].push({ tex: textureKey(t), tint: typeof fj.tintindex === 'number' && fj.tintindex >= 0 });
  }
  return { faces, approxShape };
}

const ROT_Y: Record<FaceName, FaceName> = { north: 'east', east: 'south', south: 'west', west: 'north', up: 'up', down: 'down' };
const ROT_X: Record<FaceName, FaceName> = { up: 'north', north: 'down', down: 'south', south: 'up', east: 'east', west: 'west' };
/** blockstate x/y rotation (multiples of 90°, x applied first like Minecraft): which world face shows each model face */
export function rotateFaces<T>(faces: Record<FaceName, T>, x: number, y: number): Record<FaceName, T> {
  let cur = faces;
  const step = (map: Record<FaceName, FaceName>, n: number) => {
    for (let i = 0; i < (((n / 90) % 4) + 4) % 4; i++) {
      const next = {} as Record<FaceName, T>;
      for (const f of FACE_ORDER) next[map[f]] = cur[f];
      cur = next;
    }
  };
  step(ROT_X, Math.round(x));
  step(ROT_Y, Math.round(y));
  return cur;
}

// ------------------------------------------------------------------ compositing + atlas
const GRASS_TINT = [0x91, 0xbd, 0x59], FOLIAGE_TINT = [0x77, 0xab, 0x2f];

export function composite(layers: Layer[], textures: Map<string, Uint8Array>, tint: number[] | null): Uint8Array | null {
  if (layers.length === 1) {
    const l0 = layers[0]!;
    if (!(l0.tint && tint)) {
      const t = textures.get(l0.tex);
      if (!t) return null;
      let dirtyClear = false;
      for (let i = 0; i < t.length; i += 4) {
        if (t[i + 3] === 0 && (t[i] !== 0 || t[i + 1] !== 0 || t[i + 2] !== 0)) { dirtyClear = true; break; }
      }
      if (!dirtyClear) return t;
    }
  }
  const out = new Uint8Array(TILE * TILE * 4);
  let any = false;
  for (const l of layers) {
    const t = textures.get(l.tex);
    if (!t) continue;
    any = true;
    const k = l.tint && tint ? tint : null;
    for (let i = 0; i < out.length; i += 4) {
      const sa = t[i + 3]! / 255;
      if (sa === 0) continue;
      const da = out[i + 3]! / 255, oa = sa + da * (1 - sa);
      for (let c = 0; c < 3; c++) {
        const s = k ? (t[i + c]! * k[c]!) / 255 : t[i + c]!;
        out[i + c] = Math.round((s * sa + out[i + c]! * da * (1 - sa)) / oa);
      }
      out[i + 3] = Math.round(oa * 255);
    }
  }
  return any ? out : null;
}

const tilePngCache = new WeakMap<Uint8Array, Buffer>();

/** one 16x16 RGBA tile -> PNG (texture previews for picking manual looks) */
export function tilePng(t: Uint8Array): Buffer {
  const hit = tilePngCache.get(t);
  if (hit) return hit;
  const png = new PNG({ width: TILE, height: TILE });
  png.data.set(t.subarray(0, TILE * TILE * 4), 0);
  const out = PNG.sync.write(png, { filterType: 0 });
  tilePngCache.set(t, out);
  return out;
}

export function encodeAtlas(tiles: Uint8Array[]): { png: Buffer; cols: number; rows: number } {
  const cols = Math.max(1, Math.min(tiles.length > 4096 ? ATLAS_COLS : 64, tiles.length));
  const rows = Math.max(1, Math.ceil(tiles.length / cols));
  const png = new PNG({ width: cols * TILE, height: rows * TILE });
  tiles.forEach((t, n) => {
    const ox = (n % cols) * TILE, oy = Math.floor(n / cols) * TILE;
    for (let y = 0; y < TILE; y++) png.data.set(t.subarray(y * TILE * 4, (y + 1) * TILE * 4), ((oy + y) * cols * TILE + ox) * 4);
  });
  return { png: PNG.sync.write(png, { filterType: 0 }), cols, rows };
}

export interface BlockLook {
  /** tile index per face (FACE_ORDER) per meta, when a checked state mapping exists */
  byMeta: (number[] | null)[] | null;
  /** default-state faces (used for every meta when there is no mapping) */
  def: number[] | null;
  /** shape was not a full cube: faces of the largest element are used on a full cube */
  approxShape: boolean;
  /** property-named vanilla files: a meta whose file is missing gets no look (not the default state's look) */
  strict?: boolean;
  /** the blockstate file has one single state (netherrack, obsidian, ...): every meta looks the same */
  stateless?: boolean;
}

export interface Appearance {
  version: number;
  tiles: number;
  cols: number;
  rows: number;
  png: Buffer | null;
  looks: Map<string, BlockLook>;
  /**
   * generic fallback when a registry name has no blockstate file of the same name: the mod's code picks the file
   * name (not knowable without running it). "ns:" + name ignoring case/"_"/"." -> the look key, only when that is
   * unique (e.g. mekanism:plasticblock -> plastic_block.json). No mod-specific tables.
   */
  byNorm: Map<string, string>;
  /** blocks with real textures / of those with a checked meta mapping */
  textured: number;
  mapped: number;
  /** blocks with a user-assigned (manual) look */
  manual?: number;
  /** RGBA of every atlas tile: inventory icons of block items are drawn from them */
  tilePixels?: Uint8Array[];
  /** automatic looks of mod blocks by name (modMatch.ts) and the atlas tile of each texture they may use */
  auto?: ModMatcher | null;
  texTile?: Map<string, number>;
  /** atlas tiles with partly transparent pixels (drawn blended, see translucentTiles) */
  translucent?: Set<number>;
}

/**
 * look faces (texture keys for top, bottom, side, front) -> tile index per FACE_ORDER face: top on "up", front on
 * "north" (the facing of such blocks is not known), side elsewhere; a missing face falls back to side/front/top/bottom.
 * null when a face has no usable texture.
 */
function lookTiles(f: LookFaces, tile: (tex: string) => number | undefined): number[] | null {
  const pick = (...c: (string | undefined)[]) => {
    for (const x of c) { if (!x) continue; const t = tile(x); if (t !== undefined && t >= 0) return t; }
    return -1;
  };
  const by: Record<FaceName, number> = {
    down: pick(f.bottom, f.side, f.front, f.top), up: pick(f.top, f.side, f.front, f.bottom),
    north: pick(f.front, f.side, f.top, f.bottom), south: pick(f.side, f.front, f.top, f.bottom),
    west: pick(f.side, f.front, f.top, f.bottom), east: pick(f.side, f.front, f.top, f.bottom),
  };
  const out = FACE_ORDER.map((fn) => by[fn]);
  return out.every((t) => t >= 0) ? out : null;
}

/** faces of one block: tile indices, or null when nothing usable is known */
export function buildAppearance(store: ResourceStore, version: number, mappings: StateMapping[] = STATE_MAPPINGS, manual: readonly ManualLook[] = [], auto: ModMatcher | null = null): Appearance {
  const tiles: Uint8Array[] = [];
  const tileIdx = new Map<string, number>();
  const tileFor = (layers: Layer[], tint: number[] | null): number => {
    if (!layers.length) return -1;
    const key = layers.map((l) => l.tex + (l.tint && tint ? `*${tint.join(',')}` : '')).join('|');
    const hit = tileIdx.get(key);
    if (hit !== undefined) return hit;
    if (tiles.length >= MAX_TILES) return -1;
    const px = composite(layers, store.textures, tint);
    const idx = px ? tiles.push(px) - 1 : -1;
    tileIdx.set(key, idx);
    return idx;
  };
  const renderChoice = (block: string, v: VariantChoice): { faces: number[]; approxShape: boolean } | null => {
    const ns = block.slice(0, block.indexOf(':'));
    if (!v.model && !Object.keys(v.textures).length) return null;
    const m = v.model ? resolveModel(store, v.model, ns) : { textures: {}, elements: null, found: false };
    const textures = { ...m.textures, ...v.textures };
    const rep = representativeTexture(textures);
    const fl = m.elements ? faceLayers(m.elements, textures) : null;
    let faces: FaceLayers;
    if (fl) faces = rotateFaces(fl.faces, v.x, v.y);
    else if (rep) { faces = emptyFaces(); for (const f of FACE_ORDER) faces[f] = [{ tex: textureKey(rep), tint: false }]; }
    else return null;
    const tint = ns === 'minecraft' ? (/leaves|vine/.test(block) ? FOLIAGE_TINT : GRASS_TINT) : null;
    const repTile = rep ? tileFor([{ tex: textureKey(rep), tint: false }], null) : -1;
    const out = FACE_ORDER.map((f) => { const t = tileFor(faces[f], tint); return t >= 0 ? t : repTile; });
    return out.some((t) => t >= 0) ? { faces: out, approxShape: !!fl?.approxShape } : null;
  };
  const facesFor = (block: string, bs: Json, props: Record<string, string> | null) => renderChoice(block, selectVariant(bs, props));
  const looks = new Map<string, BlockLook>();
  let mapped = 0;
  for (const [block, bs] of store.blockstates) {
    const key = blockKey(block);
    const found = mappings === STATE_MAPPINGS ? findMapping(key) : mappings.find((mm) => mm.test.test(key));
    const mapping = found && !found.file ? found : undefined; // property-named files: second pass below
    if (mapping) {
      const byMeta = Array.from({ length: 16 }, (_, meta) => { const p = mapping.decode(meta); return p ? facesFor(block, bs, p) : null; });
      const def = byMeta.find((x) => x) ?? null;
      if (!def) continue;
      looks.set(key, { byMeta: byMeta.map((x) => x?.faces ?? null), def: def.faces, approxShape: def.approxShape });
      mapped++;
    } else {
      const def = facesFor(block, bs, null);
      if (def) looks.set(key, { byMeta: null, def: def.faces, approxShape: def.approxShape, stateless: singleState(bs) });
    }
  }
  // vanilla blocks whose states live in property-named files (wool meta 5 -> lime_wool.json): per registry name,
  // each meta reads its own file; a missing file leaves that meta without an imported look (strict)
  for (const m of mappings) {
    if (!m.file || !m.registry) continue;
    for (const reg of m.registry) {
      const byMeta = Array.from({ length: 16 }, (_, meta) => {
        const p = m.decode(meta);
        if (!p) return null;
        const file = `minecraft:${m.file!(p)}`;
        const bs = store.blockstates.get(file);
        return bs === undefined ? null : facesFor(file, bs as Json, p);
      });
      const def = byMeta.find((x) => x) ?? null;
      if (!def) continue;
      looks.set(reg, { byMeta: byMeta.map((x) => x?.faces ?? null), def: def.faces, approxShape: def.approxShape, strict: true });
      mapped++;
    }
  }
  const stateKeys = new Set([...looks.keys()].map(normLookKey));
  for (const model of store.models.keys()) {
    if (model.startsWith('minecraft:') || stateKeys.has(normLookKey(model))) continue;
    const result = renderChoice(model, { model, textures: {}, x: 0, y: 0 });
    if (result) looks.set(model, { byMeta: null, def: result.faces, approxShape: result.approxShape });
  }
  // user-assigned looks: top on "up", front on "north" (the facing of such blocks is not known), side elsewhere,
  // missing faces fall back to side/front/top/bottom. They replace the imported look for the metadata they name;
  // "all metadata" (meta null) is the default. Entries whose textures are not in the resources are skipped.
  let manualBlocks = 0;
  const byBlock = new Map<string, ManualLook[]>();
  for (const m of manual) { const k = blockKey(m.block); byBlock.set(k, [...(byBlock.get(k) ?? []), m]); }
  for (const [key, list] of byBlock) {
    const facesOf = (f: ManualLook['faces']) => lookTiles(f, (x) => (store.textures.has(x) ? tileFor([{ tex: x, tint: false }], null) : undefined));
    const base = looks.get(key);
    const all = list.find((m) => m.meta === null);
    const allFaces = all ? facesOf(all.faces) : null;
    const perMeta = new Map<number, number[]>();
    for (const m of list) if (m.meta !== null) { const f = facesOf(m.faces); if (f) perMeta.set(m.meta & 15, f); }
    if (!allFaces && !perMeta.size) continue;
    const byMeta = perMeta.size
      ? Array.from({ length: 16 }, (_, i) => perMeta.get(i) ?? (allFaces ? null : base?.byMeta?.[i] ?? null))
      : allFaces ? null : base?.byMeta ?? null;
    const def = allFaces ?? base?.def ?? perMeta.values().next().value ?? null;
    // no default and no imported look: a metadata without its own entry keeps no look
    looks.set(key, { byMeta, def, approxShape: false, strict: !allFaces && !base });
    manualBlocks++;
  }
  // textures automatic looks may use (modMatch.ts), linked ones first, while the atlas has room: lookFor finds them here
  const texTile = new Map<string, number>();
  if (auto) {
    for (const k of auto.atlasTextures()) {
      if (!store.textures.has(k)) continue;
      const t = tileFor([{ tex: k, tint: false }], null);
      if (t < 0) break;
      texTile.set(k, t);
    }
  }
  const usable = tiles.length ? encodeAtlas(tiles) : null;
  const byNorm = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const key of looks.keys()) {
    const n = normLookKey(key);
    if (byNorm.has(n) && byNorm.get(n) !== key) ambiguous.add(n); else byNorm.set(n, key);
  }
  for (const n of ambiguous) byNorm.delete(n);
  return { version, tiles: tiles.length, cols: usable?.cols ?? 0, rows: usable?.rows ?? 0, png: usable?.png ?? null, looks, byNorm, textured: looks.size, mapped, manual: manualBlocks, tilePixels: tiles, auto, texTile, translucent: translucentTiles(tiles) };
}

/**
 * Tiles to draw blended instead of alpha-tested: a real share (>= 25 %) of partly transparent pixels, like stained
 * glass, ice or the nether portal. Cut-out textures (glass, leaves: pixels fully clear or fully opaque) stay cut out.
 */
export function translucentTiles(tiles: readonly Uint8Array[]): Set<number> {
  const out = new Set<number>();
  tiles.forEach((px, i) => {
    let semi = 0;
    for (let k = 3; k < px.length; k += 4) if (px[k]! > 16 && px[k]! < 240) semi++;
    if (semi * 16 >= px.length) out.add(i);
  });
  return out;
}

/** "mekanism:plastic_block" -> "mekanism:plasticblock" (vanilla keys have no namespace: "minecraft:" is added) */
export function normLookKey(key: string): string {
  const k = key.toLowerCase();
  const i = k.indexOf(':');
  const ns = i < 0 ? 'minecraft' : k.slice(0, i);
  return `${ns}:${k.slice(i + 1).replace(/[^a-z0-9/]/g, '')}`;
}

/** faces for a concrete block state as the renderer should draw it; `auto` = found by automatic matching (modMatch.ts) */
/** a blockstate file with exactly one block state ("normal" or ""; Forge's "inventory" is the item model) */
function singleState(bs: Json): boolean {
  if (!isObj(bs) || bs.multipart !== undefined || !isObj(bs.variants)) return false;
  const keys = Object.keys(bs.variants).filter((k) => k !== 'inventory');
  return keys.length === 1 && (keys[0] === 'normal' || keys[0] === '');
}

/** stateless: the block has no states at all, so the default look is the right look for every meta */
export function lookFor(app: Appearance | null, name: string, meta: number, resourceFormat: 'legacy' | 'flattened_json' = 'legacy'): { faces: number[]; stateKnown: boolean; stateless?: boolean; approxShape: boolean; auto?: MatchHow; translucent?: boolean } | null {
  if (!app) return null;
  const key = blockKey(name);
  let l = app.looks.get(key);
  // vanilla names are always exact (minecraft-data); only mod names use the generic fallback
  const mod = name.includes(':') && !name.startsWith('minecraft:');
  if (!l && mod) { const alt = app.byNorm.get(normLookKey(key)); if (alt) l = app.looks.get(alt); }
  const useByMeta = !!l?.byMeta && (resourceFormat === 'legacy' || mod);
  const f = l ? (useByMeta ? l.byMeta![meta & 15] ?? (l.strict ? null : l.def) : (resourceFormat === 'flattened_json' && l.strict && !mod ? null : l.def)) : null;
  const blended = (fs: number[]) => fs.some((t) => t >= 0 && !!app.translucent?.has(t));
  if (f && l) return { faces: f, stateKnown: !!useByMeta, stateless: !useByMeta && !!l.stateless, approxShape: l.approxShape, translucent: blended(f) };
  // no imported or manual look for this metadata: the textures automatic matching found by name
  const tt = app.texTile;
  const m = mod && app.auto && tt?.size ? app.auto.match(name, meta & 15, 'block') : null;
  const faces = m?.faces && tt ? lookTiles(m.faces, (x) => tt.get(x)) : null;
  return faces && m ? { faces, stateKnown: false, approxShape: false, auto: m.how, translucent: blended(faces) } : null;
}
