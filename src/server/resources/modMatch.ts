// Automatic matching of mod registry names, lang keys and textures (round 27). Generic: nothing mod-specific.
//
// 1.7.10 mods choose their translation keys and texture file names in code, so the imported files do not say which
// name or texture belongs to which registry entry. Real mods name them consistently, so they are linked by NAME
// (checked in round 27): Iron Chests 6.0.62 registers "ironGoldUpgrade" with the texture items/ironGoldUpgrade.png
// and the lang key item.ironchest:IRONGOLD (= registry name without "Upgrade", 9 of 9); its lang keys
// tile.ironchest:IRON ... equal the textures iron_top/_front/_side ... (8 of 8). In five open-source 1.7.10 mods
// (Mekanism, Tinkers' Construct, BuildCraft, Ender IO, Applied Energistics 2) 46.5-86.2% of the lang names equal a
// texture file name (83.5-93.8% counting "the texture name contains the lang name").
//
// Rules, strongest first; every result says how it was found:
//   exact    names are equal ignoring case and "_" "." "-" ":", also after dropping generic words at either end of a
//            name ("block", "item", "tile": IronChest:BlockIronChest -> "ironchest", tile.BlockController -> "controller");
//   pattern  texture name = prefix + lang name + suffix, where the same prefix/suffix links at least two names of the
//            mod (Iron Chests "<name>upgrade", Tinkers' "compressed_<name>"). Only used when it gives one texture;
//   guess    one registry entry with several metadata values whose lang keys form a family (tile.<ns>:<X> below the
//            mod's own name, tile.<Family>.<X> named like the entry): metadata n = the n-th key of the family in
//            lang-file order for families of at most 16 variants. Larger families often use sparse metadata.
//            Right for Iron Chests (8 of 8) and Tinkers' metal blocks (11 of 11), but Mekanism's
//            machine block is right only for metadata 0-3 - so the page marks these results as "推测" and the user
//            can correct them (manual looks) or switch them off.
// User-assigned looks always win; their textures also name the block when one lang key is linked to that texture
// group. Entries the user switched off (block + metadata, or every metadata) get nothing automatic.
import { LOOK_FACES, textureGroups, type LookFaces, type ManualLook, type TextureGroup } from '../../shared/looks.js';
import type { StaticRecipeHint } from '../mcp/knowledge.js';

export type MatchHow = 'exact' | 'pattern' | 'guess';

export interface AutoMatch {
  /** lang key the name comes from (null: only textures were found) */
  key: string | null;
  name: string | null;
  /** block look: texture keys per face (null: no block texture found) */
  faces: LookFaces | null;
  /** inventory icon ("ns:items/path"), null: none found */
  itemTexture: string | null;
  how: MatchHow;
}

/** an entry the user switched off: registry name + metadata (null = every metadata) */
export interface AutoOff { block: string; meta: number | null }

export interface MatchStats {
  blockMatched: number;
  blockTotal: number;
  itemMatched: number;
  itemTotal: number;
}

export interface MatcherInput {
  /** merged lang (zh_cn preferred): the names */
  lang: ReadonlyMap<string, string>;
  /** en_us display strings preserved separately for semantic matching even when zh_cn overrides `lang` */
  enLang?: ReadonlyMap<string, string>;
  /** asset domain -> its lang keys in file order */
  langDomains: ReadonlyMap<string, readonly string[]>;
  /** keys sourced from .properties lang files */
  propKeys?: ReadonlySet<string>;
  /** texture keys of the profile: block textures "ns:path", item textures "ns:items/path" (vanilla ones are ignored) */
  textures: Iterable<string>;
  /** normalized mod id (mcmod.info) -> asset domains of the same jar, for mods whose id differs from their domain */
  modDomains?: ReadonlyMap<string, readonly string[]>;
  /** static 1.12/1.13+ recipes extracted from the imported jars */
  recipes?: readonly StaticRecipeHint[];
  /** resolved faces from blockstate / block-model files ("ns:path" -> LookFaces) */
  modelBlocks?: ReadonlyMap<string, LookFaces>;
  /** resolved layer0/parent textures from item-model files ("ns:path" -> texture key) */
  modelItems?: ReadonlyMap<string, string>;
  manual?: readonly ManualLook[];
  off?: readonly AutoOff[];
  /** false: nothing automatic (the names of manual looks still apply) */
  enabled?: boolean;
}

export const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const GENERIC = new Set(['block', 'blocks', 'item', 'items', 'tile', 'tiles']);
const EN_STOP = new Set([...GENERIC, 'the', 'of', 'a', 'an', 'to', 'in', 'for', 'with', 'and', 'or']);
const splitWords = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').split(/[^A-Za-z0-9]+/).filter(Boolean);
const singular = (w: string): string => {
  if (w.length > 4 && w.endsWith('ies')) return w.slice(0, -3) + 'y';
  if (w.length > 4 && w.endsWith('s') && !/(ss|us|is|os)$/.test(w)) return w.slice(0, -1);
  return w;
};
/** structured lowercase token bag with conservative singularization and stop-word removal */
export function tokenize(s: string, stop: ReadonlySet<string> = GENERIC): string[] {
  const raw = splitWords(s).map((w) => singular(w.toLowerCase())).filter(Boolean);
  if (!raw.length) return [];
  const stripped = raw.filter((w) => !stop.has(w));
  return stripped.length ? stripped : (stop === GENERIC ? raw : []);
}
/** order-invariant canonical token signature ("ore_copper" === "copper_ore") */
export const tokenKey = (s: string, stop: ReadonlySet<string> = GENERIC): string => [...new Set(tokenize(s, stop))].sort().join('|');
/** normalized name without generic words at either end: "BlockIronChest" -> "ironchest", "oreBlock" -> "ore" */
export function coreName(s: string): string {
  const w = splitWords(s);
  let a = 0, b = w.length;
  while (b - a > 1 && GENERIC.has(w[a]!.toLowerCase())) a++;
  while (b - a > 1 && GENERIC.has(w[b - 1]!.toLowerCase())) b--;
  return norm(w.slice(a, b).join(''));
}
/** the normalized forms a name is matched by */
export const nameForms = (s: string): string[] => { const n = norm(s), c = coreName(s); return !n ? [] : n === c || !c ? [n] : [n, c]; };
/** fallback forms stripping glued leading block|item|tile or trailing block|item around >=4 lowercase letters */
function gluedStripped(s: string): string[] {
  const n = norm(s);
  if (!n) return [];
  const out: string[] = [];
  const lead = /^(block|item|tile)([a-z]{4,})$/.exec(n);
  if (lead) out.push(lead[2]!);
  const trail = /^([a-z]{4,})(block|item)$/.exec(n);
  if (trail) out.push(trail[1]!);
  return out;
}
const RANK: Record<MatchHow, number> = { exact: 0, pattern: 1, guess: 2 };
const MAX_ORDINAL_VARIANTS = 16;
const MAX_ATLAS_UNLINKED = 4096;
const worse = (a: MatchHow, b: MatchHow): MatchHow => (RANK[b] > RANK[a] ? b : a);
const uniq = <T>(a: T[]) => [...new Set(a)];

type Kind = 'tile' | 'item' | '';
interface Entry {
  key: string;
  kind: Kind;
  family: string;
  order: number;
  variantTokens: string[];
}
interface BuildEntry {
  entry: Entry;
  familyStr: string;
  variant: string;
  rawRel: string;
  forms: string[];
  fallbackForms: string[];
  tokenKeys: string[];
  familyTokens: string[];
  allTokens: string[];
  enTokens: string[];
  enForms: string[];
  enTk: string;
}
/** lang keys ending in ".name" that name something else than blocks/items */
const NOT_NAMES = /^(entity|death|achievement|stat|container|gui|key|commands|options|potion|enchantment|effect|itemgroup|item_group|tooltip|desc|info|chat|book|config|message|fluid|biome|modifier|structure)\./i;
const FLATTENED_KEY = /^(block|item)\.([a-z0-9_.-]+)\.([a-z0-9_./-]+)$/i;
const NON_NAME_SUFFIX = /\.(desc|tooltip|lore|info|subtitle|message|title|jei|gui|container|chat|book|short)$/i;
const NON_ENTITY_DOTNAME = /(^|\.)(armorset|circuit\.layout|research|aspect|guide|lexicon\.entry|category|advancement|lore|hint|subtitle|journal|hypernet|short)(\.|$)|^(material|amulet\.enchantment)\.|(^|\.)drill\.mineral(\.|$)/i;
const NON_PROP_SEG = /^(tooltip|desc|lore|info|gui|cmd|chat|death|ach|achievement|advancement|config|jei|progress|hud|key|fluid|effect|debug|generic|message|option|options|book|manual|category|tab|stat|entity|biome|potion|enchant|armorset|layout|research|aspect|subtitle|flavor|rei|nei|warning|error)$/i;
const PROP_TILE_CAT = new Set(['te', 'tile', 'block', 'blocks', 'resource', 'ore', 'ores']);
const PROP_ITEM_CAT = new Set(['item', 'items', 'ingot', 'dust', 'plate', 'casing', 'crushed', 'purified', 'cable', 'pipe', 'cell', 'upgrade', 'rotor', 'tool', 'armor', 'crop_seed', 'nuclear', 'misc_resource']);
const GENERIC_QUALIFIERS = new Set(['normal', 'default', 'base', 'standard', 'plain', 'empty', 'filled', 'full', 'blank', 'basic', 'off', 'idle', 'inactive']);
const NOISE_EN_WORDS = new Set([...EN_STOP, ...GENERIC_QUALIFIERS, 'unnamed', 'unknown', 'null', 'none', 'test', 'wip', 'error', 'placeholder']);
const CTM_JUNK_RE = /(?:^|[_.-])(ctm|overlay|break|particle|emissive|glow|mask)(?:$|[_.-])/i;

