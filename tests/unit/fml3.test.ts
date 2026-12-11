import { createRequire } from 'node:module';
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { Writer } from '../../src/server/forge/fml.js';
import { parseModsToml } from '../../src/server/forge/client-mods.js';
import {
  encodeLoginWrapper,
  FML3_C2S_ACK,
  FML3_C2S_MOD_LIST_REPLY,
  FML3_HANDSHAKE_CHANNEL,
  FML3_LOGIN_WRAPPER,
  FML3_S2C_CONFIG_DATA,
  FML3_S2C_MOD_LIST,
  FML3_S2C_REGISTRY,
  Fml3Handshake,
  unwrapLoginWrapper,
} from '../../src/server/forge/fml3.js';

const require = createRequire(import.meta.url);
const nbt = require('prismarine-nbt');

describe('Forge 1.20.1 FML3 handshake and mods.toml parser', () => {
  it('wraps/unwraps fml:loginwrapper and completes S2CModList -> S2CRegistry -> S2CConfigData', () => {
    const fml3 = new Fml3Handshake([{ modid: 'examplemod', version: '1.2.0' }]);

    // 1. S2CModList
    const modListPayload = new Writer()
      .varint(FML3_S2C_MOD_LIST)
      .varint(3).str('minecraft').str('forge').str('examplemod')
      .varint(1).str('fml:handshake').str('32')
      .varint(1).str('minecraft:block')
      .buf();
    const res1 = fml3.handleLoginPluginRequest(FML3_LOGIN_WRAPPER, encodeLoginWrapper(FML3_HANDSHAKE_CHANNEL, modListPayload));
    expect(res1.handled).toBe(true);
    expect(fml3.phase).toBe('MODLIST');
    expect(fml3.serverMods.map((m) => m.modid)).toEqual(['minecraft', 'forge', 'examplemod']);
    const reply1 = unwrapLoginWrapper(res1.response!);
    expect(reply1.channel).toBe(FML3_HANDSHAKE_CHANNEL);
    expect(reply1.payload[0]).toBe(FML3_C2S_MOD_LIST_REPLY);

    // 2. S2CRegistry (gzipped NBT snapshot for minecraft:block)
    const snapNbt = nbt.writeUncompressed({
      type: 'compound',
      name: '',
      value: {
        ids: {
          type: 'list',
          value: {
            type: 'compound',
            value: [
              { K: { type: 'string', value: 'minecraft:stone' }, V: { type: 'int', value: 1 } },
              { K: { type: 'string', value: 'examplemod:custom_block' }, V: { type: 'int', value: 2050 } },
            ],
          },
        },
      },
    }, 'big');
    const gzSnap = zlib.gzipSync(snapNbt);
    const regPayload = Buffer.concat([
      new Writer().varint(FML3_S2C_REGISTRY).str('minecraft:block').bool(true).buf(),
      gzSnap,
    ]);
    const res2 = fml3.handleLoginPluginRequest(FML3_LOGIN_WRAPPER, encodeLoginWrapper(FML3_HANDSHAKE_CHANNEL, regPayload));
    expect(res2.handled).toBe(true);
    expect(fml3.phase).toBe('REGISTRIES');
    expect(fml3.registries.get('minecraft:blocks')?.get(2050)).toBe('examplemod:custom_block');
    expect(res2.events.some((e) => e.kind === 'registry' && e.name === 'minecraft:blocks')).toBe(true);
    const reply2 = unwrapLoginWrapper(res2.response!);
    expect(reply2.payload[0]).toBe(FML3_C2S_ACK);

    // 3. S2CConfigData -> Ack
    const cfgPayload = new Writer().varint(FML3_S2C_CONFIG_DATA).str('examplemod-server.toml').buf();
    const res3 = fml3.handleLoginPluginRequest(FML3_LOGIN_WRAPPER, encodeLoginWrapper(FML3_HANDSHAKE_CHANNEL, cfgPayload));
    expect(res3.handled).toBe(true);
    expect(unwrapLoginWrapper(res3.response!).payload[0]).toBe(FML3_C2S_ACK);

    const done = fml3.markComplete();
    expect(done).toEqual([{ kind: 'done' }]);
    expect(fml3.phase).toBe('COMPLETE');
  });

  it('parses META-INF/mods.toml including ${file.jarVersion} substitution', () => {
    const toml = Buffer.from(`
modLoader="javafml"
loaderVersion="[47,)"
[[mods]]
modId="examplemod"
version="\${file.jarVersion}"
[[mods]]
modId="second_mod"
version="2.4.1"
`, 'utf8');
    expect(parseModsToml(toml, '1.5.3')).toEqual([
      { modid: 'examplemod', version: '1.5.3' },
      { modid: 'second_mod', version: '2.4.1' },
    ]);
  });

  it('ignores # inside quoted values and [section] lines inside multiline descriptions in mods.toml', () => {
    const toml = Buffer.from(`
[[mods]]
modId="quotedhash"
description='''
[not_a_section]
example info # comment
'''
version="1.0.0+mc#763"
[[dependencies.quotedhash]]
modId="forge"
`, 'utf8');
    expect(parseModsToml(toml)).toEqual([
      { modid: 'quotedhash', version: '1.0.0+mc#763' },
    ]);
  });
});
