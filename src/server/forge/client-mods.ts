import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import yauzl from 'yauzl';
import type { ModEntry } from './fml.js';
import { parseModAnnotationClassFile } from './mod-annotations.js';
import { isUsableFmlRuntimeLog, parseFmlRuntimeModList, runtimeLogExpiresAt } from './runtime-modlist.js';
import { versionSpecOf } from '../../shared/versions.js';

/** mcmod.info 常含未转义的控制字符（JSON 非法）。去掉 BOM，并把控制字符换成空格后再解析。 */
export function parseMcmodJson(text: string): unknown {
  const clean = text.replace(/^\uFEFF/, '').replace(/[\u0000-\u001f]/g, ' ');
  try {
    return JSON.parse(clean);
  } catch (err) {
    // 部分作者手写的 mcmod.info 不是合法 JSON（例如 authorList 里有未加引号的值）：退回到逐字段抽取。
    const field = (key: string): string | undefined => {
      const m = clean.match(new RegExp('"' + key + '"\\s*:\\s*"([^"]*)"'));
      return m ? m[1] : undefined;
    };
    const modid = field('modid');
    if (!modid) throw err;
    return [{ modid, name: field('name'), version: field('version'), mcversion: field('mcversion') }];
  }
}

const MAX_MOD_JARS = 1500;
const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;
const MAX_METADATA_BYTES = 64 * 1024;
const MAX_FML_ANNOTATION_CACHE_BYTES = 8 * 1024 * 1024;
const MAX_FML_ANNOTATION_CACHE_ENTRIES = 32;
const MAX_CLASS_ENTRY_BYTES = 4 * 1024 * 1024;
const MAX_CLASS_SCAN_BYTES_PER_JAR = 32 * 1024 * 1024;
const MAX_CLASS_SCAN_ENTRIES_PER_JAR = 20000;
const FML_MOD_ANNOTATIONS = new Set([
  'Lnet/minecraftforge/fml/common/Mod;',
  'Lcpw/mods/fml/common/Mod;',
]);
const MOD_ID_RE = /^[A-Za-z0-9_.|-]{1,64}$/;

export interface ClientModScan {
  mods: ModEntry[];
  source: 'runtime-log' | 'jar-metadata';
  directory: string;
  forgeVersion: string;
  jarsScanned: number;
  jarsWithoutMetadata: number;
  invalidJars: number;
  ignoredSmallFiles: number;
  placeholderVersions: number;
  /** 命中扫描缓存（目录内容未变化，跳过了 JAR 解包） */
  fromCache?: boolean;
  runtimeExpiresAt?: number;
}

export function parseForgeVersionFromManifest(bytes: Buffer): string | null {
  const text = bytes.toString('utf8').replace(/\r?\n[ \t]/g, '');
  const attrs = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    attrs.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
  }
  const version = attrs.get('implementation-version') ?? attrs.get('specification-version') ?? '';
  return /^\d+(?:\.\d+)+(?:[-+A-Za-z0-9_.]*)?$/.test(version) ? version : null;
}

/** Parse META-INF/mods.toml (Forge 1.13+ / 1.20.1) for [[mods]] modId and version entries without executing code. */
function stripTomlComment(rawLine: string): string {
  let quote: '"' | "'" | null = null;
  let esc = false;
  for (let i = 0; i < rawLine.length; i++) {
    const ch = rawLine[i]!;
    if (esc) { esc = false; continue; }
    if (quote === '"' && ch === '\\') { esc = true; continue; }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '#') return rawLine.slice(0, i);
  }
  return rawLine;
}

