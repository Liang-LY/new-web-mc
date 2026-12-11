import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mergeFmlAnnotationAndMetadata, parseFmlAnnotationCache, parseForgeVersionFromManifest, parseMcmodInfo, resolveClientModDirectory, scanClientModDirectory } from '../../src/server/forge/client-mods';
import { parseModAnnotationClassFile } from '../../src/server/forge/mod-annotations';

function createStoredZip(entries: Array<{ name: string; data: string | Buffer }>): Buffer {
  const locals: Buffer[] = [], centrals: Buffer[] = [];
  let offset = 0;
  const crc32 = (bytes: Buffer) => {
    let crc = 0xffffffff;
    for (const byte of bytes) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
    return (crc ^ 0xffffffff) >>> 0;
  };
  for (const entry of entries) {
    const name = Buffer.from(entry.name), data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const crc = crc32(data), local = Buffer.alloc(30), central = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0x21, 12); local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22); local.writeUInt16LE(name.length, 26);
    locals.push(local, name, data);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8); central.writeUInt16LE(0x21, 14); central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28); central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const centralBytes = Buffer.concat(centrals), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBytes.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBytes, end]);
}

function modAnnotatedClass(modid: string, version: string): Buffer {
  const utf8 = (value: string) => { const bytes = Buffer.from(value); return Buffer.concat([Buffer.from([1, bytes.length >> 8, bytes.length & 255]), bytes]); };
  const cp = [
    utf8('Example'), Buffer.from([7, 0, 1]), utf8('java/lang/Object'), Buffer.from([7, 0, 3]),
    utf8('Lnet/minecraftforge/fml/common/Mod;'), utf8('modid'), utf8(modid), utf8('version'), utf8(version), utf8('RuntimeVisibleAnnotations'),
  ];
  const annotation = Buffer.from([0, 1, 0, 5, 0, 2, 0, 6, 's'.charCodeAt(0), 0, 7, 0, 8, 's'.charCodeAt(0), 0, 9]);
  const attribute = Buffer.concat([Buffer.from([0, 10, 0, 0, 0, annotation.length]), annotation]);
  return Buffer.concat([
    Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 52, 0, 11]), ...cp,
    Buffer.from([0, 0x21, 0, 2, 0, 4, 0, 0, 0, 0, 0, 0, 0, 1]), attribute,
  ]);
}

