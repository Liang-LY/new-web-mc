import { describe, expect, it } from 'vitest';
import { World, ChunkParseError } from '../../src/server/world/world';
import { BlockRegistry } from '../../src/server/world/blocks';
import { chunkPacket, flat, S } from './helpers';

describe('world chunk states', () => {
  it('never-received column is unknown, not air', () => {
    const w = new World(0, new BlockRegistry());
    expect(w.columnStatus(0, 0)).toBe('unknown');
    expect(w.getState(1, 1, 1)).toBeUndefined();
  });
  it('full column parses real 1.12.2 data', () => {
    const w = new World(0, new BlockRegistry());
    w.applyMapChunk(chunkPacket(0, 0, flat), true);
    expect(w.columnStatus(0, 0)).toBe('loaded');
    expect(w.getState(3, 5, 3)).toBe(S(2));
    expect(w.getState(3, 0, 3)).toBe(S(7));
    expect(w.getState(3, 6, 3)).toBe(0);
    expect(w.getInfo(3, 5, 3)!.collision).toBe('full');
  });
  it('full column with empty bitmap is loaded and genuinely empty', () => {
    const w = new World(0, new BlockRegistry());
    w.applyMapChunk(chunkPacket(2, 2, () => 0), true);
    expect(w.columnStatus(2, 2)).toBe('loaded');
    expect(w.getState(40, 10, 40)).toBe(0);
  });
  it('partial update (groundUp=false) for unknown column is refused and stays unknown', () => {
    const w = new World(0, new BlockRegistry());
    const p = { ...chunkPacket(0, 0, flat), groundUp: false };
    expect(() => w.applyMapChunk(p, true)).toThrow(ChunkParseError);
    expect(w.columnStatus(0, 0)).toBe('unknown');
  });
  it('truncated chunk data -> error status, never partially applied', () => {
    const w = new World(0, new BlockRegistry());
    const p = chunkPacket(0, 0, flat);
    expect(() => w.applyMapChunk({ ...p, chunkData: p.chunkData.subarray(0, 100) }, true)).toThrow(ChunkParseError);
    expect(w.columnStatus(0, 0)).toBe('error');
    expect(w.getState(1, 1, 1)).toBeUndefined();
  });
  it('bitmap out of range -> error', () => {
    const w = new World(0, new BlockRegistry());
    expect(() => w.applyMapChunk({ ...chunkPacket(0, 0, flat), bitMap: 0x1ffff }, true)).toThrow(ChunkParseError);
  });
  it('unload drops data and reports unloaded (distinct from unknown)', () => {
    const w = new World(0, new BlockRegistry());
    w.applyMapChunk(chunkPacket(0, 0, flat), true);
    w.applyUnload(0, 0);
    expect(w.columnStatus(0, 0)).toBe('unloaded');
    expect(w.getState(1, 1, 1)).toBeUndefined();
  });
  it('block changes: applied in loaded columns, dropped in unknown ones', () => {
    const w = new World(0, new BlockRegistry());
    w.applyMapChunk(chunkPacket(0, 0, flat), true);
    expect(w.applyBlockChanges([[1, 6, 1, S(4)], [100, 6, 100, S(4)]])).toBe(1);
    expect(w.getState(1, 6, 1)).toBe(S(4));
    expect(w.getState(100, 6, 100)).toBeUndefined();
  });
  it('partial update of a loaded column only replaces masked sections', () => {
    const w = new World(0, new BlockRegistry());
    w.applyMapChunk(chunkPacket(0, 0, (x, y) => (y < 20 ? S(1) : 0)), true);
    const upd = chunkPacket(0, 0, (x, y) => (y >= 16 && y < 32 ? S(3) : 0));
    w.applyMapChunk({ ...upd, groundUp: false }, true);
    expect(w.getState(0, 5, 0)).toBe(S(1)); // section 0 untouched
    expect(w.getState(0, 17, 0)).toBe(S(3)); // section 1 replaced
  });
  it('unknown (mod) block has unknown collision, not air nor solid', () => {
    const w = new World(0, new BlockRegistry());
    w.applyMapChunk(chunkPacket(0, 0, (x, y) => (y === 6 && x === 2 ? S(300) : flat(x, y, 0))), true);
    const info = w.getInfo(2, 6, 0)!;
    expect(info.known).toBe(false);
    expect(info.collision).toBe('unknown');
  });
  it('forge registry names mod blocks; named mod blocks default to a full cube, user marks override (round 12 rule)', () => {
    const reg = new BlockRegistry();
    reg.setForgeBlocks(new Map([[300, 'examplemod:machine'], [1, 'minecraft:stone']]));
    expect(reg.info(S(300)).name).toBe('examplemod:machine');
    expect(reg.info(S(300)).collision).toBe('full');
    expect(reg.info(S(300)).collisionSource).toBe('assumed');
    expect(reg.info(S(301)).collision).toBe('unknown'); // no registry name at all: still neither air nor solid
    reg.setOverrides({ 'examplemod:machine': 'none' });
    expect(reg.info(S(300)).collision).toBe('none');
    expect(reg.info(S(300)).collisionSource).toBe('user');
  });
});

describe('block families (target validation)', () => {
  it('a burning furnace (lit_furnace 62) is the same target as an idle furnace (61); other blocks are not', async () => {
    const { blockFamily } = await import('../../src/server/world/blocks');
    expect(blockFamily(62)).toBe(blockFamily(61));
    expect(blockFamily(74)).toBe(blockFamily(73));
    expect(blockFamily(54)).not.toBe(blockFamily(61)); // chest vs furnace
    expect(blockFamily(146)).not.toBe(blockFamily(54)); // trapped chest is a different block
  });
});