export function parseModsToml(bytes: Buffer, manifestVersion?: string | null): ModEntry[] {
  const text = bytes.toString('utf8').replace(/^\uFEFF/, '');
  const mods: ModEntry[] = [];
  let inModSection = false;
  let curId = '';
  let curVer = '';
  let multiQuote: '"""' | "'''" | null = null;
  const flush = () => {
    if (curId && MOD_ID_RE.test(curId)) {
      let v = curVer;
      if (v === '${file.jarVersion}' && manifestVersion) v = manifestVersion;
      mods.push({ modid: curId, version: v.slice(0, 256) });
    }
    curId = '';
    curVer = '';
  };
  for (const rawLine of text.split(/\r?\n/)) {
    if (multiQuote) {
      const endIdx = rawLine.indexOf(multiQuote);
      if (endIdx >= 0) multiQuote = null;
      continue;
    }
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    if (line.startsWith('[')) {
      if (inModSection) flush();
      inModSection = line === '[[mods]]';
      continue;
    }
    if (!inModSection) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const rawVal = line.slice(eq + 1).trim();
    if (rawVal.startsWith('"""') || rawVal.startsWith("'''")) {
      const delim = rawVal.slice(0, 3) as '"""' | "'''";
      const rest = rawVal.slice(3);
      if (!rest.includes(delim)) multiQuote = delim;
      continue;
    }
    const m = /^(['"])(.*)\1$/.exec(rawVal);
    const val = m ? m[2]! : rawVal;
    if (key === 'modId') curId = val.trim();
    else if (key === 'version') curVer = val.trim();
  }
  if (inModSection) flush();
  return mods.slice(0, 256);
}

export function parseMcmodInfo(bytes: Buffer): ModEntry[] {
  let value: unknown;
  try {
    value = parseMcmodJson(bytes.toString('utf8'));
  } catch {
    throw new Error('mcmod.info 不是有效 JSON');
  }
  const list = Array.isArray(value) ? value
    : value && typeof value === 'object' && Array.isArray((value as { modList?: unknown }).modList)
      ? (value as { modList: unknown[] }).modList
      : value && typeof value === 'object' && typeof (value as { modid?: unknown }).modid === 'string' ? [value] : [];
  const mods: ModEntry[] = [];
  for (const raw of list.slice(0, 256)) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as { modid?: unknown; version?: unknown };
    if (typeof item.modid !== 'string' || !MOD_ID_RE.test(item.modid)) continue;
    const version = typeof item.version === 'string' || typeof item.version === 'number' ? String(item.version) : '';
    mods.push({ modid: item.modid, version: version.slice(0, 256) });
  }
  return mods;
}

/** Read Forge's cached @Mod annotation values, which define the runtime ModContainer id/version. */
export function parseFmlAnnotationCache(bytes: Buffer): ModEntry[] {
  let value: unknown;
  try {
    value = parseMcmodJson(bytes.toString('utf8'));
  } catch {
    throw new Error('fml_cache_annotation.json 不是有效 JSON');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  const mods: ModEntry[] = [];
  for (const cachedClass of Object.values(value as Record<string, unknown>)) {
    if (!cachedClass || typeof cachedClass !== 'object') continue;
    const annotations = (cachedClass as { annotations?: unknown }).annotations;
    if (!Array.isArray(annotations)) continue;
    for (const raw of annotations) {
      if (!raw || typeof raw !== 'object') continue;
      const annotation = raw as { name?: unknown; values?: unknown };
      if (typeof annotation.name !== 'string' || !FML_MOD_ANNOTATIONS.has(annotation.name) || !annotation.values || typeof annotation.values !== 'object') continue;
      const values = annotation.values as Record<string, unknown>;
      const modid = values.modid && typeof values.modid === 'object'
        ? (values.modid as { value?: unknown }).value : undefined;
      const rawVersion = values.version && typeof values.version === 'object'
        ? (values.version as { value?: unknown }).value : undefined;
      if (typeof modid !== 'string' || !MOD_ID_RE.test(modid)) continue;
      const version = typeof rawVersion === 'string' || typeof rawVersion === 'number' ? String(rawVersion) : '';
      mods.push({ modid, version: version.slice(0, 256) });
      if (mods.length >= 512) return mods;
    }
  }
  return mods;
}

/** Keep metadata-only containers from multi-mod JARs, while preferring non-empty @Mod versions. */
export function mergeFmlAnnotationAndMetadata(annotations: ModEntry[], metadata: ModEntry[]): ModEntry[] {
  const mods = new Map<string, ModEntry>();
  for (const mod of metadata) {
    const key = mod.modid.toLowerCase();
    if (!mods.has(key)) mods.set(key, mod);
  }
  for (const mod of annotations) {
    const key = mod.modid.toLowerCase();
    const fallback = mods.get(key);
    mods.set(key, { modid: mod.modid, version: mod.version || fallback?.version || '' });
  }
  return [...mods.values()];
}

/** Accept a pack root, .minecraft root, mods directory, or its versioned subdirectory. */
export function resolveClientModDirectory(input: string, mcVersion = '1.12.2'): string {
  const root = path.resolve(input.trim());
  const base = path.basename(root).toLowerCase();
  const isVersionedCache = (base === '1.12.2' || base === '1.20.1' || base === mcVersion.toLowerCase())
    && path.basename(path.dirname(root)).toLowerCase() === 'mods';
  const candidates = [
    ...(isVersionedCache ? [path.dirname(root)] : []),
    root,
    path.join(root, '.minecraft', 'mods'),
    path.join(root, 'mods'),
    path.join(root, 'mods', mcVersion),
    path.join(root, '.minecraft', 'mods', mcVersion),
    path.join(root, 'mods', '1.12.2'),
    path.join(root, '.minecraft', 'mods', '1.12.2'),
    path.join(root, 'mods', '1.20.1'),
    path.join(root, '.minecraft', 'mods', '1.20.1'),
    path.join(root, mcVersion),
  ];
  for (const candidate of [...new Set(candidates)]) {
    try {
      if (!fs.statSync(candidate).isDirectory()) continue;
      if (fs.readdirSync(candidate, { withFileTypes: true }).some((e) => e.isFile() && e.name.toLowerCase().endsWith('.jar'))) return candidate;
    } catch { /* try the next conventional layout */ }
  }
  throw new Error('找不到客户端 Mods 目录；请填写整合包根目录、.minecraft/mods 或对应版本子目录');
}

function readZipEntry(file: string, target: string, maxBytes: number): Promise<{ bytes: Buffer | null; invalid: boolean }> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (bytes: Buffer | null, invalid = false) => {
      if (settled) return;
      settled = true;
      resolve({ bytes, invalid });
    };
    yauzl.open(file, { lazyEntries: true, validateEntrySizes: true, strictFileNames: false }, (err, zip) => {
      if (err || !zip) return finish(null, true);
      zip.on('error', () => finish(null, true));
      zip.on('end', () => finish(null));
      zip.on('entry', (entry) => {
        if (entry.fileName.replace(/\\/g, '/') !== target) return zip.readEntry();
        if (entry.uncompressedSize > maxBytes) {
          zip.close();
          return finish(null, true);
        }
        zip.openReadStream(entry, (streamError, stream) => {
          if (streamError || !stream) { zip.close(); return finish(null, true); }
          const chunks: Buffer[] = [];
          let size = 0;
          stream.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > maxBytes) stream.destroy(new Error('metadata size limit'));
            else chunks.push(chunk);
          });
          stream.on('error', () => { zip.close(); finish(null, true); });
          stream.on('end', () => { zip.close(); finish(Buffer.concat(chunks)); });
        });
      });
      zip.readEntry();
    });
  });
}