describe('client Forge ModList metadata', () => {
  it('extracts @Mod modid and version from a classfile without loading the class', () => {
    expect(parseModAnnotationClassFile(modAnnotatedClass('example', '1.2.3')))
      .toEqual([{ modid: 'example', version: '1.2.3' }]);
    expect(parseModAnnotationClassFile(Buffer.from([0xca, 0xfe]))).toEqual([]);
  });

  it('merges duplicate Forge annotation-cache entries in one JAR', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-duplicate-cache-'));
    const minecraft = path.join(root, '.minecraft');
    const mods = path.join(minecraft, 'mods');
    const loader = path.join(minecraft, 'libraries', 'net', 'minecraftforge', 'forge', '1.12.2-14.23.5.2860');
    fs.mkdirSync(mods, { recursive: true });
    fs.mkdirSync(path.join(minecraft, 'versions'), { recursive: true });
    fs.mkdirSync(loader, { recursive: true });
    const cacheEntry = (modid: string, version: string) => JSON.stringify({
      [`${modid}.Mod`]: { annotations: [{ name: 'Lnet/minecraftforge/fml/common/Mod;', values: {
        modid: { value: modid }, version: { value: version },
      } }] },
    });
    fs.writeFileSync(path.join(mods, 'multi-cache.jar'), createStoredZip([
      { name: 'META-INF/fml_cache_annotation.json', data: cacheEntry('fromfirstcache', '1.0') },
      { name: 'META-INF/fml_cache_annotation.json', data: cacheEntry('fromsecondcache', '2.0') },
    ]));
    fs.writeFileSync(path.join(loader, 'forge.jar'), createStoredZip([{
      name: 'META-INF/MANIFEST.MF', data: 'Manifest-Version: 1.0\r\nImplementation-Version: 14.23.5.2860\r\n\r\n',
    }]));
    try {
      const scan = await scanClientModDirectory(mods);
      expect(scan.mods).toEqual(expect.arrayContaining([
        { modid: 'fromfirstcache', version: '1.0' },
        { modid: 'fromsecondcache', version: '2.0' },
      ]));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('prefers a single exact @Mod ID over a same-version stale mcmod.info ID', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-stale-singleton-id-'));
    const minecraft = path.join(root, '.minecraft');
    const mods = path.join(minecraft, 'mods');
    const loader = path.join(minecraft, 'libraries', 'net', 'minecraftforge', 'forge', '1.12.2-14.23.5.2860');
    fs.mkdirSync(mods, { recursive: true });
    fs.mkdirSync(path.join(minecraft, 'versions'), { recursive: true });
    fs.mkdirSync(loader, { recursive: true });
    const cache = JSON.stringify({ TAReconstructed: { annotations: [{
      name: 'Lnet/minecraftforge/fml/common/Mod;',
      values: { modid: { value: 'thaumadditions' }, version: { value: '12.7.8' } },
    }] } });
    fs.writeFileSync(path.join(mods, 'thaumic-additions.jar'), createStoredZip([
      { name: 'mcmod.info', data: JSON.stringify([{ modid: 'thaumicadditions', version: '12.7.8' }]) },
      { name: 'META-INF/fml_cache_annotation.json', data: cache },
    ]));
    fs.writeFileSync(path.join(loader, 'forge.jar'), createStoredZip([{
      name: 'META-INF/MANIFEST.MF', data: 'Manifest-Version: 1.0\r\nImplementation-Version: 14.23.5.2860\r\n\r\n',
    }]));
    try {
      const scan = await scanClientModDirectory(mods);
      expect(scan.source).toBe('jar-metadata');
      expect(scan.mods).toContainEqual({ modid: 'thaumadditions', version: '12.7.8' });
      expect(scan.mods.some((mod) => mod.modid === 'thaumicadditions')).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('reads the two common mcmod.info layouts and preserves mod versions', () => {
    expect(parseMcmodInfo(Buffer.from(JSON.stringify([
      { modid: 'example', version: '1.2.3' },
      { modid: 'Bad ID', version: '1' },
      null,
    ])))).toEqual([{ modid: 'example', version: '1.2.3' }]);
    expect(parseMcmodInfo(Buffer.from(JSON.stringify({ modList: [{ modid: 'FML', version: '8.0.99.99' }] }))))
      .toEqual([{ modid: 'FML', version: '8.0.99.99' }]);
    expect(parseMcmodInfo(Buffer.from(JSON.stringify({ modid: 'singleton', version: '2.0.3' }))))
      .toEqual([{ modid: 'singleton', version: '2.0.3' }]);
  });

  it('preserves empty and build-placeholder versions rather than inventing values', () => {
    expect(parseMcmodInfo(Buffer.from(JSON.stringify([
      { modid: 'novamod', version: '${version}' },
      { modid: 'noversion' },
    ])))).toEqual([
      { modid: 'novamod', version: '${version}' },
      { modid: 'noversion', version: '' },
    ]);
  });

  it('rejects malformed JSON', () => {
    expect(() => parseMcmodInfo(Buffer.from('{broken'))).toThrow('mcmod.info 不是有效 JSON');
  });

  it('reads exact modid and version values from Forge annotation caches', () => {
    expect(parseFmlAnnotationCache(Buffer.from(JSON.stringify({
      'com.example.ExampleMod': {
        annotations: [
          { name: 'Lnet/minecraftforge/fml/common/Mod;', values: {
            modid: { value: 'example' }, version: { value: '1.0.34' },
          } },
          { name: 'Lexample/Other;', values: { modid: { value: 'ignored' } } },
        ],
      },
    })))).toEqual([{ modid: 'example', version: '1.0.34' }]);
  });

  it('merges metadata-only mods and prefers annotation versions with metadata fallback', () => {
    expect(mergeFmlAnnotationAndMetadata(
      [{ modid: 'chickenchunks', version: '' }, { modid: 'example', version: '@VERSION@' }],
      [{ modid: 'ChickenChunks', version: '2.4.2.74' }, { modid: 'example', version: '1.0.0' }, { modid: 'addon', version: '1.1' }],
    )).toEqual([
      { modid: 'chickenchunks', version: '2.4.2.74' },
      { modid: 'example', version: '@VERSION@' },
      { modid: 'addon', version: '1.1' },
    ]);
  });

  it('reads the loader version from a Java manifest', () => {
    expect(parseForgeVersionFromManifest(Buffer.from('Manifest-Version: 1.0\r\nImplementation-Version: 14.23.5.864\r\n')))
      .toBe('14.23.5.864');
    expect(parseForgeVersionFromManifest(Buffer.from('Specification-Version: 0.6.13-alpha\r\n'))).toBe('0.6.13-alpha');
    expect(parseForgeVersionFromManifest(Buffer.from('Manifest-Version: 1.0\r\n'))).toBeNull();
  });

  it('prefers the actual mods directory over a nested 1.12.2 library cache', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-client-mods-'));
    try {
      const mods = path.join(root, '.minecraft', 'mods');
      const cache = path.join(mods, '1.12.2');
      fs.mkdirSync(cache, { recursive: true });
      fs.writeFileSync(path.join(mods, 'actual-mod.jar'), 'jar');
      fs.writeFileSync(path.join(cache, 'library.jar'), 'jar');
      expect(resolveClientModDirectory(root)).toBe(mods);
      expect(resolveClientModDirectory(cache)).toBe(mods);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('reuses the cached scan while the mods directory is unchanged, and rescans after a change', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-scan-cache-'));
    const minecraft = path.join(root, '.minecraft');
    const mods = path.join(minecraft, 'mods');
    const loader = path.join(minecraft, 'libraries', 'net', 'minecraftforge', 'forge', '1.12.2-14.23.5.2860');
    fs.mkdirSync(mods, { recursive: true });
    fs.mkdirSync(path.join(minecraft, 'versions'), { recursive: true });
    fs.mkdirSync(loader, { recursive: true });
    fs.writeFileSync(path.join(loader, 'forge.jar'), createStoredZip([{
      name: 'META-INF/MANIFEST.MF', data: 'Manifest-Version: 1.0\r\nImplementation-Version: 14.23.5.2860\r\n\r\n',
    }]));
    const writeMod = (name: string, modid: string, version: string) => fs.writeFileSync(path.join(mods, name), createStoredZip([
      { name: 'mcmod.info', data: JSON.stringify([{ modid, version }]) },
    ]));
    writeMod('first.jar', 'firstmod', '1.0');
    try {
      const first = await scanClientModDirectory(mods);
      expect(first.fromCache).toBe(false);
      expect(first.mods).toContainEqual({ modid: 'firstmod', version: '1.0' });

      const second = await scanClientModDirectory(mods);
      expect(second.fromCache).toBe(true);
      expect(second.mods).toContainEqual({ modid: 'firstmod', version: '1.0' });

      writeMod('second.jar', 'secondmod', '2.0');
      const third = await scanClientModDirectory(mods);
      expect(third.fromCache).toBe(false);
      expect(third.mods).toContainEqual({ modid: 'secondmod', version: '2.0' });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('MC_MOD_SCAN_CACHE_SEC=0 disables the scan cache', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-scan-nocache-'));
    const minecraft = path.join(root, '.minecraft');
    const mods = path.join(minecraft, 'mods');
    const loader = path.join(minecraft, 'libraries', 'net', 'minecraftforge', 'forge', '1.12.2-14.23.5.2860');
    fs.mkdirSync(mods, { recursive: true });
    fs.mkdirSync(path.join(minecraft, 'versions'), { recursive: true });
    fs.mkdirSync(loader, { recursive: true });
    fs.writeFileSync(path.join(loader, 'forge.jar'), createStoredZip([{
      name: 'META-INF/MANIFEST.MF', data: 'Manifest-Version: 1.0\r\nImplementation-Version: 14.23.5.2860\r\n\r\n',
    }]));
    fs.writeFileSync(path.join(mods, 'one.jar'), createStoredZip([
      { name: 'mcmod.info', data: JSON.stringify([{ modid: 'onemod', version: '1.0' }]) },
    ]));
    const before = process.env.MC_MOD_SCAN_CACHE_SEC;
    process.env.MC_MOD_SCAN_CACHE_SEC = '0';
    try {
      await scanClientModDirectory(mods);
      const again = await scanClientModDirectory(mods);
      expect(again.fromCache).toBeFalsy();
      expect(again.mods).toContainEqual({ modid: 'onemod', version: '1.0' });
    } finally {
      if (before === undefined) delete process.env.MC_MOD_SCAN_CACHE_SEC; else process.env.MC_MOD_SCAN_CACHE_SEC = before;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
