import { describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { I18nSyncService, resolveI18nTarget } from '../../src/server/resources/i18nSync';
import { ResourceLibrary } from '../../src/server/resources/library';
import { zip } from '../helpers/archive';

const md5Of = (b: Buffer) => crypto.createHash('md5').update(b).digest('hex');

describe('I18nSyncService', () => {
  it('resolves supported MC versions cleanly', () => {
    expect(resolveI18nTarget('1.7.10').spec.zipName).toBe('Minecraft-Mod-Language-Modpack-1-10-2.zip');
    expect(resolveI18nTarget('1.12.2').spec.zipName).toBe('Minecraft-Mod-Language-Modpack.zip');
    expect(resolveI18nTarget('1.20.1').spec.zipName).toBe('Minecraft-Mod-Language-Modpack-1-20.zip');
    expect(resolveI18nTarget('unknown').spec.targetVersion).toBe('1.12.2');
  });

  it('downloads from mirror fallback, checks MD5, reuses 24h TTL cache, respects excludeMods and replaces managed packs', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'i18nsync-'));
    try {
      const cacheDir = path.join(root, 'i18n-cache');
      const libDir = path.join(root, 'resources');
      const packZipV1 = zip([
        { name: 'assets/minecraft/lang/zh_cn.lang', data: Buffer.from('item.ingotIron.name=铁锭\n') },
        { name: 'assets/thermalexpansion/lang/zh_cn.lang', data: Buffer.from('tile.thermalexpansion.machine.furnace.name=红石炉\n') },
        { name: 'assets/botania/lang/zh_cn.lang', data: Buffer.from('item.botania:manaTablet.name=魔力石板\n') },
        { name: 'assets/unusedmod/lang/zh_cn.lang', data: Buffer.from('tile.unusedmod.foo.name=不该进入\n') },
      ]);
      const packZipV2 = zip([
        { name: 'assets/minecraft/lang/zh_cn.lang', data: Buffer.from('item.ingotIron.name=精铁锭\n') },
        { name: 'assets/thermalexpansion/lang/zh_cn.lang', data: Buffer.from('tile.thermalexpansion.machine.furnace.name=红石炉 V2\n') },
      ]);
      let activeZip = packZipV1;
      let calls: string[] = [];
      let failAll = false;

      const fetchMock = (async (input: string | URL) => {
        const url = String(input);
        calls.push(url);
        if (failAll) throw new Error('offline');
        if (url.startsWith('https://mirror-down.example/')) return new Response('nope', { status: 502 });
        if (url.endsWith('.md5')) return new Response(`${md5Of(activeZip)}  pack.zip\n`, { status: 200 });
        if (url.endsWith('.zip')) return new Response(new Uint8Array(activeZip), { status: 200 });
        return new Response('not found', { status: 404 });
      }) as typeof fetch;

      const svc = new I18nSyncService(cacheDir, {
        fetchImpl: fetchMock,
        mirrors: ['https://mirror-down.example/', 'https://mirror-ok.example/'],
        ttlMs: 60_000,
      });

      // First sync falls back from mirror-down to mirror-ok and trims only installed domains + minecraft
      const res1 = await svc.sync({
        mcVersion: '1.12.2',
        targetDomains: ['thermalexpansion', 'botania'],
        excludeMods: ['botania'],
      });
      expect(res1.fromCache).toBe(false);
      expect(res1.mirror).toBe('https://mirror-ok.example/');
      expect(res1.matchedModDomains).toEqual(['thermalexpansion']);
      expect(res1.excludedCount).toBe(1);
      expect(res1.vanillaMatched).toBe(true);
      expect([...res1.entries.keys()].sort()).toEqual([
        'assets/minecraft/lang/zh_cn.lang',
        'assets/thermalexpansion/lang/zh_cn.lang',
      ]);
      expect(svc.cacheInfo()).toMatchObject({ files: 1, totalBytes: packZipV1.length });

      // Second sync within TTL serves from local cache with zero HTTP calls and now includes newly added domain botania
      calls = [];
      const res2 = await svc.sync({
        mcVersion: '1.12.2',
        targetDomains: ['thermalexpansion', 'botania'],
      });
      expect(calls).toEqual([]);
      expect(res2.fromCache).toBe(true);
      expect(res2.matchedModDomains).toEqual(['botania', 'thermalexpansion']);

      // Managed import replaces prior managed pack cleanly instead of duplicating
      const lib = new ResourceLibrary(libDir);
      const p1 = lib.importManagedI18nPack(res1.entries, 'CFPA 1', 'mirror', 'shared', { targetVersion: '1.12.2', domains: 1 }, res1.rawZipBytes);
      const p2 = lib.importManagedI18nPack(res2.entries, 'CFPA 2', 'cache', 'shared', { targetVersion: '1.12.2', domains: 2 }, res2.rawZipBytes);
      expect(p1.id).not.toBe(p2.id);
      expect(lib.listIds('shared')).toEqual([p2.id]);
      expect(lib.packs()).toHaveLength(1);

      // forceRefresh with unchanged MD5 skips zip download
      calls = [];
      const resSameMd5 = await svc.sync({ mcVersion: '1.12.2', targetDomains: ['thermalexpansion'], forceRefresh: true });
      expect(resSameMd5.fromCache).toBe(true);
      expect(calls.every((u) => !u.endsWith('Minecraft-Mod-Language-Modpack.zip') || u.startsWith('https://mirror-down.example/'))).toBe(true);

      // forceRefresh with changed MD5 downloads updated zip
      activeZip = packZipV2;
      const resV2 = await svc.sync({ mcVersion: '1.12.2', targetDomains: ['thermalexpansion'], forceRefresh: true });
      expect(resV2.fromCache).toBe(false);
      expect(resV2.entries.get('assets/thermalexpansion/lang/zh_cn.lang')?.toString('utf8')).toContain('红石炉 V2');

      // Force refresh when offline gracefully degrades to local cache with a warning
      failAll = true;
      const resOffline = await svc.sync({ mcVersion: '1.12.2', targetDomains: ['thermalexpansion'], forceRefresh: true });
      expect(resOffline.fromCache).toBe(true);
      expect(resOffline.warning).toBeTruthy();

      // Clear cache removes cached zips
      const cleared = svc.clearCache();
      expect(cleared.removedFiles).toBe(1);
      expect(svc.cacheInfo().files).toBe(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