interface JarCentralDir {
  zip: yauzl.ZipFile;
  fmlCaches: yauzl.Entry[];
  mcmod: yauzl.Entry | null;
  modsToml: yauzl.Entry | null;
  manifest: yauzl.Entry | null;
  classes: yauzl.Entry[];
}

function openJarCentralDir(file: string): Promise<JarCentralDir | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (res: JarCentralDir | null) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    yauzl.open(file, { lazyEntries: true, autoClose: false, validateEntrySizes: true, strictFileNames: false }, (err, zip) => {
      if (err || !zip) return finish(null);
      const fmlCaches: yauzl.Entry[] = [];
      let fmlCacheBytes = 0;
      let stopFmlCache = false;
      let mcmod: yauzl.Entry | null = null;
      let modsToml: yauzl.Entry | null = null;
      let manifest: yauzl.Entry | null = null;
      const classes: yauzl.Entry[] = [];
      let classEntries = 0;
      let classBytes = 0;
      let stopClasses = false;
      zip.on('error', () => {
        try { zip.close(); } catch { /* ignore */ }
        finish(null);
      });
      zip.on('end', () => finish({ zip, fmlCaches, mcmod, modsToml, manifest, classes }));
      zip.on('entry', (entry) => {
        const normName = entry.fileName.replace(/\\/g, '/');
        const lower = normName.toLowerCase();
        if (!stopFmlCache && lower === 'meta-inf/fml_cache_annotation.json') {
          if (fmlCaches.length >= MAX_FML_ANNOTATION_CACHE_ENTRIES
            || entry.uncompressedSize > MAX_FML_ANNOTATION_CACHE_BYTES - fmlCacheBytes) {
            stopFmlCache = true;
          } else {
            fmlCacheBytes += entry.uncompressedSize;
            fmlCaches.push(entry);
          }
        } else if (!mcmod && normName === 'mcmod.info') {
          mcmod = entry;
        } else if (!modsToml && normName === 'META-INF/mods.toml') {
          modsToml = entry;
        } else if (!manifest && normName === 'META-INF/MANIFEST.MF') {
          manifest = entry;
        } else if (!stopClasses && lower.endsWith('.class')) {
          classEntries++;
          if (classEntries > MAX_CLASS_SCAN_ENTRIES_PER_JAR || classBytes + entry.uncompressedSize > MAX_CLASS_SCAN_BYTES_PER_JAR) {
            stopClasses = true;
          } else if (entry.uncompressedSize <= MAX_CLASS_ENTRY_BYTES) {
            classBytes += entry.uncompressedSize;
            classes.push(entry);
          }
        }
        zip.readEntry();
      });
      zip.readEntry();
    });
  });
}

