// Community Chinese localization sync & versioned zip cache (CFPAOrg / Minecraft-Mod-Language-Package).
// Downloads official CFPA prebuilt packs on explicit user action, caches raw archives per MC version, and trims entries
// strictly to installed mod asset domains (+ vanilla minecraft) so huge packs never pollute ResourceLibrary stats.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import yauzl from 'yauzl';
import { LIMITS } from './importer.js';

export type I18nTargetMc = '1.7.10' | '1.12.2' | '1.20.1';

export interface I18nTargetSpec {
  targetVersion: string;
  zipName: string;
  md5Name: string;
}

export const I18N_TARGETS: Record<I18nTargetMc, I18nTargetSpec> = {
  '1.7.10': { targetVersion: '1.10.2', zipName: 'Minecraft-Mod-Language-Modpack-1-10-2.zip', md5Name: '1.10.2.md5' },
  '1.12.2': { targetVersion: '1.12.2', zipName: 'Minecraft-Mod-Language-Modpack.zip', md5Name: '1.12.2.md5' },
  '1.20.1': { targetVersion: '1.20', zipName: 'Minecraft-Mod-Language-Modpack-1-20.zip', md5Name: '1.20.md5' },
};

export const DEFAULT_I18N_MIRRORS = [
  'https://bmclapi2.bangbang93.com/mirrors/i18n-update-mod/',
  'http://downloader1.meitangdehulu.com:22943/',
  'https://github.com/CFPAOrg/Minecraft-Mod-Language-Package/releases/download/autobuild/',
] as const;

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_I18N_ZIP_BYTES = 64 * 1024 * 1024;
const MD5_TIMEOUT_MS = 8000;
const ZIP_TIMEOUT_MS = 45000;
const TRIM_LANG_RE = /^assets\/([A-Za-z0-9_.-]+)\/lang(?:_[A-Za-z0-9-]+)?\/zh_cn\.(lang|json|properties)$/i;

export interface I18nCacheVersionInfo {
  version: string;
  bytes: number;
  checkedAt: number;
  md5?: string;
}

export interface I18nCacheSummary {
  files: number;
  totalBytes: number;
  versions: I18nCacheVersionInfo[];
}

export interface I18nSyncOptions {
  mcVersion?: string;
  targetDomains: Iterable<string>;
  excludeMods?: Iterable<string>;
  customMirror?: string | null;
  forceRefresh?: boolean;
}

export interface I18nSyncResult {
  mcVersion: I18nTargetMc;
  targetVersion: string;
  zipName: string;
  entries: Map<string, Buffer>;
  matchedModDomains: string[];
  vanillaMatched: boolean;
  excludedCount: number;
  md5?: string;
  fromCache: boolean;
  mirror: string;
  rawZipBytes: number;
  warning?: string;
}

interface CacheMetaEntry {
  md5?: string;
  checkedAt: number;
  mirror?: string;
}

type CacheMetaFile = Record<string, CacheMetaEntry>;

export function resolveI18nTarget(mcVersion?: string): { mcVersion: I18nTargetMc; spec: I18nTargetSpec } {
  const v = (mcVersion ?? '').trim();
  if (v === '1.7.10' || v === '1.12.2' || v === '1.20.1') {
    return { mcVersion: v, spec: I18N_TARGETS[v] };
  }
  return { mcVersion: '1.12.2', spec: I18N_TARGETS['1.12.2'] };
}

export function normalizeMirrorUrl(raw?: string | null): string | null {
  const s = (raw ?? '').trim();
  if (!s) return null;
  if (!/^https?:\/\//i.test(s) || s.length > 300) return null;
  return s.endsWith('/') ? s : `${s}/`;
}

async function fileMd5(file: string): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const h = crypto.createHash('md5');
    const rs = fs.createReadStream(file);
    rs.on('data', (chunk) => h.update(chunk));
    rs.on('error', reject);
    rs.on('end', () => resolve(h.digest('hex')));
  });
}

