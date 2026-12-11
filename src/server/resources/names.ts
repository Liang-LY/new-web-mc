// Display names from imported lang files (zh_cn preferred, en_us otherwise), for items and blocks.
//
// Vanilla: a generated table (vanilla-lang-keys.json: registry name + metadata -> translation KEY, no game text)
//   is looked up in the imported lang files. The Chinese names therefore need the vanilla zh_cn.lang imported by the
//   user (it is not inside the game jars); without it the English minecraft-data names stay.
// Mods: no mod-specific tables (standing rule). The translation key of a mod item is chosen by the mod's code, so it
//   is found generically from the registry name only:
//     1. exact common forms: item.<ns>.<path>.name, tile.<ns>.<path>.name, item.<ns>:<path>.name, item.<path>.name ...
//     2. otherwise a key item.<X>.name / tile.<X>.name whose X equals the path ignoring case and "_"/"." (e.g.
//        mekanism:enrichedalloy -> item.EnrichedAlloy.name), only if that gives exactly one distinct name.
//   Items that are one registry entry with many metadata variants (e.g. a mod's "machineblock" with keys
//   tile.MachineBlock.<Variant>.name) cannot be resolved without the mod's code. When the resolver has the profile's
//   matcher (round 27, modMatch.ts), such entries and names that only correlate (item.ironchest:IRONGOLD for
//   IronChest:ironGoldUpgrade) are matched automatically; metadata variants by lang-file order are marked 'guess'.
//   The user's manual look of a block also gives its name (the lang key linked to the chosen textures).
import { createRequire } from 'node:module';
import type { MatchHow, ModMatcher } from './modMatch.js';

const require = createRequire(import.meta.url);
type KeyEntry = string | Record<string, string>;
const TABLE = require('./vanilla-lang-keys.json') as { items: Record<string, KeyEntry>; blocks: Record<string, KeyEntry> };
const VANILLA_KEYS: ReadonlySet<string> = (() => {
  const s = new Set<string>();
  const addKey = (part: string) => {
    if (!part) return;
    s.add(part);
    if (part.startsWith('tile.')) s.add(`item.${part.slice(5)}`);
    else if (part.startsWith('item.')) s.add(`tile.${part.slice(5)}`);
  };
  const add = (e: KeyEntry) => {
    const vals = typeof e === 'string' ? [e] : Object.values(e);
    for (const v of vals) for (const part of v.split('|')) addKey(part);
  };
  for (const [reg, e] of Object.entries(TABLE.items)) { add(e); s.add(`item.${reg}.name`); s.add(`tile.${reg}.name`); }
  for (const [reg, e] of Object.entries(TABLE.blocks)) { add(e); s.add(`item.${reg}.name`); s.add(`tile.${reg}.name`); }
  return s;
})();

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const hasCjk = (s: string) => /[\u4e00-\u9fff]/.test(s);
/** 1.7.10 vanilla registry names that differ from the 1.12.2 names of the key table (Forge 1.7.10 "cooked_fished") */
export const VANILLA_1710_ALIASES: Record<string, string> = { cooked_fished: 'cooked_fish' };
/** how a mod name was found: an exact lang key, the user's manual look, or automatic matching (modMatch.ts) */
export type NameHow = 'lang' | 'manual' | MatchHow;

/** "a|b" = name a with description b (music discs): "音乐唱片（C418 - cat）" */
function tr(lang: Map<string, string>, key: string): string | null {
  const [a, b] = key.split('|');
  const x = lang.get(a!);
  if (!x) return null;
  const y = b ? lang.get(b) : undefined;
  return y ? `${x}（${y}）` : x;
}

/** key for the first matching meta, then the default ("*"), meta 0, or the one key all metas share */
function pick(e: KeyEntry, metas: number[]): string | undefined {
  if (typeof e === 'string') return e;
  for (const m of metas) { const k = e[String(m)]; if (k) return k; }
  if (e['*']) return e['*'];
  if (e['0']) return e['0'];
  const vals = new Set(Object.values(e));
  return vals.size === 1 ? [...vals][0] : undefined;
}

export class NameResolver {
  /** normalised X of item.<X>.name / tile.<X>.name -> keys (built on first use) */
  private index: Map<string, string[]> | null = null;
  private cache = new Map<string, { name: string; key: string } | null>();

  constructor(readonly lang: Map<string, string>, readonly matcher: ModMatcher | null = null) {}

