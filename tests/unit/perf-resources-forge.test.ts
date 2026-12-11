import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import yauzl from 'yauzl';
import { PNG } from 'pngjs';
import {
  clearClientModScanCache,
  readJarMods,
  scanClientModDirectory,
} from '../../src/server/forge/client-mods';
import { MOD_DESCRIPTOR_BUF, parseModAnnotationClassFile } from '../../src/server/forge/mod-annotations';
import { parseFmlRuntimeModList } from '../../src/server/forge/runtime-modlist';
import { LazyGuiMap, ResourceLibrary } from '../../src/server/resources/library';
import { composite, lookFor, tilePng, toTile } from '../../src/server/resources/appearance';
import { ModMatcher } from '../../src/server/resources/modMatch';
import { json, modJar, png, solid, zip } from '../helpers/archive';

const tempDirs: string[] = [];
const disposables: ResourceLibrary[] = [];

function mkTmp(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

function trackLib(lib: ResourceLibrary): ResourceLibrary {
  disposables.push(lib);
  return lib;
}

function modAnnotatedClass(modid: string, version: string, descriptor = 'Lnet/minecraftforge/fml/common/Mod;'): Buffer {
  const utf8 = (value: string) => {
    const bytes = Buffer.from(value, 'utf8');
    return Buffer.concat([Buffer.from([1, bytes.length >> 8, bytes.length & 255]), bytes]);
  };
  const cp = [
    utf8('com/example/MainMod'),
    Buffer.from([7, 0, 1]),
    utf8('java/lang/Object'),
    Buffer.from([7, 0, 3]),
    utf8(descriptor),
    utf8('modid'),
    utf8(modid),
    utf8('version'),
    utf8(version),
    utf8('RuntimeVisibleAnnotations'),
  ];
  const annotation = Buffer.from([
    0, 1,
    0, 5,
    0, 2,
    0, 6, 's'.charCodeAt(0), 0, 7,
    0, 8, 's'.charCodeAt(0), 0, 9,
  ]);
  const attribute = Buffer.concat([Buffer.from([0, 10, 0, 0, 0, annotation.length]), annotation]);
  return Buffer.concat([
    Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 52, 0, 11]),
    ...cp,
    Buffer.from([0, 0x21, 0, 2, 0, 4, 0, 0, 0, 0, 0, 0, 0, 1]),
    attribute,
  ]);
}

function plainClassWithoutMod(className = 'com/example/Helper'): Buffer {
  const utf8 = (value: string) => {
    const bytes = Buffer.from(value, 'utf8');
    return Buffer.concat([Buffer.from([1, bytes.length >> 8, bytes.length & 255]), bytes]);
  };
  const cp = [
    utf8(className),
    Buffer.from([7, 0, 1]),
    utf8('java/lang/Object'),
    Buffer.from([7, 0, 3]),
  ];
  return Buffer.concat([
    Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 52, 0, 5]),
    ...cp,
    Buffer.from([0, 0x21, 0, 2, 0, 4, 0, 0, 0, 0, 0, 0, 0, 0]),
  ]);
}

