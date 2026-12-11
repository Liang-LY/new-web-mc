import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { JsonStore } from '../store/persist.js';
import type { ModEntry } from '../forge/fml.js';

export type KnowledgeProvenance = 'user' | 'verified' | 'static_hint' | 'ai_hypothesis' | 'invalidated';

export const PROVENANCE_RANK: Record<KnowledgeProvenance, number> = {
  invalidated: -1,
  ai_hypothesis: 0,
  static_hint: 1,
  verified: 2,
  user: 3,
};

export interface KnowledgeEntry {
  key: string;
  kind: 'block_machine' | 'recipe';
  reg: string;
  meta: number | null;
  teId?: string | null;
  windowType?: string | null;
  containerSlots?: number | null;
  provenance: KnowledgeProvenance;
  modListHash: string;
  failures: number;
  note?: string;
  noDig?: boolean;
  wrenchOnly?: boolean;
  slotRoles?: Record<number, string>;
  recipe?: {
    workbenchType: string;
    inputs: { slot: number; reg: string; meta: number | null }[];
    output: { reg: string; meta: number | null; count: number; nbtHash?: string | null };
  };
  updatedAt: number;
}

export interface StaticRecipeHint {
  id: string;
  source: string;
  packName: string;
  type: string;
  inputs: string[];
  output: { reg: string; meta?: number; count?: number };
}

interface KnowledgeFile {
  entries: KnowledgeEntry[];
}

const modHashCache = new WeakMap<readonly ModEntry[], { len: number; hash: string }>();

export function computeModListHash(mods?: readonly ModEntry[] | null): string {
  if (!mods || mods.length === 0) return 'vanilla';
  const cached = modHashCache.get(mods);
  if (cached && cached.len === mods.length) return cached.hash;
  const norm = [...mods]
    .map((m) => `${m.modid}@${m.version}`)
    .sort()
    .join('\n');
  const hash = crypto.createHash('sha1').update(norm).digest('hex').slice(0, 16);
  modHashCache.set(mods, { len: mods.length, hash });
  return hash;
}

export function makeBlockMachineKey(parts: {
  reg: string;
  meta?: number | null;
  teId?: string | null;
  windowType?: string | null;
  containerSlots?: number | null;
}): string {
  return [
    parts.reg,
    parts.meta ?? '*',
    parts.teId ?? '',
    parts.windowType ?? '',
    parts.containerSlots ?? '',
  ].join('|');
}

export function makeRecipeKey(workbenchType: string, inputs: { slot: number; reg: string; meta?: number | null }[]): string {
  const canonical = [...inputs]
    .sort((a, b) => a.slot - b.slot)
    .map((x) => `${x.slot}=${x.reg}@${x.meta ?? '*'}`)
    .join(',');
  return `recipe|${workbenchType}|${canonical}`;
}

export class KnowledgeStore {
  private store: JsonStore<KnowledgeFile>;
  private entries = new Map<string, KnowledgeEntry>();
  private cleanRuns = new Map<string, number>();
  private staticHintsCache: { sig: string; list: StaticRecipeHint[] } | null = null;

  constructor(private dataDir: string) {
    this.store = new JsonStore<KnowledgeFile>(`${dataDir}/knowledge.json`, () => ({ entries: [] }));
    const loaded = this.store.load();
    for (const e of loaded.entries ?? []) {
      if (e?.key && e.reg && !/^\d+$/.test(e.reg)) {
        this.entries.set(e.key, e);
      }
    }
  }

  private save() {
    this.store.save({ entries: [...this.entries.values()] });
  }

  list(currentModListHash?: string): Array<KnowledgeEntry & { stale?: boolean; effectiveProvenance: KnowledgeProvenance }> {
    const out: Array<KnowledgeEntry & { stale?: boolean; effectiveProvenance: KnowledgeProvenance }> = [];
    for (const e of this.entries.values()) {
      const stale = e.provenance === 'verified' && !!currentModListHash && e.modListHash !== currentModListHash;
      out.push({
        ...e,
        ...(stale ? { stale: true } : {}),
        effectiveProvenance: stale ? 'ai_hypothesis' : e.provenance,
      });
    }
    return out;
  }

  get(key: string, currentModListHash?: string): (KnowledgeEntry & { stale?: boolean; effectiveProvenance: KnowledgeProvenance }) | null {
    const e = this.entries.get(key);
    if (!e) return null;
    const stale = e.provenance === 'verified' && !!currentModListHash && e.modListHash !== currentModListHash;
    return {
      ...e,
      ...(stale ? { stale: true } : {}),
      effectiveProvenance: stale ? 'ai_hypothesis' : e.provenance,
    };
  }

