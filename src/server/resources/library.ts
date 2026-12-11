// Persistent resource library: imported jars/zips survive backend restarts, imports accumulate, and every
// instance can either use the SHARED list or its own ISOLATED list.
//
// On disk (data/resources/):
//   library.json          packs (metadata), the shared list, per-instance mode + list      (atomic JSON store)
//                          + manualLooks: textures the user assigned to mod blocks without model files
//                          + autoMatch / autoOff: automatic name/texture matching of mod entries (modMatch.ts) on/off,
//                            and the entries the user switched off
//   packs/<sha256>.json.gz the asset SUBSET of one archive: only the entries the importer reads
//                          (textures/blocks PNG, blockstates, models/block, lang, mcmod.info) — no class files, nothing executable
// The subset is re-parsed with the current importer when first needed, so parser improvements apply to old
// imports without re-uploading. Parsed data (16x16 tiles, JSON, lang) lives in memory only as a cache.
//
// Lists are ordered by priority: later entries override earlier ones (textures, models, blockstates, lang),
// like resource packs listed above others. The same file (same sha256) is stored once and may be in many lists.
//
// Built-in packs (builtin/vanilla/*.json.gz, same subset format, made by scripts/build-vanilla-builtin.ts from the
// official 1.7.10 + 1.12.2 files): below every list, file name order = priority (1.12.2 over 1.7.10). Disabled with
// MC_BUILTIN_VANILLA=0 (the E2E suite runs without them).
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { JsonStore } from '../store/persist.js';
import { isNamespacedRegistryName } from '../../shared/registry-name.js';
import { importArchive, importEntries, inferBlockCollision, mapBlockColors, newImportMeta, sanitizeGuiPng, LIMITS, type ImportMeta, type LazyGuiRef } from './importer.js';
import { buildAppearance, faceLayers, newStore, representativeTexture, resolveModel, selectVariant, textureKey, TILE, type Appearance, type BlockLook, type ModelJson, type ResourceStore } from './appearance.js';
import { ItemIcons, type IconResourceStore } from './itemIcons.js';
import type { ResourceReport } from '../../shared/messages.js';
import type { StaticRecipeHint } from '../mcp/knowledge.js';
import { hasVanillaChinese } from './names.js';
import { LOOK_FACES, MAX_ITEM_META, type LookFaces, type ManualItemLook, type ManualLook } from '../../shared/looks.js';
import { ModMatcher, norm, type AutoOff, type MatcherSnapshot } from './modMatch.js';
import { normalizeMirrorUrl } from './i18nSync.js';

const gzipAsync = promisify(zlib.gzip);
const gunzipAsync = promisify(zlib.gunzip);
const DEFAULT_GUI_LRU_MAX = 64;
const DEFAULT_PARSED_IDLE_MS = 30_000;
const PROFILE_CACHE_MAGIC = Buffer.from('MPC2', 'ascii');
const PROFILE_CACHE_VERSION = 4;
const MAX_PROFILE_CACHE_FILES = 8;

export type ResourceMode = 'shared' | 'isolated';

export interface PackMeta {
  /** sha256 of the original archive */
  id: string;
  name: string;
  /** original archive size / saved subset size (bytes) */
  bytes: number;
  storedBytes: number;
  importedAt: number;
  source: string;
  textures: number;
  blocks: number;
  /** distinct lang keys (zh_cn preferred over en_us) */
  langEntries: number;
  skipped: number;
  errors: string[];
  /** saved-subset format: 1 = blocks/lang/models only, 2 = + textures/gui (older packs are re-stored when imported again) */
  format?: number;
  /** Older imports may have dropped textures whose alpha never reached 128. */
  keepsLowAlpha?: boolean;
  /** GUI textures in the saved subset */
  gui?: number;
  /** pack contains only lang entries (no textures/models/gui) */
  langOnly?: boolean;
  /** auto-synced CFPA community localization pack metadata */
  i18nManaged?: { targetVersion: string; md5?: string; domains: number };
}

/** current saved-subset format (see PackMeta.format) */
/** saved-subset format: 2 = with GUI textures, 3 = also the default player skin (textures/entity/steve|alex.png),
 *  4 = also item textures + item models (inventory icons), 5 = also 1.7.10 block textures with capitals in the file
 *  name and mcmod.info (automatic mod matching). Re-importing a file saved in an older format stores it again from
 *  the file. */
export const SUBSET_FORMAT = 5;
/** below this, a pack has no item textures (inventory icons) */
export const ITEMS_FORMAT = 4;
/** below this, a pack has no GUI textures (the only case worth a warning in the UI) */
export const GUI_FORMAT = 2;

export interface I18nLibConfig {
  excludeMods: string[];
  customMirror: string | null;
}

interface LibraryFile {
  version: 1;
  packs: PackMeta[];
  shared: string[];
  instances: Record<string, { mode: ResourceMode; packs: string[] }>;
  /** user-assigned looks for mod blocks without model files (used by every profile) */
  manualLooks: ManualLook[];
  /** user-assigned inventory icons of mod items (used by every profile) */
  manualItems: ManualItemLook[];
  /** automatic matching of mod names/textures (default on) and the entries the user switched off */
  autoMatch: boolean;
  autoOff: AutoOff[];
  /** CFPA community localization preferences (excluded mod namespaces + optional mirror) */
  i18n?: I18nLibConfig;
}

interface Parsed { store: ResourceStore; colors: Record<string, string>; lang: Map<string, string>; zhKeys: Set<string>; meta: ImportMeta }

export interface Profile {
  key: string;
  packIds: string[];
  colors: Record<string, string>;
  lang: Map<string, string>;
  enLang: Map<string, string>;
  appearance: Appearance | null;
  /** merged block textures (texture key -> 16x16 RGBA): picking manual looks */
  textures: Map<string, Uint8Array>;
  /** inventory icons (rendered on demand from this profile's resources) */
  icons: ItemIcons;
  /** automatic names/looks/icons of mod entries from their names (modMatch.ts) */
  matcher: ModMatcher;
  /** built-in packs below the list (e.g. vanilla-1.12.2) */
  builtin: string[];
  stats: {
    textures: number;
    blocks: number;
    textured: number;
    stateMapped: number;
    langEntries: number;
    gui: number;
    vanillaZh: boolean;
    itemTextures: number;
    itemsOld: number;
    autoMatch: boolean;
    matchOld: number;
    blockMatchHit?: number;
    blockMatchTotal?: number;
    itemMatchHit?: number;
    itemMatchTotal?: number;
  };
  /** merged GUI textures (later packs override) */
  gui: Map<string, Buffer>;
  /** packs saved in an older format (re-import once to get GUI textures) */
  oldFormat: number;
  /** changes whenever the effective resources of this profile change (atlas URL version) */
  version: number;
  /** sha1 (16 hex) of the atlas PNG: part of the atlas URL, so a URL always means exactly one image */
  atlasHash: string;
  /** inferred non-full collision hints from blockstate/model shapes (added in Phase 2) */
  inferredCollisions?: Map<string, 'fluid_hazard' | 'assumed_none' | 'unknown'>;
  /** static recipe hints extracted from 1.12 recipe JSONs (added in Phase 3) */
  recipes?: import('../mcp/knowledge.js').StaticRecipeHint[];
  errors: string[];
}

export const PACK_ID_RE = /^[0-9a-f]{64}$/;
const INST_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const MAX_PACKS = 500;
/** saved subsets are bounded by the importer's read limit; base64 + JSON overhead ~1.4x */
const MAX_PACK_JSON = Math.ceil(LIMITS.maxTotalRead * 1.5);

export const emptyLib = (): LibraryFile => ({
  version: 1, packs: [], shared: [], instances: {}, manualLooks: [], manualItems: [], autoMatch: true, autoOff: [],
  i18n: { excludeMods: [], customMirror: null },
});
export const MAX_MANUAL_LOOKS = 2000;

const MAX_BLOCKSTATE_VARIANTS = 32;
const SKIP_VARIANT_PROPS = new Set([
  'facing', 'axis', 'half', 'part', 'hinge', 'open', 'powered', 'lit', 'active', 'waterlogged', 'snowy',
  'north', 'south', 'east', 'west', 'up', 'down', 'left', 'right', 'back', 'forward', 'front',
  'age', 'level', 'stage', 'delay', 'locked', 'triggered', 'extended', 'rotation', 'shape',
  'in_wall', 'filled', 'render', 'direction', 'dir', 'moisture', 'piece', 'bites', 'bite',
  'check_decay', 'decayable', 'occupied', 'nodrop', 'conditional', 'enabled', 'seamless',
  'attached', 'disarmed', 'suspended', 'short', 'eye', 'has_record', 'layers', 'wet', 'power',
  'lock_index', 'inventory', 'normal',
]);
const SKIP_VARIANT_PROP_RE = /^(?:connected|has)_/i;
const SKIP_VARIANT_VAL_RE = /^(?:|normal|inventory|true|false|default|defaults|\d+)$/i;
const VARIANT_DEF_KEYS = new Set(['model', 'textures', 'x', 'y', 'uvlock', 'weight', 'submodel', 'transform', 'custom', 'smooth_lighting', 'gui3d']);
const isSkippedProp = (p: string) => { const low = p.toLowerCase(); return SKIP_VARIANT_PROPS.has(low) || SKIP_VARIANT_PROP_RE.test(low); };

