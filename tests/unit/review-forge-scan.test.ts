import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clearClientModScanCache, scanClientModDirectory } from '../../src/server/forge/client-mods';
import { zip } from '../helpers/archive';

let root: string, mods: string;
const day = 86_400_000;
const oldDate = new Date(Date.now() - 20 * day);
function write(file: string, bytes: string | Buffer, at = oldDate) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  fs.utimesSync(file, at, at);
}
function loader(mc: string, forge: string) {
  write(path.join(root, 'libraries/net/minecraftforge/forge', mc + '-' + forge, 'forge.jar'),
    zip([{ name: 'META-INF/MANIFEST.MF', data: Buffer.from('Implementation-Version: ' + forge + '\r\n') }]));
}
function jar(name: string) {
  write(path.join(mods, name + '.jar'), zip([{ name: 'mcmod.info', data: Buffer.from(JSON.stringify([{ modid: name, version: '1.0' }])) }]));
}
function runtime(mc: string, at: Date) {
  write(path.join(root, 'logs/latest.log'), [
    'Attempting connection with missing mods [minecraft, runtime] at CLIENT',
    'Attempting connection with missing mods [minecraft, runtime] at SERVER',
    'FML: 2 mods loaded, 2 mods active', "States: 'U' = Unloaded",
    '| L | minecraft | ' + mc + ' | minecraft.jar |', '| L | runtime | 2 | runtime.jar |', 'Suspected Mods:',
  ].join('\n'), at);
}
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-version-scan-'));
  mods = path.join(root, 'mods');
  vi.stubEnv('MC_DATA_DIR', root);
  vi.stubEnv('MC_MOD_SCAN_CACHE_SEC', '');
  fs.mkdirSync(path.join(root, 'versions'));
  jar('first');
  loader('1.12.2', '14.23.5.2860');
  loader('1.7.10', '10.13.4.1558');
  loader('1.20.1', '47.3.0');
});
afterEach(() => {
  vi.restoreAllMocks();
  clearClientModScanCache();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});
it('selects each target loader and ignores the runtime table of a different Minecraft version', async () => {
  runtime('1.12.2', new Date(Date.now() - day));
  for (const [mc, version] of [['1.7.10','10.13.4.1558'], ['1.12.2','14.23.5.2860'], ['1.20.1','47.3.0']]) {
    const result = await scanClientModDirectory(mods, mc);
    expect(result.forgeVersion).toBe(version);
    expect(result.source).toBe(mc === '1.12.2' ? 'runtime-log' : 'jar-metadata');
    expect(result.mods.find(m => m.modid === 'minecraft')?.version).toBe(mc);
  }
});
it('expires a 13-day-old runtime log at its original absolute deadline', async () => {
  const now = Date.now();
  runtime('1.12.2', new Date(now - 13 * day));
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  expect((await scanClientModDirectory(mods)).source).toBe('runtime-log');
  expect((await scanClientModDirectory(mods)).fromCache).toBe(true);
  clock.mockReturnValue(now + 2 * day);
  expect(await scanClientModDirectory(mods)).toMatchObject({ source: 'jar-metadata', fromCache: false });
});
it('starts a separate scan when the directory changes while the previous scan is in flight', async () => {
  const first = scanClientModDirectory(mods);
  jar('added');
  const second = scanClientModDirectory(mods);
  const [, changed] = await Promise.all([first, second]);
  expect(changed.fromCache).toBe(false);
  expect(changed.mods).toContainEqual({ modid: 'added', version: '1.0' });
  expect((await scanClientModDirectory(mods)).fromCache).toBe(true);
});
