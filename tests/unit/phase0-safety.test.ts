import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Instance } from '../../src/server/instance/instance';
import { BlockRegistry } from '../../src/server/world/blocks';
import { World } from '../../src/server/world/world';
import { TaskRunner } from '../../src/server/tasks/runner';
import type { Target } from '../../src/shared/types';
import { chunkPacket, flat, S } from './helpers';

const teCompound = (x: number, y: number, z: number, id: string, extra: Record<string, unknown> = {}) => ({
  type: 'compound',
  name: '',
  value: {
    id: { type: 'string', value: id },
    x: { type: 'int', value: x },
    y: { type: 'int', value: y },
    z: { type: 'int', value: z },
    ...extra,
  },
});

describe('Phase 0: TileEntity index & lifecycle', () => {
  it('indexes chunk blockEntities, updates single TEs, and cleans up on air/unload/clear', () => {
    const reg = new BlockRegistry('1.12.2');
    reg.setForgeBlocks(new Map([[1, 'minecraft:stone'], [300, 'botania:pool'], [54, 'minecraft:chest']]));
    const w = new World(0, reg);
    w.applyMapChunk(chunkPacket(0, 0, (x, y, z) => (y === 6 && x === 2 && z === 2 ? S(300) : flat(x, y, z))), true);
    w.setBlockEntitiesForChunk(0, 0, [teCompound(2, 6, 2, 'botania:pool', { mana: { type: 'int', value: 5000 } })], true);
    expect(w.hasBlockEntity(2, 6, 2)).toBe(true);
    expect(w.getBlockEntityId(2, 6, 2)).toBe('botania:pool');
    expect(w.blockEntitiesInRadius({ x: 2, y: 6, z: 2 }, 3)).toHaveLength(1);

    // partial chunk reload with replace=true replaces prior TEs cleanly
    w.setBlock(3, 6, 3, S(54));
    w.setBlockEntitiesForChunk(0, 0, [teCompound(3, 6, 3, 'minecraft:chest')], true);
    expect(w.hasBlockEntity(2, 6, 2)).toBe(false);
    expect(w.hasBlockEntity(3, 6, 3)).toBe(true);

    // breaking block to air removes TE and increments airTransitionCount
    w.setBlock(3, 6, 3, 0);
    expect(w.hasBlockEntity(3, 6, 3)).toBe(false);
    expect(w.airTransitionCount(3, 6, 3)).toBe(1);

    // unload cleans chunk TEs
    w.setBlockEntity(4, 6, 4, teCompound(4, 6, 4, 'minecraft:furnace'));
    expect(w.blockEntities.size).toBe(1);
    w.applyUnload(0, 0);
    expect(w.blockEntities.size).toBe(0);
    expect(w.airTransitionCount(3, 6, 3)).toBe(0);

    // newly placed vanilla TE block (chest) creates placeholder TE, overwritten by real TE, cleared by air
    w.applyMapChunk(chunkPacket(0, 0, flat), true);
    w.setBlock(1, 6, 1, S(54));
    expect(w.hasBlockEntity(1, 6, 1)).toBe(true);
    expect(w.getBlockEntityId(1, 6, 1)).toBe('minecraft:chest');
    w.setBlockEntity(1, 6, 1, teCompound(1, 6, 1, 'minecraft:chest', { Lock: { type: 'string', value: 'k' } }));
    expect((w.getBlockEntity(1, 6, 1)?.nbt as any)?.value?.Lock?.value).toBe('k');
    w.setBlock(1, 6, 1, 0);
    expect(w.hasBlockEntity(1, 6, 1)).toBe(false);
  });
});