  /** vanilla item/block item (name without "minecraft:") */
  vanillaItem(name: string, damage: number): string | null {
    name = VANILLA_1710_ALIASES[name] ?? name;
    const flat = this.lang.get(`item.minecraft.${name}`) ?? this.lang.get(`block.minecraft.${name}`);
    if (flat && hasCjk(flat)) return flat;
    const e = TABLE.items[name] ?? TABLE.blocks[name];
    const k = e ? pick(e, [damage]) : undefined;
    const legacy = k ? tr(this.lang, k) : null;
    if (legacy && hasCjk(legacy)) return legacy;
    return flat ?? legacy;
  }

  /** vanilla block state (meta also carries orientation bits: try meta, meta&7, meta&3, then the default) */
  vanillaBlock(name: string, meta: number): string | null {
    name = VANILLA_1710_ALIASES[name] ?? name;
    const flat = this.lang.get(`block.minecraft.${name}`) ?? this.lang.get(`item.minecraft.${name}`);
    if (flat && hasCjk(flat)) return flat;
    const e = TABLE.blocks[name] ?? TABLE.items[name];
    const k = e ? pick(e, [meta, meta & 7, meta & 3]) : undefined;
    const legacy = k ? tr(this.lang, k) : null;
    if (legacy && hasCjk(legacy)) return legacy;
    return flat ?? legacy;
  }

  /** block state name. The block registry gives vanilla names WITHOUT "minecraft:" (e.g. "stone"), mods "ns:path" */
  blockInfo(reg: string, meta: number): { name: string; how: NameHow } | null {
    if (!reg.includes(':') || reg.startsWith('minecraft:')) {
      const n = this.vanillaBlock(reg.replace(/^minecraft:/, ''), meta);
      return n ? { name: n, how: 'lang' } : null;
    }
    return this.modInfo(reg, 'block', meta);
  }

  /** mod item or block by registry name ("ns:path"); meta: its metadata (null = none); null = no name found */
  mod(reg: string, kind: 'item' | 'block' = 'item', meta: number | null = null): string | null {
    return this.modInfo(reg, kind, meta)?.name ?? null;
  }

  /** mod name + how it was found: exact lang key first, then the user's manual look, then automatic matching */
  modInfo(reg: string, kind: 'item' | 'block' = 'item', meta: number | null = null): { name: string; how: NameHow } | null {
    const r = this.modInfoWithKey(reg, kind, meta);
    return r ? { name: r.name, how: r.how } : null;
  }

  /** Same as modInfo, additionally exposing the resolved lang key when available for bilingual lookups */
  modInfoWithKey(reg: string, kind: 'item' | 'block' = 'item', meta: number | null = null): { name: string; how: NameHow; key?: string } | null {
    const ck = `${kind}|${reg}`;
    let r = this.cache.get(ck);
    if (r === undefined) {
      r = this.findMod(reg, kind);
      if (this.cache.size < 20000) this.cache.set(ck, r);
    }
    if (r) {
      if (!hasCjk(r.name)) {
        const zh = this.crossVersionZh(r.key);
        if (zh) return { name: zh, how: 'lang', key: r.key };
      }
      return { name: r.name, how: 'lang', key: r.key };
    }
    if (!this.matcher || !reg.includes(':') || reg.startsWith('minecraft:')) return null;
    const manual = meta !== null ? this.matcher.manualName(reg, meta) : null;
    if (manual) return { name: manual, how: 'manual' };
    const a = this.matcher.match(reg, meta, kind);
    if (!a?.name) return null;
    if (!hasCjk(a.name) && a.key) {
      const zh = this.crossVersionZh(a.key);
      if (zh) return { name: zh, how: a.how, key: a.key };
    }
    return { name: a.name, how: a.how, ...(a.key ? { key: a.key } : {}) };
  }

  private crossVersionZh(key: string): string | null {
    const cands: string[] = [];
    const leg = /^(tile|block|item)\.(.+)\.name$/i.exec(key);
    if (leg) {
      const prefix = leg[1]!.toLowerCase() === 'item' ? 'item' : 'block';
      const split = /^([a-z0-9_-]+)[:.](.+)$/i.exec(leg[2]!);
      if (split) {
        const dom = split[1]!.toLowerCase();
        const rest = split[2]!;
        cands.push(`${prefix}.${dom}.${rest}`, `${prefix}.${dom}.${rest.toLowerCase()}`);
      }
    } else {
      const flat = /^(block|item)\.([a-z0-9_-]+)\.([a-z0-9_./-]+)$/i.exec(key);
      if (flat) {
        const isItem = flat[1]!.toLowerCase() === 'item';
        const dom = flat[2]!.toLowerCase();
        const rest = flat[3]!;
        const prefixes = isItem ? ['item'] : ['tile', 'block'];
        for (const t of prefixes) cands.push(`${t}.${dom}.${rest}.name`, `${t}.${dom}:${rest}.name`);
      }
    }
    for (const k of cands) {
      const v = this.lang.get(k);
      if (v && hasCjk(v)) return v;
    }
    return null;
  }