interface Link<T> { v: T; how: MatchHow }
interface TexCandidate<T> {
  val: T;
  base: string;
  dirTokens: string[];
}
interface BuildCand<T> {
  cand: TexCandidate<T>;
  dirPath: string;
  forms: string[];
  baseForms: string[];
  tokenKeys: string[];
  allTokens: string[];
}
interface Domain {
  name: string;
  /** normalized forms of the domain and of mod ids linked to it: a leading key segment equal to one is a namespace */
  ns: Set<string>;
  entries: Entry[];
  byForm: Map<string, Entry[]>;
  byTokenKey: Map<string, Entry[]>;
  byFamily: Map<string, Entry[]>;
  groups: TextureGroup[];
  groupByPath: Map<string, TextureGroup>;
  groupByForm: Map<string, TextureGroup[]>;
  groupByBaseForm: Map<string, TextureGroup[]>;
  groupByTokenKey: Map<string, TextureGroup[]>;
  groupCands: Map<TextureGroup, TexCandidate<TextureGroup>>;
  itemByForm: Map<string, string[]>;
  itemByBaseForm: Map<string, string[]>;
  itemByTokenKey: Map<string, string[]>;
  itemByPath: Map<string, string>;
  itemCands: Map<string, TexCandidate<string>>;
  groupOf: Map<Entry, Link<TextureGroup> | null>;
  itemOf: Map<Entry, Link<string> | null>;
  /** texture group / item texture -> the lang entries linked to it */
  entriesOfGroup: Map<TextureGroup, Entry[]>;
  entriesOfItem: Map<string, Entry[]>;
}

interface Resolved { d: Domain; single?: Entry; family?: Entry[]; how: MatchHow }

