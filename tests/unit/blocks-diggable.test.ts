// BlockInfo.diggable decides what "*" in a mine_area step may dig (values checked against minecraft-data 1.7 / 1.12.2:
// bedrock, portals and command blocks have hardness null; fluids are not diggable).
import { describe, expect, it } from 'vitest';
import { BlockRegistry } from '../../src/server/world/blocks';

describe('BlockInfo.diggable', () => {
  for (const v of ['1.12.2', '1.7.10'] as const) {
    it(`${v}: air, fluids and unbreakable blocks are not diggable; ordinary, plant and mod blocks are`, () => {
      const r = new BlockRegistry(v);
      r.setForgeBlocks(new Map([[300, 'testmod:machine']]));
      const d = (id: number, meta = 0) => r.info((id << 4) | meta).diggable;
      expect([0, 7, 8, 9, 10, 11, 90, 137].map((id) => d(id))).toEqual(Array(8).fill(false)); // air, bedrock, water, lava, portal, command block
      expect([1, 2, 3, 54, 4].map((id) => d(id))).toEqual(Array(5).fill(true)); // stone, grass, dirt, chest, cobblestone
      expect(d(31, 1)).toBe(true); // tall grass (hardness 0)
      expect(d(300)).toBe(true); // named mod block
    });
  }
});
