// 服务器按 mod 版本拒绝时的处理：把“上报版本”改成服务器要求的值，然后自动重连重试。
// 用户 2026-10-26 明确要求：服务器回 “Requires version 1.5.5 but client has 1.2” 时，
// 就让程序把上报版本改成 1.5.5 并自动再次提交（覆盖旧文档里“不做版本覆盖”的结论）。
//
// 边界（仍然有效）：
// - 只改 FML 握手里上报的版本字符串；不改 jar、不改 jar 内 mcmod.info / 注解缓存、不替换或下载 mod。
// - 每次改写都写 warn 日志，并落到 <dataDir>/mod-version-overrides.json，便于事后核对。
// - minecraft/forge/fml 等平台 modid 不参与改写。
// - 版本号一致不代表 mod 真的兼容：服务器放行后仍可能因为真实实现不同而崩溃或不同步。

import fs from 'node:fs';
import path from 'node:path';
import type { ModEntry } from './fml.js';
import { writeJsonAtomic } from '../store/atomic-json.js';

export interface VersionRequirement {
  /** 服务器报文里的 modid（保留服务器写法） */
  modid: string;
  /** 服务器要求的版本 */
  required: string;
  /** 我们上报的版本 */
  actual: string;
}

/** 平台自身的 modid：改写这些没有意义，也容易把连接搞坏 */
const PROTECTED = new Set(['minecraft', 'forge', 'fml', 'mcp', 'cleanroom', 'mixinbooter', 'mixin', 'java', 'launchwrapper']);

/** 一条拒绝原因：`MagicBees: Requires version 1.0 but client has 1.12.2-kedition-0.1.0.` */
const REQ_RE = /([A-Za-z0-9_.\-]{1,64})\s*:\s*requires\s+(?:an?\s+)?version\s+([^\s,;]{1,64})(?:\s*,?\s*or\s+(?:above|higher|greater|newer))?\s*(?:,)?\s*but\s+(?:the\s+)?client\s+(?:has|is)\s+([^\s,;]{1,64})/gi;

function trimVersion(s: string): string {
  return s.replace(/^[\s"'(\[]+/, '').replace(/[\s"'),;:.\]]+$/, '');
}

/** 从服务器断开文本里提取“要求版本 vs 客户端版本”的条目；非版本类拒绝返回空数组。 */
export function parseVersionRequirements(text: string): VersionRequirement[] {
  const out: VersionRequirement[] = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(REQ_RE)) {
    const modid = (m[1] ?? '').trim();
    const required = trimVersion(m[2] ?? '');
    const actual = trimVersion(m[3] ?? '');
    if (!modid || !required) continue;
    if (PROTECTED.has(modid.toLowerCase())) continue;
    // 未解析的占位符（例如 ${version}）不能当版本用
    if (/[$@]/.test(required)) continue;
    const key = modid.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ modid, required, actual });
  }
  return out;
}

/** 把已记录的覆盖套到握手 mod 列表上（不改入参）。 */
export function applyAdoptedVersions(
  mods: ModEntry[],
  adopted: Record<string, string>,
): { mods: ModEntry[]; applied: { modid: string; from: string; to: string }[] } {
  const byLower = new Map<string, string>();
  for (const [k, v] of Object.entries(adopted)) byLower.set(k.toLowerCase(), v);
  const applied: { modid: string; from: string; to: string }[] = [];
  const out = mods.map((m) => {
    const want = byLower.get(m.modid.toLowerCase());
    if (want === undefined || want === m.version) return m;
    applied.push({ modid: m.modid, from: m.version, to: want });
    return { modid: m.modid, version: want };
  });
  return { mods: out, applied };
}

/** 开关：MC_ADOPT_MOD_VERSIONS=off/0/false/no 时关闭（默认开）。 */
export function adoptEnabled(): boolean {
  const v = (process.env.MC_ADOPT_MOD_VERSIONS ?? 'on').trim().toLowerCase();
  return !(v === 'off' || v === '0' || v === 'false' || v === 'no');
}

function defaultStoreFile(): string {
  const dir = path.resolve(process.env.MC_DATA_DIR || 'data');
  return path.join(dir, 'mod-version-overrides.json');
}

/** 每个实例一份 modid -> 版本 的覆盖表，落盘在 <dataDir>/mod-version-overrides.json。 */
export class ModVersionOverrideStore {
  private data: Record<string, Record<string, string>> = {};

  constructor(private readonly file: string = defaultStoreFile()) {
    this.load();
  }

  private load() {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const clean: Record<string, Record<string, string>> = {};
        for (const [inst, table] of Object.entries(parsed as Record<string, unknown>)) {
          if (!table || typeof table !== 'object' || Array.isArray(table)) continue;
          const row: Record<string, string> = {};
          for (const [modid, version] of Object.entries(table as Record<string, unknown>)) {
            if (typeof version === 'string' && version) row[modid] = version;
          }
          if (Object.keys(row).length) clean[inst] = row;
        }
        this.data = clean;
      }
    } catch {
      this.data = {};
    }
  }

  get(instanceId: string): Record<string, string> {
    return { ...(this.data[instanceId] ?? {}) };
  }

  /** 记录一条覆盖；返回是否真的发生变化（没变化就不会触发重连重试）。 */
  set(instanceId: string, modid: string, version: string): boolean {
    const table = this.data[instanceId] ?? (this.data[instanceId] = {});
    const key = Object.keys(table).find((k) => k.toLowerCase() === modid.toLowerCase()) ?? modid;
    if (table[key] === version) return false;
    table[key] = version;
    return true;
  }

  clear(instanceId: string): void {
    delete this.data[instanceId];
  }

  save(): void {
    writeJsonAtomic(this.file, this.data, 2, true);
  }
}