/** name of a texture group used for matching: last path segment of its base ("ore/ore_copper" -> "ore_copper") */
const groupBaseParts = (g: TextureGroup) => {
  const clean = g.base.replace(/[/_.-]+$/, '');
  const idx = clean.lastIndexOf('/');
  return { dirPath: idx >= 0 ? clean.slice(0, idx) : '', base: idx >= 0 ? clean.slice(idx + 1) : clean };
};
const itemKeyParts = (key: string) => {
  const rel = key.slice(key.indexOf(':') + 1).replace(/^items?\//, '');
  const idx = rel.lastIndexOf('/');
  return { dirPath: idx >= 0 ? rel.slice(0, idx) : '', base: idx >= 0 ? rel.slice(idx + 1) : rel };
};

function add<K, V>(m: Map<K, V[]>, k: K, v: V) { const a = m.get(k); if (a) { if (!a.includes(v)) a.push(v); } else m.set(k, [v]); }

/** word-boundary check for short variant substrings (< 5 chars) inside texture names */
function boundaryAligned(rawTex: string, vNorm: string, normIdx: number): boolean {
  if (vNorm.length >= 5) return true;
  const wordStarts = new Set<number>();
  const wordEnds = new Set<number>();
  let pos = 0;
  for (const w of splitWords(rawTex)) {
    const wn = norm(w);
    if (!wn) continue;
    wordStarts.add(pos);
    pos += wn.length;
    wordEnds.add(pos);
  }
  return wordStarts.has(normIdx) && wordEnds.has(normIdx + vNorm.length);
}

/**
 * [prefix, suffix] pairs with texture name = prefix + lang name + suffix that hold for several names of ONE lang family
 * (at least 2, and at least a third of the family). Enforces token boundaries for short variant names (< 5 chars)
 * so "tin" does not pollute "heating", and orders learned patterns by support count DESC, affix length ASC.
 */
function patternTextures(rawNames: string[]) {
  return [...new Set(rawNames)].map(raw => ({ raw, norm: norm(raw) })).filter(t => t.norm.length > 0);
}
function learnPatterns(names: string[], tex: ReturnType<typeof patternTextures>): [string, string][] {
  const uniqNames = [...new Set(names)];
  const need = Math.max(2, Math.ceil(uniqNames.length / 3));
  if (uniqNames.length < 2 || !tex.length || uniqNames.length * tex.length > 3_000_000) return [];
  const support = new Map<string, Set<string>>();
  for (const v of uniqNames) {
    if (v.length < 3) continue;
    for (const t of tex) {
      if (t.norm === v || t.norm.length <= v.length) continue;
      let start = 0;
      while (start <= t.norm.length - v.length) {
        const i = t.norm.indexOf(v, start);
        if (i < 0) break;
        start = i + 1;
        if (!boundaryAligned(t.raw, v, i)) continue;
        const p = `${t.norm.slice(0, i)}|${t.norm.slice(i + v.length)}`;
        const s = support.get(p);
        if (s) s.add(v); else support.set(p, new Set([v]));
      }
    }
  }
  return [...support]
    .filter(([, s]) => s.size >= need)
    .sort((a, b) => b[1].size - a[1].size || a[0].length - b[0].length || a[0].localeCompare(b[0]))
    .map(([p]) => p.split('|') as [string, string]);
}

function makeCandidate<T>(val: T, base: string, dirPath: string): BuildCand<T> {
  const forms = nameForms(base);
  const strippedBase = base.replace(/[_.-]0+$/, '');
  const baseCandidates: string[] = [];
  if (strippedBase !== base && norm(strippedBase).length >= 3) {
    baseCandidates.push(...nameForms(strippedBase), ...gluedStripped(strippedBase));
  }
  baseCandidates.push(...gluedStripped(base));
  const baseForms = uniq(baseCandidates).filter((f) => !forms.includes(f));
  const tokenKeys = uniq([
    tokenKey(base),
    tokenKey(base, EN_STOP),
    ...(dirPath ? [tokenKey(`${dirPath}_${base}`), tokenKey(`${dirPath}_${base}`, EN_STOP)] : []),
  ].filter(Boolean));
  const dirTokens = uniq(tokenize(dirPath));
  const allTokens = uniq([...tokenize(base), ...dirTokens]);
  return { cand: { val, base, dirTokens }, dirPath, forms, baseForms, tokenKeys, allTokens };
}

function preferClean<T>(cands: TexCandidate<T>[]): TexCandidate<T>[] {
  if (cands.length <= 1) return cands;
  const clean = cands.filter((c) => !CTM_JUNK_RE.test(c.base));
  return clean.length ? clean : cands;
}

/** Pick a single candidate when >1 candidates collide on basename by using directory token overlap. */
function disambiguateByDir<T>(cands: TexCandidate<T>[], hintTokens: ReadonlySet<string>): TexCandidate<T> | null {
  const pool = preferClean(cands);
  if (pool.length === 1) return pool[0]!;
  if (pool.length <= 1 || !hintTokens.size) return null;
  let best: TexCandidate<T> | null = null;
  let bestScore = 0;
  let secondScore = 0;
  for (const c of pool) {
    let s = 0;
    for (const dt of c.dirTokens) if (hintTokens.has(dt)) s++;
    if (s > bestScore) { secondScore = bestScore; bestScore = s; best = c; }
    else if (s > secondScore) secondScore = s;
  }
  return bestScore > 0 && bestScore > secondScore ? best : null;
}

interface ModelIndex<V> {
  full: Map<string, V>;
  byFullForm: Map<string, V[]>;
  byFullTk?: Map<string, V[]>;
  byLeafForm?: Map<string, V[]>;
}

function addModelHint<V>(byDom: Map<string, ModelIndex<V>>, k: string, v: V): void {
  const i = k.indexOf(':');
  if (i <= 0 || k.startsWith('minecraft:')) return;
  const dom = k.slice(0, i).toLowerCase(), rel = k.slice(i + 1).toLowerCase();
  let idx = byDom.get(dom);
  if (!idx) { idx = { full: new Map(), byFullForm: new Map(), byFullTk: new Map(), byLeafForm: new Map() }; byDom.set(dom, idx); }
  idx.full.set(rel, v);
  for (const f of nameForms(rel)) add(idx.byFullForm, f, v);
  const ftk = tokenKey(rel, EN_STOP);
  if (ftk && idx.byFullTk) add(idx.byFullTk, ftk, v);
  const leaf = rel.split('/').pop() ?? rel;
  if (idx.byLeafForm) for (const f of nameForms(leaf)) add(idx.byLeafForm, f, v);
}

const modelSig = (v: unknown): string =>
  typeof v === 'string'
    ? v
    : v && typeof v === 'object'
      ? LOOK_FACES.map((f) => `${f}:${(v as LookFaces)[f] ?? ''}`).join('|')
      : '';

function uniqueModelHit<V>(hits: V[]): V | undefined {
  if (!hits.length) return undefined;
  if (hits.length === 1) return hits[0];
  const sig0 = modelSig(hits[0]);
  return hits.every((h) => modelSig(h) === sig0) ? hits[0] : undefined;
}

function lookupModelEntry<V>(idx: ModelIndex<V>, e: BuildEntry, uniqueEnForms: Set<string>, uniqueEnTk: string): V | undefined {
  const fam = e.entry.family;
  const varLow = e.variant.toLowerCase();
  const fullKeys = uniq([
    e.rawRel,
    e.familyStr ? `${e.familyStr.toLowerCase()}_${varLow}` : '',
    e.familyStr ? `${e.familyStr.toLowerCase()}/${varLow}` : '',
    fam ? `${fam}_${varLow}` : '',
    fam ? `${fam}/${varLow}` : '',
    !fam ? varLow : '',
  ].filter(Boolean));
  for (const fk of fullKeys) {
    const hit = idx.full.get(fk);
    if (hit !== undefined) return hit;
  }
  const fullForms = fam
    ? uniq([norm(e.rawRel), fam + norm(e.variant), ...(coreName(e.variant) ? [fam + coreName(e.variant)] : [])].filter(Boolean))
    : e.forms;
  const formHit = uniqueModelHit(fullForms.flatMap((f) => idx.byFullForm.get(f) ?? []));
  if (formHit !== undefined) return formHit;
  const relTk = tokenKey(fam ? e.rawRel : e.variant, EN_STOP);
  if (relTk && idx.byFullTk) {
    const tkHit = uniqueModelHit(idx.byFullTk.get(relTk) ?? []);
    if (tkHit !== undefined) return tkHit;
  }
  for (const ef of uniqueEnForms) {
    const hit = uniqueModelHit(idx.byFullForm.get(ef) ?? []);
    if (hit !== undefined) return hit;
  }
  if (uniqueEnTk && idx.byFullTk) {
    const hit = uniqueModelHit(idx.byFullTk.get(uniqueEnTk) ?? []);
    if (hit !== undefined) return hit;
  }
  if (!fam && idx.byLeafForm) {
    const leafHit = uniqueModelHit(e.forms.flatMap((f) => idx.byLeafForm!.get(f) ?? []));
    if (leafHit !== undefined) return leafHit;
  }
  return undefined;
}

export interface SerializedEntry {
  key: string;
  kind: Kind;
  family: string;
  order: number;
  variantTokens?: string[];
}

export interface SerializedDomain {
  name: string;
  ns: string[];
  entries: SerializedEntry[];
  byForm: [string, number[]][];
  byTokenKey: [string, number[]][];
  byFamily: [string, number[]][];
  allGroups: TextureGroup[];
  groupsCount: number;
  groupDirTokens: string[][];
  groupByPath: [string, number][];
  groupByForm: [string, number[]][];
  groupByBaseForm: [string, number[]][];
  groupByTokenKey: [string, number[]][];
  items: string[];
  itemDirTokens: string[][];
  itemByPath: [string, number][];
  itemByForm: [string, number[]][];
  itemByBaseForm: [string, number[]][];
  itemByTokenKey: [string, number[]][];
  groupOf: ([number, MatchHow] | null)[];
  itemOf: ([string, MatchHow] | null)[];
}

export interface MatcherSnapshot {
  allDomainNames: string[];
  nsDomains: [string, string[]][];
  recipeInputs: [string, string[]][];
  stats: MatchStats;
  modelBlocks: [string, { full: [string, LookFaces][]; byFullForm: [string, LookFaces[]][] }][];
  modelItems: [string, { full: [string, string][]; byFullForm: [string, string[]][] }][];
  domains: SerializedDomain[];
}

const EMPTY_LANG: ReadonlyMap<string, string> = new Map();
const EMPTY_DOMAINS: ReadonlyMap<string, readonly string[]> = new Map();
const EMPTY_PROPS: ReadonlySet<string> = new Set();
const EMPTY_TOKENS: string[] = [];

export class ModMatcher {
  private readonly lang: ReadonlyMap<string, string>;
  private enLang: ReadonlyMap<string, string>;
  private langDomains: ReadonlyMap<string, readonly string[]>;
  private propKeys: ReadonlySet<string>;
  private readonly texByDomain = new Map<string, string[]>();
  private readonly allDomainNames: string[];
  private readonly nsDomains = new Map<string, string[]>();
  private readonly domains = new Map<string, Domain>();
  private readonly rawDomains = new Map<string, SerializedDomain>();
  private readonly recipeInputs = new Map<string, string[]>();
  private readonly modelBlocksByDom = new Map<string, ModelIndex<LookFaces>>();
  private readonly modelItemsByDom = new Map<string, ModelIndex<string>>();
  private readonly manual: readonly ManualLook[];
  private readonly off: Set<string>;
  readonly enabled: boolean;
  private readonly cache = new Map<string, AutoMatch | null>();
  private allDomainsBuilt = false;
  private cachedStats: MatchStats | null = null;

  constructor(input: MatcherInput) {
    this.lang = input.lang;
    this.enLang = input.enLang ?? EMPTY_LANG;
    this.langDomains = input.langDomains;
    this.propKeys = input.propKeys ?? EMPTY_PROPS;
    this.manual = input.manual ?? [];
    this.off = new Set((input.off ?? []).map((o) => `${o.block}|${o.meta ?? '*'}`));
    this.enabled = input.enabled !== false;
    for (const k of input.textures) {
      const i = k.indexOf(':');
      if (i <= 0 || k.startsWith('minecraft:')) continue;
      add(this.texByDomain, k.slice(0, i), k);
    }
    for (const r of input.recipes ?? []) {
      const reg = r.output?.reg?.toLowerCase();
      if (!reg || !r.inputs?.length) continue;
      const meta = r.output.meta ?? 0;
      const key = `${reg}|${meta}`;
      const toks = uniq(r.inputs.flatMap((inp) => tokenize(inp.includes(':') ? inp.slice(inp.indexOf(':') + 1) : inp)));
      if (toks.length) {
        const cur = this.recipeInputs.get(key) ?? [];
        for (const t of toks) if (!cur.includes(t)) cur.push(t);
        this.recipeInputs.set(key, cur);
      }
    }
    for (const [k, v] of input.modelBlocks ?? []) addModelHint(this.modelBlocksByDom, k, v);
    for (const [k, v] of input.modelItems ?? []) addModelHint(this.modelItemsByDom, k, v);
    const all = new Set([...this.texByDomain.keys(), ...[...this.langDomains.keys()].filter((d) => d !== 'minecraft')]);
    this.allDomainNames = [...all];
    for (const d of all) add(this.nsDomains, norm(d), d);
    for (const [id, ds] of input.modDomains ?? []) for (const d of ds) if (all.has(d)) add(this.nsDomains, norm(id), d);
  }

  /** summarize current per-entry auto-match coverage across all non-vanilla domains */
  stats(): MatchStats {
    if (this.cachedStats) return this.cachedStats;
    let blockMatched = 0, blockTotal = 0, itemMatched = 0, itemTotal = 0;
    for (const name of this.allDomainNames) {
      const d = this.domain(name);
      if (!d) continue;
      for (const e of d.entries) {
        if (e.kind !== 'item') {
          blockTotal++;
          if (d.groupOf.get(e)) blockMatched++;
        }
        if (e.kind !== 'tile') {
          itemTotal++;
          if (d.itemOf.get(e)) itemMatched++;
        }
      }
    }
    this.releaseBuildInputs();
    return (this.cachedStats = { blockMatched, blockTotal, itemMatched, itemTotal });
  }

  private releaseBuildInputs(): void {
    if (this.allDomainsBuilt) return;
    this.allDomainsBuilt = true;
    this.enLang = EMPTY_LANG;
    this.langDomains = EMPTY_DOMAINS;
    this.propKeys = EMPTY_PROPS;
    this.texByDomain.clear();
    for (const idx of this.modelBlocksByDom.values()) { delete idx.byFullTk; delete idx.byLeafForm; }
    for (const idx of this.modelItemsByDom.values()) { delete idx.byFullTk; delete idx.byLeafForm; }
  }

  hydratedDomainCount(): number {
    return this.domains.size;
  }

  private static hydrateDomain(sd: SerializedDomain): Domain {
    const entries: Entry[] = sd.entries.map((e) => (
      e.variantTokens && e.variantTokens.length
        ? { key: e.key, kind: e.kind, family: e.family, order: e.order, variantTokens: e.variantTokens }
        : { key: e.key, kind: e.kind, family: e.family, order: e.order, variantTokens: EMPTY_TOKENS }
    ));
    const groups = sd.allGroups.slice(0, sd.groupsCount);
    const d: Domain = {
      name: sd.name,
      ns: new Set(sd.ns),
      entries,
      byForm: new Map(sd.byForm.map(([k, idxs]) => [k, idxs.map((i) => entries[i]!)])),
      byTokenKey: new Map(sd.byTokenKey.map(([k, idxs]) => [k, idxs.map((i) => entries[i]!)])),
      byFamily: new Map(sd.byFamily.map(([k, idxs]) => [k, idxs.map((i) => entries[i]!)])),
      groups,
      groupByPath: new Map(sd.groupByPath.map(([k, gi]) => [k, sd.allGroups[gi]!])),
      groupByForm: new Map(sd.groupByForm.map(([k, gis]) => [k, gis.map((gi) => sd.allGroups[gi]!)])),
      groupByBaseForm: new Map(sd.groupByBaseForm.map(([k, gis]) => [k, gis.map((gi) => sd.allGroups[gi]!)])),
      groupByTokenKey: new Map(sd.groupByTokenKey.map(([k, gis]) => [k, gis.map((gi) => sd.allGroups[gi]!)])),
      groupCands: new Map(),
      itemByForm: new Map(sd.itemByForm.map(([k, iis]) => [k, iis.map((ii) => sd.items[ii]!)])),
      itemByBaseForm: new Map(sd.itemByBaseForm.map(([k, iis]) => [k, iis.map((ii) => sd.items[ii]!)])),
      itemByTokenKey: new Map(sd.itemByTokenKey.map(([k, iis]) => [k, iis.map((ii) => sd.items[ii]!)])),
      itemByPath: new Map(sd.itemByPath.map(([k, ii]) => [k, sd.items[ii]!])),
      itemCands: new Map(),
      groupOf: new Map(),
      itemOf: new Map(),
      entriesOfGroup: new Map(),
      entriesOfItem: new Map(),
    };
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i]!;
      const { base } = groupBaseParts(g);
      d.groupCands.set(g, { val: g, base, dirTokens: sd.groupDirTokens[i] ?? [] });
    }
    for (let i = 0; i < sd.items.length; i++) {
      const it = sd.items[i]!;
      const { base } = itemKeyParts(it);
      d.itemCands.set(it, { val: it, base, dirTokens: sd.itemDirTokens[i] ?? [] });
    }
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i]!;
      const gl = sd.groupOf[i];
      if (gl) {
        const grp = sd.allGroups[gl[0]]!;
        d.groupOf.set(e, { v: grp, how: gl[1] });
        add(d.entriesOfGroup, grp, e);
      } else {
        d.groupOf.set(e, null);
      }
      const il = sd.itemOf[i];
      if (il) {
        d.itemOf.set(e, { v: il[0], how: il[1] });
        add(d.entriesOfItem, il[0], e);
      } else {
        d.itemOf.set(e, null);
      }
    }
    return d;
  }

  exportSnapshot(): MatcherSnapshot {
    const st = this.stats();
    const domains: SerializedDomain[] = [];
    for (const name of this.allDomainNames) {
      const raw = this.rawDomains.get(name);
      if (raw) {
        domains.push(raw);
        continue;
      }
      const d = this.domains.get(name);
      if (!d) continue;
      const entryIdx = new Map<Entry, number>();
      d.entries.forEach((e, i) => entryIdx.set(e, i));
      const allGroups = [...d.groups];
      const groupIdx = new Map<TextureGroup, number>();
      allGroups.forEach((g, i) => groupIdx.set(g, i));
      for (const link of d.groupOf.values()) {
        if (link && !groupIdx.has(link.v)) {
          groupIdx.set(link.v, allGroups.length);
          allGroups.push(link.v);
        }
      }
      const items = [...d.itemCands.keys()];
      const itemIdx = new Map<string, number>();
      items.forEach((it, i) => itemIdx.set(it, i));
      const serIdxMap = <V>(m: Map<string, V[]>, idxOf: Map<V, number>): [string, number[]][] =>
        [...m.entries()].map(([k, arr]) => [k, arr.map((v) => idxOf.get(v)!).filter((x) => x !== undefined)]);
      domains.push({
        name: d.name,
        ns: [...d.ns],
        entries: d.entries.map((e) => (
          e.variantTokens.length
            ? { key: e.key, kind: e.kind, family: e.family, order: e.order, variantTokens: e.variantTokens }
            : { key: e.key, kind: e.kind, family: e.family, order: e.order }
        )),
        byForm: serIdxMap(d.byForm, entryIdx),
        byTokenKey: serIdxMap(d.byTokenKey, entryIdx),
        byFamily: serIdxMap(d.byFamily, entryIdx),
        allGroups,
        groupsCount: d.groups.length,
        groupDirTokens: d.groups.map((g) => d.groupCands.get(g)?.dirTokens ?? []),
        groupByPath: [...d.groupByPath.entries()].map(([k, g]) => [k, groupIdx.get(g)!]),
        groupByForm: serIdxMap(d.groupByForm, groupIdx),
        groupByBaseForm: serIdxMap(d.groupByBaseForm, groupIdx),
        groupByTokenKey: serIdxMap(d.groupByTokenKey, groupIdx),
        items,
        itemDirTokens: items.map((it) => d.itemCands.get(it)?.dirTokens ?? []),
        itemByPath: [...d.itemByPath.entries()].map(([k, it]) => [k, itemIdx.get(it)!]),
        itemByForm: serIdxMap(d.itemByForm, itemIdx),
        itemByBaseForm: serIdxMap(d.itemByBaseForm, itemIdx),
        itemByTokenKey: serIdxMap(d.itemByTokenKey, itemIdx),
        groupOf: d.entries.map((e) => {
          const l = d.groupOf.get(e);
          return l ? [groupIdx.get(l.v)!, l.how] : null;
        }),
        itemOf: d.entries.map((e) => {
          const l = d.itemOf.get(e);
          return l ? [l.v, l.how] : null;
        }),
      });
    }
    return {
      allDomainNames: [...this.allDomainNames],
      nsDomains: [...this.nsDomains.entries()],
      recipeInputs: [...this.recipeInputs.entries()],
      stats: st,
      modelBlocks: [...this.modelBlocksByDom.entries()].map(([k, v]) => [k, { full: [...v.full.entries()], byFullForm: [...v.byFullForm.entries()] }]),
      modelItems: [...this.modelItemsByDom.entries()].map(([k, v]) => [k, { full: [...v.full.entries()], byFullForm: [...v.byFullForm.entries()] }]),
      domains: domains,
    };
  }

  static fromSnapshot(
    snap: MatcherSnapshot,
    opts: { lang: ReadonlyMap<string, string>; manual?: readonly ManualLook[]; off?: readonly AutoOff[]; enabled?: boolean },
  ): ModMatcher {
    const m = new ModMatcher({
      lang: opts.lang,
      langDomains: EMPTY_DOMAINS,
      textures: [],
      manual: opts.manual,
      off: opts.off,
      enabled: opts.enabled,
    });
    (m as unknown as { allDomainNames: string[] }).allDomainNames = [...snap.allDomainNames];
    for (const [k, v] of snap.nsDomains) m.nsDomains.set(k, v);
    for (const [k, v] of snap.recipeInputs) m.recipeInputs.set(k, v);
    for (const [k, v] of snap.modelBlocks) m.modelBlocksByDom.set(k, { full: new Map(v.full), byFullForm: new Map(v.byFullForm) });
    for (const [k, v] of snap.modelItems) m.modelItemsByDom.set(k, { full: new Map(v.full), byFullForm: new Map(v.byFullForm) });
    for (const sd of snap.domains) m.rawDomains.set(sd.name, sd);
    m.allDomainsBuilt = true;
    m.cachedStats = snap.stats;
    return m;
  }

  /** switched off by the user (this metadata or every metadata) */
  isOff(reg: string, meta: number | null): boolean {
    return this.off.has(`${reg}|*`) || (meta !== null && this.off.has(`${reg}|${meta}`));
  }

  /**
   * automatic name/look/icon of a registry entry. meta null = no particular metadata (families are skipped).
   * Nothing when matching is switched off (globally or for this entry); `peek` ignores the switches (the page shows
   * what a switched-off entry would get).
   */
  match(reg: string, meta: number | null, kind: 'block' | 'item', peek = false): AutoMatch | null {
    if (!peek && (!this.enabled || this.isOff(reg, meta))) return null;
    const ck = `${kind}|${reg}|${meta}`;
    const hit = this.cache.get(ck);
    if (hit !== undefined) return hit;
    const r = this.compute(reg, meta, kind);
    if (this.cache.size < 50000) this.cache.set(ck, r);
    return r;
  }

  /** metadata variants of a registry entry's lang family (1 = no family known); the creative search tab lists them */
  variantCount(reg: string, kind: 'block' | 'item'): number {
    const i = reg.indexOf(':');
    if (!this.enabled || i <= 0 || reg.startsWith('minecraft:')) return 1;
    const doms = (this.nsDomains.get(norm(reg.slice(0, i))) ?? []).map((d) => this.domain(d)).filter((d): d is Domain => !!d);
    const pf = nameForms(reg.slice(i + 1));
    const r = doms.length && pf.length ? this.resolve(doms, pf, reg.slice(i + 1), kind) : null;
    const variants = r?.family?.length ?? 1;
    return variants <= MAX_ORDINAL_VARIANTS ? variants : 1;
  }

  /** name implied by the user's manual look of this block + metadata: the one lang key linked to its texture group */
  manualName(reg: string, meta: number): string | null {
    const look = this.manual.find((l) => l.block === reg && l.meta === meta) ?? this.manual.find((l) => l.block === reg && l.meta === null);
    if (!look) return null;
    const keys = new Set(Object.values(look.faces).filter((k): k is string => !!k));
    for (const k of keys) {
      const d = this.domain(k.slice(0, k.indexOf(':')));
      const g = d?.groups.find((x) => Object.values(x.faces).some((t) => t && keys.has(t)));
      const es = g && d ? d.entriesOfGroup.get(g) ?? [] : [];
      if (es.length === 1) return this.lang.get(es[0]!.key) ?? null;
    }
    return null;
  }

  /** block textures automatic looks may use (they must be in the atlas): linked ones first */
  atlasTextures(): string[] {
    const first: string[] = [], rest: string[] = [];
    for (const name of this.allDomainNames) {
      if (name === 'minecraft') continue;
      const d = this.domain(name);
      if (!d) continue;
      for (const g of d.entriesOfGroup.keys()) {
        for (const k of Object.values(g.faces)) if (k) first.push(k);
      }
      for (const g of d.groups) {
        if (d.entriesOfGroup.has(g)) continue;
        const list = Object.values(g.faces).filter((k): k is string => !!k);
        if (rest.length < MAX_ATLAS_UNLINKED) rest.push(...list);
      }
    }
    return uniq([...first, ...rest.slice(0, MAX_ATLAS_UNLINKED)]);
  }

  // ---------------------------------------------------------------------------------------------- internals
  private compute(reg: string, meta: number | null, kind: 'block' | 'item'): AutoMatch | null {
    const i = reg.indexOf(':');
    if (i <= 0 || reg.startsWith('minecraft:')) return null;
    const ns = reg.slice(0, i), path = reg.slice(i + 1);
    const pf = nameForms(path);
    const doms = (this.nsDomains.get(norm(ns)) ?? []).map((d) => this.domain(d)).filter((d): d is Domain => !!d);
    if (!doms.length || !pf.length) return null;
    const r = this.resolve(doms, pf, path, kind);
    let entry: Entry | null = null, how: MatchHow = 'exact';
    const d = r?.d;
    if (r?.single) { entry = r.single; how = r.how; }
    else if (r?.family) {
      if (r.family.length === 1) entry = r.family[0]!;
      else if (meta !== null && r.family.length <= MAX_ORDINAL_VARIANTS) {
        entry = this.pickFamilyEntry(reg, meta, r.family);
        how = 'guess';
      } else return null;
      if (!entry) return null;
    }
    let faces: LookFaces | null = null, itemTexture: string | null = null;
    if (entry && d) {
      const g = d.groupOf.get(entry);
      if (g) { faces = g.v.faces; how = worse(how, g.how); }
      const t = d.itemOf.get(entry);
      if (t) { itemTexture = t.v; how = worse(how, t.how); }
    }
    // textures / model hints named like the registry entry itself (also without any lang name)
    if (!r?.family || r.family.length === 1) {
      const fullPath = path.includes('/') ? path.toLowerCase() : null;
      const pathLow = path.toLowerCase();
      const ptk = tokenKey(path);
      const pGlued = gluedStripped(path);
      const hintTokens = new Set(tokenize(path));
      const findModel = <V>(byDom: Map<string, ModelIndex<V>>, dom: string): V | undefined => {
        const idx = byDom.get(dom.toLowerCase());
        if (!idx) return undefined;
        const direct = idx.full.get(pathLow);
        if (direct !== undefined) return direct;
        return uniqueModelHit(pf.flatMap((form) => idx.byFullForm.get(form) ?? []));
      };
      const findTex = <T>(
        byPath: Map<string, T>,
        byForm: Map<string, T[]>,
        byBaseForm: Map<string, T[]>,
        byTokenKey: Map<string, T[]>,
        candOf: Map<T, TexCandidate<T>>,
      ): T | undefined => {
        const exact = fullPath === null ? undefined : byPath.get(fullPath);
        const direct = exact ? [exact] : uniq(pf.flatMap((form) => byForm.get(form) ?? []));
        if (direct.length === 1) return direct[0];
        if (direct.length > 1) return disambiguateByDir(direct.map((t) => candOf.get(t)!).filter(Boolean), hintTokens)?.val;
        if (ptk) {
          const tkHits = byTokenKey.get(ptk) ?? [];
          if (tkHits.length === 1) return tkHits[0];
        }
        if (pGlued.length) {
          const gHits = uniq(pGlued.flatMap((f) => [...(byForm.get(f) ?? []), ...(byBaseForm.get(f) ?? [])]));
          if (gHits.length === 1) return gHits[0];
          if (gHits.length > 1) return disambiguateByDir(gHits.map((t) => candOf.get(t)!).filter(Boolean), hintTokens)?.val;
        }
        return undefined;
      };
      for (const dd of doms) {
        if (!faces && kind === 'block') {
          faces = findModel(this.modelBlocksByDom, dd.name)
            ?? findTex(dd.groupByPath, dd.groupByForm, dd.groupByBaseForm, dd.groupByTokenKey, dd.groupCands)?.faces
            ?? null;
        }
        if (!itemTexture) {
          itemTexture = findModel(this.modelItemsByDom, dd.name)
            ?? findTex(dd.itemByPath, dd.itemByForm, dd.itemByBaseForm, dd.itemByTokenKey, dd.itemCands)
            ?? null;
        }
      }
    }
    if (!entry && !faces && !itemTexture) return null;
    return { key: entry?.key ?? null, name: entry ? this.lang.get(entry.key) ?? null : null, faces, itemTexture, how };
  }

  /** use static recipes sharing materials with a family entry when available, else fall back to en_us order */
  private pickFamilyEntry(reg: string, meta: number, family: Entry[]): Entry | null {
    const inputs = this.recipeInputs.get(`${reg.toLowerCase()}|${meta}`);
    if (inputs?.length) {
      const inpSet = new Set(inputs);
      let best: Entry | null = null, bestScore = 0, secondScore = 0;
      for (const e of family) {
        let s = 0;
        for (const tok of e.variantTokens) if (inpSet.has(tok)) s++;
        if (s > bestScore) { secondScore = bestScore; bestScore = s; best = e; }
        else if (s > secondScore) secondScore = s;
      }
      if (bestScore >= 1 && bestScore > secondScore && best) return best;
    }
    return family[meta] ?? null;
  }

  /** registry path forms -> one lang entry, or a family of entries (metadata variants) */
  private resolve(doms: Domain[], pf: string[], path: string, kind: 'block' | 'item'): Resolved | null {
    // blocks never take item.* keys (a block named like an item, e.g. a manual volume, is not that item); items fall back
    // to tile.* keys (block items, when the caller does not know that the item is a block)
    const order: Kind[] = kind === 'block' ? ['tile', ''] : ['item', '', 'tile'];
    const pick = (es: Entry[]) => { for (const k of order) { const x = es.filter((e) => e.kind === k); if (x.length) return x; } return []; };
    const ptk = tokenKey(path);
    const pGlued = gluedStripped(path);
    for (const d of doms) {
      // 1a. a lang name equal to the registry name (several keys with the same text count as one)
      const same = pick(uniq(pf.flatMap((f) => d.byForm.get(f) ?? [])));
      if (same.length && new Set(same.map((e) => this.lang.get(e.key))).size === 1) return { d, single: same[0]!, how: 'exact' };
      if (same.length) continue; // different names for the same registry name: no guess
      // 1b. token-order-invariant registry name match ("copper_ore" === "ore_copper")
      if (ptk) {
        const tkHits = pick(d.byTokenKey.get(ptk) ?? []);
        if (tkHits.length && new Set(tkHits.map((e) => this.lang.get(e.key))).size === 1) return { d, single: tkHits[0]!, how: 'exact' };
      }
      // 1c. glued block/item/tile prefix/suffix fallback on registry path ("blockarkenium" -> "arkenium")
      if (pGlued.length) {
        const gluedHits = pick(uniq(pGlued.flatMap((f) => d.byForm.get(f) ?? [])));
        if (gluedHits.length && new Set(gluedHits.map((e) => this.lang.get(e.key))).size === 1) return { d, single: gluedHits[0]!, how: 'pattern' };
      }
      // 2. a family named like the registry entry: tile.<Family>.<X>
      const fam = pick(uniq(pf.flatMap((f) => d.byFamily.get(f) ?? []))).sort((a, b) => a.order - b.order);
      if (fam.length) return { d, family: fam, how: 'guess' };
      // 3. the registry entry named like the mod itself (IronChest:BlockIronChest): the keys right below the namespace
      if (pf.some((f) => d.ns.has(f))) {
        const root = pick(d.entries.filter((e) => e.family === ''));
        if (root.length) return { d, family: root, how: 'guess' };
      }
      // 4. through a texture named like the registry entry (items/ironGoldUpgrade <- item.ironchest:IRONGOLD by "<name>upgrade")
      const viaForm = kind === 'item'
        ? uniq(pf.flatMap((f) => d.itemByForm.get(f) ?? [])).flatMap((t) => d.entriesOfItem.get(t) ?? [])
        : uniq(pf.flatMap((f) => d.groupByForm.get(f) ?? [])).flatMap((g) => d.entriesOfGroup.get(g) ?? []);
      const viaTk = viaForm.length || !ptk
        ? viaForm
        : kind === 'item'
          ? (d.itemByTokenKey.get(ptk) ?? []).flatMap((t) => d.entriesOfItem.get(t) ?? [])
          : (d.groupByTokenKey.get(ptk) ?? []).flatMap((g) => d.entriesOfGroup.get(g) ?? []);
      const via = uniq(viaTk);
      if (via.length === 1) {
        const e = via[0]!;
        const l = kind === 'item' ? d.itemOf.get(e) : d.groupOf.get(e);
        return { d, single: e, how: l?.how ?? 'pattern' };
      }
    }
    return null;
  }

  /** index of one asset domain (built on first use, compacted immediately after matching) */
  private domain(name: string): Domain | null {
    if (!name || name === 'minecraft') return null;
    const hit = this.domains.get(name);
    if (hit) return hit;
    const raw = this.rawDomains.get(name);
    if (raw) {
      this.rawDomains.delete(name);
      const hydrated = ModMatcher.hydrateDomain(raw);
      this.domains.set(name, hydrated);
      return hydrated;
    }
    if (this.allDomainsBuilt) return null;
    const ns = new Set([norm(name)]);
    for (const [id, ds] of this.nsDomains) if (ds.includes(name)) ns.add(id);
    const entries: Entry[] = [];
    const buildEntries: BuildEntry[] = [];
    const domPrefix = `${name.toLowerCase()}.`;
    (this.langDomains.get(name) ?? []).forEach((key, order) => {
      if (key.length > 200 || NOT_NAMES.test(key)) return;
      const rawLangVal = this.enLang.get(key) ?? this.lang.get(key) ?? '';
      const trimmedVal = rawLangVal.trim();
      if (!this.lang.has(key) || /^(WIP|Not Available)$/i.test(trimmedVal)) return;
      const langVal = (this.lang.get(key) ?? '').trim();
      let kind: Kind = '';
      let body = '';
      if (key.endsWith('.name')) {
        body = key.slice(0, -5);
        const m = /^(tile|item|block)\.(.+)$/.exec(body);
        if (m) {
          kind = m[1] === 'item' ? 'item' : 'tile';
          body = m[2]!;
        } else if (
          NON_ENTITY_DOTNAME.test(body) ||
          /%(?:\d+\$)?[sd]/.test(trimmedVal) || /%(?:\d+\$)?[sd]/.test(langVal) ||
          /[:：]$/.test(trimmedVal) || /[:：]$/.test(langVal)
        ) {
          return;
        }
      } else {
        const fm = FLATTENED_KEY.exec(key);
        if (fm) {
          if (!ns.has(norm(fm[2]!)) || NON_NAME_SUFFIX.test(key)) return;
          kind = fm[1]!.toLowerCase() === 'item' ? 'item' : 'tile';
          body = fm[3]!;
        } else if (this.propKeys.has(key) && key.toLowerCase().startsWith(domPrefix)) {
          const rel = key.slice(domPrefix.length);
          const pSegs = rel.split('.').filter(Boolean);
          if (!pSegs.length || pSegs.length > 3 || pSegs.some((s) => NON_PROP_SEG.test(s))) return;
          const cat = pSegs.length > 1 ? pSegs[0]!.toLowerCase() : '';
          if (PROP_TILE_CAT.has(cat)) kind = 'tile';
          else if (PROP_ITEM_CAT.has(cat)) kind = 'item';
          body = rel;
        } else {
          return;
        }
      }
      const segs = body.split(/[.:/]/).filter(Boolean);
      if (segs.length > 1 && ns.has(norm(segs[0]!))) segs.shift();
      const rawRel = segs.join('/').toLowerCase();
      const variant = segs.pop();
      if (!variant) return;
      const familyStr = segs.join('_');
      const family = norm(familyStr);
      const forms = uniq([...nameForms(variant), ...(family ? [family + norm(variant)] : [])]);
      const vNormRaw = norm(variant);
      const strippedVar = variant.replace(/[_.-]?\d+$/, '');
      const fallbackCandidates: string[] = [];
      if (strippedVar !== variant && norm(strippedVar).length >= 3) {
        fallbackCandidates.push(...nameForms(strippedVar));
        if (family) fallbackCandidates.push(family + norm(strippedVar));
        for (const g of gluedStripped(strippedVar)) {
          fallbackCandidates.push(g);
          if (family) fallbackCandidates.push(family + g);
        }
      }
      for (const g of gluedStripped(variant)) {
        fallbackCandidates.push(g);
        if (family) fallbackCandidates.push(family + g);
      }
      if (GENERIC_QUALIFIERS.has(vNormRaw) && family) {
        fallbackCandidates.push(...nameForms(familyStr));
        const strippedFam = familyStr.replace(/[_.-]?\d+$/, '');
        if (strippedFam !== familyStr && norm(strippedFam).length >= 3) fallbackCandidates.push(...nameForms(strippedFam));
      }
      const fallbackForms = uniq(fallbackCandidates).filter((f) => !forms.includes(f));
      const baseTk = tokenKey(variant);
      const famTk = familyStr ? tokenKey(`${familyStr}_${variant}`) : '';
      const tokenKeys = uniq([baseTk, ...(famTk && famTk !== baseTk ? [famTk] : [])].filter(Boolean));
      const variantTokens = uniq(tokenize(variant));
      const familyTokens = uniq(tokenize(familyStr));
      const allTokens = uniq([...variantTokens, ...familyTokens]);
      const rawEn = (this.enLang.get(key) ?? (/^[A-Za-z0-9 _.'-]+$/.test(trimmedVal) ? trimmedVal : '')).replace(/§[0-9a-fk-or]/gi, '').trim();
      const enVal = /[A-Za-z]{2}/.test(rawEn) && /^[\x20-\x7E]+$/.test(rawEn) && !/%(?:\d+\$)?[sd]/.test(rawEn) ? rawEn : '';
      const enTokens = uniq(tokenize(enVal, EN_STOP));
      const enForms = enVal ? uniq([norm(enVal), coreName(enVal)]).filter((f) => f.length >= 4 && !NOISE_EN_WORDS.has(f)) : [];
      const rawEnTk = enVal ? tokenKey(enVal, EN_STOP) : '';
      const enTk = rawEnTk && (rawEnTk.includes('|') || (rawEnTk.length >= 4 && !NOISE_EN_WORDS.has(rawEnTk))) ? rawEnTk : '';
      const entry: Entry = { key, kind, family, order, variantTokens };
      entries.push(entry);
      buildEntries.push({ entry, familyStr, variant, rawRel, forms, fallbackForms, tokenKeys, familyTokens, allTokens, enTokens, enForms, enTk });
    });

    const tex = this.texByDomain.get(name) ?? [];
    const groups = textureGroups(tex.filter((k) => !/:items?\//.test(k)), 20000);
    const items = tex.filter((k) => /:items?\//.test(k));
    const d: Domain = {
      name, ns, entries, byForm: new Map(), byTokenKey: new Map(), byFamily: new Map(),
      groups, groupByPath: new Map(), groupByForm: new Map(), groupByBaseForm: new Map(), groupByTokenKey: new Map(), groupCands: new Map(),
      itemByForm: new Map(), itemByBaseForm: new Map(), itemByTokenKey: new Map(), itemByPath: new Map(), itemCands: new Map(),
      groupOf: new Map(), itemOf: new Map(), entriesOfGroup: new Map(), entriesOfItem: new Map(),
    };
    for (const be of buildEntries) {
      for (const f of be.forms) add(d.byForm, f, be.entry);
      for (const tk of be.tokenKeys) add(d.byTokenKey, tk, be.entry);
      if (be.entry.family) add(d.byFamily, be.entry.family, be.entry);
    }
    const blockPool: BuildCand<TextureGroup>[] = [];
    for (const group of groups) {
      d.groupByPath.set(group.base, group);
      const { base, dirPath } = groupBaseParts(group);
      const bc = makeCandidate(group, base, dirPath);
      blockPool.push(bc);
      d.groupCands.set(group, bc.cand);
      for (const form of bc.forms) add(d.groupByForm, form, group);
      for (const bf of bc.baseForms) add(d.groupByBaseForm, bf, group);
      for (const tk of bc.tokenKeys) add(d.groupByTokenKey, tk, group);
    }
    const itemPool: BuildCand<string>[] = [];
    for (const key of items) {
      d.itemByPath.set(key.slice(key.indexOf('/') + 1), key);
      const { base, dirPath } = itemKeyParts(key);
      const bc = makeCandidate(key, base, dirPath);
      itemPool.push(bc);
      d.itemCands.set(key, bc.cand);
      for (const form of bc.forms) add(d.itemByForm, form, key);
      for (const bf of bc.baseForms) add(d.itemByBaseForm, bf, key);
      for (const tk of bc.tokenKeys) add(d.itemByTokenKey, tk, key);
    }
    const families = (kinds: Kind[]) => {
      const m = new Map<string, string[]>();
      for (const be of buildEntries) if (kinds.includes(be.entry.kind)) add(m, be.entry.family, norm(be.variant));
      return m;
    };
    const blockTextures = patternTextures(blockPool.map(c => c.cand.base));
    const itemTextures = patternTextures(itemPool.map(c => c.cand.base));
    const blockPatterns = new Map<string, [string, string][]>();
    const itemPatterns = new Map<string, [string, string][]>();
    for (const [f, vns] of families(['tile', ''])) if (vns.length > 1) blockPatterns.set(f, learnPatterns(vns, blockTextures));
    for (const [f, vns] of families(['item', ''])) if (vns.length > 1) itemPatterns.set(f, learnPatterns(vns, itemTextures));

    // Pass 0: Anchor entries that already have parsed blockstate/model or item-model mappings
    const blockEntries = buildEntries.filter((be) => be.entry.kind !== 'item');
    const itemEntries = buildEntries.filter((be) => be.entry.kind !== 'tile');
    const enCounts = (list: BuildEntry[]) => {
      const formCnt = new Map<string, number>(), tkCnt = new Map<string, number>();
      for (const be of list) {
        for (const f of be.enForms) formCnt.set(f, (formCnt.get(f) ?? 0) + 1);
        if (be.enTk) tkCnt.set(be.enTk, (tkCnt.get(be.enTk) ?? 0) + 1);
      }
      return { formCnt, tkCnt };
    };
    const mbIdx = this.modelBlocksByDom.get(name.toLowerCase());
    if (mbIdx) {
      const { formCnt, tkCnt } = enCounts(blockEntries);
      const findExistingGroup = (faces: LookFaces): TextureGroup | null => {
        const primary = faces.side ?? faces.top ?? faces.front ?? faces.bottom;
        if (!primary) return null;
        const g = groups.find((x) => Object.values(x.faces).includes(primary)) ?? null;
        if (!g) return null;
        return (Object.entries(faces) as [keyof LookFaces, string | undefined][]).every(([f, tex]) => !tex || g.faces[f] === tex) ? g : null;
      };
      for (const be of blockEntries) {
        const varLow = be.variant.toLowerCase();
        const uEnForms = new Set(be.enForms.filter((f) => formCnt.get(f) === 1));
        const uEnTk = be.enTk && tkCnt.get(be.enTk) === 1 ? be.enTk : '';
        const faces = lookupModelEntry(mbIdx, be, uEnForms, uEnTk);
        if (faces) {
          const grp = findExistingGroup(faces) ?? { id: `${name}:${be.rawRel || varLow}`, ns: name, base: be.rawRel || varLow, faces };
          d.groupOf.set(be.entry, { v: grp, how: 'exact' });
          add(d.entriesOfGroup, grp, be.entry);
        }
      }
      delete mbIdx.byFullTk;
      delete mbIdx.byLeafForm;
    }
    const miIdx = this.modelItemsByDom.get(name.toLowerCase());
    if (miIdx) {
      const { formCnt, tkCnt } = enCounts(itemEntries);
      for (const be of itemEntries) {
        const uEnForms = new Set(be.enForms.filter((f) => formCnt.get(f) === 1));
        const uEnTk = be.enTk && tkCnt.get(be.enTk) === 1 ? be.enTk : '';
        const texKey = lookupModelEntry(miIdx, be, uEnForms, uEnTk);
        if (texKey) {
          d.itemOf.set(be.entry, { v: texKey, how: 'exact' });
          add(d.entriesOfItem, texKey, be.entry);
        }
      }
      delete miIdx.byFullTk;
      delete miIdx.byLeafForm;
    }

    this.matchPool(
      blockEntries,
      blockPool,
      d.groupByForm,
      d.groupByBaseForm,
      d.groupByTokenKey,
      d.groupCands,
      blockPatterns,
      d.groupOf,
      d.entriesOfGroup,
      true,
    );
    this.matchPool(
      itemEntries,
      itemPool,
      d.itemByForm,
      d.itemByBaseForm,
      d.itemByTokenKey,
      d.itemCands,
      itemPatterns,
      d.itemOf,
      d.entriesOfItem,
      false,
    );

    let rootTile = 0, rootItem = 0, rootAny = 0;
    const coreFamCount = new Map<string, number>();
    for (const be of buildEntries) {
      if (!be.entry.family) {
        if (be.entry.kind === 'tile') rootTile++;
        else if (be.entry.kind === 'item') rootItem++;
        else rootAny++;
      } else {
        const cf = coreName(be.familyStr) || be.entry.family;
        coreFamCount.set(cf, (coreFamCount.get(cf) ?? 0) + 1);
      }
    }
    for (const be of buildEntries) {
      const e = be.entry;
      if (!d.groupOf.has(e)) d.groupOf.set(e, null);
      if (!d.itemOf.has(e)) d.itemOf.set(e, null);
      if (!e.family) {
        const rc = e.kind === 'tile' ? rootTile : e.kind === 'item' ? rootItem : rootAny;
        if (rc <= 1 || rc > MAX_ORDINAL_VARIANTS) e.variantTokens = EMPTY_TOKENS;
      } else {
        const fc = d.byFamily.get(e.family)?.length ?? 0;
        const cf = coreName(be.familyStr) || e.family;
        const cc = coreFamCount.get(cf) ?? 0;
        if (fc <= 1 && cc <= 1) e.variantTokens = EMPTY_TOKENS;
      }
    }
    this.domains.set(name, d);
    return d;
  }

  /**
   * Multi-pass domain matching pipeline shared by block groups and item textures:
   *   Pass 1a/1b: Exact name & token-order-invariant match, with clean/directory disambiguation.
   *   Pass 1c: Shared trailing numeric index, generic qualifier, and glued block/item/tile affix fallback.
   *   Pass 1d: Direct en_us display-name match against forms, token keys, and clean subdirectory reps.
   *   Pass 2: Support-ordered learned affix patterns per language family.
   *   Pass 3: Domain-local Soft TF-IDF + English display name iterative peel-off with margin checks.
   *   Pass 4: Subdirectory representative texture fallback for unlinked block entries (e.g. Chisel andesite/andesite).
   */
  private matchPool<T>(
    poolEntries: BuildEntry[],
    poolCands: BuildCand<T>[],
    byForm: Map<string, T[]>,
    byBaseForm: Map<string, T[]>,
    byTokenKey: Map<string, T[]>,
    candOf: Map<T, TexCandidate<T>>,
    patterns: Map<string, [string, string][]>,
    outOf: Map<Entry, Link<T> | null>,
    entriesOfTarget: Map<T, Entry[]>,
    isBlockPool: boolean,
  ): void {
    if (!poolEntries.length || !poolCands.length) return;
    const claimed = new Set<T>();
    for (const be of poolEntries) {
      const pre = outOf.get(be.entry);
      if (pre) claimed.add(pre.v);
    }
    const assign = (be: BuildEntry, target: T, how: MatchHow, claim = true) => {
      outOf.set(be.entry, { v: target, how });
      if (claim) claimed.add(target);
      add(entriesOfTarget, target, be.entry);
    };

    // Pass 1a: Exact normalized forms (plus clean/directory disambiguation when basename collides)
    for (const be of poolEntries) {
      if (outOf.has(be.entry)) continue;
      const same = uniq(be.forms.flatMap((f) => byForm.get(f) ?? []));
      if (same.length === 1) { assign(be, same[0]!, 'exact'); continue; }
      if (same.length > 1) {
        const hint = new Set([...be.familyTokens, ...be.entry.variantTokens, ...be.enTokens]);
        const win = disambiguateByDir(same.map((t) => candOf.get(t)!).filter(Boolean), hint);
        if (win) assign(be, win.val, 'exact');
      }
    }

    // Pass 1b: Order-invariant tokenKey match ("ore_copper" <-> "copper_ore") on remaining entries
    for (const be of poolEntries) {
      if (outOf.has(be.entry) || !be.tokenKeys.length) continue;
      if (uniq(be.forms.flatMap((f) => byForm.get(f) ?? [])).length > 1) continue;
      const allHits = uniq(be.tokenKeys.flatMap((tk) => byTokenKey.get(tk) ?? []));
      const unclaimed = allHits.filter((t) => !claimed.has(t));
      const pool = unclaimed.length ? unclaimed : allHits;
      if (pool.length === 1) assign(be, pool[0]!, 'exact');
      else if (pool.length > 1) {
        const hint = new Set([...be.familyTokens, ...be.entry.variantTokens, ...be.enTokens]);
        const win = disambiguateByDir(pool.map((t) => candOf.get(t)!).filter(Boolean), hint);
        if (win) assign(be, win.val, 'exact');
      }
    }

    // Pass 1c: Trailing numeric, generic qualifier & glued block/item/tile affix fallback
    for (const be of poolEntries) {
      if (outOf.has(be.entry)) continue;
      const cands = uniq([
        ...be.fallbackForms.flatMap((f) => byForm.get(f) ?? []),
        ...be.fallbackForms.flatMap((f) => byBaseForm.get(f) ?? []),
        ...be.forms.flatMap((f) => byBaseForm.get(f) ?? []),
      ]);
      if (!cands.length) continue;
      const clean = preferClean(cands.map((t) => candOf.get(t)!).filter(Boolean));
      if (clean.length === 1) { assign(be, clean[0]!.val, 'pattern', false); continue; }
      const hint = new Set([...be.familyTokens, ...be.entry.variantTokens, ...be.enTokens]);
      const win = disambiguateByDir(clean, hint);
      if (win) assign(be, win.val, 'pattern', false);
    }

    // Mark Pass 1c shared targets claimed before Pass 1d / Pass 2 / Pass 3 so unrelated entries don't steal them
    for (const be of poolEntries) {
      const link = outOf.get(be.entry);
      if (link) claimed.add(link.v);
    }

    // Build per-subdirectory representative index (used by Pass 1d strictly, and Pass 4 for blocks)
    const dirBuckets = new Map<string, { lastDir: string; cands: { cand: TexCandidate<T>; score: number; clean: boolean; namedLikeDir: boolean }[] }>();
    for (const bc of poolCands) {
      if (!bc.dirPath) continue;
      const lastDir = bc.dirPath.split('/').pop()!;
      const dirNorm = norm(lastDir);
      const baseNorm = norm(bc.cand.base);
      const clean = !CTM_JUNK_RE.test(bc.cand.base);
      const namedLikeDir = baseNorm === dirNorm || (dirNorm.length >= 3 && baseNorm.startsWith(dirNorm));
      const faces = typeof bc.cand.val === 'object' && bc.cand.val !== null && 'faces' in bc.cand.val
        ? Object.keys((bc.cand.val as unknown as TextureGroup).faces).length
        : 1;
      let score = faces + (clean ? 8 : 0);
      if (baseNorm === dirNorm) score += 20;
      else if (dirNorm.length >= 3 && baseNorm.startsWith(dirNorm)) score += 10;
      const bucket = dirBuckets.get(bc.dirPath) ?? { lastDir, cands: [] };
      bucket.cands.push({ cand: bc.cand, score, clean, namedLikeDir });
      dirBuckets.set(bc.dirPath, bucket);
    }
    const strictDirReps = new Map<string, TexCandidate<T>[]>();
    const allDirBest = new Map<string, { cand: TexCandidate<T>; score: number }>();
    for (const bucket of dirBuckets.values()) {
      bucket.cands.sort((a, b) => b.score - a.score);
      const top = bucket.cands[0]!;
      const cleanCount = bucket.cands.filter((c) => c.clean).length;
      const dirNorm = norm(bucket.lastDir);
      const dirKeys = uniq([dirNorm, tokenKey(bucket.lastDir), tokenKey(bucket.lastDir, EN_STOP)]).filter((x) => x.length >= 3);
      for (const k of dirKeys) {
        const cur = allDirBest.get(k);
        if (!cur || top.score > cur.score) allDirBest.set(k, { cand: top.cand, score: top.score });
        if (top.clean && (cleanCount === 1 || top.namedLikeDir) && !NOISE_EN_WORDS.has(k)) {
          add(strictDirReps, k, top.cand);
        }
      }
    }

    // Pass 1d: Direct en_us display-name matching (unique across competing unlinked entries, unclaimed targets only)
    const unlinkedEnFormCount = new Map<string, number>();
    const unlinkedEnTkCount = new Map<string, number>();
    for (const be of poolEntries) {
      if (outOf.has(be.entry)) continue;
      for (const f of be.enForms) unlinkedEnFormCount.set(f, (unlinkedEnFormCount.get(f) ?? 0) + 1);
      if (be.enTk) unlinkedEnTkCount.set(be.enTk, (unlinkedEnTkCount.get(be.enTk) ?? 0) + 1);
    }
    for (const be of poolEntries) {
      if (outOf.has(be.entry)) continue;
      const uForms = be.enForms.filter((f) => unlinkedEnFormCount.get(f) === 1);
      const uTk = be.enTk && unlinkedEnTkCount.get(be.enTk) === 1 ? be.enTk : '';
      if (!uForms.length && !uTk) continue;
      const hint = new Set([...be.familyTokens, ...be.entry.variantTokens, ...be.enTokens]);
      if (uForms.length) {
        const formHits = uniq([
          ...uForms.flatMap((f) => byForm.get(f) ?? []),
          ...uForms.flatMap((f) => byBaseForm.get(f) ?? []),
        ]).filter((t) => !claimed.has(t));
        if (formHits.length === 1) { assign(be, formHits[0]!, 'pattern'); continue; }
        if (formHits.length > 1) {
          const win = disambiguateByDir(formHits.map((t) => candOf.get(t)!).filter(Boolean), hint);
          if (win) assign(be, win.val, 'pattern');
          continue;
        }
      }
      if (uTk) {
        const tkHits = (byTokenKey.get(uTk) ?? []).filter((t) => !claimed.has(t));
        if (tkHits.length === 1) { assign(be, tkHits[0]!, 'pattern'); continue; }
        if (tkHits.length > 1) {
          const win = disambiguateByDir(tkHits.map((t) => candOf.get(t)!).filter(Boolean), hint);
          if (win) assign(be, win.val, 'pattern');
          continue;
        }
      }
      const repKeys = uniq([...uForms, ...(uTk ? [uTk] : [])]).filter((k) => k.includes('|') || k.length >= 4);
      const repCands = uniq(repKeys.flatMap((k) => strictDirReps.get(k) ?? [])).filter((c) => !claimed.has(c.val));
      if (repCands.length === 1) { assign(be, repCands[0]!.val, 'pattern'); continue; }
      if (repCands.length > 1) {
        const win = disambiguateByDir(repCands, hint);
        if (win) assign(be, win.val, 'pattern');
      }
    }

    // Pass 2: Ordered learned patterns per family (preferring unclaimed targets first)
    for (const be of poolEntries) {
      if (outOf.has(be.entry)) continue;
      const pats = patterns.get(be.entry.family) ?? [];
      if (!pats.length) continue;
      const v = norm(be.variant);
      if (v.length < 3) continue;
      const matched = uniq(pats.flatMap(([p, s]) => byForm.get(p + v + s) ?? []));
      const unclaimed = matched.filter((t) => !claimed.has(t));
      const pick = unclaimed.length === 1 ? unclaimed : matched.length === 1 ? matched : [];
      if (pick.length === 1) assign(be, pick[0]!, 'pattern');
    }

    // Pass 3: Soft TF-IDF + EnName Iterative Peel-Off
    let remEntries = poolEntries.filter((be) => !outOf.has(be.entry) && (be.allTokens.length > 0 || be.enTokens.length > 0));
    let remCands = poolCands.filter((bc) => !claimed.has(bc.cand.val) && bc.allTokens.length > 0);
    if (remEntries.length && remCands.length && remEntries.length * remCands.length <= 2_000_000) {
      const df = new Map<string, number>();
      const bumpDf = (toks: string[]) => { for (const t of new Set(toks)) df.set(t, (df.get(t) ?? 0) + 1); };
      for (const be of poolEntries) bumpDf([...be.allTokens, ...be.enTokens]);
      for (const bc of poolCands) bumpDf(bc.allTokens);
      const totalDocs = poolEntries.length + poolCands.length;
      const idf = (tok: string) => Math.log((totalDocs + 1) / ((df.get(tok) ?? 0) + 1)) + 1;

      const candVecs = new Map<BuildCand<T>, { w: Map<string, number>; norm: number }>();
      for (const bc of remCands) {
        const w = new Map<string, number>();
        let sq = 0;
        for (const t of bc.allTokens) {
          const val = idf(t);
          w.set(t, val);
          sq += val * val;
        }
        candVecs.set(bc, { w, norm: Math.sqrt(sq) || 1 });
      }

      const entryVec = (be: BuildEntry) => {
        const w = new Map<string, number>();
        for (const t of be.allTokens) w.set(t, idf(t));
        for (const t of be.enTokens) {
          const val = idf(t) * 0.8;
          if (val > (w.get(t) ?? 0)) w.set(t, val);
        }
        let sq = 0;
        for (const val of w.values()) sq += val * val;
        return { w, norm: Math.sqrt(sq) || 1, keySet: new Set(be.allTokens), famSet: new Set(be.familyTokens) };
      };

      for (let round = 0; round < 3 && remEntries.length && remCands.length; round++) {
        const proposals = new Map<BuildCand<T>, { be: BuildEntry; score: number; how: MatchHow }[]>();
        for (const be of remEntries) {
          const ev = entryVec(be);
          let bestCand: BuildCand<T> | null = null;
          let bestScore = 0, secondScore = 0, bestKeyHits = 0;
          for (const bc of remCands) {
            const cv = candVecs.get(bc)!;
            let dot = 0, shared = 0, keyShared = 0;
            for (const [tok, wt] of cv.w) {
              const we = ev.w.get(tok);
              if (!we) continue;
              dot += we * wt;
              shared++;
              if (ev.keySet.has(tok)) keyShared++;
            }
            if (shared === 0) continue;
            let dirBonus = 0;
            for (const dt of bc.cand.dirTokens) if (ev.famSet.has(dt)) { dirBonus = 0.12; break; }
            const score = dot / (ev.norm * cv.norm) + dirBonus;
            if (score > bestScore) { secondScore = bestScore; bestScore = score; bestCand = bc; bestKeyHits = keyShared; }
            else if (score > secondScore) secondScore = score;
          }
          if (bestCand && bestScore >= 0.68 && bestScore - secondScore >= 0.15) {
            const how: MatchHow = bestKeyHits * 2 >= bestCand.allTokens.length ? 'pattern' : 'guess';
            const list = proposals.get(bestCand) ?? [];
            list.push({ be, score: bestScore, how });
            proposals.set(bestCand, list);
          }
        }
        let locked = 0;
        for (const [bc, list] of proposals) {
          list.sort((a, b) => b.score - a.score);
          if (list.length === 1 || list[0]!.score - list[1]!.score >= 0.1) {
            const win = list[0]!;
            assign(win.be, bc.cand.val, win.how);
            locked++;
          }
        }
        if (!locked) break;
        remEntries = remEntries.filter((be) => !outOf.has(be.entry));
        remCands = remCands.filter((bc) => !claimed.has(bc.cand.val));
      }
    }

    // Pass 4: Subdirectory representative texture fallback for unlinked block entries (e.g. Chisel andesite/andesite)
    if (isBlockPool) {
      for (const be of poolEntries) {
        if (outOf.has(be.entry)) continue;
        const vNorm = norm(be.variant);
        const vTk = tokenKey(be.variant);
        const rep = (vNorm.length >= 3 ? allDirBest.get(vNorm) : undefined) ?? (vTk.length >= 3 ? allDirBest.get(vTk) : undefined);
        if (rep && rep.score >= 8) assign(be, rep.cand.val, 'pattern', false);
      }
    }
  }
}
