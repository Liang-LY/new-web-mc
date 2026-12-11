// Inventory icons from the resources of one profile (built-in vanilla assets + the user's packs). Generic, no mod
// tables. For an item (registry name + metadata):
//   1. vanilla metadata variants of non-block items (dye colours, charcoal, fish, potions) -> their 1.12.2 item model
//      (checked list below, like the block state mappings);
//   2. the item model models/item/<path>.json: a generated/handheld chain -> flat icon from layer0..n; a block model
//      parent -> the block's look for this metadata, drawn as a small isometric cube;
//   3. no item model: a block of the same registry name -> isometric cube (1.7.10 and mod block items);
//   4. a texture items/<path> of the item's namespace, exact or ignoring case/"_"/"." when unique (1.7.10 mods name
//      their icons in code);
//   5. automatic matching by name (modMatch.ts, round 27): the item texture linked to the item's lang name, also per
//      metadata of a variant family. Block items get the automatic block look in step 3 (lookFor).
// 1.7.10 vanilla registry names equal 1.12.2's for almost every item, so the built-in 1.12.2 item models serve both.
// Icons are rendered on demand as 32x32 PNGs and cached per profile: the page only asks for the ones it shows.
import { PNG } from 'pngjs';
import { composite, faceLayers, lookFor, resolveModel, textureKey, type Appearance, type ModelJson, type ResourceStore } from './appearance.js';
import type { ModMatcher } from './modMatch.js';
import type { ManualItemLook } from '../../shared/looks.js';

export const ICON = 32;
type Spec = { kind: 'flat'; layers: string[] } | { kind: 'block'; faces: number[] } | { kind: 'cube'; up: string[]; north: string[]; east: string[] }
  | { kind: 'chest'; tex: string } | { kind: 'ent'; model: 'skull' | 'banner' | 'shield' | 'shulker'; tex: string; tint?: number };
/** vanilla chests are entity-rendered: their icon is made from the chest entity texture (vanilla UV layout) */
const CHESTS: Record<string, string> = { 'minecraft:chest': 'normal', 'minecraft:trapped_chest': 'trapped', 'minecraft:ender_chest': 'ender' };
/** skull metadata -> mob/skin texture with the 8x8x8 head at (0,0) (TileEntitySkullRenderer); 5 = dragon: no icon */
const SKULLS = ['minecraft:entity/skeleton/skeleton', 'minecraft:entity/skeleton/wither_skeleton', 'minecraft:entity/zombie/zombie', 'minecraft:entity/steve', 'minecraft:entity/creeper/creeper'];
/** EnumDyeColor colour values by dye damage (0 black .. 15 white; banner damage = base colour) */
const DYE_RGB = [0x1d1d21, 0xb02e26, 0x5e7c16, 0x835432, 0x3c44aa, 0x8932b8, 0x169c9c, 0x9d9d97, 0x474f52, 0xf38baa, 0x80c71f, 0xfed83d, 0x3ab3da, 0xc74ebd, 0xf9801d, 0xf9fffe];
type BlockParent = { kind: 'parent'; parent: string; ns: string; textures: Record<string, string> };

