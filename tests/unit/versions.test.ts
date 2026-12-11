// Capability registry invariants for Minecraft versions (extensible to future versions).
import { describe, expect, it } from 'vitest';
import { DEFAULT_MC_VERSION, SUPPORTED_MC_VERSIONS, VERSION_LIST, VERSION_SPECS, normalizeMcVersion, versionSpecOf } from '../../src/shared/versions';
import { armorSlotFor } from '../../src/shared/armor';

describe('minecraft version capabilities', () => {
  it('exposes consistent metadata for every supported version', () => {
    expect(SUPPORTED_MC_VERSIONS).toContain(DEFAULT_MC_VERSION);
    expect(VERSION_LIST.map((v) => v.id)).toEqual([...SUPPORTED_MC_VERSIONS]);
    for (const spec of VERSION_LIST) {
      expect(VERSION_SPECS[spec.id]).toBe(spec);
      expect(spec.protocol).toBeGreaterThan(0);
      expect(spec.adapters.length).toBeGreaterThan(0);
      expect(spec.playerSlots).toBe(spec.hasOffhand ? 46 : 45);
      expect(typeof spec.teInChunk).toBe('boolean');
      expect(['v2_double_uuid', 'v1_fixed_int']).toContain(spec.fmlEntitySpawnFormat);
      expect(typeof spec.hasEntityAdjust).toBe('boolean');
    }
    expect(versionSpecOf('1.12.2').teInChunk).toBe(true);
    expect(versionSpecOf('1.7.10').teInChunk).toBe(false);
    expect(versionSpecOf('1.7.10').hasEntityAdjust).toBe(true);
  });

  it('normalizes missing or unknown versions to the default safely', () => {
    expect(normalizeMcVersion(undefined)).toBe(DEFAULT_MC_VERSION);
    expect(normalizeMcVersion(null)).toBe(DEFAULT_MC_VERSION);
    expect(normalizeMcVersion('9.9.9')).toBe(DEFAULT_MC_VERSION);
    expect(versionSpecOf('1.7.10').hasOffhand).toBe(false);
    expect(versionSpecOf('1.12.2').hasOffhand).toBe(true);
  });

  it('drives elytra armor validation from version capability', () => {
    expect(armorSlotFor('minecraft:elytra', '1.12.2')).toBe(6);
    expect(armorSlotFor('minecraft:elytra', '1.7.10')).toBeNull();
  });
});
