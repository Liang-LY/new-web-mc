// Minecraft 1.7.10 S22 multi_block_change parsed from real wire bytes. 1.7.10 S22PacketMultiBlockChange writes per
// record writeShort(x << 12 | z << 8 | y) then writeShort(blockId << 4 | meta); minecraft-data 1.7 lists these
// fields in another order, which scattered garbage blocks and lost the real changes (found on the real server).
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { legacyCustomPackets, legacyInbound } from '../../src/server/instance/proto1710';
import { packBlockState } from '../../src/shared/block-state';

const require = createRequire(import.meta.url);
const mc = require('minecraft-protocol');
const record = (x: number, z: number, y: number, block: number, meta: number) =>
  Buffer.from([(x << 4) | z, y, (block << 4) >> 8, ((block << 4) & 0xff) | meta]);
function packet(chunkX: number, chunkZ: number, records: Buffer[]) {
  const head = Buffer.alloc(14);
  head.writeInt32BE(chunkX, 0); head.writeInt32BE(chunkZ, 4); head.writeInt16BE(records.length, 8);
  head.writeInt32BE(records.reduce((total, r) => total + r.length, 0), 10);
  return Buffer.concat([Buffer.from([0x22]), head, ...records]);
}

describe('Minecraft 1.7.10 multi_block_change', () => {
  it('decodes the real record layout (x, z, y, block id, meta) from wire bytes', () => {
    const d = mc.createDeserializer({ state: mc.states.PLAY, isServer: false, version: '1.7', customPackets: legacyCustomPackets });
    const parsed = d.parsePacketBuffer(packet(13, -16, [record(3, 5, 100, 117, 0), record(15, 0, 255, 4095, 15), record(0, 15, 0, 1, 0)])).data;
    expect(parsed.name).toBe('multi_block_change');
    const n = legacyInbound('multi_block_change', parsed.params).data;
    expect([n.chunkX, n.chunkZ]).toEqual([13, -16]);
    expect(n.records).toEqual([
      { horizontalPos: (3 << 4) | 5, y: 100, blockId: 117 << 4 },
      { horizontalPos: 15 << 4, y: 255, blockId: (4095 << 4) | 15 },
      { horizontalPos: 15, y: 0, blockId: 1 << 4 },
    ]);
  });
  it('reads NotEnoughIDs six-byte records without shifting or truncating subsequent changes', () => {
    const d = mc.createDeserializer({ state: mc.states.PLAY, isServer: false, version: '1.7', customPackets: legacyCustomPackets });
    const wire = packet(1, -2, [Buffer.from([0x35, 100, 0x2a, 0x65, 0xbc, 0]), Buffer.from([0xf0, 255, 0, 1, 0, 2])]);
    const parsed = d.parsePacketBuffer(wire).data;
    const result = legacyInbound(parsed.name, parsed.params, true).data;
    expect(result.records).toEqual([
      { horizontalPos: 0x35, y: 100, blockId: packBlockState(10853, 48128) },
      { horizontalPos: 0xf0, y: 255, blockId: 18 },
    ]);
    expect(() => legacyInbound(parsed.name, parsed.params)).toThrow('长度错误');
  });
});
