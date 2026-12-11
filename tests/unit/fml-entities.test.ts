import { describe, expect, it } from 'vitest';
import { Instance } from '../../src/server/instance/instance';
import { Writer, parseFmlRuntime, parseFmlRuntimeMessage } from '../../src/server/forge/fml';
import { versionSpecOf } from '../../src/shared/versions';

describe('Phase 2: FML runtime EntitySpawn / EntityAdjust parsing', () => {
  it('parses 1.12.2 EntitySpawn fixed header (double coords + UUID) and ignores trailing mod spawnData', () => {
    const w = new Writer().u8(2).i32(420).str('thaumcraft').i32(7);
    const uuid = Buffer.alloc(16);
    uuid.writeUInt32BE(0x11223344, 0);
    w.parts.push(uuid);
    const doubles = Buffer.alloc(24);
    doubles.writeDoubleBE(12.5, 0);
    doubles.writeDoubleBE(64.25, 8);
    doubles.writeDoubleBE(-8.5, 16);
    w.parts.push(doubles);
    w.u8(64).u8(0).u8(128);
    // Arbitrary opaque mod trailing bytes:
    w.parts.push(Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02]));
    const buf = w.buf();

    // Legacy API invariant preserved:
    expect(parseFmlRuntime(buf)).toBeNull();

    const parsed = parseFmlRuntimeMessage(buf, versionSpecOf('1.12.2'));
    expect(parsed).toMatchObject({
      kind: 'entity_spawn',
      entityId: 420,
      modId: 'thaumcraft',
      modEntityTypeId: 7,
      x: 12.5,
      y: 64.25,
      z: -8.5,
    });
  });

  it('parses 1.7.10 EntitySpawn (fixed-point ints) and EntityAdjust via VersionSpec flags', () => {
    const spawn17 = new Writer()
      .u8(2).i32(99).str('twilightforest').i32(3)
      .i32(10 * 32).i32(70 * 32).i32(-5 * 32)
      .u8(0).u8(0).u8(0)
      .buf();
    const pSpawn = parseFmlRuntimeMessage(spawn17, versionSpecOf('1.7.10'));
    expect(pSpawn).toMatchObject({
      kind: 'entity_spawn',
      entityId: 99,
      modId: 'twilightforest',
      modEntityTypeId: 3,
      x: 10,
      y: 70,
      z: -5,
    });

    const adj17 = new Writer().u8(3).i32(99).i32(11 * 32).i32(70 * 32).i32(-5 * 32).buf();
    expect(parseFmlRuntimeMessage(adj17, versionSpecOf('1.7.10'))).toEqual({
      kind: 'entity_adjust',
      entityId: 99,
      x: 11,
      y: 70,
      z: -5,
    });
    expect(parseFmlRuntimeMessage(adj17, versionSpecOf('1.12.2'))).toBeNull();
  });

  it('returns null cleanly on truncated EntitySpawn packet instead of crashing', () => {
    expect(parseFmlRuntimeMessage(Buffer.from([2, 0, 0]), versionSpecOf('1.12.2'))).toBeNull();
  });

  it('promotes FML custom EntityItem subclasses carrying item metadata (metaKey=6) to kind="item"', () => {
    const inst = new Instance({
      id: 'inst_fml_ent', mcVersion: '1.12.2', name: 'e', host: '127.0.0.1', port: 25565, username: 'E',
      auth: 'offline', adapter: 'forge', autoReconnect: false, reconnectMaxAttempts: 0, reconnectBaseDelaySec: 2, viewDistance: 4, simulator: true,
    });
    inst.entities.set(777, { id: 777, kind: 'mob', type: 'tconstruct:entity_0', pos: { x: 2, y: 6, z: 2 } });
    (inst as any).onPacket('entity_metadata', {
      entityId: 777,
      metadata: [{ key: 6, type: 5, value: { blockId: 4, itemCount: 1, itemDamage: 0 } }],
    });
    const updated = inst.entities.get(777);
    expect(updated?.kind).toBe('item');
    expect(updated?.item).toMatchObject({ id: 4, count: 1 });
  });
});