const DYES = ['black', 'red', 'green', 'brown', 'blue', 'purple', 'cyan', 'silver', 'gray', 'pink', 'lime', 'yellow', 'light_blue', 'magenta', 'orange', 'white'];
/** block colour metadata (wool, glass, panes): 0 white .. 15 black */
const COLORS = ['white', 'orange', 'magenta', 'light_blue', 'yellow', 'lime', 'pink', 'gray', 'silver', 'cyan', 'purple', 'blue', 'brown', 'green', 'red', 'black'];
const pick = (names: string[], suffix = '') => (m: number) => (names[m] ? names[m] + suffix : null);
/** vanilla metadata -> 1.12.2 item model name (RenderItem.registerItems) */
export const META_MODELS: Record<string, (meta: number) => string | null> = {
  'minecraft:dye': (m) => (DYES[m] ? `dye_${DYES[m]}` : null),
  'minecraft:coal': (m) => (m === 1 ? 'charcoal' : 'coal'),
  'minecraft:fish': (m) => ['cod', 'salmon', 'clownfish', 'pufferfish'][m] ?? null,
  'minecraft:cooked_fish': (m) => ['cooked_cod', 'cooked_salmon'][m] ?? null,
  'minecraft:cooked_fished': (m) => ['cooked_cod', 'cooked_salmon'][m] ?? null, // 1.7.10 registry name of cooked_fish
  // 1.7.10 keeps the potion kind in the damage value (bit 14 = splash); 1.12.2 in the registry name
  'minecraft:potion': (m) => ((m & 16384) !== 0 ? 'bottle_splash' : 'bottle_drinkable'),
  'minecraft:splash_potion': () => 'bottle_splash',
  'minecraft:lingering_potion': () => 'bottle_lingering',
  'minecraft:totem_of_undying': () => 'totem',
  // block items whose item models are named per metadata (RenderItem.registerBlock)
  'minecraft:sapling': pick(['oak', 'spruce', 'birch', 'jungle', 'acacia', 'dark_oak'], '_sapling'),
  'minecraft:tallgrass': pick(['dead_bush', 'tall_grass', 'fern']),
  'minecraft:deadbush': () => 'dead_bush',
  'minecraft:yellow_flower': () => 'dandelion',
  'minecraft:red_flower': pick(['poppy', 'blue_orchid', 'allium', 'houstonia', 'red_tulip', 'orange_tulip', 'white_tulip', 'pink_tulip', 'oxeye_daisy']),
  'minecraft:double_plant': pick(['sunflower', 'syringa', 'double_grass', 'double_fern', 'double_rose', 'paeonia']),
  'minecraft:stained_glass_pane': pick(COLORS, '_stained_glass_pane'),
  'minecraft:monster_egg': pick(['stone', 'cobblestone', 'stone_brick', 'mossy_brick', 'cracked_brick', 'chiseled_brick'], '_monster_egg'),
};
const FLAT_PARENTS = new Set(['builtin/generated', 'item/generated', 'item/handheld', 'item/handheld_rod']);
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

export interface IconResourceStore {
  textures: Map<string, Uint8Array>;
  gui: Map<string, Buffer>;
  models: Map<string, ModelJson>;
  itemModels?: Map<string, ModelJson>;
}

export class ItemIcons {
  private specs = new Map<string, Spec>();
  private memo = new Map<string, string | null>();
  private png = new Map<string, Buffer>();
  private decodedGui = new Map<string, PNG>();
  private byNorm: Map<string, string | null> | null = null;

  constructor(private store: IconResourceStore, private app: Appearance | null, private matcher: ModMatcher | null = null, private manual: readonly ManualItemLook[] = []) {}

  private getDecodedGui(texKey: string): PNG | null {
    const hit = this.decodedGui.get(texKey);
    if (hit) return hit;
    const raw = this.store.gui.get(texKey);
    if (!raw) return null;
    const img = PNG.sync.read(raw);
    if (this.decodedGui.size >= 32) {
      const oldest = this.decodedGui.keys().next().value;
      if (oldest !== undefined) this.decodedGui.delete(oldest);
    }
    this.decodedGui.set(texKey, img);
    return img;
  }

  /** icon key of an item, or null (the page draws its fallback glyph). block: whether the item is a block item
   *  (from the server's registries; undefined = not known) - a plain item never gets an automatic block look */
  icon(name: string, meta: number, block?: boolean): string | null {
    const mk = `${name}|${meta}|${block ?? ''}`;
    const hit = this.memo.get(mk);
    if (hit !== undefined) return hit;
    const spec = this.resolve(name, meta, block);
    let key: string | null = null;
    if (spec) {
      key = spec.kind === 'flat' ? `f:${spec.layers.join('+')}` : spec.kind === 'block' ? `b:${spec.faces.join(',')}` : spec.kind === 'chest' ? `k:${spec.tex}`
        : spec.kind === 'ent' ? `e:${spec.model}:${spec.tex}:${spec.tint ?? ''}`
        : `c:${spec.up.join('+')}|${spec.north.join('+')}|${spec.east.join('+')}`;
      this.specs.set(key, spec);
    }
    if (this.memo.size < 20000) this.memo.set(mk, key);
    return key;
  }