  private findMod(reg: string, kind: 'item' | 'block'): { name: string; key: string } | null {
    const i = reg.indexOf(':');
    if (i <= 0) return null;
    const ns = reg.slice(0, i), p = reg.slice(i + 1);
    const first = kind === 'item' ? ['item', 'tile', 'block'] : ['tile', 'block', 'item'];
    let firstHit: { name: string; key: string } | null = null;
    const nsL = ns.toLowerCase(), pL = p.toLowerCase();
    for (const t of first) {
      const cKeys = [`${t}.${ns}.${p}`, `${t}.${ns}.${p}.name`, `${t}.${ns}:${p}.name`, `${t}.${ns}_${p}.name`, `${t}.${p}.name`];
      if (nsL !== ns || pL !== p) cKeys.push(`${t}.${nsL}.${pL}`, `${t}.${nsL}.${pL}.name`, `${t}.${nsL}:${pL}.name`, `${t}.${nsL}_${pL}.name`, `${t}.${pL}.name`);
      for (const k of cKeys) {
        if (k === `${t}.${p}.name` && VANILLA_KEYS.has(k)) continue;
        const v = this.lang.get(k);
        if (!v) continue;
        if (hasCjk(v)) return { name: v, key: k };
        if (!firstHit) firstHit = { name: v, key: k };
      }
    }
    const idx = this.buildIndex();
    const cands = [
      ...(idx.get(norm(p)) ?? []).filter((k) => !VANILLA_KEYS.has(k)),
      ...(idx.get(norm(ns + p)) ?? []),
    ];
    if (!firstHit && !cands.length) return null;
    if (firstHit && hasCjk(firstHit.name)) return firstHit;
    if (firstHit) {
      for (const k of cands) {
        const v = this.lang.get(k);
        if (v && hasCjk(v)) return { name: v, key: k };
      }
      return firstHit;
    }
    const byName = new Map<string, string>();
    for (const k of cands) {
      const v = this.lang.get(k);
      if (v && !byName.has(v)) byName.set(v, k);
    }
    if (byName.size === 1) {
      const [name, key] = [...byName.entries()][0]!;
      return { name, key };
    }
    // several mods/forms: prefer the item/tile form matching the kind, if that alone is unambiguous
    const prefByName = new Map<string, string>();
    for (const k of cands) {
      if (!k.startsWith(first[0]! + '.')) continue;
      const v = this.lang.get(k);
      if (v && !prefByName.has(v)) prefByName.set(v, k);
    }
    if (prefByName.size === 1) {
      const [name, key] = [...prefByName.entries()][0]!;
      return { name, key };
    }
    return null;
  }

  private buildIndex() {
    if (this.index) return this.index;
    const idx = new Map<string, string[]>();
    const nonName = /\.(desc|tooltip|lore|info|subtitle|message|title)$/i;
    for (const k of this.lang.keys()) {
      const m = /^(item|tile|block)\.(.+)\.name$/i.exec(k);
      if (m) {
        const n = norm(m[2]!);
        const a = idx.get(n);
        if (a) a.push(k); else idx.set(n, [k]);
        continue;
      }
      const f = /^(item|block)\.([a-z0-9_.-]+)\.([a-z0-9_./-]+)$/i.exec(k);
      if (f && f[2] !== 'minecraft' && !nonName.test(k)) {
        const n = norm(f[2]! + f[3]!);
        if (n) {
          const a = idx.get(n);
          if (a) a.push(k); else idx.set(n, [k]);
        }
      }
    }
    return (this.index = idx);
  }
}

/** true when the vanilla Chinese lang file is part of the imported resources */
export function hasVanillaChinese(lang: Map<string, string>): boolean {
  const v = lang.get('item.ingotIron.name') ?? lang.get('item.minecraft.iron_ingot');
  return !!v && /[\u4e00-\u9fff]/.test(v);
}