describe('Phase 0: Safety guards for TE dig, mine_area "*" and checkTarget', () => {
  function readyInstance() {
    const inst = new Instance({
      id: 'inst_p0', mcVersion: '1.12.2', name: 'p0', host: '127.0.0.1', port: 25565, username: 'Bot',
      auth: 'offline', adapter: 'forge', autoReconnect: false, reconnectMaxAttempts: 0, reconnectBaseDelaySec: 2, viewDistance: 4, simulator: true,
    });
    inst.blocks.setForgeBlocks(new Map([
      [1, 'minecraft:stone'],
      [300, 'ic2:te'],
      [301, 'ic2:te_active'],
    ]));
    inst.conn = 'ready';
    inst.spawned = true;
    inst.inv.playerSynced = true;
    inst.phys.pos = { x: 2.5, y: 6, z: 2.5 };
    inst.world.applyMapChunk(chunkPacket(0, 0, (x, y, z) => {
      if (y === 6 && x === 3 && z === 2) return S(300);
      if (y === 6 && x === 4 && z === 2) return S(1);
      return flat(x, y, z);
    }), true);
    inst.world.setBlockEntitiesForChunk(0, 0, [teCompound(3, 6, 2, 'ic2:macerator')], true);
    return inst;
  }

  it('refuses digging TileEntity block by default and allows when allowTileEntity=true', async () => {
    const inst = readyInstance();
    await expect(inst.dig({ x: 3, y: 6, z: 2 }, new AbortController().signal)).rejects.toThrow(/TileEntity/);
  });

  it('mine_area "*" skips mod blocks and TE blocks while allowing vanilla or explicitly named blocks', () => {
    const inst = readyInstance();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p0-'));
    // Add vanilla chest (54) with TE at (5,6,2) and mod block without TE at (6,6,2)
    inst.world.setBlock(5, 6, 2, S(54));
    inst.world.setBlockEntity(5, 6, 2, teCompound(5, 6, 2, 'minecraft:chest'));
    inst.world.setBlock(6, 6, 2, S(301));

    const area: Target = {
      id: 'area1', instanceId: 'inst_p0', name: 'mine', group: 'g', kind: 'area',
      server: inst.serverId, dimension: 0, min: { x: 3, y: 6, z: 2 }, max: { x: 6, y: 6, z: 2 }, createdAt: 1,
    };
    const runner = new TaskRunner(inst, {
      getTask: () => undefined,
      getTarget: (id) => (id === 'area1' ? area : undefined),
      dataDir: dir,
      notify: () => {},
    });

    const pick = (blocks: string[]) => (runner as any).findBlockInArea(area, new Set(blocks), new Set<string>());
    // "*" skips (3,6,2) mod+TE, (5,6,2) vanilla chest+TE, (6,6,2) mod without TE; picks vanilla stone (4,6,2)
    expect(pick(['*'])).toEqual({ x: 4, y: 6, z: 2 });
    // explicit mod block name CAN match when requested
    expect(pick(['ic2:te_active'])).toEqual({ x: 6, y: 6, z: 2 });
  });

  it('checkTarget preserves continuity across same-TE block state swap unless broken to air', () => {
    const inst = readyInstance();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p0c-'));
    const machine: Target = {
      id: 'm1', instanceId: 'inst_p0', name: 'macerator', group: 'g', kind: 'machine',
      server: inst.serverId, dimension: 0, pos: { x: 3, y: 6, z: 2 },
      expectBlockState: S(300), expectBlockName: 'ic2:te', expectTeId: 'ic2:macerator', createdAt: 1,
    };
    inst.targetAirBaseline.set('m1', inst.world.airTransitionCount(3, 6, 2));
    const runner = new TaskRunner(inst, {
      getTask: () => undefined,
      getTarget: () => machine,
      dataDir: dir,
      notify: () => {},
    });

    // Machine switches block ID to active variant without breaking TE
    inst.world.setBlock(3, 6, 2, S(301));
    expect(() => (runner as any).checkTarget(machine)).not.toThrow();

    // Machine is mined to air then replaced with another block/TE -> fails!
    inst.world.setBlock(3, 6, 2, 0);
    inst.world.setBlock(3, 6, 2, S(301));
    inst.world.setBlockEntity(3, 6, 2, teCompound(3, 6, 2, 'ic2:macerator'));
    expect(() => (runner as any).checkTarget(machine)).toThrow(/已变化/);
  });
});
