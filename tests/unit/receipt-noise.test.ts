import { describe, expect, it } from 'vitest';
import { Instance } from '../../src/server/instance/instance';
import { RollingNoiseTracker, runWithReceipt } from '../../src/server/mcp/receipt';
import { chunkPacket, flat, S } from './helpers';

describe('Phase 2: RollingNoiseTracker & causal cone diff isolation', () => {
  it('excludes ambient high-frequency noise from ActionReceipt while summarizing out-of-cone changes', async () => {
    const inst = new Instance({
      id: 'inst_noise', mcVersion: '1.12.2', name: 'n', host: '127.0.0.1', port: 25565, username: 'N',
      auth: 'offline', adapter: 'forge', autoReconnect: false, reconnectMaxAttempts: 0, reconnectBaseDelaySec: 2, viewDistance: 4, simulator: true,
    });
    inst.conn = 'ready';
    inst.spawned = true;
    inst.phys.pos = { x: 1.5, y: 6, z: 1.5 };
    inst.world.applyMapChunk(chunkPacket(0, 0, flat), true);

    const tracker = new RollingNoiseTracker(inst);
    // Simulate a nearby hopper/pipe ticking 4 times before action at (3, 6, 1)
    for (let i = 0; i < 4; i++) {
      inst.world.applyBlockChanges([[3, 6, 1, i % 2 === 0 ? S(4) : S(1)]]);
    }
    expect(tracker.isNoisy('3,6,1')).toBe(true);
    expect(tracker.isNoisy('2,6,1')).toBe(false);

    const { receipt } = await runWithReceipt(
      inst,
      new AbortController().signal,
      { origin: { x: 1, y: 6, z: 1 }, coneRadius: 4, noiseCheck: (pk) => tracker.isNoisy(pk), minWaitMs: 20, maxWaitMs: 80 },
      async () => {
        // Real targeted change at (2, 6, 1): MUST appear in receipt
        inst.world.applyBlockChanges([[2, 6, 1, S(4)]]);
        inst.emit('blockchange', 2, 6, 1, S(4));
        // Background pipe jitter at (3, 6, 1): MUST be filtered as ambient noise
        inst.world.applyBlockChanges([[3, 6, 1, S(1)]]);
        inst.emit('blockchange', 3, 6, 1, S(1));
        // Far away change at (14, 6, 14): MUST be summarized in outOfCone
        inst.world.applyBlockChanges([[14, 6, 14, S(4)]]);
        inst.emit('blockchange', 14, 6, 14, S(4));
        return null;
      },
    );

    expect(receipt.blockChanges.map((b) => `${b.x},${b.y},${b.z}`)).toEqual(['2,6,1']);
    expect(receipt.outOfCone.filteredNoiseCoords).toBe(1);
    expect(receipt.outOfCone.blockChanges).toBe(1);
    tracker.dispose();
  });

  it('deduplicates repeated block updates, suppresses unchanged support echoes, and normalizes reg', async () => {
    const inst = new Instance({
      id: 'inst_dedupe', mcVersion: '1.12.2', name: 'd', host: '127.0.0.1', port: 25565, username: 'D',
      auth: 'offline', adapter: 'forge', autoReconnect: false, reconnectMaxAttempts: 0, reconnectBaseDelaySec: 2, viewDistance: 4, simulator: true,
    });
    inst.conn = 'ready';
    inst.spawned = true;
    inst.phys.pos = { x: 1.5, y: 6, z: 1.5 };
    inst.world.applyMapChunk(chunkPacket(0, 0, flat), true);

    const { receipt } = await runWithReceipt(
      inst,
      new AbortController().signal,
      { origin: { x: 2, y: 6, z: 1 }, coneRadius: 4, minWaitMs: 0, maxWaitMs: 40 },
      async () => {
        // Support block below (2, 5, 1) was already grass S(2) before action -> unchanged echo ignored
        inst.emit('blockchange', 2, 5, 1, S(2));
        // Duplicate placement packets for (2, 6, 1) -> kept once with canonical minecraft: prefix
        inst.world.applyBlockChanges([[2, 6, 1, S(4)]]);
        inst.emit('blockchange', 2, 6, 1, S(4));
        inst.emit('blockchange', 2, 6, 1, S(4));
        return null;
      },
    );

    expect(receipt.blockChanges).toHaveLength(1);
    expect(receipt.blockChanges[0]).toMatchObject({ x: 2, y: 6, z: 1, reg: 'minecraft:cobblestone' });
  });
});
