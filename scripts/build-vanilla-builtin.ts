// Builds the built-in vanilla resources (builtin/vanilla/*.json.gz) for Minecraft 1.7.10 and 1.12.2: block/item
// textures, block/item models, blockstates, GUI images, the default skin and the en_us + zh_cn language files.
// Source: Mojang's official download servers, every file checked against the SHA-1 of the official manifests.
// The client jar is read by the normal importer (same limits, nothing executed) and only that asset subset is
// stored - no game code. Run by hand (never by the app):  node --import tsx scripts/build-vanilla-builtin.ts
// Downloads are cached in test-env/vanilla-downloads (not part of any package).
// The Minecraft assets are the property of Mojang Studios / Microsoft; bundled at the project owner's request.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { importArchive } from '../src/server/resources/importer.js';
import { newStore } from '../src/server/resources/appearance.js';
import type { ResourceReport } from '../src/shared/messages.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(root, 'builtin', 'vanilla');
const CACHE = path.join(root, 'test-env', 'vanilla-downloads');
const MANIFEST = 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json';
// file name order = priority in the library (later overrides): 1.12.2 over 1.7.10
const VERSIONS = [
  { id: '1.7.10', lang: 'minecraft/lang/zh_CN.lang', file: '10-vanilla-1.7.10.json.gz' },
  { id: '1.12.2', lang: 'minecraft/lang/zh_cn.lang', file: '20-vanilla-1.12.2.json.gz' },
];

const sha1 = (b: Buffer) => crypto.createHash('sha1').update(b).digest('hex');

async function get(url: string, expect: string | null, cacheName: string | null): Promise<Buffer> {
  const cf = cacheName ? path.join(CACHE, cacheName) : null;
  if (cf && fs.existsSync(cf)) {
    const b = fs.readFileSync(cf);
    if (!expect || sha1(b) === expect) return b;
  }
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  const b = Buffer.from(await r.arrayBuffer());
  if (expect && sha1(b) !== expect) throw new Error(`${url}: SHA-1 ${sha1(b)} != ${expect}`);
  if (cf) { fs.mkdirSync(CACHE, { recursive: true }); fs.writeFileSync(cf, b); }
  return b;
}

const manifest = JSON.parse((await get(MANIFEST, null, null)).toString('utf8')) as { versions: { id: string; url: string; sha1: string }[] };
const built: unknown[] = [];
for (const v of VERSIONS) {
  const e = manifest.versions.find((x) => x.id === v.id);
  if (!e) throw new Error(`version ${v.id} not in the official manifest`);
  const vj = JSON.parse((await get(e.url, e.sha1, `${v.id}.json`)).toString('utf8')) as {
    downloads: { client: { url: string; sha1: string; size: number } }; assetIndex: { id: string; url: string; sha1: string };
  };
  const jar = vj.downloads.client;
  await get(jar.url, jar.sha1, `${v.id}-client.jar`);
  const index = JSON.parse((await get(vj.assetIndex.url, vj.assetIndex.sha1, `index-${vj.assetIndex.id}.json`)).toString('utf8')) as { objects: Record<string, { hash: string; size: number }> };
  const obj = index.objects[v.lang];
  if (!obj) throw new Error(`${v.lang} not in asset index ${vj.assetIndex.id}`);
  const zh = await get(`https://resources.download.minecraft.net/${obj.hash.slice(0, 2)}/${obj.hash}`, obj.hash, `${v.id}-zh_cn.lang`);
  const report: ResourceReport = { status: 'running', source: `vanilla ${v.id}`, textures: 0, langEntries: 0, skipped: 0, errors: [], colors: {} };
  const keep = new Map<string, Buffer>();
  await importArchive(path.join(CACHE, `${v.id}-client.jar`), report, new Map(), newStore(), keep, new Set());
  keep.set('assets/minecraft/lang/zh_cn.lang', zh);
  const json = JSON.stringify({ v: 1, entries: Object.fromEntries([...keep].map(([n, b]) => [n, b.toString('base64')])) });
  const gz = zlib.gzipSync(json, { level: 9 });
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, v.file), gz);
  const count = (re: RegExp) => [...keep.keys()].filter((k) => re.test(k)).length;
  built.push({
    version: v.id, file: v.file, bytes: gz.length, entries: keep.size,
    blockTextures: count(/\/textures\/blocks?\//), itemTextures: count(/\/textures\/items?\//), gui: count(/\/textures\/gui\//),
    blockstates: count(/\/blockstates\//), blockModels: count(/\/models\/block\//), itemModels: count(/\/models\/item\//),
    clientJar: { url: jar.url, sha1: jar.sha1, size: jar.size },
    zhLang: { assetIndex: vj.assetIndex.id, path: v.lang, sha1: obj.hash, size: obj.size },
    importErrors: report.errors.slice(0, 5),
  });
  console.log(`${v.id}: ${keep.size} entries -> ${v.file} (${gz.length} bytes)`);
}
fs.writeFileSync(path.join(OUT, 'manifest.json'), `${JSON.stringify({
  builtAt: new Date().toISOString(),
  source: 'Mojang official servers: piston-meta.mojang.com, piston-data.mojang.com, resources.download.minecraft.net (SHA-1 verified)',
  notice: 'Minecraft textures, models and language files are the property of Mojang Studios / Microsoft; bundled at the project owner\'s request. Not an official Minecraft product.',
  versions: built,
}, null, 1)}\n`);