function readZipStreamBytes(zip: yauzl.ZipFile, entry: yauzl.Entry | null, maxBytes: number): Promise<{ bytes: Buffer | null; invalid: boolean }> {
  if (!entry) return Promise.resolve({ bytes: null, invalid: false });
  if (entry.uncompressedSize > maxBytes) return Promise.resolve({ bytes: null, invalid: true });
  return new Promise((resolve) => {
    let settled = false;
    const finish = (bytes: Buffer | null, invalid = false) => {
      if (settled) return;
      settled = true;
      resolve({ bytes, invalid });
    };
    zip.openReadStream(entry, (streamError, stream) => {
      if (streamError || !stream) return finish(null, true);
      const chunks: Buffer[] = [];
      let size = 0;
      stream.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) stream.destroy(new Error('entry size limit'));
        else chunks.push(chunk);
      });
      stream.on('error', () => finish(null, true));
      stream.on('end', () => finish(Buffer.concat(chunks), false));
    });
  });
}

export async function readJarMods(file: string, mcVersion = '1.12.2'): Promise<{ mods: ModEntry[]; hasMetadata: boolean; invalid: boolean }> {
  const cd = await openJarCentralDir(file);
  if (!cd) return { mods: [], hasMetadata: false, invalid: true };
  try {
    const readTomlMods = async (): Promise<ModEntry[]> => {
      if (!cd.modsToml) return [];
      const tomlRes = await readZipStreamBytes(cd.zip, cd.modsToml, MAX_METADATA_BYTES);
      if (!tomlRes.bytes) return [];
      const mf = await readZipStreamBytes(cd.zip, cd.manifest, MAX_METADATA_BYTES);
      const jarVer = mf.bytes ? parseForgeVersionFromManifest(mf.bytes) : null;
      return parseModsToml(tomlRes.bytes, jarVer);
    };

    const isFml3 = versionSpecOf(mcVersion).forgeHandshake === 'fml3';
    // Guardrail 5: Short-circuit mods.toml ONLY on FML3 (1.20.1); 1.12.2 always preserves @Mod / fml_cache_annotation.json > mcmod.info > mods.toml.
    let triedToml = false;
    if (cd.modsToml && isFml3) {
      triedToml = true;
      const tomlMods = await readTomlMods();
      if (tomlMods.length) return { mods: tomlMods, hasMetadata: true, invalid: false };
    }

    const cachedEntries: Buffer[] = [];
    let totalCacheBytes = 0;
    for (const ce of cd.fmlCaches) {
      const remaining = MAX_FML_ANNOTATION_CACHE_BYTES - totalCacheBytes;
      if (remaining <= 0) break;
      const res = await readZipStreamBytes(cd.zip, ce, remaining);
      if (res.invalid) break;
      if (res.bytes) {
        cachedEntries.push(res.bytes);
        totalCacheBytes += res.bytes.length;
      }
    }

    const result = await readZipStreamBytes(cd.zip, cd.mcmod, MAX_METADATA_BYTES);
    let metadata: ModEntry[] = [];
    if (result.bytes) {
      try { metadata = parseMcmodInfo(result.bytes); } catch { /* annotation cache can still supply valid entries */ }
    }
    let annotations: ModEntry[] = [];
    for (const cached of cachedEntries) {
      try {
        annotations = mergeFmlAnnotationAndMetadata(annotations, parseFmlAnnotationCache(cached));
      } catch { /* fall back to mcmod.info when the optional Forge cache is malformed */ }
    }
    if (!annotations.length && !isFml3) {
      for (const clsEntry of cd.classes) {
        const clsRes = await readZipStreamBytes(cd.zip, clsEntry, MAX_CLASS_ENTRY_BYTES);
        if (clsRes.bytes) annotations.push(...parseModAnnotationClassFile(clsRes.bytes));
      }
    }
    if (annotations.length) {
      const staleSingletonMetadataId = annotations.length === 1 && metadata.length === 1
        && annotations[0]!.modid.toLowerCase() !== metadata[0]!.modid.toLowerCase()
        && annotations[0]!.version !== '' && annotations[0]!.version === metadata[0]!.version;
      const mods = staleSingletonMetadataId ? annotations : mergeFmlAnnotationAndMetadata(annotations, metadata);
      return { mods, hasMetadata: true, invalid: false };
    }
    if (!result.bytes && cd.modsToml && !triedToml) {
      const tomlMods = await readTomlMods();
      if (tomlMods.length) return { mods: tomlMods, hasMetadata: true, invalid: false };
    }
    if (result.invalid) return { mods: [], hasMetadata: false, invalid: true };
    if (!result.bytes) return { mods: [], hasMetadata: false, invalid: false };
    try { return { mods: parseMcmodInfo(result.bytes), hasMetadata: true, invalid: false }; }
    catch { return { mods: [], hasMetadata: true, invalid: true }; }
  } finally {
    try { cd.zip.close(); } catch { /* ignore */ }
  }
}