function setupForgeClientRoot(root: string): string {
  const minecraft = path.join(root, '.minecraft');
  const mods = path.join(minecraft, 'mods');
  const loader = path.join(minecraft, 'libraries', 'net', 'minecraftforge', 'forge', '1.12.2-14.23.5.2860');
  fs.mkdirSync(mods, { recursive: true });
  fs.mkdirSync(path.join(minecraft, 'versions'), { recursive: true });
  fs.mkdirSync(loader, { recursive: true });
  fs.writeFileSync(path.join(loader, 'forge-1.12.2-14.23.5.2860.jar'), zip([{
    name: 'META-INF/MANIFEST.MF',
    data: Buffer.from('Manifest-Version: 1.0\r\nImplementation-Version: 14.23.5.2860\r\n\r\n'),
  }]));
  return mods;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const lib of disposables.splice(0)) lib.dispose();
  clearClientModScanCache({ removePersisted: true });
  for (const d of tempDirs.splice(0)) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('P0-1 + Guardrail 5: Forge client mod scanner & @Mod bytecode pre-filter', () => {
  it('pre-filters non-@Mod classes via MOD_DESCRIPTOR_BUF and parses @Mod constant pools lazily', () => {
    const plain = plainClassWithoutMod('com/example/FastSkip');
    expect(plain.includes(MOD_DESCRIPTOR_BUF, 8)).toBe(false);
    expect(parseModAnnotationClassFile(plain)).toEqual([]);

    const annotated = modAnnotatedClass('mekanism', '9.8.3.390');
    expect(annotated.includes(MOD_DESCRIPTOR_BUF, 8)).toBe(true);
    expect(parseModAnnotationClassFile(annotated)).toEqual([{ modid: 'mekanism', version: '9.8.3.390' }]);
  });

  it('opens each JAR only once via single-pass Central Directory and respects Guardrail 5 (1.20.1 vs 1.12.2 priority)', async () => {
    const root = mkTmp('forge-single-pass-');
    const openSpy = vi.spyOn(yauzl, 'open');

    // 1.12.2 JAR with both @Mod class, mcmod.info, AND stray mods.toml -> @Mod + mcmod.info must win over mods.toml, in 1 yauzl.open
    const jar112 = path.join(root, 'hybrid-112.jar');
    fs.writeFileSync(jar112, zip([
      { name: 'com/example/Helper.class', data: plainClassWithoutMod() },
      { name: 'com/example/MainMod.class', data: modAnnotatedClass('real112mod', '') },
      { name: 'mcmod.info', data: json([{ modid: 'real112mod', version: '1.12.2-4.5.0' }]) },
      { name: 'META-INF/mods.toml', data: Buffer.from('[[mods]]\nmodId="wrong_toml_id"\nversion="9.9.9"\n') },
    ]));

    const res112 = await readJarMods(jar112, '1.12.2');
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(res112.invalid).toBe(false);
    expect(res112.mods).toEqual([{ modid: 'real112mod', version: '1.12.2-4.5.0' }]);

    // Even without mcmod.info or fml_cache_annotation.json, 1.12.2 @Mod class still beats mods.toml
    const classVsToml = path.join(root, 'class-vs-toml.jar');
    fs.writeFileSync(classVsToml, zip([
      { name: 'com/example/MainMod.class', data: modAnnotatedClass('classonly112', '2.1.0') },
      { name: 'META-INF/mods.toml', data: Buffer.from('[[mods]]\nmodId="wrong_toml_id"\nversion="9.9.9"\n') },
    ]));
    const resClassVsToml = await readJarMods(classVsToml, '1.12.2');
    expect(resClassVsToml.mods).toEqual([{ modid: 'classonly112', version: '2.1.0' }]);

    // 1.20.1 (fml3) short-circuits mods.toml + MANIFEST.MF without reading .class streams, in 1 yauzl.open
    openSpy.mockClear();
    const jar120 = path.join(root, 'modern-1201.jar');
    fs.writeFileSync(jar120, zip([
      { name: 'META-INF/MANIFEST.MF', data: Buffer.from('Manifest-Version: 1.0\r\nImplementation-Version: 10.4.2\r\n\r\n') },
      { name: 'META-INF/mods.toml', data: Buffer.from('[[mods]]\nmodId="ae2"\nversion="${file.jarVersion}"\n') },
      { name: 'appeng/core/AppEng.class', data: modAnnotatedClass('legacy_ignored_on_1201', '0.0.1') },
    ]));
    const res120 = await readJarMods(jar120, '1.20.1');
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(res120.mods).toEqual([{ modid: 'ae2', version: '10.4.2' }]);
  });

  it('persists per-JAR (size, mtimeMs) cache across restarts so unchanged JARs are skipped and only new/changed JARs rescan', async () => {
    const root = mkTmp('forge-persist-cache-');
    const dataDir = path.join(root, 'data');
    const mods = setupForgeClientRoot(root);
    const prevDataDir = process.env.MC_DATA_DIR;
    const prevCacheSec = process.env.MC_MOD_SCAN_CACHE_SEC;
    process.env.MC_DATA_DIR = dataDir;
    delete process.env.MC_MOD_SCAN_CACHE_SEC;

    try {
      clearClientModScanCache({ removePersisted: true });
      fs.writeFileSync(path.join(mods, 'a.jar'), zip([{ name: 'mcmod.info', data: json([{ modid: 'moda', version: '1.0.0' }]) }]));
      fs.writeFileSync(path.join(mods, 'b.jar'), zip([{ name: 'com/b/ModB.class', data: modAnnotatedClass('modb', '2.0.0') }]));

      const first = await scanClientModDirectory(mods, '1.12.2');
      expect(first.fromCache).toBe(false);
      expect(first.mods).toEqual(expect.arrayContaining([
        { modid: 'moda', version: '1.0.0' },
        { modid: 'modb', version: '2.0.0' },
      ]));
      expect(fs.existsSync(path.join(dataDir, 'mod-scan-cache.json'))).toBe(true);

      // Simulate process restart (clear RAM caches, keep mod-scan-cache.json) and add 1 new mod JAR
      clearClientModScanCache();
      fs.writeFileSync(path.join(mods, 'c.jar'), zip([{ name: 'mcmod.info', data: json([{ modid: 'modc', version: '3.0.0' }]) }]));

      const openSpy = vi.spyOn(yauzl, 'open');
      const second = await scanClientModDirectory(mods, '1.12.2');
      // 1 open for forge loader manifest + ONLY 1 open for newly added c.jar (a.jar & b.jar hit persisted cache!)
      expect(openSpy).toHaveBeenCalledTimes(2);
      expect(second.mods).toEqual(expect.arrayContaining([
        { modid: 'moda', version: '1.0.0' },
        { modid: 'modb', version: '2.0.0' },
        { modid: 'modc', version: '3.0.0' },
      ]));

      // MC_MOD_SCAN_CACHE_SEC=0 disables both directory and per-JAR persisted caches
      process.env.MC_MOD_SCAN_CACHE_SEC = '0';
      openSpy.mockClear();
      const uncached = await scanClientModDirectory(mods, '1.12.2');
      expect(uncached.fromCache).toBe(false);
      expect(openSpy).toHaveBeenCalledTimes(4); // loader + all 3 mod JARs
    } finally {
      if (prevDataDir === undefined) delete process.env.MC_DATA_DIR;
      else process.env.MC_DATA_DIR = prevDataDir;
      if (prevCacheSec === undefined) delete process.env.MC_MOD_SCAN_CACHE_SEC;
      else process.env.MC_MOD_SCAN_CACHE_SEC = prevCacheSec;
    }
  });

  it('parses multi-row FML runtime modlist logs accurately with hoisted clientId sorting', () => {
    const log = [
      '[12:00:00] [Netty Client IO #1/INFO] [FML]: Attempting connection with missing mods [minecraft, FML, forge, mcp, jei, jei_addon] at CLIENT',
      '[12:00:01] [Netty Client IO #1/INFO] [FML]: Attempting connection with missing mods [minecraft, FML, forge, mcp, jei, jei_addon] at SERVER',
      '7 mods loaded, 6 mods active',
      "States: 'U' = Unloaded 'L' = Loaded 'C' = Constructed 'H' = Pre-initialized 'I' = Initialized 'J' = Post-initialized 'A' = Available 'D' = Disabled",
      '\t| State  | ID        | Version | Source        | Signature |',
      '\t| LCHIJA | minecraft | 1.12.2  | minecraft.jar | None      |',
      '\t| LCHIJA | FML       | 8.0.99  | forge.jar     | None      |',
      '\t| LCHIJA | forge     | 14.23.5 | forge.jar     | None      |',
      '\t| LCHIJA | mcp       | 9.42    | minecraft.jar | None      |',
      '\t| LCHIJA | jei       | 4.16.1  | jei.jar       | None      |',
      '\t| LCHIJA | jei_addon | 1.2.0   | addon.jar     | None      |',
      '\t| UD     | disabledm | 1.0.0   | dis.jar       | None      |',
      'Suspected Mods: None',
    ].join('\n');
    const parsed = parseFmlRuntimeModList(Buffer.from(log, 'utf8'));
    expect(parsed).toEqual([
      { modid: 'minecraft', version: '1.12.2' },
      { modid: 'FML', version: '8.0.99' },
      { modid: 'forge', version: '14.23.5' },
      { modid: 'mcp', version: '9.42' },
      { modid: 'jei', version: '4.16.1' },
      { modid: 'jei_addon', version: '1.2.0' },
    ]);
  });
});