  /** 32x32 PNG of an icon key handed out by icon() (other keys: null) */
  render(key: string): Buffer | null {
    const hit = this.png.get(key);
    if (hit) return hit;
    const spec = this.specs.get(key);
    if (!spec) return null;
    const out = Buffer.alloc(ICON * ICON * 4);
    if (spec.kind === 'flat') {
      for (const l of spec.layers) { const t = this.store.textures.get(l); if (t) blit2x(out, t); }
    } else if (spec.kind === 'ent') {
      this.renderEntityItem(out, spec);
    } else if (spec.kind === 'chest') {
      const img = this.getDecodedGui(spec.tex)!;
      const s = img.width / 64; // HD packs: same layout, larger
      // one 16x16 face from texture regions [u, v, w, h] (64x64 units) stacked from top to bottom
      const face = (parts: [number, number, number, number][]) => {
        const w = parts[0]![2], h = parts.reduce((n, p) => n + p[3], 0);
        const t = new Uint8Array(16 * 16 * 4);
        for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) {
          let sy = Math.floor((y * h) / 16);
          let part = parts[0]!;
          for (const pp of parts) { if (sy < pp[3]) { part = pp; break; } sy -= pp[3]; }
          const i = (Math.floor((part[1] + sy) * s) * img.width + Math.floor((part[0] + Math.floor((x * w) / 16)) * s)) * 4;
          t.set(img.data.subarray(i, i + 4), (y * 16 + x) * 4);
        }
        return t;
      };
      // ModelChest: lid 14x5x14 at (0,0), base 14x10x14 at (0,19): top of the lid, lid + base front, lid + base side
      isoCube(out, face([[14, 0, 14, 14]]), face([[14, 14, 14, 5], [14, 33, 14, 10]]), face([[0, 14, 14, 5], [0, 33, 14, 10]]));
    } else if (spec.kind === 'cube') {
      const t = (keys: string[]) => (keys.length ? composite(keys.map((tex) => ({ tex, tint: false })), this.store.textures, null) ?? undefined : undefined);
      isoCube(out, t(spec.up), t(spec.north), t(spec.east));
    } else {
      const px = this.app?.tilePixels ?? [];
      const f = (i: number | undefined) => (i !== undefined && i >= 0 ? px[i] : undefined);
      isoCube(out, f(spec.faces[1]), f(spec.faces[2]), f(spec.faces[5]));
    }
    const png = new PNG({ width: ICON, height: ICON });
    out.copy(png.data);
    const buf = PNG.sync.write(png, { filterType: 0 });
    if (this.png.size < 5000) this.png.set(key, buf);
    return buf;
  }

  private resolve(name: string, meta: number, isBlock?: boolean): Spec | null {
    const i = name.indexOf(':');
    const ns = (i > 0 ? name.slice(0, i) : 'minecraft').toLowerCase();
    const path = (i > 0 ? name.slice(i + 1) : name).toLowerCase();
    // an icon the user assigned (settings: mod item icons) wins
    const man = this.manual.find((l) => l.item === name && l.meta === meta) ?? this.manual.find((l) => l.item === name && l.meta === null);
    if (man && this.store.textures.has(man.tex)) return { kind: 'flat', layers: [man.tex] };
    const ent = this.entitySpec(ns, path, meta);
    if (ent) return ent;
    const chest = CHESTS[`${ns}:${path}`];
    if (chest && this.store.gui.has(`minecraft:entity/chest/${chest}`)) return { kind: 'chest', tex: `minecraft:entity/chest/${chest}` };
    const variant = META_MODELS[`${ns}:${path}`]?.(meta);
    const model = (variant ? this.model(`minecraft:${variant}`) : null) ?? this.model(`${ns}:${path}`);
    if (model && model.kind !== 'parent') return model;
    const block = isBlock === false ? null : this.blockSpec(name, meta);
    if (block) return block;
    const cube = model ? this.cubeSpec(model) : null;
    if (cube) return cube;
    const t = this.itemTexture(ns, path);
    if (t) return { kind: 'flat', layers: [t] };
    // automatic matching by name: the item texture linked to the item's lang name (metadata variants too)
    const a = ns !== 'minecraft' ? this.matcher?.match(name, meta, isBlock ? 'block' : 'item')?.itemTexture : null;
    return a && this.store.textures.has(a) ? { kind: 'flat', layers: [a] } : null;
  }

  /** entity-rendered vanilla items (their item model is builtin/entity): skulls, banners (base colour only, patterns are
   *  in the NBT), shields and shulker boxes, drawn from the entity textures like the chests */
  private entitySpec(ns: string, path: string, meta: number): Spec | null {
    if (ns !== 'minecraft') return null;
    const has = (t: string) => this.store.gui.has(t);
    if (path === 'skull') { const t = SKULLS[meta]; return t && has(t) ? { kind: 'ent', model: 'skull', tex: t } : null; }
    if (path === 'banner') { const t = 'minecraft:entity/banner_base'; return has(t) ? { kind: 'ent', model: 'banner', tex: t, tint: DYE_RGB[meta & 15]! } : null; }
    if (path === 'shield') { const t = 'minecraft:entity/shield_base_nopattern'; return has(t) ? { kind: 'ent', model: 'shield', tex: t } : null; }
    const sb = /^([a-z_]+)_shulker_box$/.exec(path);
    if (sb) { const t = `minecraft:entity/shulker/shulker_${sb[1]}`; return has(t) ? { kind: 'ent', model: 'shulker', tex: t } : null; }
    return null;
  }

  private renderEntityItem(out: Buffer, spec: Extract<Spec, { kind: 'ent' }>) {
    const img = this.getDecodedGui(spec.tex)!;
    const s = img.width / 64; // texture units of a 64 px wide texture (64x32 and 64x64 layouts, HD packs)
    const px = (u: number, v: number) => {
      const x = Math.min(img.width - 1, Math.floor(u * s)), y = Math.min(img.height - 1, Math.floor(v * s));
      return img.data.subarray((y * img.width + x) * 4, (y * img.width + x) * 4 + 4);
    };
    /** 16x16 tile sampled from texture regions [u, v, w, h] stacked from top to bottom; `over` regions drawn on top */
    const face = (parts: [number, number, number, number][], over?: [number, number, number, number]) => {
      const w = parts[0]![2], h = parts.reduce((n, p) => n + p[3], 0);
      const t = new Uint8Array(16 * 16 * 4);
      for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) {
        let sy = (y * h) / 16;
        let part = parts[0]!;
        for (const pp of parts) { if (sy < pp[3]) { part = pp; break; } sy -= pp[3]; }
        const c = px(part[0] + (x * w) / 16, part[1] + sy);
        t.set(c, (y * 16 + x) * 4);
        if (over) { const o = px(over[0] + (x * over[2]) / 16, over[1] + (y * over[3]) / 16); if (o[3]! > 127) t.set(o, (y * 16 + x) * 4); }
      }
      return t;
    };
    if (spec.model === 'skull') {
      // head box 8x8x8 at (0,0): top, front and the left side (seen on the right of the icon); hat layer at (32,0)
      isoCube(out, face([[8, 0, 8, 8]], [40, 0, 8, 8]), face([[8, 8, 8, 8]], [40, 8, 8, 8]), face([[16, 8, 8, 8]], [48, 8, 8, 8]));
      return;
    }
    if (spec.model === 'shulker') {
      // ModelShulker: lid 16x12x16 at (0,0) over the base 16x8x16 at (0,28); the lid covers all but the base's last 4 rows
      isoCube(out, face([[16, 0, 16, 16]]), face([[16, 16, 16, 12], [16, 48, 16, 4]]), face([[32, 16, 16, 12], [32, 48, 16, 4]]));
      return;
    }
    // flat icons: banner flag (front 20x40 at (1,1), tinted with the base colour, on a crossbar) / shield front (12x22 at (1,1))
    const t = new Uint8Array(16 * 16 * 4);
    const [u0, v0, w, h, x0, x1] = spec.model === 'banner' ? [1, 1, 20, 40, 4, 12] : [1, 1, 12, 22, 3, 13];
    const tr = ((spec.tint ?? 0xffffff) >> 16) & 255, tg = ((spec.tint ?? 0xffffff) >> 8) & 255, tb = (spec.tint ?? 0xffffff) & 255;
    const y0 = spec.model === 'banner' ? 1 : 0;
    for (let y = y0; y < 16; y++) for (let x = x0; x < x1; x++) {
      const c = px(u0 + ((x - x0) * w) / (x1 - x0), v0 + ((y - y0) * h) / (16 - y0));
      const i = (y * 16 + x) * 4;
      if (spec.model === 'banner') { t[i] = (c[0]! * tr) / 255; t[i + 1] = (c[1]! * tg) / 255; t[i + 2] = (c[2]! * tb) / 255; t[i + 3] = c[3]!; }
      else t.set(c, i);
    }
    if (spec.model === 'banner') for (let x = 2; x < 14; x++) { const i = x * 4; t[i] = 0x6b; t[i + 1] = 0x52; t[i + 2] = 0x32; t[i + 3] = 255; }
    blit2x(out, t);
  }

  /** item model -> flat layers, its block model parent, or null (no model / nothing drawable) */
  private model(ref: string): Spec | BlockParent | null {
    const models = this.store.itemModels;
    let m: ModelJson | undefined = models?.get(ref);
    if (!models || !m) return null;
    const textures: Record<string, string> = {};
    for (let depth = 0; m && depth < 8; depth++) {
      for (const [k, v] of Object.entries(m.textures ?? {})) if (!(k in textures)) textures[k] = v;
      if (!m.parent) break;
      const p: string = m.parent.includes(':') ? m.parent : `minecraft:${m.parent}`;
      const pns: string = p.slice(0, p.indexOf(':')), ppath: string = p.slice(p.indexOf(':') + 1);
      if (FLAT_PARENTS.has(ppath)) break;
      if (ppath.startsWith('block/')) return { kind: 'parent', parent: ppath, ns: pns, textures };
      if (ppath.startsWith('builtin/')) return null; // entity-rendered items (skulls, banners, chests)
      m = ppath.startsWith('item/') ? models.get(`${pns}:${ppath.slice(5)}`) : undefined;
    }
    const layers: string[] = [];
    for (let n = 0; n < 8; n++) {
      const r = textures[`layer${n}`];
      if (!r) break;
      const k = textureKey(r);
      if (this.store.textures.has(k)) layers.push(k);
    }
    return layers.length ? { kind: 'flat', layers } : null;
  }

  /** block item without a block look (e.g. monster eggs): faces of its parent block model */
  private cubeSpec(m: BlockParent): Spec | null {
    const r = resolveModel(this.store, m.parent, m.ns);
    const fl = r.found && r.elements ? faceLayers(r.elements, { ...r.textures, ...m.textures }) : null;
    if (!fl) return null;
    const keys = (f: 'up' | 'north' | 'east') => fl.faces[f].map((l) => l.tex).filter((k) => this.store.textures.has(k));
    const spec: Spec = { kind: 'cube', up: keys('up'), north: keys('north'), east: keys('east') };
    return spec.up.length || spec.north.length || spec.east.length ? spec : null;
  }

  private blockSpec(name: string, meta: number): Spec | null {
    const l = lookFor(this.app, name, meta);
    return l && this.app?.tilePixels ? { kind: 'block', faces: l.faces } : null;
  }

  /** items/<path> texture of the namespace: exact, else the one texture whose name matches ignoring case/_/. */
  private itemTexture(ns: string, path: string): string | null {
    const exact = ns === 'minecraft' ? `items/${path}` : `${ns}:items/${path}`;
    if (this.store.textures.has(exact)) return exact;
    if (!this.byNorm) {
      this.byNorm = new Map();
      for (const k of this.store.textures.keys()) {
        const m = /^(?:([^:]+):)?items\/(.+)$/.exec(k);
        if (!m) continue;
        const nk = `${m[1] ?? 'minecraft'}:${norm(m[2]!.split('/').pop()!)}`;
        this.byNorm.set(nk, this.byNorm.has(nk) && this.byNorm.get(nk) !== k ? null : k);
      }
    }
    return this.byNorm.get(`${ns}:${norm(path)}`) ?? null;
  }
}