function expandNamedVariants(bs: unknown): { suffix: string; choice: ReturnType<typeof selectVariant> }[] {
  if (!bs || typeof bs !== 'object' || Array.isArray(bs)) return [];
  const obj = bs as Record<string, unknown>;
  if (!obj.variants || typeof obj.variants !== 'object' || Array.isArray(obj.variants)) return [];
  const variants = obj.variants as Record<string, unknown>;
  const out: { suffix: string; choice: ReturnType<typeof selectVariant> }[] = [];
  const seen = new Set<string>();
  const push = (suffix: string, props: Record<string, string>) => {
    const clean = suffix.toLowerCase();
    if (!clean || seen.has(clean) || out.length >= MAX_BLOCKSTATE_VARIANTS) return;
    seen.add(clean);
    out.push({ suffix: clean, choice: selectVariant(bs, props) });
  };

  if (obj.forge_marker === 1) {
    const propMaps: { prop: string; vals: string[] }[] = [];
    for (const [prop, raw] of Object.entries(variants)) {
      if (prop === 'inventory' || prop.includes('=') || !raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const rec = raw as Record<string, unknown>;
      if (Object.keys(rec).some((k) => VARIANT_DEF_KEYS.has(k))) continue;
      if (isSkippedProp(prop)) continue;
      const vals = Object.keys(rec).filter((v) => !SKIP_VARIANT_VAL_RE.test(v));
      if (vals.length) propMaps.push({ prop, vals });
    }
    if (propMaps.length === 1) {
      const { prop, vals } = propMaps[0]!;
      for (const v of vals) push(v, { [prop]: v });
    } else if (propMaps.length > 1) {
      const prod = propMaps.reduce((a, b) => a * b.vals.length, 1);
      if (propMaps.length <= 3 && prod <= MAX_BLOCKSTATE_VARIANTS) {
        let combos: { vals: string[]; props: Record<string, string> }[] = [{ vals: [], props: {} }];
        for (const pm of propMaps) {
          combos = combos.flatMap((c) => pm.vals.map((v) => ({ vals: [...c.vals, v], props: { ...c.props, [pm.prop]: v } })));
        }
        for (const c of combos) push(c.vals.join('_'), c.props);
      } else {
        for (const { prop, vals } of propMaps) for (const v of vals) push(v, { [prop]: v });
      }
    }
  }

  // Flat "prop=val,..." keys (vanilla blockstates and Forge flat variant keys); deduplicate rotated/state variants
  const flatBest = new Map<string, { score: number; props: Record<string, string> }>();
  const flagScore = (pairs: [string, string][]) => {
    let s = 0;
    for (const [, v] of pairs) {
      const low = v.toLowerCase();
      if (low === 'false' || low === 'north' || low === 'bottom' || low === 'straight' || low === '0' || low === 'default' || low === 'normal') s += 2;
      else if (low === 'true') s -= 1;
    }
    return s;
  };
  for (const rawKey of Object.keys(variants)) {
    if (rawKey === 'inventory' || rawKey === 'normal' || rawKey === '' || !rawKey.includes('=')) continue;
    const allPairs: [string, string][] = [];
    const kept: [string, string][] = [];
    const skipped: [string, string][] = [];
    let valid = true;
    for (const seg of rawKey.split(',')) {
      const eq = seg.indexOf('=');
      if (eq <= 0) { valid = false; break; }
      const k = seg.slice(0, eq), v = seg.slice(eq + 1);
      if (!v) { valid = false; break; }
      allPairs.push([k, v]);
      if (isSkippedProp(k) || SKIP_VARIANT_VAL_RE.test(v)) skipped.push([k, v]);
      else kept.push([k, v]);
    }
    if (!valid || !kept.length) continue;
    const suffix = kept.map(([, v]) => v.toLowerCase()).join('_');
    if (seen.has(suffix)) continue;
    const score = flagScore(skipped);
    const cur = flatBest.get(suffix);
    if (!cur || score > cur.score) {
      if (!cur && seen.size + flatBest.size >= MAX_BLOCKSTATE_VARIANTS) continue;
      flatBest.set(suffix, { score, props: Object.fromEntries(allPairs) });
    }
  }
  for (const [suffix, { props }] of flatBest) push(suffix, props);
  return out;
}

function extractModelHints(store: ResourceStore): { modelBlocks: Map<string, LookFaces>; modelItems: Map<string, string> } {
  const modelBlocks = new Map<string, LookFaces>();
  // Non-namespaced texture keys (e.g. "planks_oak") are vanilla refs; allow them even when builtin vanilla isn't loaded
  const hasTex = (tk: string) => !!tk && (store.textures.has(tk) || !tk.includes(':'));
  const extractBlockFaces = (v: { model: string | null; textures: Record<string, string> }, ns: string): LookFaces | null => {
    if (!v.model && !Object.keys(v.textures).length) return null;
    const m = v.model ? resolveModel(store, v.model, ns) : { textures: {}, elements: null, found: false };
    const textures = { ...m.textures, ...v.textures };
    const faces: LookFaces = {};
    if (m.elements) {
      const fl = faceLayers(m.elements, textures);
      if (fl) {
        // Prefer mod-namespaced layers over vanilla base layers (e.g. stone + mod ore overlay)
        const pick1 = (ls: { tex: string }[]) => {
          const ts = ls.map((l) => l.tex);
          return ts.find((t) => hasTex(t) && t.includes(':')) ?? ts.find(hasTex);
        };
        const top = pick1(fl.faces.up); if (top) faces.top = top;
        const bot = pick1(fl.faces.down); if (bot) faces.bottom = bot;
        const front = pick1(fl.faces.north); if (front) faces.front = front;
        const side = pick1(fl.faces.east) ?? pick1(fl.faces.south) ?? pick1(fl.faces.west); if (side) faces.side = side;
      }
    }
    if (!Object.keys(faces).length) {
      const rep = representativeTexture(textures);
      if (rep) {
        const tk = textureKey(rep);
        if (hasTex(tk)) faces.side = tk;
      }
    }
    return Object.keys(faces).length ? faces : null;
  };
  for (const [block, bs] of store.blockstates) {
    const i = block.indexOf(':');
    if (i <= 0 || block.startsWith('minecraft:')) continue;
    const faces = extractBlockFaces(selectVariant(bs, null), block.slice(0, i));
    if (faces) modelBlocks.set(block.toLowerCase(), faces);
  }
  for (const [block, bs] of store.blockstates) {
    const i = block.indexOf(':');
    if (i <= 0 || block.startsWith('minecraft:')) continue;
    const ns = block.slice(0, i);
    const base = `${ns}:${block.slice(i + 1)}`.toLowerCase();
    for (const { suffix, choice } of expandNamedVariants(bs)) {
      const k1 = `${base}_${suffix}`, k2 = `${base}/${suffix}`;
      if (modelBlocks.has(k1) && modelBlocks.has(k2)) continue;
      // Reuse existing LookFaces ref if one key already exists so ModelIndex deduplicates byFullForm/byFullTk
      const faces = modelBlocks.get(k1) ?? modelBlocks.get(k2) ?? extractBlockFaces(choice, ns);
      if (!faces) continue;
      if (!modelBlocks.has(k1)) modelBlocks.set(k1, faces);
      if (!modelBlocks.has(k2)) modelBlocks.set(k2, faces);
    }
  }
  for (const model of store.models.keys()) {
    const i = model.indexOf(':');
    if (i <= 0 || model.startsWith('minecraft:') || modelBlocks.has(model.toLowerCase())) continue;
    const faces = extractBlockFaces({ model, textures: {} }, model.slice(0, i));
    if (faces) modelBlocks.set(model.toLowerCase(), faces);
  }
  const modelItems = new Map<string, string>();
  const ims = store.itemModels;
  if (ims) {
    for (const [itemKey, m0] of ims) {
      const i = itemKey.indexOf(':');
      if (i <= 0 || itemKey.startsWith('minecraft:')) continue;
      const ns = itemKey.slice(0, i);
      const textures: Record<string, string> = {};
      let m: typeof m0 | undefined = m0;
      let blockParent: string | null = null;
      for (let depth = 0; m && depth < 8; depth++) {
        for (const [k, v] of Object.entries(m.textures ?? {})) if (!(k in textures)) textures[k] = v;
        if (!m.parent) break;
        const p: string = m.parent.includes(':') ? m.parent : `minecraft:${m.parent}`;
        const pi = p.indexOf(':');
        const pns: string = p.slice(0, pi), ppath: string = p.slice(pi + 1);
        if (ppath === 'builtin/generated' || ppath === 'item/generated' || ppath === 'item/handheld' || ppath === 'item/handheld_rod') break;
        if (ppath.startsWith('block/')) { blockParent = `${pns}:${ppath.slice(6)}`; break; }
        if (ppath.startsWith('builtin/')) { m = undefined; break; }
        m = ppath.startsWith('item/') ? ims.get(`${pns}:${ppath.slice(5)}`) : undefined;
      }
      const l0 = textures.layer0 ? textureKey(textures.layer0) : null;
      if (l0 && hasTex(l0)) { modelItems.set(itemKey.toLowerCase(), l0); continue; }
      if (blockParent) {
        const bpColon = blockParent.indexOf(':');
        const rm = resolveModel(store, `block/${blockParent.slice(bpColon + 1)}`, blockParent.slice(0, bpColon) || ns);
        const rep = representativeTexture({ ...rm.textures, ...textures });
        if (rep) {
          const tk = textureKey(rep);
          if (hasTex(tk)) modelItems.set(itemKey.toLowerCase(), tk);
        }
      }
    }
  }
  return { modelBlocks, modelItems };
}

export class EmptyResourcePackError extends Error {
  readonly code = 'EMPTY_RESOURCE_PACK';
  constructor(message = '该文件不包含贴图或语言文件（没有找到可用的资源），已自动丢弃') {
    super(message);
    this.name = 'EmptyResourcePackError';
  }
}
const TEXTURE_KEY_RE = /^[a-z0-9_.-]+:[a-z0-9_./-]+$/;

/** a well-formed manual look, or null: "ns:name" block, metadata 0..15 or null, at least one known face texture */
function cleanLook(e: unknown): ManualLook | null {
  if (!e || typeof e !== 'object') return null;
  const o = e as { block?: unknown; meta?: unknown; faces?: unknown };
  const block = String(o.block ?? '');
  const meta = o.meta === null || o.meta === undefined ? null : Number(o.meta);
  if (block.length > 128 || !isNamespacedRegistryName(block)) return null;
  if (meta !== null && !(Number.isInteger(meta) && meta >= 0 && meta <= 15)) return null;
  const faces: ManualLook['faces'] = {};
  const src = o.faces && typeof o.faces === 'object' ? (o.faces as Record<string, unknown>) : {};
  for (const f of LOOK_FACES) { const t = src[f]; if (typeof t === 'string' && t.length <= 160 && TEXTURE_KEY_RE.test(t)) faces[f] = t; }
  return Object.keys(faces).length ? { block, meta, faces } : null;
}

/** a well-formed manual item icon, or null: "ns:name" item, damage 0..32767 or null, a texture key */
function cleanItemLook(e: unknown): ManualItemLook | null {
  if (!e || typeof e !== 'object') return null;
  const o = e as { item?: unknown; meta?: unknown; tex?: unknown };
  const item = String(o.item ?? '');
  const meta = o.meta === null || o.meta === undefined ? null : Number(o.meta);
  const tex = typeof o.tex === 'string' ? o.tex : '';
  if (item.length > 128 || !isNamespacedRegistryName(item)) return null;
  if (meta !== null && !(Number.isInteger(meta) && meta >= 0 && meta <= MAX_ITEM_META)) return null;
  return tex.length <= 160 && TEXTURE_KEY_RE.test(tex) ? { item, meta, tex } : null;
}

/** keep only well-formed data from library.json (it is ours, but may be edited or damaged by hand) */
function sanitizeLib(v: unknown): LibraryFile {
  const lib = emptyLib();
  if (!v || typeof v !== 'object') return lib;
  const o = v as Partial<LibraryFile>;
  const known = new Set<string>();
  for (const p of Array.isArray(o.packs) ? o.packs : []) {
    if (!p || typeof p !== 'object' || !PACK_ID_RE.test(String(p.id)) || known.has(p.id)) continue;
    known.add(p.id);
    lib.packs.push({
      id: p.id, name: String(p.name ?? p.id.slice(0, 12)).slice(0, 120), bytes: Number(p.bytes) || 0, storedBytes: Number(p.storedBytes) || 0,
      importedAt: Number(p.importedAt) || 0, source: String(p.source ?? '').slice(0, 200), textures: Number(p.textures) || 0, blocks: Number(p.blocks) || 0,
      langEntries: Number(p.langEntries) || 0, skipped: Number(p.skipped) || 0, errors: Array.isArray(p.errors) ? p.errors.map(String).slice(0, 10) : [],
      format: Number(p.format) || 1, gui: Number(p.gui) || 0,
      ...(p.keepsLowAlpha === true ? { keepsLowAlpha: true } : {}),
      ...(p.langOnly ? { langOnly: true } : {}),
      ...(p.i18nManaged && typeof p.i18nManaged === 'object' ? {
        i18nManaged: {
          targetVersion: String(p.i18nManaged.targetVersion ?? '').slice(0, 24),
          ...(typeof p.i18nManaged.md5 === 'string' ? { md5: p.i18nManaged.md5.slice(0, 40) } : {}),
          domains: Number(p.i18nManaged.domains) || 0,
        },
      } : {}),
    });
  }
  const ids = (a: unknown) => [...new Set((Array.isArray(a) ? a : []).map(String).filter((x) => known.has(x)))];
  lib.shared = ids(o.shared);
  if (o.instances && typeof o.instances === 'object') {
    for (const [k, e] of Object.entries(o.instances)) {
      if (!INST_ID_RE.test(k) || !e || typeof e !== 'object') continue;
      lib.instances[k] = { mode: e.mode === 'isolated' ? 'isolated' : 'shared', packs: ids(e.packs) };
    }
  }
  const seen = new Set<string>();
  for (const e of Array.isArray(o.manualLooks) ? o.manualLooks : []) {
    const l = cleanLook(e);
    if (!l || seen.has(`${l.block}|${l.meta}`) || lib.manualLooks.length >= MAX_MANUAL_LOOKS) continue;
    seen.add(`${l.block}|${l.meta}`);
    lib.manualLooks.push(l);
  }
  const seenItems = new Set<string>();
  for (const e of Array.isArray(o.manualItems) ? o.manualItems : []) {
    const l = cleanItemLook(e);
    if (!l || seenItems.has(`${l.item}|${l.meta}`) || lib.manualItems.length >= MAX_MANUAL_LOOKS) continue;
    seenItems.add(`${l.item}|${l.meta}`);
    lib.manualItems.push(l);
  }
  lib.autoMatch = o.autoMatch !== false;
  const offSeen = new Set<string>();
  for (const e of Array.isArray(o.autoOff) ? o.autoOff : []) {
    const x = cleanOff(e);
    if (!x || offSeen.has(`${x.block}|${x.meta}`) || lib.autoOff.length >= MAX_MANUAL_LOOKS) continue;
    offSeen.add(`${x.block}|${x.meta}`);
    lib.autoOff.push(x);
  }
  const ex = Array.isArray(o.i18n?.excludeMods)
    ? [...new Set(o.i18n!.excludeMods.map((s) => String(s).trim().toLowerCase()).filter((s) => /^[a-z0-9_.-]{1,64}$/.test(s)))].slice(0, 200)
    : [];
  const mirror = normalizeMirrorUrl(o.i18n?.customMirror ?? null);
  lib.i18n = { excludeMods: ex, customMirror: mirror };
  return lib;
}

/** a well-formed switched-off entry, or null: "ns:name" block, metadata 0..15 or null (every metadata) */
function cleanOff(e: unknown): AutoOff | null {
  if (!e || typeof e !== 'object') return null;
  const o = e as { block?: unknown; meta?: unknown };
  const block = String(o.block ?? '');
  const meta = o.meta === null || o.meta === undefined ? null : Number(o.meta);
  if (block.length > 128 || !isNamespacedRegistryName(block)) return null;
  if (meta !== null && !(Number.isInteger(meta) && meta >= 0 && meta <= 15)) return null;
  return { block, meta };
}

async function sha256File(file: string): Promise<string> {
  const h = crypto.createHash('sha256');
  await new Promise<void>((res, rej) => fs.createReadStream(file).on('data', (c) => h.update(c)).on('end', () => res()).on('error', rej));
  return h.digest('hex');
}

/**
 * Map-compatible GUI texture container:
 * - `minecraft:*` GUI/entity/armor/chest/skin PNGs stay resident in `super` for synchronous ItemIcons/HUD access (Guardrail 4).
 * - `<non-minecraft>:*` mod GUI PNGs store lightweight disk references (`LazyGuiRef`) and decode on demand into a bounded 64-entry LRU.
 */
export class LazyGuiMap extends Map<string, Buffer> {
  private readonly lazy = new Map<string, LazyGuiRef>();
  private readonly lru = new Map<string, Buffer>();
  private readonly inflightKey = new Map<string, Promise<Buffer | undefined>>();
  private readonly inflightPack = new Map<string, Promise<Record<string, unknown> | null>>();
  private readonly packGui = new Map<string, Map<string, Buffer> | WeakRef<Record<string, unknown>>>();
  private readonly maxLru: number;

  constructor(maxLru = DEFAULT_GUI_LRU_MAX) {
    super();
    this.maxLru = Math.max(1, maxLru);
  }

  override get size(): number {
    return super.size + this.lazy.size;
  }

  override has(key: string): boolean {
    return super.has(key) || this.lazy.has(key);
  }

  setResident(key: string, buf: Buffer): this {
    this.lazy.delete(key);
    this.lru.delete(key);
    this.inflightKey.delete(key);
    return super.set(key, buf);
  }

  setLazy(key: string, ref: LazyGuiRef): this {
    super.delete(key);
    this.lru.delete(key);
    this.inflightKey.delete(key);
    this.lazy.set(key, ref);
    this.packGui.delete(ref.packFile);
    return this;
  }

  override set(key: string, value: Buffer): this {
    return this.setResident(key, value);
  }

  override delete(key: string): boolean {
    const a = super.delete(key);
    const b = this.lazy.delete(key);
    this.lru.delete(key);
    this.inflightKey.delete(key);
    return a || b;
  }

  override clear(): void {
    super.clear();
    this.lazy.clear();
    this.lru.clear();
    this.inflightKey.clear();
    this.inflightPack.clear();
    this.packGui.clear();
  }

  isResident(key: string): boolean {
    return super.has(key) || this.lru.has(key);
  }

  isLazy(key: string): boolean {
    return this.lazy.has(key);
  }

  lruSize(): number {
    return this.lru.size;
  }

  residentEntries(): [string, Buffer][] {
    return [...super.entries()];
  }

  lazyEntries(): [string, LazyGuiRef][] {
    return [...this.lazy.entries()];
  }

  private putLru(key: string, buf: Buffer): void {
    if (this.lru.has(key)) this.lru.delete(key);
    else if (this.lru.size >= this.maxLru) {
      const oldest = this.lru.keys().next().value;
      if (oldest !== undefined) this.lru.delete(oldest);
    }
    this.lru.set(key, buf);
  }

  private cachedGui(ref: LazyGuiRef) {
    const entries = this.packGui.get(ref.packFile);
    if (!entries) return undefined;
    this.packGui.delete(ref.packFile);
    this.packGui.set(ref.packFile, entries);
    if (entries instanceof Map) return entries.get(ref.entryName);
    const value = entries.deref()?.[ref.entryName];
    return typeof value === 'string' ? Buffer.from(value, 'base64') : undefined;
  }

  private parseGuiEntries(file: string, json: Buffer, cache: boolean): Record<string, unknown> | null {
    const pack = JSON.parse(json.toString('utf8'));
    if (pack?.v !== 1 || !pack.entries || typeof pack.entries !== 'object') return null;
    // Retain only GUI payloads, independent of the much larger JSON string and non-GUI assets.
    if (cache) {
      const entries = new Map<string, Buffer>();
      let bytes = 0;
      for (const ref of this.lazy.values()) {
        if (ref.packFile !== file || entries.has(ref.entryName)) continue;
        const value = pack.entries[ref.entryName];
        if (typeof value !== 'string') continue;
        bytes += Buffer.byteLength(value, 'base64');
        if (bytes > 8 * 1024 * 1024) break;
        entries.set(ref.entryName, Buffer.from(value, 'base64'));
      }
      // Larger packs can still serve subsequent GUI opens while the parsed entries survive GC.
      this.packGui.set(file, bytes > 8 * 1024 * 1024 ? new WeakRef(pack.entries) : entries);
      if (this.packGui.size > 2) this.packGui.delete(this.packGui.keys().next().value!);
    }
    return pack.entries;
  }

  override get(key: string): Buffer | undefined {
    const resident = super.get(key);
    if (resident !== undefined) return resident;
    const hit = this.lru.get(key);
    if (hit !== undefined) {
      this.lru.delete(key);
      this.lru.set(key, hit);
      return hit;
    }
    const ref = this.lazy.get(key);
    if (!ref) return undefined;
    let bytes = this.cachedGui(ref);
    if (!bytes) {
      try {
        const entries = this.parseGuiEntries(ref.packFile, zlib.gunzipSync(fs.readFileSync(ref.packFile), { maxOutputLength: MAX_PACK_JSON }), true);
        const value = entries?.[ref.entryName];
        if (typeof value !== 'string') return undefined;
        bytes = Buffer.from(value, 'base64');
      } catch { return undefined; }
    }
    const clean = sanitizeGuiPng(bytes);
    if (!clean) return undefined;
    this.putLru(key, clean);
    return clean;
  }

  private loadPackEntriesAsync(packFile: string): Promise<Record<string, unknown> | null> {
    const hit = this.inflightPack.get(packFile);
    if (hit) return hit;
    let p: Promise<Record<string, unknown> | null> | undefined;
    p = (async () => {
      try {
        const gz = await fs.promises.readFile(packFile);
        const rawJson = await gunzipAsync(gz, { maxOutputLength: MAX_PACK_JSON });
        return this.parseGuiEntries(packFile, rawJson, this.inflightPack.get(packFile) === p);
      } catch {
        return null;
      } finally {
        if (p && this.inflightPack.get(packFile) === p) this.inflightPack.delete(packFile);
      }
    })();
    this.inflightPack.set(packFile, p);
    return p;
  }

  async getAsync(key: string): Promise<Buffer | undefined> {
    const resident = super.get(key);
    if (resident !== undefined) return resident;
    const hit = this.lru.get(key);
    if (hit !== undefined) {
      this.lru.delete(key);
      this.lru.set(key, hit);
      return hit;
    }
    const ref = this.lazy.get(key);
    if (!ref) return undefined;
    const pending = this.inflightKey.get(key);
    if (pending) return pending;
    const bytes = this.cachedGui(ref);
    if (bytes) {
      const clean = sanitizeGuiPng(bytes);
      if (clean) this.putLru(key, clean);
      return clean ?? undefined;
    }
    let p: Promise<Buffer | undefined> | undefined;
    p = (async () => {
      try {
        const entries = await this.loadPackEntriesAsync(ref.packFile);
        const b64 = entries?.[ref.entryName];
        if (typeof b64 !== 'string') return undefined;
        const clean = sanitizeGuiPng(Buffer.from(b64, 'base64'));
        if (!clean) return undefined;
        if (this.lazy.get(key) === ref && !super.has(key)) {
          this.putLru(key, clean);
        }
        const curResident = super.get(key);
        if (curResident !== undefined) return curResident;
        return this.lazy.get(key) === ref ? clean : undefined;
      } catch {
        return undefined;
      } finally {
        if (p && this.inflightKey.get(key) === p) this.inflightKey.delete(key);
      }
    })();
    this.inflightKey.set(key, p);
    return p;
  }

  override *keys(): MapIterator<string> {
    yield* super.keys();
    for (const k of this.lazy.keys()) {
      if (!super.has(k)) yield k;
    }
  }

  override *entries(): MapIterator<[string, Buffer]> {
    yield* super.entries();
    for (const k of this.lazy.keys()) {
      if (super.has(k)) continue;
      const v = this.get(k);
      if (v !== undefined) yield [k, v] as [string, Buffer];
    }
  }

  override *values(): MapIterator<Buffer> {
    for (const [, v] of this.entries()) yield v;
  }

  override [Symbol.iterator](): MapIterator<[string, Buffer]> {
    return this.entries();
  }

  override forEach(callbackfn: (value: Buffer, key: string, map: Map<string, Buffer>) => void, thisArg?: unknown): void {
    for (const [k, v] of this.entries()) callbackfn.call(thisArg, v, k, this);
  }
}

/** Keep only block models reachable from itemModels with `block/` parents (needed by ItemIcons.cubeSpec). */
function retainItemBlockModels(models: Map<string, ModelJson>, itemModels?: Map<string, ModelJson>): Map<string, ModelJson> {
  const kept = new Map<string, ModelJson>();
  if (!itemModels?.size || !models.size) return kept;
  const normBlockModel = (r: string) => {
    const i = r.indexOf(':');
    return `${r.slice(0, i)}:${r.slice(i + 1).replace(/^block\//, '')}`;
  };
  const candidates = (ref0: string, ns: string): string[] => {
    const ref = ref0.toLowerCase();
    return ref.includes(':') ? [normBlockModel(ref)] : [normBlockModel(`minecraft:${ref}`), normBlockModel(`${ns}:${ref}`)];
  };
  const roots: { ref: string; ns: string }[] = [];
  for (const [, m0] of itemModels) {
    let m: ModelJson | undefined = m0;
    for (let depth = 0; m && depth < 8; depth++) {
      if (!m.parent) break;
      const p: string = m.parent.includes(':') ? m.parent : `minecraft:${m.parent}`;
      const pi = p.indexOf(':');
      const pns: string = p.slice(0, pi), ppath: string = p.slice(pi + 1);
      if (ppath.startsWith('block/')) { roots.push({ ref: ppath, ns: pns }); break; }
      if (!ppath.startsWith('item/')) break;
      m = itemModels.get(`${pns}:${ppath.slice(5)}`);
    }
  }
  for (const root of roots) {
    let cur: string | undefined = root.ref;
    let curNs = root.ns;
    const seen = new Set<string>();
    for (let i = 0; cur && i < 16; i++) {
      let hit: ModelJson | undefined;
      for (const k of candidates(cur, curNs)) {
        if (seen.has(k)) { hit = undefined; break; }
        const found = models.get(k);
        if (found) {
          kept.set(k, found);
          seen.add(k);
          curNs = k.slice(0, k.indexOf(':'));
          hit = found;
          break;
        }
      }
      if (!hit) break;
      cur = hit.parent;
    }
  }
  return kept;
}

interface CachedProfileJson {
  packIds: string[];
  builtin: string[];
  colors: Record<string, string>;
  lang: [string, string][];
  hasEnLang: boolean;
  oldFormat: number;
  atlasHash: string;
  stats: Profile['stats'];
  inferredCollisions: [string, 'fluid_hazard' | 'assumed_none' | 'unknown'][];
  recipes: StaticRecipeHint[];
  matcher: MatcherSnapshot;
  textureKeys: string[];
  residentGui: { key: string; len: number }[];
  lazyGui: [string, LazyGuiRef][];
  models: [string, ModelJson][];
  itemModels: [string, ModelJson][];
  appearance: null | {
    tiles: number;
    cols: number;
    rows: number;
    pngLen: number;
    tileTexIdx: number[];
    looks: [string, BlockLook][];
    byNorm: [string, string][];
    textured: number;
    mapped: number;
    manual?: number;
    texTile: [string, number][];
    translucent: number[];
  };
}

export class ResourceLibrary {
  private store: JsonStore<LibraryFile>;
  private lib: LibraryFile;
  private parsed = new Map<string, Parsed | { error: string }>();
  private profiles = new Map<string, Profile>();
  private readonly enLangProbes = new WeakMap<Profile, () => boolean>();
  private profileBatchDepth = 0;
  private publishedBatch: LibraryFile | null = null;
  private retryBatchSave = false;
  private profileBatchDirty = false;
  private commitBatchDirty = false;
  private readonly pendingUnlinkPackIds = new Set<string>();
  private parsedIdleTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly parsedIdleMs: number;
  private readonly profileCacheEnabled: boolean;
  private readonly profileCacheHitKeys = new Set<string>();
  /** Atlas/GUI image URLs carry this version and are cached by the browser as immutable. It must never repeat
   *  across backend restarts (a restarted backend counting from 1 again made browsers show an old cached atlas with
   *  the new tile layout = scrambled textures), so it starts from the current time. */
  private version = Date.now();
  /** problems found while loading library.json / pack files (shown in the UI, never silently dropped) */
  readonly errors: string[] = [];

  private readonly builtinDir: string | null;
  private builtinPacks: { name: string; parsed: Parsed }[] | null = null;

  constructor(private dir: string, opts: { builtinDir?: string | null; parsedIdleMs?: number; profileCache?: boolean } = {}) {
    this.builtinDir = opts.builtinDir ?? null;
    this.parsedIdleMs = opts.parsedIdleMs ?? DEFAULT_PARSED_IDLE_MS;
    this.profileCacheEnabled = opts.profileCache !== false;
    this.store = new JsonStore(path.join(dir, 'library.json'), emptyLib);
    try { this.lib = sanitizeLib(this.store.load()); } catch (e) { this.lib = emptyLib(); this.errors.push((e as Error).message); }
  }

  private touchParsedIdle(): void {
    if (this.parsedIdleMs <= 0) return;
    if (this.parsedIdleTimer) clearTimeout(this.parsedIdleTimer);
    this.parsedIdleTimer = setTimeout(() => {
      this.parsedIdleTimer = null;
      this.evictParsedCache();
    }, this.parsedIdleMs);
    this.parsedIdleTimer.unref?.();
  }

  evictParsedCache(): void {
    if (this.profileBatchDepth > 0) {
      this.touchParsedIdle();
      return;
    }
    this.parsed.clear();
    this.builtinPacks = null;
  }

  parsedCacheSize(): number {
    return this.parsed.size;
  }

  wasProfileLoadedFromDiskCache(key: string): boolean {
    return this.profileCacheHitKeys.has(key);
  }

  isProfileEnLangLoaded(key: string): boolean {
    const prof = this.profiles.get(key);
    return prof ? (this.enLangProbes.get(prof)?.() ?? false) : false;
  }

  dispose(): void {
    if (this.parsedIdleTimer) {
      clearTimeout(this.parsedIdleTimer);
      this.parsedIdleTimer = null;
    }
    this.parsed.clear();
    this.builtinPacks = null;
  }

  private packFile(id: string) {
    if (!PACK_ID_RE.test(id)) throw new Error('非法资源包 id');
    return path.join(this.dir, 'packs', `${id}.json.gz`);
  }

  // ------------------------------------------------------------ queries
  packs(): readonly PackMeta[] { return (this.publishedBatch ?? this.lib).packs; }
  mode(instanceId: string | null): ResourceMode { return (instanceId && (this.publishedBatch ?? this.lib).instances[instanceId]?.mode) || 'shared'; }
  /** "shared" or "inst:<id>" — the list an instance renders with */
  keyFor(instanceId: string | null): string { return instanceId && this.mode(instanceId) === 'isolated' ? `inst:${instanceId}` : 'shared'; }
  isValidKey(key: string): boolean { return key === 'shared' || (key.startsWith('inst:') && !!(this.publishedBatch ?? this.lib).instances[key.slice(5)]); }
  listIds(key: string): string[] {
    if (this.publishedBatch) {
      if (key === 'shared') return this.publishedBatch.shared;
      if (!INST_ID_RE.test(key.slice(5))) throw new Error('非法实例 id');
      return this.publishedBatch.instances[key.slice(5)]?.packs ?? [];
    }
    return this.editableList(key);
  }
  private editableList(key: string): string[] {
    if (key === 'shared') return this.lib.shared;
    const id = key.slice(5);
    if (!INST_ID_RE.test(id)) throw new Error('非法实例 id');
    return (this.lib.instances[id] ??= { mode: 'isolated', packs: [] }).packs;
  }
  meta(id: string) { return this.packs().find((p) => p.id === id); }
  private stagedMeta(id: string) { return this.lib.packs.find(p => p.id === id); }

  // ------------------------------------------------------------ changes
  /**
   * Import one archive into the list `key`. Same file already in the library -> not parsed/stored again,
   * just (re)placed at the top of the list. Returns the pack and whether it was new to the library.
   */
  async importFile(file: string, name: string, source: string, key: string): Promise<{ pack: PackMeta; isNew: boolean }> {
    const localeFile = /^(?:zh_cn|en_us)\.(?:lang|json)$/i.exec(path.basename(name))?.[0].toLowerCase();
    if (!localeFile && /\.(lang|json)$/i.test(name)) throw new Error('语言文件名必须是 zh_cn.lang / en_us.lang / zh_cn.json / en_us.json');
    const rawId = await sha256File(file);
    // Older libraries used the raw hash. Only reuse it for the exact same language and syntax.
    const legacy = this.stagedMeta(rawId);
    const id = localeFile && legacy?.name.toLowerCase() !== localeFile
      ? crypto.createHash('sha256').update('loose-lang\0').update(localeFile).update('\0').update(rawId).digest('hex') : rawId;
    const previous = this.stagedMeta(id);
    let pack = previous;
    // saved copy damaged/missing, or saved in an older format: store it again from this file
    if (pack && ((pack.format ?? 1) < SUBSET_FORMAT || (!localeFile && pack.skipped > 0 && !pack.keepsLowAlpha) || 'error' in this.load(id))) {
      pack = undefined;
    }
    const isNew = !pack;
    if (!pack) {
      if (!previous && this.lib.packs.length >= MAX_PACKS) throw new Error(`资源库最多 ${MAX_PACKS} 个包，请先移除不用的包`);
      const report: ResourceReport = { status: 'running', source, textures: 0, langEntries: 0, skipped: 0, errors: [], colors: {} };
      const keep = new Map<string, Buffer>();
      const lang = new Map<string, string>();
      const zhKeys = new Set<string>();
      const store = newStore();
      const meta = newImportMeta();
      if (localeFile) {
        // a single lang file (e.g. vanilla zh_cn.lang or 1.13+ zh_cn.json): stored under assets/minecraft/lang/
        const size = fs.statSync(file).size;
        if (size > LIMITS.maxEntryBytes) throw new Error('语言文件过大');
        const entry = `assets/minecraft/lang/${localeFile}`;
        const buf = fs.readFileSync(file);
        keep.set(entry, buf);
        importEntries([[entry, buf]], report, lang, store, zhKeys, meta);
        if (!lang.size) throw new Error('语言文件里没有有效的翻译条目');
      } else {
        await importArchive(file, report, lang, store, keep, zhKeys, meta);
      }
      if (!keep.size) throw new EmptyResourcePackError('没有找到可用的资源（assets/<mod>/textures/blocks、textures/items、textures/gui、blockstates、models/block、models/item 或 lang）');
      const hasTextures = report.textures > 0 || store.textures.size > 0 || store.gui.size > 0 || meta.lazyGui.size > 0;
      const hasLang = lang.size > 0;
      if (!hasTextures && !hasLang) throw new EmptyResourcePackError();
      const isLangOnly = !hasTextures && store.blockstates.size === 0 && store.models.size === 0 && (store.itemModels?.size ?? 0) === 0 && hasLang;
      const json = JSON.stringify({ v: 1, entries: Object.fromEntries([...keep].map(([n, b]) => [n, b.toString('base64')])) });
      const gz = await gzipAsync(Buffer.from(json, 'utf8'));
      const f = this.packFile(id);
      await fs.promises.mkdir(path.dirname(f), { recursive: true });
      const tmp = `${f}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      await fs.promises.writeFile(tmp, gz);
      await fs.promises.rename(tmp, f);
      const totalGui = store.gui.size + meta.lazyGui.size;
      for (const gk of [...store.gui.keys()]) {
        if (gk.startsWith('minecraft:')) continue;
        const entryName = meta.guiEntryNames.get(gk);
        if (entryName) {
          meta.lazyGui.set(gk, { packFile: f, entryName });
          store.gui.delete(gk);
        }
      }
      pack = {
        id, name: path.basename(name).slice(0, 120), bytes: fs.statSync(file).size, storedBytes: gz.length, importedAt: Date.now(), source: source.slice(0, 200),
        textures: report.textures, blocks: report.blocks ?? 0, langEntries: lang.size, skipped: report.skipped, errors: report.errors.slice(0, 10),
        format: SUBSET_FORMAT, gui: totalGui, keepsLowAlpha: true,
        ...(isLangOnly ? { langOnly: true } : {}),
      };
      // Publish replacement metadata only after the complete subset was successfully written.
      this.lib.packs = this.lib.packs.filter(p => p.id !== id);
      this.lib.packs.push(pack);
      this.parsed.set(id, { store, colors: report.colors, lang, zhKeys, meta });
      this.touchParsedIdle();
    }
    const list = this.editableList(key);
    const i = list.indexOf(id);
    if (i >= 0) list.splice(i, 1);
    list.push(id); // newest import = highest priority
    this.commit();
    return { pack, isNew };
  }

  /** Batch-import multiple archives into `key` with a single `library.json` persistence flush at the end. */
  async importFiles(files: readonly { file: string; name: string }[], source: string, key: string): Promise<{ pack: PackMeta; isNew: boolean }[]> {
    const release = this.beginProfileBatch();
    try {
      const out: { pack: PackMeta; isNew: boolean }[] = [];
      for (const item of files) out.push(await this.importFile(item.file, item.name, source, key));
      return out;
    } finally {
      release();
    }
  }

  /** Replace any prior managed CFPA i18n pack in `key` with the newly trimmed localization entries. */
  importManagedI18nPack(
    entries: Map<string, Buffer>,
    name: string,
    source: string,
    key: string,
    metaInfo: NonNullable<PackMeta['i18nManaged']>,
    rawBytes = 0,
  ): PackMeta {
    if (!entries.size) throw new EmptyResourcePackError('没有匹配到可用的中文语言条目');
    const report: ResourceReport = { status: 'running', source, textures: 0, langEntries: 0, skipped: 0, errors: [], colors: {} };
    const lang = new Map<string, string>();
    const zhKeys = new Set<string>();
    const store = newStore();
    const meta = newImportMeta();
    const sorted = [...entries].sort((a, b) => a[0].localeCompare(b[0]));
    importEntries(sorted, report, lang, store, zhKeys, meta);
    if (!lang.size) throw new EmptyResourcePackError('裁剪后的汉化包中没有有效的语言条目');
    const json = JSON.stringify({ v: 1, entries: Object.fromEntries(sorted.map(([n, b]) => [n, b.toString('base64')])) });
    const id = crypto.createHash('sha256').update(json).digest('hex');
    const list = this.editableList(key);
    let pack = this.stagedMeta(id);
    if (!pack || (pack.format ?? 1) < SUBSET_FORMAT || 'error' in this.load(id)) {
      if (!pack && this.lib.packs.length >= MAX_PACKS) {
        const hadManaged = list.some((pid) => !!this.stagedMeta(pid)?.i18nManaged);
        if (!hadManaged) throw new Error(`资源库最多 ${MAX_PACKS} 个包，请先移除不用的包`);
      }
      const gz = zlib.gzipSync(json);
      const f = this.packFile(id);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      const tmp = `${f}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, gz);
      fs.renameSync(tmp, f);
      pack = {
        id,
        name: name.slice(0, 120),
        bytes: rawBytes || sorted.reduce((s, [, b]) => s + b.length, 0),
        storedBytes: gz.length,
        importedAt: Date.now(),
        source: source.slice(0, 200),
        textures: 0,
        blocks: 0,
        langEntries: lang.size,
        skipped: report.skipped,
        errors: report.errors.slice(0, 10),
        format: SUBSET_FORMAT,
        gui: 0,
        langOnly: true,
        i18nManaged: metaInfo,
      };
      this.lib.packs = this.lib.packs.filter((x) => x.id !== id);
      this.lib.packs.push(pack);
      this.parsed.set(id, { store, colors: report.colors, lang, zhKeys, meta });
      this.touchParsedIdle();
    } else {
      pack.name = name.slice(0, 120);
      pack.source = source.slice(0, 200);
      pack.importedAt = Date.now();
      pack.langOnly = true;
      pack.i18nManaged = metaInfo;
    }
    const kept = list.filter((pid) => pid !== id && !this.stagedMeta(pid)?.i18nManaged);
    kept.push(id);
    list.splice(0, list.length, ...kept);
    this.commit();
    return pack;
  }

  /** Mod asset domains and mod ids present across non-lang-only packs in `key`. */
  profileModDomains(key: string): string[] {
    const ids = key === 'shared' || this.isValidKey(key) ? [...this.listIds(key)] : [];
    const out = new Set<string>();
    for (const id of ids) {
      const p = this.load(id);
      if ('error' in p) continue;
      const langOnly = p.store.textures.size === 0 && p.store.gui.size === 0 && p.meta.lazyGui.size === 0 && p.store.blockstates.size === 0 && p.store.models.size === 0 && (p.store.itemModels?.size ?? 0) === 0 && p.lang.size > 0;
      if (langOnly) continue;
      for (const d of p.meta.domains) if (d && d !== 'minecraft') out.add(d.toLowerCase());
      for (const m of p.meta.modIds) if (m && m !== 'minecraft') out.add(m.toLowerCase());
      for (const tk of p.store.textures.keys()) {
        const ci = tk.indexOf(':');
        if (ci > 0) {
          const ns = tk.slice(0, ci).toLowerCase();
          if (ns !== 'minecraft') out.add(ns);
        }
      }
    }
    return [...out].sort();
  }

  i18nConfig(): I18nLibConfig {
    return {
      excludeMods: [...(this.lib.i18n?.excludeMods ?? [])],
      customMirror: this.lib.i18n?.customMirror ?? null,
    };
  }

  setI18nConfig(patch: { excludeMods?: string[]; customMirror?: string | null }) {
    const cur = this.i18nConfig();
    const excludeMods = patch.excludeMods !== undefined
      ? [...new Set(patch.excludeMods.map((s) => s.trim().toLowerCase()).filter((s) => /^[a-z0-9_.-]{1,64}$/.test(s)))].slice(0, 200)
      : cur.excludeMods;
    const customMirror = patch.customMirror !== undefined
      ? (patch.customMirror && patch.customMirror.trim() ? normalizeMirrorUrl(patch.customMirror) : null)
      : cur.customMirror;
    if (patch.customMirror && patch.customMirror.trim() && !customMirror) {
      throw new Error('自定义镜像地址需以 http:// 或 https:// 开头，且不超过 300 字符');
    }
    this.lib.i18n = { excludeMods, customMirror };
    this.saveLooks();
  }

  remove(key: string, id: string) {
    const list = this.editableList(key);
    const i = list.indexOf(id);
    if (i < 0) throw new Error('该列表里没有这个资源包');
    list.splice(i, 1);
    this.commit();
  }

  /** dir +1 = higher priority (later in the list) */
  move(key: string, id: string, dir: 1 | -1) {
    const list = this.editableList(key);
    const i = list.indexOf(id);
    if (i < 0) throw new Error('该列表里没有这个资源包');
    const j = i + dir;
    if (j < 0 || j >= list.length) return;
    [list[i], list[j]] = [list[j]!, list[i]!];
    this.commit();
  }

  setMode(instanceId: string, mode: ResourceMode) {
    if (!INST_ID_RE.test(instanceId)) throw new Error('非法实例 id');
    const e = (this.lib.instances[instanceId] ??= { mode, packs: [] });
    e.mode = mode; // the isolated list is kept when switching back to shared, so switching again restores it
    this.commit();
  }

  /** initialise one instance's own resources: empty, or a copy of the current shared list. Switches it to isolated. */
  reset(instanceId: string, from: 'empty' | 'shared') {
    if (!INST_ID_RE.test(instanceId)) throw new Error('非法实例 id');
    this.lib.instances[instanceId] = { mode: 'isolated', packs: from === 'shared' ? [...this.lib.shared] : [] };
    this.commit();
  }

  forgetInstance(instanceId: string) {
    if (!this.lib.instances[instanceId]) return;
    delete this.lib.instances[instanceId];
    this.commit();
  }

  /** persist, drop packs no list uses any more (files included), invalidate cached profiles */
  private commit() {
    const used = new Set([...this.lib.shared, ...Object.values(this.lib.instances).flatMap((e) => e.packs)]);
    for (const id of used) this.pendingUnlinkPackIds.delete(id);
    for (const p of this.lib.packs.filter((x) => !used.has(x.id))) {
      this.pendingUnlinkPackIds.add(p.id);
      this.parsed.delete(p.id);
    }
    this.lib.packs = this.lib.packs.filter((x) => used.has(x.id));
    this.saveLooks();
  }

  private removeUnreferencedFiles() {
    for (const id of this.pendingUnlinkPackIds) {
      try { fs.rmSync(this.packFile(id), { force: true }); this.pendingUnlinkPackIds.delete(id); }
      catch { /* Retry cleanup on the next successful commit. */ }
    }
  }

  // ------------------------------------------------------------ manual looks (mod blocks without model files)
  manualLooks(): readonly ManualLook[] { return this.lib.manualLooks; }

  /** add or replace the look of one block + metadata (null = every metadata without its own entry) */
  setManualLook(look: ManualLook) {
    const l = cleanLook(look);
    if (!l) throw new Error('材质指定无效：方块名需为“命名空间:名称”，贴图名需为资源库里的贴图（小写“命名空间:路径”）');
    const same = (x: ManualLook) => x.block === l.block && x.meta === l.meta;
    if (!this.lib.manualLooks.some(same) && this.lib.manualLooks.length >= MAX_MANUAL_LOOKS) throw new Error(`最多 ${MAX_MANUAL_LOOKS} 条材质指定`);
    this.lib.manualLooks = [...this.lib.manualLooks.filter((x) => !same(x)), l];
    this.saveLooks();
  }

  deleteManualLook(block: string, meta: number | null) {
    const n = this.lib.manualLooks.length;
    this.lib.manualLooks = this.lib.manualLooks.filter((x) => !(x.block === block && x.meta === meta));
    if (this.lib.manualLooks.length !== n) this.saveLooks();
  }

  // ------------------------------------------------------------ manual inventory icons of mod items
  manualItems(): readonly ManualItemLook[] { return this.lib.manualItems; }

  /** add or replace the icon texture of one item + damage value (null = every damage value without its own entry) */
  setManualItem(look: ManualItemLook) {
    const l = cleanItemLook(look);
    if (!l) throw new Error('图标指定无效：物品名需为“命名空间:名称”，贴图名需为资源库里的贴图（小写“命名空间:路径”）');
    const same = (x: ManualItemLook) => x.item === l.item && x.meta === l.meta;
    if (!this.lib.manualItems.some(same) && this.lib.manualItems.length >= MAX_MANUAL_LOOKS) throw new Error(`最多 ${MAX_MANUAL_LOOKS} 条图标指定`);
    this.lib.manualItems = [...this.lib.manualItems.filter((x) => !same(x)), l];
    this.saveLooks();
  }

  deleteManualItem(item: string, meta: number | null) {
    const n = this.lib.manualItems.length;
    this.lib.manualItems = this.lib.manualItems.filter((x) => !(x.item === item && x.meta === meta));
    if (this.lib.manualItems.length !== n) this.saveLooks();
  }

  // ------------------------------------------------------------ automatic matching (modMatch.ts)
  autoState(): { enabled: boolean; off: readonly AutoOff[] } { return { enabled: this.lib.autoMatch, off: this.lib.autoOff }; }

  /** switch automatic matching on/off for every mod entry */
  setAutoEnabled(on: boolean) {
    if (this.lib.autoMatch === on) return;
    this.lib.autoMatch = on;
    this.saveLooks();
  }

  /** switch automatic matching off (or on again) for one block + metadata (null = every metadata) */
  setAutoOff(block: string, meta: number | null, off: boolean) {
    const x = cleanOff({ block, meta });
    if (!x) throw new Error('方块名需为“命名空间:名称”，元数据 0-15');
    const same = (o: AutoOff) => o.block === x.block && o.meta === x.meta;
    const has = this.lib.autoOff.some(same);
    if (off === has) return;
    if (off && this.lib.autoOff.length >= MAX_MANUAL_LOOKS) throw new Error(`最多关闭 ${MAX_MANUAL_LOOKS} 条自动匹配`);
    this.lib.autoOff = off ? [...this.lib.autoOff, x] : this.lib.autoOff.filter((o) => !same(o));
    this.saveLooks();
  }

  /** persist; every profile rebuilds its atlas with the new looks */
  private saveLooks() {
    this.commitBatchDirty = true;
    this.profileBatchDirty = true;
    // A failed final release has no active writer. A subsequent single-file import can retry it too.
    if (this.profileBatchDepth === 0 || this.retryBatchSave) this.publishBatch();
  }

  /** Keep already-built profiles (including their atlas/gui/icon buffers) readable during a batch. */
  beginProfileBatch(): () => void {
    if (this.retryBatchSave) this.publishBatch();
    const outermost = this.profileBatchDepth === 0;
    this.profileBatchDepth++;
    try {
      if (outermost) {
        this.profile('shared');
        for (const [id, entry] of Object.entries(this.lib.instances)) if (entry.mode === 'isolated') this.profile(`inst:${id}`);
        this.publishedBatch = structuredClone(this.lib);
      }
    } catch (e) {
      this.profileBatchDepth--;
      if (this.profileBatchDepth === 0) {
        this.profileBatchDirty = false;
        this.commitBatchDirty = false;
      }
      throw e;
    }
    let released = false;
    const snapshot = this.publishedBatch;
    return () => {
      if (snapshot !== this.publishedBatch || (released && !this.retryBatchSave)) return;
      if (this.profileBatchDepth === 1) this.publishBatch();
      else this.profileBatchDepth--;
      released = true;
    };
  }

  private publishBatch() {
    if (this.commitBatchDirty) {
      this.retryBatchSave = true;
      this.store.save(this.lib);
    }
    this.removeUnreferencedFiles();
    if (this.profileBatchDirty) {
      this.profiles.clear();
      this.profileCacheHitKeys.clear();
    }
    this.profileBatchDepth = 0;
    this.publishedBatch = null;
    this.retryBatchSave = this.commitBatchDirty = this.profileBatchDirty = false;
  }

  // ------------------------------------------------------------ parsed data + profiles
  /** built-in packs (loaded once): lowest priority in every profile, in file name order */
  builtins(): readonly { name: string; parsed: Parsed }[] {
    if (this.builtinPacks) {
      this.touchParsedIdle();
      return this.builtinPacks;
    }
    const out: { name: string; parsed: Parsed }[] = [];
    let files: string[] = [];
    try { files = this.builtinDir ? fs.readdirSync(this.builtinDir).filter((f) => /\.json\.gz$/.test(f)).sort() : []; } catch { /* no built-in packs */ }
    for (const f of files) {
      const r = this.parseFile(path.join(this.builtinDir!, f), `内置 ${f}`);
      if ('error' in r) this.errors.push(r.error); else out.push({ name: f.replace(/^\d+-/, '').replace(/\.json\.gz$/, ''), parsed: r });
    }
    this.builtinPacks = out;
    if (out.length) this.touchParsedIdle();
    return out;
  }

  private load(id: string): Parsed | { error: string } {
    const hit = this.parsed.get(id);
    if (hit) {
      this.touchParsedIdle();
      return hit;
    }
    let r: Parsed | { error: string };
    try { r = this.parseFile(this.packFile(id), id); } catch (e) { r = { error: (e as Error).message }; }
    if ('error' in r) r = { error: `资源包 ${this.meta(id)?.name ?? id.slice(0, 12)} 读取失败：${r.error}` };
    this.parsed.set(id, r);
    this.touchParsedIdle();
    return r;
  }

  /** one saved subset file -> parsed resources (same rules and limits as an import) */
  private parseFile(f: string, label: string): Parsed | { error: string } {
    let r: Parsed | { error: string };
    try {
      const json = zlib.gunzipSync(fs.readFileSync(f), { maxOutputLength: MAX_PACK_JSON }).toString('utf8');
      const j = JSON.parse(json) as { v?: number; entries?: Record<string, unknown> };
      if (j.v !== 1 || !j.entries || typeof j.entries !== 'object') throw new Error('格式不对');
      const entries: [string, Buffer][] = [];
      for (const [n, b] of Object.entries(j.entries)) if (typeof b === 'string') entries.push([n, Buffer.from(b, 'base64')]);
      const report: ResourceReport = { status: 'running', source: label, textures: 0, langEntries: 0, skipped: 0, errors: [], colors: {} };
      const lang = new Map<string, string>();
      const zhKeys = new Set<string>();
      const store = newStore();
      const meta = newImportMeta();
      importEntries(entries, report, lang, store, zhKeys, meta, { lazyModGuiPackFile: f });
      r = { store, colors: report.colors, lang, zhKeys, meta };
    } catch (e) {
      r = { error: (e as NodeJS.ErrnoException).code === 'ENOENT' ? '文件不存在，请重新导入' : (e as Error).message };
    }
    return r;
  }

  private computeProfileCacheHash(ids: readonly string[]): string | null {
    if (!this.profileCacheEnabled) return null;
    let builtinFiles: string[] = [];
    try { builtinFiles = this.builtinDir ? fs.readdirSync(this.builtinDir).filter((f) => /\.json\.gz$/.test(f)).sort() : []; } catch { builtinFiles = []; }
    if (!ids.length && !builtinFiles.length) return null;
    const builtinStats: [string, string, string, string][] = [];
    for (const bf of builtinFiles) {
      try {
        const st = fs.statSync(path.join(this.builtinDir!, bf), { bigint: true });
        builtinStats.push([bf, st.size.toString(), st.mtimeNs.toString(), st.ctimeNs.toString()]);
      } catch {
        return null;
      }
    }
    const packStats: [string, number, boolean, PackMeta['i18nManaged'] | null, string, string, string][] = [];
    for (const id of ids) {
      try {
        const st = fs.statSync(this.packFile(id), { bigint: true });
        const pm = this.meta(id);
        packStats.push([
          id,
          pm?.format ?? 1,
          !!pm?.langOnly,
          pm?.i18nManaged ?? null,
          st.size.toString(),
          st.mtimeNs.toString(),
          st.ctimeNs.toString(),
        ]);
      } catch {
        return null;
      }
    }
    const h = crypto.createHash('sha256');
    h.update(JSON.stringify({
      v: PROFILE_CACHE_VERSION,
      subsetFormat: SUBSET_FORMAT,
      builtins: builtinStats,
      packs: packStats,
      manualLooks: this.lib.manualLooks,
      manualItems: this.lib.manualItems,
      autoMatch: this.lib.autoMatch,
      autoOff: this.lib.autoOff,
      i18n: this.lib.i18n ?? { excludeMods: [], customMirror: null },
    }));
    return h.digest('hex');
  }

  private computeEnLang(ids: readonly string[], excludeMods: readonly string[]): Map<string, string> {
    const enLang = new Map<string, string>();
    const builtins = this.builtins();
    const sources: { id: string | null; p: Parsed | { error: string } }[] = [
      ...builtins.map((b) => ({ id: null, p: b.parsed })),
      ...ids.map((id) => ({ id, p: this.load(id) })),
    ];
    const isLangOnlyParsed = (id: string | null, p: Parsed) =>
      !!id && p.store.textures.size === 0 && p.store.gui.size === 0 && p.meta.lazyGui.size === 0 && p.store.blockstates.size === 0
      && p.store.models.size === 0 && (p.store.itemModels?.size ?? 0) === 0 && p.lang.size > 0;
    const activeDomains = new Set<string>(['minecraft']);
    for (const { id, p } of sources) {
      if ('error' in p || isLangOnlyParsed(id, p)) continue;
      for (const d of p.meta.domains) if (d) activeDomains.add(d.toLowerCase());
      for (const m of p.meta.modIds) if (m) activeDomains.add(m.toLowerCase());
      for (const tk of p.store.textures.keys()) {
        const ci = tk.indexOf(':');
        if (ci > 0) activeDomains.add(tk.slice(0, ci).toLowerCase());
      }
    }
    const excludeSet = new Set(excludeMods);
    for (const { id, p } of sources) {
      if ('error' in p) continue;
      if (isLangOnlyParsed(id, p)) {
        const largeLangPack = p.meta.langDomains.size > 5;
        if (p.zhKeys.size === 0 && !largeLangPack) {
          const allowedKeys = new Set<string>();
          const blockedKeys = new Set<string>();
          for (const [dom, keys] of p.meta.langDomains) {
            const dLow = dom.toLowerCase();
            const domainAllowed = !excludeSet.has(dLow) && (!largeLangPack || dLow === 'minecraft' || activeDomains.has(dLow));
            if (domainAllowed) for (const k of keys) allowedKeys.add(k);
            else for (const k of keys) blockedKeys.add(k);
          }
          for (const [k, v] of p.meta.enLang) if (!blockedKeys.has(k) || allowedKeys.has(k)) enLang.set(k, v);
        }
        continue;
      }
      for (const [k, v] of p.meta.enLang) enLang.set(k, v);
    }
    return enLang;
  }

  private makeLazyEnLang(
    ids: readonly string[],
    cacheHash: string | null,
    hasEnLang: boolean,
    excludeSnapshot: readonly string[],
  ): { get: () => Map<string, string>; isLoaded: () => boolean } {
    let loaded: Map<string, string> | null = null;
    const idsSnap = [...ids];
    return {
      isLoaded: () => loaded !== null,
      get: () => {
        if (loaded) return loaded;
        if (!hasEnLang) {
          loaded = new Map();
          return loaded;
        }
        if (cacheHash) {
          try {
            const enFile = path.join(this.dir, 'profile-cache', `${cacheHash}.enlang`);
            const raw = zlib.inflateSync(fs.readFileSync(enFile));
            const arr = JSON.parse(raw.toString('utf8')) as unknown;
            if (Array.isArray(arr)) {
              const m = new Map<string, string>();
              for (const pair of arr) {
                if (Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string') {
                  m.set(pair[0], pair[1]);
                }
              }
              loaded = m;
              return loaded;
            }
          } catch { /* fall back to pack re-scan */ }
        }
        loaded = this.computeEnLang(idsSnap, excludeSnapshot);
        return loaded;
      },
    };
  }

  private loadProfileDiskCache(key: string, ids: string[], hash: string): Profile | null {
    const cacheFile = path.join(this.dir, 'profile-cache', `${hash}.bin`);
    try {
      const compressed = fs.readFileSync(cacheFile);
      const raw = zlib.inflateSync(compressed);
      if (raw.length < 8 || !raw.subarray(0, 4).equals(PROFILE_CACHE_MAGIC)) return null;
      const jsonLen = raw.readUInt32LE(4);
      if (8 + jsonLen > raw.length) return null;
      const meta = JSON.parse(raw.subarray(8, 8 + jsonLen).toString('utf8')) as CachedProfileJson;
      if (!meta || typeof meta !== 'object' || !Array.isArray(meta.textureKeys) || !Array.isArray(meta.residentGui) || !Array.isArray(meta.lazyGui)) {
        return null;
      }
      const tailLen = raw.length - (8 + jsonLen);
      const tileBytes = TILE * TILE * 4;
      const pngLen = meta.appearance?.pngLen ?? 0;
      if (!Number.isInteger(pngLen) || pngLen < 0) return null;
      const texCount = meta.textureKeys.length;
      const texTotal = texCount * tileBytes;
      const tileTexIdx = meta.appearance?.tileTexIdx ?? [];
      if (!Array.isArray(tileTexIdx)) return null;
      let customTileCount = 0;
      for (const ti of tileTexIdx) {
        if (!Number.isInteger(ti) || ti < -1 || ti >= texCount) return null;
        if (ti === -1) customTileCount++;
      }
      const customTileTotal = customTileCount * tileBytes;
      let guiTotal = 0;
      for (const g of meta.residentGui) {
        if (!g || typeof g.key !== 'string' || !Number.isInteger(g.len) || g.len < 0) return null;
        guiTotal += g.len;
      }
      if (tailLen !== pngLen + texTotal + customTileTotal + guiTotal) return null;

      // Copy binary payload into a standalone compact Buffer so the temporary `raw` buffer (including JSON text) is immediately GC-eligible.
      const bin = Buffer.allocUnsafe(tailLen);
      raw.copy(bin, 0, 8 + jsonLen);

      let off = 0;
      const atlasPng = pngLen > 0 ? bin.subarray(off, (off += pngLen)) : null;
      const textures = new Map<string, Uint8Array>();
      const texArr = new Array<Uint8Array>(texCount);
      for (let i = 0; i < texCount; i++) {
        const px = new Uint8Array(bin.buffer, bin.byteOffset + off, tileBytes);
        off += tileBytes;
        textures.set(meta.textureKeys[i]!, px);
        texArr[i] = px;
      }
      const tilePixels = new Array<Uint8Array>(tileTexIdx.length);
      for (let i = 0; i < tileTexIdx.length; i++) {
        const ti = tileTexIdx[i]!;
        if (ti >= 0) {
          tilePixels[i] = texArr[ti]!;
        } else {
          tilePixels[i] = new Uint8Array(bin.buffer, bin.byteOffset + off, tileBytes);
          off += tileBytes;
        }
      }
      const gui = new LazyGuiMap();
      for (const rg of meta.residentGui) {
        gui.setResident(rg.key, bin.subarray(off, (off += rg.len)));
      }
      const absDir = path.resolve(this.dir);
      const absBuiltin = this.builtinDir ? path.resolve(this.builtinDir) : null;
      for (const [gk, ref] of meta.lazyGui) {
        let packFile = ref.packFile;
        if (packFile.startsWith('$dir/')) packFile = path.join(absDir, packFile.slice(5));
        else if (packFile.startsWith('$builtin/') && absBuiltin) packFile = path.join(absBuiltin, packFile.slice(9));
        gui.setLazy(gk, { packFile, entryName: ref.entryName });
      }

      const lang = new Map(meta.lang);
      const excludeSnapshot = [...(this.lib.i18n?.excludeMods ?? [])];
      const lazyEn = this.makeLazyEnLang(ids, hash, !!meta.hasEnLang, excludeSnapshot);
      const matcher = ModMatcher.fromSnapshot(meta.matcher, {
        lang,
        manual: this.lib.manualLooks,
        off: this.lib.autoOff,
        enabled: this.lib.autoMatch,
      });
      const version = ++this.version;
      const appearance: Appearance | null = meta.appearance && atlasPng ? {
        version,
        tiles: meta.appearance.tiles,
        cols: meta.appearance.cols,
        rows: meta.appearance.rows,
        png: atlasPng,
        looks: new Map(meta.appearance.looks),
        byNorm: new Map(meta.appearance.byNorm),
        textured: meta.appearance.textured,
        mapped: meta.appearance.mapped,
        manual: meta.appearance.manual,
        tilePixels,
        auto: matcher,
        texTile: new Map(meta.appearance.texTile),
        translucent: new Set(meta.appearance.translucent),
      } : null;
      const iconStore: IconResourceStore = {
        textures,
        gui,
        models: new Map(meta.models),
        itemModels: new Map(meta.itemModels),
      };
      const icons = new ItemIcons(iconStore, appearance, matcher, this.lib.manualItems);
      const prof: Profile = {
        key,
        packIds: ids,
        colors: meta.colors,
        lang,
        get enLang() { return lazyEn.get(); },
        appearance,
        textures,
        version,
        errors: [],
        gui,
        oldFormat: meta.oldFormat,
        icons,
        matcher,
        builtin: meta.builtin,
        atlasHash: meta.atlasHash,
        inferredCollisions: new Map(meta.inferredCollisions),
        recipes: meta.recipes,
        stats: { ...meta.stats },
      };
      this.enLangProbes.set(prof, lazyEn.isLoaded);
      this.profileCacheHitKeys.add(key);
      this.profiles.set(key, prof);
      return prof;
    } catch {
      return null;
    }
  }

  private saveProfileDiskCache(
    hash: string,
    prof: Profile,
    iconStore: IconResourceStore,
    gui: LazyGuiMap,
    rawEnLang: ReadonlyMap<string, string>,
  ): void {
    try {
      const tileBytes = TILE * TILE * 4;
      const atlasPng = prof.appearance?.png ?? Buffer.alloc(0);
      const textureKeys: string[] = [];
      const texChunks: Buffer[] = [];
      const texRefIdx = new Map<Uint8Array, number>();
      for (const [tk, px] of prof.textures) {
        texRefIdx.set(px, textureKeys.length);
        textureKeys.push(tk);
        texChunks.push(Buffer.from(px.buffer, px.byteOffset, tileBytes));
      }
      const tilePixels = prof.appearance?.tilePixels ?? [];
      const tileTexIdx = new Array<number>(tilePixels.length);
      const customTileChunks: Buffer[] = [];
      for (let i = 0; i < tilePixels.length; i++) {
        const px = tilePixels[i]!;
        const sharedIdx = texRefIdx.get(px) ?? -1;
        tileTexIdx[i] = sharedIdx;
        if (sharedIdx < 0) {
          customTileChunks.push(Buffer.from(px.buffer, px.byteOffset, tileBytes));
        }
      }
      const resGuiEntries = gui.residentEntries();
      const residentGui = resGuiEntries.map(([k, b]) => ({ key: k, len: b.length }));
      const absDir = path.resolve(this.dir);
      const absBuiltin = this.builtinDir ? path.resolve(this.builtinDir) : null;
      const portableLazyGui: [string, LazyGuiRef][] = gui.lazyEntries().map(([gk, ref]) => {
        const absPack = path.resolve(ref.packFile);
        const relDir = path.relative(absDir, absPack);
        if (relDir && !relDir.startsWith('..') && !path.isAbsolute(relDir)) {
          return [gk, { packFile: `$dir/${relDir.replace(/\\/g, '/')}`, entryName: ref.entryName }];
        }
        if (absBuiltin) {
          const relBuiltin = path.relative(absBuiltin, absPack);
          if (relBuiltin && !relBuiltin.startsWith('..') && !path.isAbsolute(relBuiltin)) {
            return [gk, { packFile: `$builtin/${relBuiltin.replace(/\\/g, '/')}`, entryName: ref.entryName }];
          }
        }
        return [gk, ref];
      });
      const meta: CachedProfileJson = {
        packIds: prof.packIds,
        builtin: prof.builtin,
        colors: prof.colors,
        lang: [...prof.lang.entries()],
        hasEnLang: rawEnLang.size > 0,
        oldFormat: prof.oldFormat,
        atlasHash: prof.atlasHash,
        stats: prof.stats,
        inferredCollisions: [...(prof.inferredCollisions?.entries() ?? [])],
        recipes: prof.recipes ?? [],
        matcher: prof.matcher.exportSnapshot(),
        textureKeys,
        residentGui,
        lazyGui: portableLazyGui,
        models: [...iconStore.models.entries()],
        itemModels: [...(iconStore.itemModels?.entries() ?? [])],
        appearance: prof.appearance && prof.appearance.png ? {
          tiles: prof.appearance.tiles,
          cols: prof.appearance.cols,
          rows: prof.appearance.rows,
          pngLen: atlasPng.length,
          tileTexIdx,
          looks: [...prof.appearance.looks.entries()],
          byNorm: [...prof.appearance.byNorm.entries()],
          textured: prof.appearance.textured,
          mapped: prof.appearance.mapped,
          manual: prof.appearance.manual,
          texTile: [...(prof.appearance.texTile?.entries() ?? [])],
          translucent: [...(prof.appearance.translucent ?? [])],
        } : null,
      };
      const jsonBuf = Buffer.from(JSON.stringify(meta), 'utf8');
      const header = Buffer.allocUnsafe(8);
      PROFILE_CACHE_MAGIC.copy(header, 0);
      header.writeUInt32LE(jsonBuf.length, 4);
      const rawBin = Buffer.concat([header, jsonBuf, atlasPng, ...texChunks, ...customTileChunks, ...resGuiEntries.map(([, b]) => b)]);
      const compressed = zlib.deflateSync(rawBin, { level: 1 });
      const cacheDir = path.join(this.dir, 'profile-cache');
      fs.mkdirSync(cacheDir, { recursive: true });
      if (rawEnLang.size > 0) {
        const enTarget = path.join(cacheDir, `${hash}.enlang`);
        const enTmp = `${enTarget}.tmp-${process.pid}-${Date.now()}`;
        const enCompressed = zlib.deflateSync(Buffer.from(JSON.stringify([...rawEnLang.entries()]), 'utf8'), { level: 1 });
        try {
          fs.writeFileSync(enTmp, enCompressed);
          fs.renameSync(enTmp, enTarget);
        } finally {
          try { fs.rmSync(enTmp, { force: true }); } catch { /* ignore */ }
        }
      }
      const target = path.join(cacheDir, `${hash}.bin`);
      const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
      try {
        fs.writeFileSync(tmp, compressed);
        fs.renameSync(tmp, target);
      } finally {
        try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      }
      const bins = fs.readdirSync(cacheDir).filter((f) => f.endsWith('.bin'));
      if (bins.length > MAX_PROFILE_CACHE_FILES) {
        const withMtime = bins.map((f) => {
          const fp = path.join(cacheDir, f);
          try { return { fp, mtime: fs.statSync(fp).mtimeMs }; } catch { return { fp, mtime: 0 }; }
        }).sort((a, b) => b.mtime - a.mtime);
        for (const old of withMtime.slice(MAX_PROFILE_CACHE_FILES)) {
          try { fs.rmSync(old.fp, { force: true }); } catch { /* ignore */ }
          try { fs.rmSync(old.fp.replace(/\.bin$/, '.enlang'), { force: true }); } catch { /* ignore */ }
        }
      }
    } catch {
      // Profile cache persistence is strictly best-effort and never blocks profile returning.
    }
  }

  /** merged resources of a list (cached until the next change) */
  profile(key: string): Profile {
    const cached = this.profiles.get(key);
    if (cached) return cached;
    const ids = key === 'shared' || this.isValidKey(key) ? [...this.listIds(key)] : [];
    const cacheHash = this.computeProfileCacheHash(ids);
    if (cacheHash) {
      const diskHit = this.loadProfileDiskCache(key, ids, cacheHash);
      if (diskHit) return diskHit;
    }
    const store = newStore();
    const gui = new LazyGuiMap();
    const colors: Record<string, string> = {};
    const lang = new Map<string, string>();
    const zh = new Set<string>();
    const errors: string[] = [];
    let textures = 0, langEntries = 0, oldFormat = 0, itemsOld = 0, matchOld = 0;
    const langDomains = new Map<string, string[]>();
    const langDomainsSeen = new Map<string, Set<string>>();
    const langDomainsEn = new Map<string, string[]>();
    const langDomainsEnSeen = new Map<string, Set<string>>();
    const enLang = new Map<string, string>();
    const propKeys = new Set<string>();
    const modDomains = new Map<string, string[]>();
    const recipeMap = new Map<string, StaticRecipeHint>();
    const builtins = this.builtins();
    const sources: { id: string | null; p: Parsed | { error: string } }[] = [
      ...builtins.map((b) => ({ id: null, p: b.parsed })), ...ids.map((id) => ({ id, p: this.load(id) })),
    ];
    const isLangOnlyParsed = (id: string | null, p: Parsed) =>
      !!id && p.store.textures.size === 0 && p.store.gui.size === 0 && p.meta.lazyGui.size === 0 && p.store.blockstates.size === 0
      && p.store.models.size === 0 && (p.store.itemModels?.size ?? 0) === 0 && p.lang.size > 0;
    const activeDomains = new Set<string>(['minecraft']);
    for (const { id, p } of sources) {
      if ('error' in p || isLangOnlyParsed(id, p)) continue;
      for (const d of p.meta.domains) if (d) activeDomains.add(d.toLowerCase());
      for (const m of p.meta.modIds) if (m) activeDomains.add(m.toLowerCase());
      for (const tk of p.store.textures.keys()) {
        const ci = tk.indexOf(':');
        if (ci > 0) activeDomains.add(tk.slice(0, ci).toLowerCase());
      }
    }
    const excludeSet = new Set(this.lib.i18n?.excludeMods ?? []);
    for (const { id, p } of sources) { // low -> high priority: built-ins, then the list; later packs override
      if ('error' in p) { errors.push(p.error); continue; }
      const langOnly = isLangOnlyParsed(id, p);
      if (langOnly) {
        if (id && (this.meta(id)?.format ?? 1) < ITEMS_FORMAT) itemsOld++;
        if (id && (this.meta(id)?.format ?? 1) < SUBSET_FORMAT) matchOld++;
        if (id && (this.meta(id)?.format ?? 1) < GUI_FORMAT) oldFormat++;
        const largeLangPack = p.meta.langDomains.size > 5;
        const allowedKeys = new Set<string>();
        const blockedKeys = new Set<string>();
        for (const [dom, keys] of p.meta.langDomains) {
          const dLow = dom.toLowerCase();
          const domainAllowed = !excludeSet.has(dLow) && (!largeLangPack || dLow === 'minecraft' || activeDomains.has(dLow));
          if (domainAllowed) {
            for (const k of keys) allowedKeys.add(k);
            // Never push uninstalled domains or overwrite native mod key lists (keeps matcher denominators clean)
            if (dLow !== 'minecraft' && activeDomains.has(dLow) && !langDomains.has(dom)) {
              const copy = [...keys];
              langDomains.set(dom, copy);
              langDomainsSeen.set(dom, new Set(copy));
            }
          } else {
            for (const k of keys) blockedKeys.add(k);
          }
        }
        if (p.zhKeys.size === 0 && !largeLangPack) {
          for (const [k, v] of p.meta.enLang) if (!blockedKeys.has(k) || allowedKeys.has(k)) enLang.set(k, v);
          for (const [dom, keys] of p.meta.langDomainsEn) {
            const dLow = dom.toLowerCase();
            if (!excludeSet.has(dLow) && (dLow === 'minecraft' || activeDomains.has(dLow))) {
              let list = langDomainsEn.get(dom);
              let have = langDomainsEnSeen.get(dom);
              if (!list || !have) { list = []; have = new Set(); langDomainsEn.set(dom, list); langDomainsEnSeen.set(dom, have); }
              for (const k of keys) if (!have.has(k)) { list.push(k); have.add(k); }
            }
          }
        }
        for (const [k, v] of p.lang) {
          if (blockedKeys.has(k) && !allowedKeys.has(k)) continue;
          const cleanV = v.replace(/^=(?=[^\s=])/, '').trim();
          const isZh = p.zhKeys.has(k);
          if (isZh || !zh.has(k)) { lang.set(k, cleanV); if (isZh) zh.add(k); }
          langEntries++;
        }
        continue;
      }
      for (const [k, v] of p.store.itemModels ?? []) store.itemModels!.set(k, v);
      if (id && (this.meta(id)?.format ?? 1) < ITEMS_FORMAT) itemsOld++;
      if (id && (this.meta(id)?.format ?? 1) < SUBSET_FORMAT) matchOld++;
      for (const r of p.meta.recipes ?? []) {
        if (recipeMap.size < 4000 || recipeMap.has(r.id)) recipeMap.set(r.id, r);
      }
      // lang keys per asset domain in file order (en_us order preferred over zh_cn)
      for (const [dom, keys] of p.meta.langDomains) {
        let list = langDomains.get(dom);
        let have = langDomainsSeen.get(dom);
        if (!list || !have) { list = []; have = new Set(); langDomains.set(dom, list); langDomainsSeen.set(dom, have); }
        for (const k of keys) if (!have.has(k)) { list.push(k); have.add(k); }
      }
      for (const [dom, keys] of p.meta.langDomainsEn) {
        let list = langDomainsEn.get(dom);
        let have = langDomainsEnSeen.get(dom);
        if (!list || !have) { list = []; have = new Set(); langDomainsEn.set(dom, list); langDomainsEnSeen.set(dom, have); }
        for (const k of keys) if (!have.has(k)) { list.push(k); have.add(k); }
      }
      for (const [k, v] of p.meta.enLang) enLang.set(k, v);
      for (const k of p.meta.propKeys) propKeys.add(k);
      const doms = [...p.meta.domains].filter((x) => x !== 'minecraft');
      for (const mod of p.meta.modIds) {
        const list = modDomains.get(norm(mod)) ?? [];
        for (const x of doms) if (!list.includes(x)) list.push(x);
        if (list.length) modDomains.set(norm(mod), list);
      }
      for (const [k, v] of p.store.textures) store.textures.set(k, v);
      for (const [k, v] of p.store.blockstates) store.blockstates.set(k, v);
      for (const [k, v] of p.store.models) store.models.set(k, v);
      for (const [k, v] of p.store.gui) gui.setResident(k, v);
      for (const [k, ref] of p.meta.lazyGui) gui.setLazy(k, ref);
      if (id && (this.meta(id)?.format ?? 1) < GUI_FORMAT) oldFormat++;
      Object.assign(colors, p.colors);
      // later packs override, except that an English entry never replaces a Chinese one from an earlier pack
      for (const [k, v] of p.lang) {
        const cleanV = v.replace(/^=(?=[^\s=])/, '').trim();
        const isZh = p.zhKeys.has(k);
        if (isZh || !zh.has(k)) { lang.set(k, cleanV); if (isZh) zh.add(k); }
      }
      langEntries += p.lang.size;
    }
    for (const [dom, enOrder] of langDomainsEn) {
      const existing = langDomains.get(dom) ?? [];
      const enSet = new Set(enOrder);
      const merged = [...enOrder];
      for (const k of existing) if (!enSet.has(k)) merged.push(k);
      langDomains.set(dom, merged);
    }
    // block colours again over the MERGED data (a pack may use models/textures from another pack)
    const any = ids.length > 0 || builtins.length > 0;
    const blocks = any ? mapBlockColors(store.blockstates, store.models, colors) : 0;
    const inferredCollisions = any ? inferBlockCollision(store.blockstates, store.models) : new Map();
    const itemKeys = [...store.textures.keys()].filter((k) => /(^|:)items\//.test(k)).length;
    textures = store.textures.size - itemKeys; // distinct block texture keys (a texture overridden by a later pack counts once)
    const version = ++this.version;
    const { modelBlocks, modelItems } = any ? extractModelHints(store) : { modelBlocks: new Map(), modelItems: new Map() };
    const matcher = new ModMatcher({
      lang, enLang, langDomains, propKeys, textures: store.textures.keys(), modDomains, recipes: [...recipeMap.values()],
      modelBlocks, modelItems, manual: this.lib.manualLooks, off: this.lib.autoOff, enabled: this.lib.autoMatch,
    });
    const ms = matcher.stats();
    const app = any ? buildAppearance(store, version, undefined, this.lib.manualLooks, matcher) : null;
    // Free merged blockstate JSON ASTs and non-item block models immediately after atlas compilation (P0-7)
    store.blockstates.clear();
    const iconModels = retainItemBlockModels(store.models, store.itemModels);
    store.models.clear();
    const iconStore: IconResourceStore = {
      textures: store.textures,
      gui,
      models: iconModels,
      itemModels: store.itemModels,
    };
    const appearance = app?.png ? app : null;
    const excludeSnapshot = [...(this.lib.i18n?.excludeMods ?? [])];
    const hasEnLang = enLang.size > 0;
    const canPersistCache = errors.length === 0 && this.errors.length === 0 && !!cacheHash;
    const lazyEn = this.makeLazyEnLang(ids, canPersistCache ? cacheHash : null, hasEnLang, excludeSnapshot);
    const prof: Profile = {
      key,
      packIds: ids,
      colors,
      lang,
      get enLang() { return lazyEn.get(); },
      appearance,
      textures: store.textures,
      version,
      errors,
      gui,
      oldFormat,
      icons: new ItemIcons(iconStore, appearance, matcher, this.lib.manualItems),
      matcher,
      builtin: builtins.map((b) => b.name),
      atlasHash: app?.png ? crypto.createHash('sha1').update(app.png).digest('hex').slice(0, 16) : '',
      inferredCollisions,
      recipes: [...recipeMap.values()],
      stats: {
        textures, blocks, textured: app?.textured ?? 0, stateMapped: app?.mapped ?? 0, langEntries, gui: gui.size,
        vanillaZh: hasVanillaChinese(lang), itemTextures: itemKeys, itemsOld, autoMatch: this.lib.autoMatch, matchOld,
        blockMatchHit: ms.blockMatched, blockMatchTotal: ms.blockTotal, itemMatchHit: ms.itemMatched, itemMatchTotal: ms.itemTotal,
      },
    };
    this.enLangProbes.set(prof, lazyEn.isLoaded);
    this.profileCacheHitKeys.delete(key);
    this.profiles.set(key, prof);
    if (canPersistCache && cacheHash) {
      this.saveProfileDiskCache(cacheHash, prof, iconStore, gui, enLang);
    }
    return prof;
  }

  profileFor(instanceId: string | null): Profile { return this.profile(this.keyFor(instanceId)); }
}