function findMinecraftRoot(directory: string): string | null {
  let current = directory;
  for (let i = 0; i < 6; i++) {
    try {
      if (fs.statSync(path.join(current, 'libraries')).isDirectory()
        && fs.statSync(path.join(current, 'versions')).isDirectory()) return current;
    } catch { /* walk up toward .minecraft */ }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function loaderJars(minecraftRoot: string, mcVersion: string, includeCleanmix = false): string[] {
  const roots = [
    path.join(minecraftRoot, 'libraries', 'com', 'cleanroommc', 'cleanroom'),
    path.join(minecraftRoot, 'libraries', 'net', 'minecraftforge', 'forge'),
    ...(includeCleanmix ? [path.join(minecraftRoot, 'libraries', 'com', 'cleanroommc', 'cleanmix')] : []),
  ];
  const files: string[] = [];
  for (const root of roots) {
    const pending: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
    while (pending.length) {
      const current = pending.pop()!;
      let children: fs.Dirent[];
      try { children = fs.readdirSync(current.dir, { withFileTypes: true }); } catch { continue; }
      for (const child of children) {
        const full = path.join(current.dir, child.name);
        if (child.isFile() && child.name.toLowerCase().endsWith('.jar')) {
          // Forge Maven coordinates are <mcVersion>-<forgeVersion>. Cleanroom/Cleanmix target 1.12.2.
          const coordinate = path.relative(root, full).split(path.sep)[0]!;
          const declared = /^(1\.\d+(?:\.\d+)?)(?:-|$)/.exec(coordinate)?.[1]
            ?? /^forge-(1\.\d+(?:\.\d+)?)(?:-|\.jar$)/i.exec(child.name)?.[1];
          if ((declared ?? (path.basename(root) === 'forge' ? null : '1.12.2')) === mcVersion) files.push(full);
        }
        else if (child.isDirectory() && current.depth < 4) pending.push({ dir: full, depth: current.depth + 1 });
      }
    }
  }
  return files.sort((a, b) => a.localeCompare(b, 'en'));
}

async function clientForgeVersion(directory: string, mcVersion: string): Promise<string | null> {
  const root = findMinecraftRoot(directory);
  if (!root) return null;
  for (const file of loaderJars(root, mcVersion)) {
    let size: number;
    try { size = fs.statSync(file).size; } catch { continue; }
    if (size <= 22 || size > MAX_ARCHIVE_BYTES) continue;
    const manifest = await readZipEntry(file, 'META-INF/MANIFEST.MF', MAX_METADATA_BYTES);
    if (manifest.bytes) {
      const declared = /^(?:Minecraft-Version|MCVersion|FML-MCVersion):[ \t]*(\S+)/im.exec(manifest.bytes.toString('utf8'))?.[1];
      if (declared && declared !== mcVersion) continue;
      const version = parseForgeVersionFromManifest(manifest.bytes);
      if (version) return version;
    }
  }
  return null;
}

/** 目录指纹：只统计 .jar 的文件名+大小+修改时间；增删改任一都会变化。 */
export function jarDirectorySignature(directory: string): string {
  let names: string[];
  try { names = fs.readdirSync(directory); } catch { return ''; }
  const parts: string[] = [];
  for (const name of names.filter((n) => n.toLowerCase().endsWith('.jar')).sort((a, b) => a.localeCompare(b, 'en'))) {
    try {
      const stat = fs.statSync(path.join(directory, name));
      parts.push(`${name}:${stat.size}:${stat.mtimeMs}`);
    } catch { parts.push(`${name}:?`); }
  }
  return `${parts.length}:${createHash('sha256').update(JSON.stringify(parts)).digest('hex')}`;
}

function runtimeContextSignature(directory: string, mcVersion: string): string {
  const root = findMinecraftRoot(directory);
  if (!root) return '';
  const parts: string[] = [];
  for (const lf of loaderJars(root, mcVersion, true)) {
    try {
      const st = fs.statSync(lf);
      parts.push(`L:${path.relative(root, lf)}:${st.size}:${st.mtimeMs}`);
    } catch { /* ignore */ }
  }
  try {
    const logStat = fs.statSync(path.join(root, 'logs', 'latest.log'));
    if (logStat.isFile()) parts.push(`R:${logStat.size}:${logStat.mtimeMs}`);
  } catch { /* no runtime log */ }
  return parts.join('|');
}

interface PersistedJarCacheEntry {
  size: number;
  mtimeMs: number;
  mods: ModEntry[];
  hasMetadata: boolean;
  invalid: boolean;
  at: number;
}

const JAR_SCAN_CACHE_VERSION = 2;
const MAX_PERSISTED_JAR_CACHE = 4000;
let loadedJarCacheFile: string | null = null;
const jarScanCache = new Map<string, PersistedJarCacheEntry>();
let jarCacheWriteChain: Promise<void> = Promise.resolve();
let jarCacheTmpSeq = 0;

function modScanCacheFilePath(): string {
  if (process.env.MC_DATA_DIR) return path.join(path.resolve(process.env.MC_DATA_DIR), 'mod-scan-cache.json');
  if (process.env.VITEST) return path.join(os.tmpdir(), `new-web-mc-mod-scan-cache-${process.pid}.json`);
  return path.join(path.resolve('data'), 'mod-scan-cache.json');
}

function ensureJarScanCacheLoaded(): string {
  const file = modScanCacheFilePath();
  if (loadedJarCacheFile === file) return file;
  loadedJarCacheFile = file;
  jarScanCache.clear();
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { version?: number; entries?: Record<string, unknown> };
    if (raw?.version === JAR_SCAN_CACHE_VERSION && raw.entries && typeof raw.entries === 'object') {
      for (const [k, v] of Object.entries(raw.entries)) {
        if (!v || typeof v !== 'object') continue;
        const o = v as Partial<PersistedJarCacheEntry>;
        if (!Number.isFinite(o.size) || !Number.isFinite(o.mtimeMs) || !Array.isArray(o.mods)) continue;
        const mods = o.mods
          .filter((m): m is ModEntry => !!m && typeof m.modid === 'string' && typeof m.version === 'string')
          .map((m) => ({ modid: m.modid, version: m.version }));
        jarScanCache.set(k, {
          size: Number(o.size),
          mtimeMs: Number(o.mtimeMs),
          mods,
          hasMetadata: !!o.hasMetadata,
          invalid: !!o.invalid,
          at: Number(o.at) || 0,
        });
      }
    }
  } catch { /* missing or unreadable cache starts cold */ }
  return file;
}

async function persistJarScanCache(file: string): Promise<void> {
  if (jarScanCache.size > MAX_PERSISTED_JAR_CACHE) {
    const sorted = [...jarScanCache.entries()].sort((a, b) => a[1].at - b[1].at);
    const drop = sorted.length - MAX_PERSISTED_JAR_CACHE;
    for (let i = 0; i < drop; i++) jarScanCache.delete(sorted[i]![0]);
  }
  const run = async () => {
    if (loadedJarCacheFile !== file) return;
    const tmp = `${file}.tmp-${process.pid}-${++jarCacheTmpSeq}`;
    let renamed = false;
    try {
      const payload = JSON.stringify({ version: JAR_SCAN_CACHE_VERSION, entries: Object.fromEntries(jarScanCache) });
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      await fs.promises.writeFile(tmp, payload, 'utf8');
      if (loadedJarCacheFile === file) {
        await fs.promises.rename(tmp, file);
        renamed = true;
      }
    } catch { /* non-fatal cache persistence failure */ }
    finally {
      if (!renamed) await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
    }
  };
  const next = jarCacheWriteChain.then(run, run);
  jarCacheWriteChain = next;
  await next;
}

/** Scan results keyed by resolved mods directory; signature-validated without arbitrary 15-minute eviction by default. */
const scanCache = new Map<string, { signature: string; at: number; scan: ClientModScan }>();
const inflightScans = new Map<string, Promise<ClientModScan>>();

/** MC_MOD_SCAN_CACHE_SEC=0 turns the cache off (always rescan); unset = signature-validated without time expiry. */
function scanCachePolicy(): { enabled: boolean; ttlMs: number } {
  const env = process.env.MC_MOD_SCAN_CACHE_SEC;
  if (env === undefined || env.trim() === '') return { enabled: true, ttlMs: Number.POSITIVE_INFINITY };
  const raw = Number(env);
  if (!Number.isFinite(raw) || raw <= 0) return { enabled: false, ttlMs: 0 };
  return { enabled: true, ttlMs: raw * 1000 };
}

export function clearClientModScanCache(opts?: { removePersisted?: boolean }) {
  scanCache.clear();
  inflightScans.clear();
  jarScanCache.clear();
  loadedJarCacheFile = null;
  if (opts?.removePersisted) {
    try { fs.rmSync(modScanCacheFilePath(), { force: true }); } catch { /* ignore */ }
  }
}

/** Bounded-concurrency async map that keeps the input order. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}

/** Read bounded Forge annotation caches, mcmod.info, and mods.toml records. No archive contents are extracted or executed. */
export async function scanClientModDirectory(input: string, mcVersion = '1.12.2'): Promise<ClientModScan> {
  if (!input.trim()) throw new Error('请填写客户端 Mods 目录');
  const directory = resolveClientModDirectory(input, mcVersion);
  const signature = () => `${jarDirectorySignature(directory)}|${runtimeContextSignature(directory, mcVersion)}`;
  const fullSig = signature();
  const policy = scanCachePolicy();
  const cacheKey = `${mcVersion}:${directory}`;
  const flightKey = JSON.stringify([cacheKey, fullSig]);
  const hit = scanCache.get(cacheKey);
  const now = Date.now();
  if (policy.enabled && hit && hit.signature === fullSig && now - hit.at < policy.ttlMs
    && now <= (hit.scan.runtimeExpiresAt ?? Infinity)) {
    return { ...hit.scan, mods: hit.scan.mods.map((m) => ({ ...m })), fromCache: true };
  }
  if (policy.enabled) {
    const pending = inflightScans.get(flightKey);
    if (pending) {
      const shared = await pending;
      if (Date.now() <= (shared.runtimeExpiresAt ?? Infinity)) {
        return { ...shared, mods: shared.mods.map((m) => ({ ...m })), fromCache: true };
      }
    }
  }
  const runPromise = scanClientModDirectoryUncached(directory, mcVersion, policy.enabled);
  if (policy.enabled) inflightScans.set(flightKey, runPromise);
  try {
    const scan = await runPromise;
    const result: ClientModScan = { ...scan, mods: scan.mods.map((m) => ({ ...m })), fromCache: false };
    if (policy.enabled && inflightScans.get(flightKey) === runPromise && fullSig === signature()) {
      scanCache.set(cacheKey, { signature: fullSig, at: Date.now(), scan: { ...result, mods: result.mods.map((m) => ({ ...m })) } });
    }
    return result;
  } finally {
    if (inflightScans.get(flightKey) === runPromise) inflightScans.delete(flightKey);
  }
}

async function scanClientModDirectoryUncached(directory: string, mcVersion = '1.12.2', useJarCache = true): Promise<ClientModScan> {
  const minecraftRoot = findMinecraftRoot(directory);
  const detectedForge = await clientForgeVersion(directory, mcVersion);
  if (!detectedForge && mcVersion === '1.12.2') {
    throw new Error('未能从客户端 Cleanroom/Forge loader 清单读取 Forge 版本；请填写包含 .minecraft/libraries 的整合包根目录');
  }
  const forgeVersion = detectedForge ?? (mcVersion === '1.7.10' ? '10.13.4.1614' : '47.2.0');
  const files = fs.readdirSync(directory, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.jar'))
    .map((e) => path.join(directory, e.name))
    .sort((a, b) => path.basename(a).localeCompare(path.basename(b), 'en'));
  if (files.length > MAX_MOD_JARS) throw new Error(`客户端 Mods JAR 数量超过安全上限 ${MAX_MOD_JARS}`);

  const entries = new Map<string, string>(
    mcVersion === '1.20.1'
      ? [['minecraft', '1.20.1'], ['forge', forgeVersion]]
      : mcVersion === '1.7.10'
        ? [['minecraft', '1.7.10'], ['FML', '7.10.99.99'], ['Forge', forgeVersion], ['mcp', '9.05']]
        : [['minecraft', '1.12.2'], ['FML', '8.0.99.99'], ['forge', forgeVersion], ['mcp', '9.42']],
  );
  // 先做一次便宜的 stat 分类，命中持久化单包缓存的跳过解包，仅并行解包变更/新增 JAR
  type Planned = { file: string; action: 'read' | 'invalid' | 'small'; size: number; mtimeMs: number };
  const plan: Planned[] = [];
  let newestJarMtime = 0;
  for (const file of files) {
    let size: number;
    let mtimeMs: number;
    try {
      const stat = fs.statSync(file);
      size = stat.size;
      mtimeMs = stat.mtimeMs;
      newestJarMtime = Math.max(newestJarMtime, mtimeMs);
    } catch { plan.push({ file, action: 'invalid', size: 0, mtimeMs: 0 }); continue; }
    if (size <= 22) { plan.push({ file, action: 'small', size, mtimeMs }); continue; }
    if (size > MAX_ARCHIVE_BYTES) { plan.push({ file, action: 'invalid', size, mtimeMs }); continue; }
    plan.push({ file, action: 'read', size, mtimeMs });
  }

  const cacheFile = useJarCache ? ensureJarScanCacheLoaded() : null;
  const readPlan = plan.filter((p) => p.action === 'read');
  const readResults = new Array<{ mods: ModEntry[]; hasMetadata: boolean; invalid: boolean }>(readPlan.length);
  const missIndices: number[] = [];
  const now = Date.now();
  for (let i = 0; i < readPlan.length; i++) {
    const p = readPlan[i]!;
    if (useJarCache) {
      const ck = `${mcVersion}|${p.file}`;
      const hit = jarScanCache.get(ck);
      if (hit && hit.size === p.size && hit.mtimeMs === p.mtimeMs) {
        hit.at = now;
        readResults[i] = { mods: hit.mods.map((m) => ({ ...m })), hasMetadata: hit.hasMetadata, invalid: hit.invalid };
        continue;
      }
    }
    missIndices.push(i);
  }
  if (missIndices.length > 0) {
    const scanned = await mapLimit(missIndices, 8, (idx) => readJarMods(readPlan[idx]!.file, mcVersion));
    let cacheDirty = false;
    for (let k = 0; k < missIndices.length; k++) {
      const idx = missIndices[k]!;
      const res = scanned[k]!;
      readResults[idx] = res;
      if (useJarCache && !res.invalid) {
        const p = readPlan[idx]!;
        jarScanCache.set(`${mcVersion}|${p.file}`, {
          size: p.size,
          mtimeMs: p.mtimeMs,
          mods: res.mods.map((m) => ({ ...m })),
          hasMetadata: res.hasMetadata,
          invalid: res.invalid,
          at: now,
        });
        cacheDirty = true;
      }
    }
    if (cacheDirty && cacheFile) await persistJarScanCache(cacheFile);
  }

  let jarsScanned = 0, jarsWithoutMetadata = 0, invalidJars = 0, ignoredSmallFiles = 0, placeholderVersions = 0;
  let staticConflict: string | null = null;
  let readIndex = 0;
  for (const p of plan) {
    if (p.action === 'invalid') { invalidJars++; continue; }
    if (p.action === 'small') { ignoredSmallFiles++; continue; }
    jarsScanned++;
    const result = readResults[readIndex++]!;
    if (result.invalid) { invalidJars++; continue; }
    if (!result.hasMetadata) { jarsWithoutMetadata++; continue; }
    for (const mod of result.mods) {
      if (!mod.version || /\$\{|@[^@]+@/.test(mod.version)) placeholderVersions++;
      const existing = entries.get(mod.modid);
      if (existing !== undefined && existing !== mod.version) {
        staticConflict ??= `客户端 Mods 中 ModID ${mod.modid} 出现冲突版本，无法安全生成静态 FML ModList`;
        continue;
      }
      entries.set(mod.modid, mod.version);
    }
  }
  if (minecraftRoot) {
    for (const file of loaderJars(minecraftRoot, mcVersion, true)) {
      try { newestJarMtime = Math.max(newestJarMtime, fs.statSync(file).mtimeMs); } catch { /* absent loader file */ }
    }
    const logPath = path.join(minecraftRoot, 'logs', 'latest.log');
    try {
      const stat = fs.statSync(logPath);
      if (stat.isFile() && isUsableFmlRuntimeLog(stat.size, stat.mtimeMs, newestJarMtime)) {
        const runtimeMods = parseFmlRuntimeModList(fs.readFileSync(logPath), mcVersion);
        if (runtimeMods) {
          return { mods: runtimeMods, source: 'runtime-log', runtimeExpiresAt: runtimeLogExpiresAt(stat.mtimeMs), directory, forgeVersion, jarsScanned, jarsWithoutMetadata, invalidJars, ignoredSmallFiles, placeholderVersions };
        }
      }
    } catch { /* missing, stale, oversized, or malformed logs fall back to JAR scanning */ }
  }
  if (staticConflict) throw new Error(staticConflict);
  if (!entries.size) throw new Error('客户端 JAR 中没有找到可用的 mcmod.info ModID');
  const mods = [...entries].map(([modid, version]) => ({ modid, version }));
  return { mods, source: 'jar-metadata', directory, forgeVersion, jarsScanned, jarsWithoutMetadata, invalidJars, ignoredSmallFiles, placeholderVersions };
}