/** alpha-composite a 16x16 RGBA tile over a 32x32 image, scaled 2x (nearest) */
function blit2x(dst: Buffer, t: Uint8Array) {
  for (let y = 0; y < ICON; y++) for (let x = 0; x < ICON; x++) {
    const s = ((y >> 1) * 16 + (x >> 1)) * 4;
    over(dst, (y * ICON + x) * 4, t[s]!, t[s + 1]!, t[s + 2]!, t[s + 3]!, 1);
  }
}

function over(dst: Buffer, d: number, r: number, g: number, b: number, a: number, shade: number) {
  if (!a) return;
  const sa = a / 255, da = dst[d + 3]! / 255, oa = sa + da * (1 - sa);
  const mix = (sc: number, dc: number) => Math.round((sc * shade * sa + dc * da * (1 - sa)) / oa);
  dst[d] = mix(r, dst[d]!); dst[d + 1] = mix(g, dst[d + 1]!); dst[d + 2] = mix(b, dst[d + 2]!);
  dst[d + 3] = Math.round(oa * 255);
}

/**
 * Small isometric cube like the vanilla inventory: top face (up) as a rhombus, left face (north - the front of
 * furnace-like blocks in their item form) and right face (east) as parallelograms, darker to the sides.
 */
export function isoCube(dst: Buffer, top?: Uint8Array, left?: Uint8Array, right?: Uint8Array) {
  const T = [16, 1], R = [31, 8.5], L = [1, 8.5], C = [16, 16];
  const faces: [Uint8Array | undefined, number[], number[], number[], number][] = [
    [left, L, [C[0]! - L[0]!, C[1]! - L[1]!], [0, 15], 0.8],
    [right, C, [R[0]! - C[0]!, R[1]! - C[1]!], [0, 15], 0.62],
    [top, T, [R[0]! - T[0]!, R[1]! - T[1]!], [L[0]! - T[0]!, L[1]! - T[1]!], 1],
  ];
  for (const [tex, o, a, b, shade] of faces) {
    if (!tex) continue;
    const det = a[0]! * b[1]! - a[1]! * b[0]!;
    for (let y = 0; y < ICON; y++) for (let x = 0; x < ICON; x++) {
      const px = x + 0.5 - o[0]!, py = y + 0.5 - o[1]!;
      const u = (px * b[1]! - py * b[0]!) / det, v = (a[0]! * py - a[1]! * px) / det;
      if (u < 0 || u >= 1 || v < 0 || v >= 1) continue;
      const s = (Math.floor(v * 16) * 16 + Math.floor(u * 16)) * 4;
      over(dst, (y * ICON + x) * 4, tex[s]!, tex[s + 1]!, tex[s + 2]!, tex[s + 3]!, shade);
    }
  }
}