describe('P0-6 + Guardrail 4: Lazy non-vanilla GUI loading & resident vanilla entity textures', () => {
  it('keeps minecraft:* entity/chest/skin PNGs resident for sync ItemIcons while lazily loading mod GUIs into bounded LRU', async () => {
    const root = mkTmp('lazy-gui-');
    const dir = path.join(root, 'resources');
    const chestPng = png(64, 64, (x, y) => [200, (x * 3) & 255, (y * 3) & 255, 255]);
    const skinPng = png(64, 64, (x, y) => [120, x & 255, y & 255, 255]);
    const modGuiA = png(176, 166, () => [40, 80, 160, 255]);
    const modGuiB = png(176, 166, () => [160, 80, 40, 255]);

    const packPath = path.join(root, 'mixed-gui.jar');
    fs.writeFileSync(packPath, modJar('alpha', 'ore', [200, 30, 30], '阿尔法矿', [
      { name: 'assets/minecraft/textures/entity/chest/normal.png', data: chestPng },
      { name: 'assets/minecraft/textures/entity/steve.png', data: skinPng },
      { name: 'assets/alpha/textures/gui/panel_a.png', data: modGuiA },
      { name: 'assets/alpha/textures/gui/panel_b.png', data: modGuiB },
    ]));

    const lib1 = trackLib(new ResourceLibrary(dir));
    await lib1.importFile(packPath, 'mixed-gui.jar', 'test', 'shared');
    const prof1 = lib1.profile('shared');
    const gui1 = prof1.gui as LazyGuiMap;
    expect(gui1).toBeInstanceOf(LazyGuiMap);
    expect(prof1.stats.gui).toBe(4);

    // Guardrail 4: vanilla entity/skin textures are resident in RAM immediately
    expect(gui1.isResident('minecraft:entity/chest/normal')).toBe(true);
    expect(gui1.isResident('minecraft:entity/steve')).toBe(true);

    // Non-vanilla mod GUIs are NOT resident before access, yet visible via has() / keys() / size
    expect(gui1.has('alpha:panel_a')).toBe(true);
    expect(gui1.has('alpha:panel_b')).toBe(true);
    expect(gui1.isResident('alpha:panel_a')).toBe(false);
    expect(gui1.isResident('alpha:panel_b')).toBe(false);
    expect([...gui1.keys()].sort()).toEqual([
      'alpha:panel_a',
      'alpha:panel_b',
      'minecraft:entity/chest/normal',
      'minecraft:entity/steve',
    ]);

    // Synchronous ItemIcons rendering for vanilla chest & player skull works without touching mod GUIs
    const chestKey = prof1.icons.icon('minecraft:chest', 0);
    expect(chestKey).toBe('k:minecraft:entity/chest/normal');
    const chestIcon = prof1.icons.render(chestKey!);
    expect(chestIcon).toBeTruthy();
    expect(PNG.sync.read(chestIcon!).width).toBe(32);

    const skullKey = prof1.icons.icon('minecraft:skull', 3);
    expect(skullKey).toBeTruthy();
    expect(prof1.icons.render(skullKey!)).toBeTruthy();
    expect(gui1.isResident('alpha:panel_a')).toBe(false);

    // Async & sync on-demand reads decode valid sanitized PNGs and populate the LRU
    const bufA = await gui1.getAsync('alpha:panel_a');
    expect(bufA).toBeTruthy();
    expect(PNG.sync.read(bufA!).width).toBe(176);
    expect(gui1.isResident('alpha:panel_a')).toBe(true);

    // Survives cold reload (both profile-cache disabled and enabled) without eagerly decoding mod GUIs
    const libCold = trackLib(new ResourceLibrary(dir, { profileCache: false }));
    const guiCold = libCold.profile('shared').gui as LazyGuiMap;
    expect(guiCold.isResident('minecraft:entity/chest/normal')).toBe(true);
    expect(guiCold.isResident('alpha:panel_b')).toBe(false);
    const bufB = guiCold.get('alpha:panel_b');
    expect(bufB).toBeTruthy();
    expect(PNG.sync.read(bufB!).height).toBe(166);
    expect(guiCold.isResident('alpha:panel_b')).toBe(true);

    // Bounded LRU evicts oldest non-vanilla entry while never evicting resident minecraft:* entries
    const bounded = new LazyGuiMap(1);
    bounded.setResident('minecraft:entity/steve', gui1.get('minecraft:entity/steve')!);
    for (const [k, ref] of guiCold.lazyEntries()) bounded.setLazy(k, ref);
    expect(bounded.get('alpha:panel_a')).toBeTruthy();
    expect(bounded.isResident('alpha:panel_a')).toBe(true);
    expect(bounded.get('alpha:panel_b')).toBeTruthy();
    expect(bounded.lruSize()).toBe(1);
    expect(bounded.isResident('alpha:panel_a')).toBe(false);
    expect(bounded.isResident('alpha:panel_b')).toBe(true);
    expect(bounded.isResident('minecraft:entity/steve')).toBe(true);
  });
});