  isProtectedFromDig(reg: string, meta?: number | null, teId?: string | null): boolean {
    for (const e of this.entries.values()) {
      if (e.kind !== 'block_machine' || e.provenance === 'invalidated') continue;
      if (e.reg !== reg) continue;
      if (e.meta !== null && meta !== undefined && meta !== null && e.meta !== meta) continue;
      if (e.teId && teId && e.teId !== teId) continue;
      if (e.noDig || e.wrenchOnly) return true;
    }
    return false;
  }

  /** External MCP write: ONLY allowed to write `ai_hypothesis`, never overrides `user` or `verified`. */
  writeHypothesis(entry: Omit<KnowledgeEntry, 'provenance' | 'failures' | 'updatedAt'>): KnowledgeEntry {
    if (/^\d+$/.test(entry.reg) || /^minecraft:\d+$/.test(entry.reg)) {
      throw new Error('知识库严禁存储数字 ID，请使用命名空间注册名');
    }
    const prev = this.entries.get(entry.key);
    if (prev && PROVENANCE_RANK[prev.provenance] >= PROVENANCE_RANK.verified) {
      throw new Error(`条目「${entry.key}」来源为 ${prev.provenance}，AI 假设不可覆盖`);
    }
    const next: KnowledgeEntry = {
      ...prev,
      ...entry,
      provenance: 'ai_hypothesis',
      failures: prev?.provenance === 'invalidated' ? 0 : (prev?.failures ?? 0),
      updatedAt: Date.now(),
    };
    this.entries.set(entry.key, next);
    this.save();
    return next;
  }

  /** Web/Human authoritative annotation (`user` precedence). */
  setUserEntry(entry: Omit<KnowledgeEntry, 'provenance' | 'failures' | 'updatedAt'>): KnowledgeEntry {
    if (/^\d+$/.test(entry.reg)) {
      throw new Error('知识库严禁存储数字 ID，请使用命名空间注册名');
    }
    const next: KnowledgeEntry = {
      ...entry,
      provenance: 'user',
      failures: 0,
      updatedAt: Date.now(),
    };
    this.entries.set(entry.key, next);
    this.save();
    return next;
  }

  /** Engine-internal ONLY (not directly exposed to LLM): sign verified observations. */
  signVerified(entry: Omit<KnowledgeEntry, 'provenance' | 'failures' | 'updatedAt'>): KnowledgeEntry {
    if (/^\d+$/.test(entry.reg)) {
      throw new Error('知识库严禁存储数字 ID');
    }
    const prev = this.entries.get(entry.key);
    if (prev && prev.provenance === 'user') return prev;
    const next: KnowledgeEntry = {
      ...prev,
      ...entry,
      provenance: 'verified',
      failures: 0,
      updatedAt: Date.now(),
    };
    this.entries.set(entry.key, next);
    this.save();
    return next;
  }

  /** Engine-internal ONLY (not directly exposed to LLM): track consecutive clean runs toward `verified`. */
  recordCleanMachineRun(
    entry: Omit<KnowledgeEntry, 'provenance' | 'failures' | 'updatedAt'>,
    requiredRuns = 2,
  ): { runs: number; verified: boolean; entry?: KnowledgeEntry } {
    const prev = this.entries.get(entry.key);
    if (prev?.provenance === 'user') return { runs: requiredRuns, verified: true, entry: prev };
    const ck = `${entry.key}|${entry.modListHash}`;
    const runs = (this.cleanRuns.get(ck) ?? 0) + 1;
    this.cleanRuns.set(ck, runs);
    if (runs >= requiredRuns) {
      const signed = this.signVerified(entry);
      return { runs, verified: true, entry: signed };
    }
    return { runs, verified: false };
  }

  recordFailure(key: string): KnowledgeEntry | null {
    for (const k of this.cleanRuns.keys()) {
      if (k.startsWith(`${key}|`)) this.cleanRuns.delete(k);
    }
    const prev = this.entries.get(key);
    if (!prev || prev.provenance === 'user') return prev ?? null;
    if (prev.provenance === 'verified') {
      const next: KnowledgeEntry = { ...prev, provenance: 'ai_hypothesis', failures: 1, updatedAt: Date.now() };
      this.entries.set(key, next);
      this.save();
      return next;
    }
    const failures = prev.failures + 1;
    const next: KnowledgeEntry = {
      ...prev,
      failures,
      provenance: failures >= 2 ? 'invalidated' : prev.provenance,
      updatedAt: Date.now(),
    };
    this.entries.set(key, next);
    this.save();
    return next;
  }