async function trimZipToDomains(
  zipPath: string,
  targetDomains: ReadonlySet<string>,
  excludeSet: ReadonlySet<string>,
): Promise<{ entries: Map<string, Buffer>; matchedModDomains: string[]; vanillaMatched: boolean; excludedCount: number }> {
  const entries = new Map<string, Buffer>();
  const matchedMods = new Set<string>();
  const excludedMods = new Set<string>();
  let vanillaMatched = false;
  let totalEntries = 0;
  let totalRead = 0;

  await new Promise<void>((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true, validateEntrySizes: true, strictFileNames: false }, (err, zip) => {
      if (err || !zip) return reject(err ?? new Error('无法打开 CFPA 汉化压缩包'));
      zip.on('error', reject);
      zip.on('end', () => resolve());
      zip.on('entry', (entry: yauzl.Entry) => {
        totalEntries++;
        if (totalEntries > LIMITS.maxEntries) {
          zip.close();
          return reject(new Error('CFPA 压缩包条目过多'));
        }
        const name = entry.fileName;
        if (name.includes('..') || name.startsWith('/') || name.includes('\\')) return zip.readEntry();
        const m = TRIM_LANG_RE.exec(name);
        if (!m) return zip.readEntry();
        const dom = m[1]!.toLowerCase();
        if (excludeSet.has(dom)) {
          excludedMods.add(dom);
          return zip.readEntry();
        }
        if (dom !== 'minecraft' && !targetDomains.has(dom)) return zip.readEntry();
        if (entry.uncompressedSize > LIMITS.maxEntryBytes) return zip.readEntry();
        if (entry.compressedSize > 0 && entry.uncompressedSize / entry.compressedSize > LIMITS.maxCompressionRatio) return zip.readEntry();
        zip.openReadStream(entry, (e2, stream) => {
          if (e2 || !stream) return zip.readEntry();
          const chunks: Buffer[] = [];
          let size = 0;
          let over = false;
          stream.on('data', (c: Buffer) => {
            size += c.length;
            totalRead += c.length;
            if (size > LIMITS.maxEntryBytes || totalRead > LIMITS.maxTotalRead) {
              over = true;
              stream.destroy(new Error('超出读取上限'));
              return;
            }
            chunks.push(c);
          });
          stream.on('error', () => {
            if (over) {
              zip.close();
              reject(new Error('CFPA 压缩包裁剪体积超限'));
              return;
            }
            zip.readEntry();
          });
          stream.on('end', () => {
            entries.set(name, Buffer.concat(chunks));
            if (dom === 'minecraft') vanillaMatched = true;
            else matchedMods.add(dom);
            zip.readEntry();
          });
        });
      });
      zip.readEntry();
    });
  });

  return {
    entries,
    matchedModDomains: [...matchedMods].sort(),
    vanillaMatched,
    excludedCount: excludedMods.size,
  };
}

export class I18nSyncService {
  private readonly fetchFn: typeof fetch;
  private readonly defaultMirrors: readonly string[];
  private readonly ttlMs: number;
  private readonly metaPath: string;

  constructor(
    readonly cacheDir: string,
    opts: { fetchImpl?: typeof fetch; mirrors?: readonly string[]; ttlMs?: number } = {},
  ) {
    this.fetchFn = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.defaultMirrors = opts.mirrors?.length ? opts.mirrors : DEFAULT_I18N_MIRRORS;
    this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
    this.metaPath = path.join(cacheDir, 'cache-meta.json');
  }

  private zipPath(spec: I18nTargetSpec): string {
    return path.join(this.cacheDir, `${spec.targetVersion}.zip`);
  }

  private readMeta(): CacheMetaFile {
    try {
      const raw = JSON.parse(fs.readFileSync(this.metaPath, 'utf8'));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
      const out: CacheMetaFile = {};
      for (const [k, v] of Object.entries(raw)) {
        if (!v || typeof v !== 'object') continue;
        const o = v as Partial<CacheMetaEntry>;
        out[k] = {
          ...(typeof o.md5 === 'string' ? { md5: o.md5 } : {}),
          checkedAt: Number(o.checkedAt) || 0,
          ...(typeof o.mirror === 'string' ? { mirror: o.mirror } : {}),
        };
      }
      return out;
    } catch {
      return {};
    }
  }

