import { describe, expect, it } from 'vitest';
import { FmlClientHandshake, Reader, Writer } from '../../src/server/forge/fml';
import { isUsableFmlRuntimeLog, parseFmlRuntimeModList } from '../../src/server/forge/runtime-modlist';

const row = (state: string, id: string, version: string, source: string) =>
  `| ${state} | ${id} |\r\n${version} | ${source}\r\n |`;

function runtimeLog(client: string, server = client) {
  return [
    `[Client thread/INFO]: Attempting connection with missing mods [${client}] at CLIENT`,
    `[Client thread/INFO]: Attempting connection with missing mods [${server}] at SERVER`,
    'FML: MCP 9.42 4 mods loaded, 3 mods active',
    "States: 'U' = Unloaded 'L' = Loaded 'C' = Constructed",
    '| State | ID | Version | Source |',
    row('LCHIJA', 'minecraft', '1.12.2', 'minecraft.jar'),
    row('LCHIJA', 'FML', '8.0.99.99', 'minecraft.jar'),
    row('LCHIJA', 'igi|bloodmagicintegration', '1.2', 'integration.jar'),
    row('D', 'disabledmod', '99.0', 'disabled.jar'),
    'Suspected Mods:',
  ].join('\n');
}

describe('Forge runtime ModList log parser', () => {
  it('uses the active client list and matching runtime versions, including IDs outside the usual charset', () => {
    const mods = parseFmlRuntimeModList(runtimeLog('minecraft, FML, igi|bloodmagicintegration'));
    expect(mods).toEqual([
      { modid: 'minecraft', version: '1.12.2' },
      { modid: 'FML', version: '8.0.99.99' },
      { modid: 'igi|bloodmagicintegration', version: '1.2' },
    ]);
    const handshake = new FmlClientHandshake(mods!);
    const events = handshake.handle('FML|HS', new Writer().u8(0).u8(2).i32(0).buf());
    const payload = events.find((event) => event.kind === 'send' && event.channel === 'FML|HS' && event.data[0] === 2);
    expect(payload?.kind).toBe('send');
    if (payload?.kind !== 'send') throw new Error('FML ModList payload was not emitted');
    const reader = new Reader(payload.data);
    expect(reader.u8()).toBe(2);
    const sent = Array.from({ length: reader.count(4096) }, () => ({ modid: reader.str(256), version: reader.str(256) }));
    expect(sent).toEqual(mods);
  });

  it('rejects client/server disagreement, duplicate IDs, inactive rows, and absent version evidence', () => {
    expect(parseFmlRuntimeModList(runtimeLog('minecraft, FML', 'minecraft'))).toBeNull();
    expect(parseFmlRuntimeModList(runtimeLog('minecraft, minecraft'))).toBeNull();
    expect(parseFmlRuntimeModList(runtimeLog('minecraft, FML, disabledmod'))).toBeNull();
    expect(parseFmlRuntimeModList(runtimeLog('minecraft, missing'))).toBeNull();
  });

  it('requires a complete table and matching active-count evidence', () => {
    const valid = runtimeLog('minecraft, FML, igi|bloodmagicintegration');
    expect(parseFmlRuntimeModList(valid.replace('4 mods loaded, 3 mods active', '4 mods loaded, 2 mods active'))).toBeNull();
    expect(parseFmlRuntimeModList(valid.replace('Suspected Mods:', ''))).toBeNull();
    expect(parseFmlRuntimeModList(valid.replace('Attempting connection with missing mods [minecraft, FML, igi|bloodmagicintegration] at SERVER', ''))).toBeNull();
  });

  it('accepts only bounded, recent logs no older than the input JAR set', () => {
    const now = 1_800_000_000_000;
    const latestJar = now - 1000;
    expect(isUsableFmlRuntimeLog(1, latestJar, latestJar, now)).toBe(true);
    expect(isUsableFmlRuntimeLog(16 * 1024 * 1024, latestJar, latestJar, now)).toBe(true);
    expect(isUsableFmlRuntimeLog(0, latestJar, latestJar, now)).toBe(false);
    expect(isUsableFmlRuntimeLog(16 * 1024 * 1024 + 1, latestJar, latestJar, now)).toBe(false);
    expect(isUsableFmlRuntimeLog(1, latestJar - 1, latestJar, now)).toBe(false);
    expect(isUsableFmlRuntimeLog(1, now - 14 * 24 * 60 * 60 * 1000 - 1, latestJar, now)).toBe(false);
    expect(isUsableFmlRuntimeLog(1, now + 1, latestJar, now)).toBe(false);
  });
});