describe('P0-7: ModMatcher compaction + snapshot parity & zero-copy tile compositing', () => {
  it('releases temporary build inputs after stats() and round-trips through MatcherSnapshot identically', () => {
    const lang = new Map<string, string>([
      ['tile.mekanism.ore.copper.name', '铜矿石'],
      ['tile.mekanism.ore.tin.name', '锡矿石'],
      ['item.mekanism.ingot_copper.name', '铜锭'],
    ]);
    const enLang = new Map<string, string>([
      ['tile.mekanism.ore.copper.name', 'Copper Ore'],
      ['tile.mekanism.ore.tin.name', 'Tin Ore'],
      ['item.mekanism.ingot_copper.name', 'Copper Ingot'],
    ]);
    const langDomains = new Map<string, readonly string[]>([
      ['mekanism', ['tile.mekanism.ore.copper.name', 'tile.mekanism.ore.tin.name', 'item.mekanism.ingot_copper.name']],
    ]);
    const textures = [
      'mekanism:ore_copper',
      'mekanism:ore_tin',
      'mekanism:items/ingot_copper',
    ];
    const matcher = new ModMatcher({ lang, enLang, langDomains, textures });
    const stats = matcher.stats();
    expect(stats).toEqual({ blockMatched: 2, blockTotal: 2, itemMatched: 1, itemTotal: 1 });

    // Build-only inputs released after stats()
    expect((matcher as unknown as { enLang: Map<string, string> }).enLang.size).toBe(0);
    expect((matcher as unknown as { texByDomain: Map<string, string[]> }).texByDomain.size).toBe(0);

    const snap = matcher.exportSnapshot();
    const hydrated = ModMatcher.fromSnapshot(snap, { lang });
    expect(hydrated.stats()).toEqual(stats);
    expect(hydrated.atlasTextures()).toEqual(matcher.atlasTextures());
    expect(hydrated.match('mekanism:ore', 0, 'block')).toEqual(matcher.match('mekanism:ore', 0, 'block'));
    expect(hydrated.match('mekanism:ore', 1, 'block')).toEqual(matcher.match('mekanism:ore', 1, 'block'));
    expect(hydrated.match('mekanism:ingot_copper', 0, 'item')).toEqual(matcher.match('mekanism:ingot_copper', 0, 'item'));
    expect(hydrated.variantCount('mekanism:ore', 'block')).toBe(matcher.variantCount('mekanism:ore', 'block'));
  });

  it('reuses untinted single-layer tile Uint8Array without copying, cleans dirty clear pixels, and caches tilePng', () => {
    const cleanRaw = new Uint8Array(16 * 16 * 4);
    for (let i = 0; i < cleanRaw.length; i += 4) {
      cleanRaw[i] = 100; cleanRaw[i + 1] = 150; cleanRaw[i + 2] = 200; cleanRaw[i + 3] = 255;
    }
    const cleanTile = toTile(16, 16, cleanRaw)!;
    const textures = new Map<string, Uint8Array>([['mod:clean', cleanTile]]);
    const shared = composite([{ tex: 'mod:clean', tint: false }], textures, null);
    expect(shared).toBe(cleanTile); // zero-copy reference sharing

    // Tinted layer allocates a fresh buffer without mutating the source tile
    const tinted = composite([{ tex: 'mod:clean', tint: true }], textures, [0x91, 0xbd, 0x59]);
    expect(tinted).not.toBe(cleanTile);
    expect(cleanTile[0]).toBe(100);

    // Dirty RGB under alpha=0 falls back to alpha-zeroed copy
    const dirtyTile = new Uint8Array(16 * 16 * 4);
    dirtyTile[0] = 255; dirtyTile[3] = 0;
    textures.set('mod:dirty', dirtyTile);
    const sanitized = composite([{ tex: 'mod:dirty', tint: false }], textures, null)!;
    expect(sanitized).not.toBe(dirtyTile);
    expect(sanitized[0]).toBe(0);

    // WeakMap caches encoded 16x16 preview PNG
    const png1 = tilePng(cleanTile);
    const png2 = tilePng(cleanTile);
    expect(png2).toBe(png1);
  });
});