  private writeMeta(meta: CacheMetaFile): void {
    fs.mkdirSync(this.cacheDir, { recursive: true });
    const tmp = `${this.metaPath}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(meta, null, 2));
    fs.renameSync(tmp, this.metaPath);
  }

  cacheInfo(): I18nCacheSummary {
    const meta = this.readMeta();
    const versions: I18nCacheVersionInfo[] = [];
    let files = 0;
    let totalBytes = 0;
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.cacheDir).filter((f) => f.endsWith('.zip')).sort();
    } catch {
      names = [];
    }
    for (const f of names) {
      try {
        const st = fs.statSync(path.join(this.cacheDir, f));
        if (!st.isFile()) continue;
        const version = f.slice(0, -4);
        const m = meta[version];
        files++;
        totalBytes += st.size;
        versions.push({ version, bytes: st.size, checkedAt: m?.checkedAt ?? st.mtimeMs, ...(m?.md5 ? { md5: m.md5 } : {}) });
      } catch {
        // ignore disappearing entry
      }
    }
    return { files, totalBytes, versions };
  }

  clearCache(): { removedFiles: number; freedBytes: number } {
    let removedFiles = 0;
    let freedBytes = 0;
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(this.cacheDir);
    } catch {
      return { removedFiles: 0, freedBytes: 0 };
    }
    for (const f of entries) {
      if (!f.endsWith('.zip') && f !== 'cache-meta.json' && !f.includes('.tmp-')) continue;
      const full = path.join(this.cacheDir, f);
      try {
        const st = fs.statSync(full);
        if (st.isFile()) {
          fs.rmSync(full, { force: true });
          if (f.endsWith('.zip')) {
            removedFiles++;
            freedBytes += st.size;
          }
        }
      } catch {
        // ignore cleanup errors
      }
    }
    return { removedFiles, freedBytes };
  }

  async sync(opts: I18nSyncOptions): Promise<I18nSyncResult> {
    const { mcVersion, spec } = resolveI18nTarget(opts.mcVersion);
    const cacheFile = this.zipPath(spec);
    const hasLocalCache = (() => {
      try { return fs.statSync(cacheFile).isFile(); } catch { return false; }
    })();
    const meta = this.readMeta();
    const localMeta = meta[spec.targetVersion];
    const custom = normalizeMirrorUrl(opts.customMirror);
    const mirrors = [...new Set([...(custom ? [custom] : []), ...this.defaultMirrors.map((m) => normalizeMirrorUrl(m)).filter((x): x is string => !!x)])];

    const targetDomains = new Set<string>();
    for (const d of opts.targetDomains) {
      const clean = d.trim().toLowerCase();
      if (clean) targetDomains.add(clean);
    }
    const excludeSet = new Set<string>();
    for (const d of opts.excludeMods ?? []) {
      const clean = d.trim().toLowerCase();
      if (clean) excludeSet.add(clean);
    }

    let fromCache = false;
    let mirror = localMeta?.mirror ?? 'local-cache';
    let md5 = localMeta?.md5;
    let warning: string | undefined;

    if (!opts.forceRefresh && hasLocalCache && localMeta && Date.now() - localMeta.checkedAt < this.ttlMs) {
      fromCache = true;
    } else {
      let remoteMd5: string | undefined;
      for (const base of mirrors) {
        try {
          const r = await this.fetchFn(`${base}${spec.md5Name}`, { signal: AbortSignal.timeout(MD5_TIMEOUT_MS) });
          if (!r.ok) continue;
          const m = /[0-9a-f]{32}/i.exec(await r.text());
          if (m) {
            remoteMd5 = m[0].toLowerCase();
            mirror = base;
            break;
          }
        } catch {
          // try next mirror
        }
      }

      if (hasLocalCache && remoteMd5) {
        const localMd5 = localMeta?.md5 ?? (await fileMd5(cacheFile));
        if (localMd5 === remoteMd5) {
          fromCache = true;
          md5 = localMd5;
          meta[spec.targetVersion] = { md5: localMd5, checkedAt: Date.now(), mirror };
          this.writeMeta(meta);
        }
      }

      if (!fromCache) {
        let downloaded = false;
        const errors: string[] = [];
        const tmpFile = `${cacheFile}.tmp-${process.pid}-${Date.now()}`;
        fs.mkdirSync(this.cacheDir, { recursive: true });
        for (const base of mirrors) {
          try {
            await this.downloadZip(`${base}${spec.zipName}`, tmpFile);
            const actualMd5 = await fileMd5(tmpFile);
            if (remoteMd5 && actualMd5 !== remoteMd5) {
              throw new Error(`MD5 不匹配（期望 ${remoteMd5.slice(0, 8)}，实际 ${actualMd5.slice(0, 8)}）`);
            }
            fs.renameSync(tmpFile, cacheFile);
            md5 = actualMd5;
            mirror = base;
            meta[spec.targetVersion] = { md5: actualMd5, checkedAt: Date.now(), mirror };
            this.writeMeta(meta);
            downloaded = true;
            break;
          } catch (e) {
            try { fs.rmSync(tmpFile, { force: true }); } catch { /* ignore */ }
            errors.push(`${base}: ${(e as Error).message}`);
          }
        }
        if (!downloaded) {
          if (hasLocalCache) {
            fromCache = true;
            mirror = localMeta?.mirror ?? 'local-cache';
            warning = `在线拉取失败，已降级使用本地缓存（${errors[0] ?? '网络不可达'}）`;
          } else {
            throw new Error(`无法从 CFPA 镜像下载汉化包（${errors.slice(0, 2).join('；')}）`);
          }
        }
      }
    }

    const rawZipBytes = fs.statSync(cacheFile).size;
    const trimmed = await trimZipToDomains(cacheFile, targetDomains, excludeSet);
    return {
      mcVersion,
      targetVersion: spec.targetVersion,
      zipName: spec.zipName,
      ...trimmed,
      ...(md5 ? { md5 } : {}),
      fromCache,
      mirror,
      rawZipBytes,
      ...(warning ? { warning } : {}),
    };
  }

  private async downloadZip(url: string, dest: string): Promise<void> {
    const res = await this.fetchFn(url, { signal: AbortSignal.timeout(ZIP_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (!res.body) {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > MAX_I18N_ZIP_BYTES) throw new Error('下载文件超过 64MB 上限');
      fs.writeFileSync(dest, buf);
      return;
    }
    const reader = res.body.getReader();
    const out = fs.createWriteStream(dest);
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > MAX_I18N_ZIP_BYTES) throw new Error('下载文件超过 64MB 上限');
          await new Promise<void>((resolve, reject) => {
            out.write(Buffer.from(value.buffer, value.byteOffset, value.byteLength), (err) => (err ? reject(err) : resolve()));
          });
        }
      }
      await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
    } catch (e) {
      out.destroy();
      try { await reader.cancel(); } catch { /* ignore */ }
      throw e;
    }
  }
}