  /** Read-only external recipe hints (`static_hint`, marked unverified on current server) from `${dataDir}/knowledge-imports/*.{json,zs}`. */
  externalStaticHints(): StaticRecipeHint[] {
    const dir = path.join(this.dataDir, 'knowledge-imports');
    if (!fs.existsSync(dir)) {
      this.staticHintsCache = null;
      return [];
    }
    let files: string[];
    try {
      files = fs.readdirSync(dir).sort().slice(0, 50);
    } catch {
      this.staticHintsCache = null;
      return [];
    }
    const candidates: { f: string; full: string; size: number; mtime: number }[] = [];
    for (const f of files) {
      if (!/\.(json|zs)$/i.test(f)) continue;
      const full = path.join(dir, f);
      try {
        const st = fs.statSync(full);
        if (!st.isFile() || st.size > 512 * 1024) continue;
        candidates.push({ f, full, size: st.size, mtime: Math.trunc(st.mtimeMs) });
      } catch {
        // ignore transient/unreadable entry
      }
    }
    const sig = candidates.map((c) => `${c.f}:${c.size}:${c.mtime}`).join('|');
    if (this.staticHintsCache && this.staticHintsCache.sig === sig) {
      return this.staticHintsCache.list;
    }

    const out: StaticRecipeHint[] = [];
    const parseToken = (raw: string): { reg: string; meta?: number } | null => {
      const s = raw.trim().replace(/^</, '').replace(/>$/, '');
      if (!s || /^\d+$/.test(s)) return null;
      const parts = s.split(':');
      if (parts.length >= 3 && (/^\d+$/.test(parts[2]!) || parts[2] === '*')) {
        const reg = `${parts[0]}:${parts[1]}`;
        const meta = /^\d+$/.test(parts[2]!) ? Number(parts[2]) : undefined;
        return { reg: reg.slice(0, 128), ...(meta !== undefined ? { meta } : {}) };
      }
      return { reg: s.slice(0, 128) };
    };
    for (const { f, full } of candidates) {
      if (out.length >= 2000) break;
      try {
        if (/\.json$/i.test(f)) {
          const parsed = JSON.parse(fs.readFileSync(full, 'utf8').replace(/^\uFEFF/, '')) as unknown;
          const arr = Array.isArray(parsed) ? parsed : (parsed && typeof parsed === 'object' && Array.isArray((parsed as any).recipes) ? (parsed as any).recipes : []);
          for (let i = 0; i < arr.length && out.length < 2000; i++) {
            const r = arr[i];
            if (!r || typeof r !== 'object') continue;
            const o = r as Record<string, any>;
            const reg = typeof o.output?.reg === 'string' ? o.output.reg.trim().slice(0, 128) : typeof o.output === 'string' ? o.output.trim().slice(0, 128) : '';
            if (!reg || /^\d+$/.test(reg)) continue;
            const inputs = Array.isArray(o.inputs)
              ? o.inputs.filter((x: unknown): x is string => typeof x === 'string' && x.trim().length > 0).map((x: string) => x.trim().slice(0, 120)).slice(0, 16)
              : [];
            out.push({
              id: typeof o.id === 'string' && o.id.trim() ? o.id.trim().slice(0, 128) : `${f}#${i}`,
              source: 'external_json',
              packName: f.slice(0, 120),
              type: typeof o.type === 'string' && o.type.trim() ? o.type.trim().slice(0, 80) : 'external:json',
              inputs,
              output: {
                reg,
                ...(typeof o.output?.meta === 'number' && Number.isInteger(o.output.meta) && o.output.meta >= 0 ? { meta: o.output.meta } : {}),
                ...(typeof o.output?.count === 'number' && Number.isInteger(o.output.count) && o.output.count > 0 ? { count: Math.min(o.output.count, 64) } : {}),
              },
            });
          }
        } else if (/\.zs$/i.test(f)) {
          const text = fs.readFileSync(full, 'utf8')
            .replace(/\/\*[\s\S]*?\*\//g, ' ')
            .replace(/\/\/[^\n]*/g, ' ');
          const statements = text.split(';').slice(0, 2000);
          for (let i = 0; i < statements.length && out.length < 2000; i++) {
            const stmt = statements[i]!;
            const m = /(recipes\.addShaped|recipes\.addShapeless|furnace\.addRecipe)\s*\(([\s\S]+)\)/.exec(stmt);
            if (!m) continue;
            const tokens = [...m[2]!.matchAll(/<([^>\s]+)>/g)].map((x) => x[1]!).slice(0, 12);
            if (tokens.length < 2) continue;
            const outTok = parseToken(tokens[0]!);
            if (!outTok) continue;
            const inputs = tokens.slice(1).map((t) => {
              const p = parseToken(t);
              return p ? (p.meta !== undefined ? `${p.reg}@${p.meta}` : p.reg) : '';
            }).filter(Boolean);
            out.push({
              id: `${f}#${i}`,
              source: 'external_zs',
              packName: f.slice(0, 120),
              type: m[1]!,
              inputs,
              output: outTok,
            });
          }
        }
      } catch {
        // malformed file in knowledge-imports is ignored safely
      }
    }
    this.staticHintsCache = { sig, list: out };
    return out;
  }
}