describe('P1-2 + P1-4: Profile compiled disk cache, idle parsed eviction, dispose, and batch commit', () => {
  it('hydrates Profile from disk cache without parsing .json.gz packs and invalidates on look/order changes', async () => {
    const root = mkTmp('profile-disk-cache-');
    const dir = path.join(root, 'resources');
    const jarA = path.join(root, 'alpha.jar');
    const jarB = path.join(root, 'beta.jar');
    fs.writeFileSync(jarA, modJar('alpha', 'ore', [210, 40, 40], '阿尔法矿', [
      { name: 'assets/alpha/textures/items/gem.png', data: solid(240, 200, 30) },
      { name: 'assets/alpha/lang/en_us.lang', data: Buffer.from('tile.alpha.ore.name=Alpha Ore\nitem.alpha.gem.name=Alpha Gem\n') },
      { name: 'assets/alpha/textures/gui/furnace.png', data: png(128, 128, () => [50, 60, 70, 255]) },
    ]));
    fs.writeFileSync(jarB, modJar('beta', 'stone', [40, 60, 210], '贝塔石'));

    const lib1 = trackLib(new ResourceLibrary(dir));
    await lib1.importFiles([
      { file: jarA, name: 'alpha.jar' },
      { file: jarB, name: 'beta.jar' },
    ], 'test', 'shared');
    const p1 = lib1.profile('shared');
    expect(lib1.wasProfileLoadedFromDiskCache('shared')).toBe(false);

    // Restart: new ResourceLibrary loads compiled profile from profile-cache/*.bin without parsing .json.gz packs!
    const lib2 = trackLib(new ResourceLibrary(dir));
    const p2 = lib2.profile('shared');
    expect(lib2.wasProfileLoadedFromDiskCache('shared')).toBe(true);
    expect(lib2.parsedCacheSize()).toBe(0);
    expect(p2.atlasHash).toBe(p1.atlasHash);
    expect(p2.appearance!.png!.equals(p1.appearance!.png!)).toBe(true);
    expect(p2.colors).toEqual(p1.colors);
    expect(p2.stats).toEqual(p1.stats);
    expect(p2.lang.get('tile.alpha.ore.name')).toBe('阿尔法矿');
    expect(lookFor(p2.appearance, 'alpha:ore', 0)?.faces).toEqual(lookFor(p1.appearance, 'alpha:ore', 0)?.faces);
    const oreTileIdx = lookFor(p2.appearance, 'alpha:ore', 0)!.faces[0]!;
    expect(p2.appearance!.tilePixels![oreTileIdx]).toBe(p2.textures.get('alpha:ore'));
    const gemIconKey = p2.icons.icon('alpha:gem', 0, false);
    expect(gemIconKey).toBe(p1.icons.icon('alpha:gem', 0, false));
    expect(p2.icons.render(gemIconKey!)!.equals(p1.icons.render(gemIconKey!)!)).toBe(true);
    expect((p2.gui as LazyGuiMap).isResident('alpha:furnace')).toBe(false);
    expect((p2.gui as LazyGuiMap).get('alpha:furnace')).toBeTruthy();

    // Relocating the resources directory preserves disk-cache hit AND portable lazy GUI paths
    lib1.dispose();
    lib2.dispose();
    const movedDir = path.join(root, 'resources-relocated');
    fs.renameSync(dir, movedDir);
    const libMoved = trackLib(new ResourceLibrary(movedDir));
    const pMoved = libMoved.profile('shared');
    expect(libMoved.wasProfileLoadedFromDiskCache('shared')).toBe(true);
    expect((pMoved.gui as LazyGuiMap).isResident('alpha:furnace')).toBe(false);
    expect((pMoved.gui as LazyGuiMap).get('alpha:furnace')).toBeTruthy();

    // Mutating manual look invalidates cache hash and rebuilds cleanly
    libMoved.setManualLook({ block: 'alpha:custom_machine', meta: 0, faces: { side: 'beta:stone' } });
    const p3 = libMoved.profile('shared');
    expect(libMoved.wasProfileLoadedFromDiskCache('shared')).toBe(false);
    expect(lookFor(p3.appearance, 'alpha:custom_machine', 0)).toBeTruthy();
  });

  it('evicts parsed pack cache after idle timeout with unref timer, cleans up on dispose(), and coalesces batch commits', async () => {
    const root = mkTmp('batch-and-idle-');
    const dir = path.join(root, 'resources');
    const jars = ['m1', 'm2', 'm3', 'm4'].map((ns, idx) => {
      const f = path.join(root, `${ns}.jar`);
      fs.writeFileSync(f, modJar(ns, 'block', [40 * (idx + 1), 80, 120], `方块${idx}`));
      return { file: f, name: `${ns}.jar` };
    });

    const lib = trackLib(new ResourceLibrary(dir, { parsedIdleMs: 25 }));
    const origRenameSync = fs.renameSync;
    const origFsyncSync = fs.fsyncSync;
    let libJsonCommits = 0;
    let fsyncCalls = 0;
    vi.spyOn(fs, 'renameSync').mockImplementation(((oldPath: fs.PathLike, newPath: fs.PathLike) => {
      if (path.basename(String(newPath)) === 'library.json') libJsonCommits++;
      return origRenameSync(oldPath, newPath);
    }) as typeof fs.renameSync);
    vi.spyOn(fs, 'fsyncSync').mockImplementation(((fd: number) => {
      fsyncCalls++;
      return origFsyncSync(fd);
    }) as typeof fs.fsyncSync);

    await lib.importFiles(jars, 'batch-test', 'shared');
    // 4 packs imported in one batch -> library.json atomically flushed & fsynced exactly ONCE upon batch release!
    expect(libJsonCommits).toBe(1);
    expect(fsyncCalls).toBe(1);
    expect(lib.packs()).toHaveLength(4);
    expect(lib.parsedCacheSize()).toBe(4);

    // Wait past idle eviction window -> parsed pack cache automatically drops to 0
    await new Promise((r) => setTimeout(r, 60));
    expect(lib.parsedCacheSize()).toBe(0);

    // Profile still builds cleanly on demand after parsed cache eviction
    const prof = lib.profile('shared');
    expect(prof.stats.textured).toBe(4);
    lib.dispose();
    expect(lib.parsedCacheSize()).toBe(0);
  });

  it('supports 1.7.10 Lcpw/mods/fml/common/Mod; + pipe ModIDs and deduplicates concurrent directory scans', async () => {
    const legacyAnnotated = modAnnotatedClass('BuildCraft|Core', '7.1.25', 'Lcpw/mods/fml/common/Mod;');
    expect(legacyAnnotated.includes(MOD_DESCRIPTOR_BUF, 8)).toBe(true);
    expect(parseModAnnotationClassFile(legacyAnnotated)).toEqual([{ modid: 'BuildCraft|Core', version: '7.1.25' }]);

    const root = mkTmp('forge-1710-and-inflight-');
    const dataDir = path.join(root, 'data');
    const mods = setupForgeClientRoot(root);
    const prevDataDir = process.env.MC_DATA_DIR;
    const prevCacheSec = process.env.MC_MOD_SCAN_CACHE_SEC;
    process.env.MC_DATA_DIR = dataDir;
    delete process.env.MC_MOD_SCAN_CACHE_SEC;

    try {
      clearClientModScanCache({ removePersisted: true });
      const jar1710 = path.join(mods, 'bc-core.jar');
      fs.writeFileSync(jar1710, zip([
        { name: 'buildcraft/BuildCraftCore.class', data: legacyAnnotated },
        { name: 'mcmod.info', data: json([
          { modid: 'BuildCraft|Core', version: '7.1.25' },
          { modid: 'BuildCraft|Factory', version: '7.1.25' },
        ]) },
      ]));
      const jarRes = await readJarMods(jar1710, '1.7.10');
      expect(jarRes.mods).toEqual([
        { modid: 'BuildCraft|Core', version: '7.1.25' },
        { modid: 'BuildCraft|Factory', version: '7.1.25' },
      ]);

      // Two concurrent cold scans of the same directory share one in-flight scan without unpacking twice
      const openSpy = vi.spyOn(yauzl, 'open');
      const [s1, s2] = await Promise.all([
        scanClientModDirectory(mods, '1.12.2'),
        scanClientModDirectory(mods, '1.12.2'),
      ]);
      expect(openSpy).toHaveBeenCalledTimes(2); // 1 loader jar + 1 mod jar total across both callers!
      expect(s1.mods).toEqual(s2.mods);
    } finally {
      if (prevDataDir === undefined) delete process.env.MC_DATA_DIR;
      else process.env.MC_DATA_DIR = prevDataDir;
      if (prevCacheSec === undefined) delete process.env.MC_MOD_SCAN_CACHE_SEC;
      else process.env.MC_MOD_SCAN_CACHE_SEC = prevCacheSec;
    }
  });

  it('drops corrupt-IDAT GUI PNGs before keep, deduplicates concurrent LazyGuiMap.getAsync, and guards stale LRU writes', async () => {
    const root = mkTmp('lazy-gui-hardening-');
    const dir = path.join(root, 'resources');
    const validGuiA = png(64, 64, () => [30, 120, 210, 255]);
    const validGuiB = png(64, 64, () => [210, 120, 30, 255]);
    // Valid 24-byte PNG + IHDR header (64x64) followed by corrupt IDAT/truncated stream
    const corruptGui = Buffer.concat([validGuiA.subarray(0, 33), Buffer.from('corrupt-idat-stream')]);

    const packPath = path.join(root, 'gui-pack.jar');
    fs.writeFileSync(packPath, modJar('gamma', 'ore', [100, 180, 90], '伽马矿', [
      { name: 'assets/gamma/textures/gui/good_a.png', data: validGuiA },
      { name: 'assets/gamma/textures/gui/good_b.png', data: validGuiB },
      { name: 'assets/gamma/textures/gui/broken.png', data: corruptGui },
    ]));

    const lib = trackLib(new ResourceLibrary(dir, { profileCache: false }));
    await lib.importFile(packPath, 'gui-pack.jar', 'test', 'shared');
    expect(lib.profile('shared').gui.has('gamma:broken')).toBe(false);

    // Evict parsed cache so cold reload re-parses saved .json.gz with lazyModGuiPackFile
    lib.evictParsedCache();
    lib.setAutoEnabled(false); // invalidate in-memory profile to force cold reload from .json.gz
    const profReload = lib.profile('shared');
    const gui = profReload.gui as LazyGuiMap;
    expect(gui.has('gamma:broken')).toBe(false);
    expect(gui.has('gamma:good_a')).toBe(true);
    expect(gui.has('gamma:good_b')).toBe(true);

    // Concurrent getAsync across same-key AND same-pack entries reads/gunzips the .json.gz pack file ONCE
    const readFileSpy = vi.spyOn(fs.promises, 'readFile');
    const [a1, a2, b1] = await Promise.all([
      gui.getAsync('gamma:good_a'),
      gui.getAsync('gamma:good_a'),
      gui.getAsync('gamma:good_b'),
    ]);
    expect(readFileSpy).toHaveBeenCalledTimes(1);
    expect(a1).toBeTruthy();
    expect(a2).toBe(a1);
    expect(b1).toBeTruthy();

    // Deleting a key while getAsync is in flight must not resurrect it into the LRU
    const raceGui = new LazyGuiMap();
    for (const [k, ref] of gui.lazyEntries()) raceGui.setLazy(k, ref);
    const pending = raceGui.getAsync('gamma:good_a');
    raceGui.delete('gamma:good_a');
    const afterDelete = await pending;
    expect(afterDelete).toBeUndefined();
    expect(raceGui.isResident('gamma:good_a')).toBe(false);
    expect(raceGui.lruSize()).toBe(0);
  });

  it('hydrates ModMatcher domains & Profile.enLang lazily on demand and rejects malformed MPC2 .bin indices', async () => {
    const root = mkTmp('lazy-hydration-and-mpc2-');
    const dir = path.join(root, 'resources');
    const jarA = path.join(root, 'alpha.jar');
    const jarB = path.join(root, 'beta.jar');
    fs.writeFileSync(jarA, modJar('alpha', 'ore', [210, 40, 40], '阿尔法矿', [
      { name: 'assets/alpha/lang/en_us.lang', data: Buffer.from('tile.alpha.ore.name=Alpha Ore\n') },
    ]));
    fs.writeFileSync(jarB, modJar('beta', 'stone', [40, 60, 210], '贝塔石', [
      { name: 'assets/beta/lang/en_us.lang', data: Buffer.from('tile.beta.stone.name=Beta Stone\n') },
    ]));

    const lib1 = trackLib(new ResourceLibrary(dir));
    await lib1.importFiles([
      { file: jarA, name: 'alpha.jar' },
      { file: jarB, name: 'beta.jar' },
    ], 'test', 'shared');
    const p1 = lib1.profile('shared');
    // Singleton entries trim unused variantTokens in exported snapshot
    const snap = p1.matcher.exportSnapshot();
    expect(snap.domains.every((d) => d.entries.every((e) => e.variantTokens === undefined))).toBe(true);
    // Fresh profile does not retain eager enLang Map until accessed
    expect(lib1.isProfileEnLangLoaded('shared')).toBe(false);
    expect(p1.enLang.get('tile.alpha.ore.name')).toBe('Alpha Ore');
    expect(lib1.isProfileEnLangLoaded('shared')).toBe(true);
    expect(p1.enLang).toBe(p1.enLang);

    // Cold restart hitting MPC2 disk cache: 0 ModMatcher domains hydrated and enLang unloaded initially
    const lib2 = trackLib(new ResourceLibrary(dir));
    const p2 = lib2.profile('shared');
    expect(lib2.wasProfileLoadedFromDiskCache('shared')).toBe(true);
    expect(p2.matcher.hydratedDomainCount()).toBe(0);
    expect(lib2.isProfileEnLangLoaded('shared')).toBe(false);
    expect(p2.matcher.stats()).toEqual(p1.matcher.stats());
    expect(p2.matcher.hydratedDomainCount()).toBe(0);

    // Matching 'alpha:ore' hydrates ONLY 'alpha', keeping 'beta' compact
    expect(p2.matcher.match('alpha:ore', 0, 'block')?.name).toBe('阿尔法矿');
    expect(p2.matcher.hydratedDomainCount()).toBe(1);

    // Accessing p2.enLang lazily loads companion .enlang with stable identity
    expect(p2.enLang.get('tile.beta.stone.name')).toBe('Beta Stone');
    expect(lib2.isProfileEnLangLoaded('shared')).toBe(true);
    expect(p2.enLang).toBe(p2.enLang);

    // Corrupting tileTexIdx out-of-range in MPC2 .bin safely falls back to full rebuild without throwing
    const cacheDir = path.join(dir, 'profile-cache');
    const binName = fs.readdirSync(cacheDir).find((f) => f.endsWith('.bin'))!;
    const binPath = path.join(cacheDir, binName);
    const raw = zlib.inflateSync(fs.readFileSync(binPath));
    const jsonLen = raw.readUInt32LE(4);
    const metaObj = JSON.parse(raw.subarray(8, 8 + jsonLen).toString('utf8')) as { appearance: { tileTexIdx: number[] } };
    metaObj.appearance.tileTexIdx[0] = 999999; // out-of-bounds positive index
    const badJson = Buffer.from(JSON.stringify(metaObj), 'utf8');
    const badHeader = Buffer.allocUnsafe(8);
    Buffer.from('MPC2', 'ascii').copy(badHeader, 0);
    badHeader.writeUInt32LE(badJson.length, 4);
    const badBin = Buffer.concat([badHeader, badJson, raw.subarray(8 + jsonLen)]);
    fs.writeFileSync(binPath, zlib.deflateSync(badBin, { level: 1 }));

    const lib3 = trackLib(new ResourceLibrary(dir));
    const p3 = lib3.profile('shared');
    expect(lib3.wasProfileLoadedFromDiskCache('shared')).toBe(false);
    expect(p3.atlasHash).toBe(p1.atlasHash);
  });
});
