import { afterEach, describe, expect, it } from 'vitest';
import { IDS } from '../../src/sim/server';
import { startHarness, until, type Harness } from './harness';

// Standing on / walking across named mod blocks (Forge registry name, no collision data): full cube by default, so
// movement is normal speed (was: stop-go creep because every tick into "unknown" collision was refused).
let h: Harness | null = null;
afterEach(async () => { await h?.close(); h = null; });

describe('mod block floor (forge simulator)', () => {
  it('goto across a floor of mod blocks: arrives at walking speed, never sinks; a passable mark lets the bot fall', async () => {
    h = await startHarness({ forge: true });
    const iid = await h.addBot('Walker');
    const { inst } = h.mgr.get(iid);
    for (let x = 1; x <= 9; x++) h.sim.setState(x, 5, 0, IDS.modBlock << 4);
    await until(() => inst.world.getInfo(9, 5, 0)?.name === 'testmod:mystery_block', 'mod floor loaded');
    expect(inst.world.getInfo(5, 5, 0)?.collision).toBe('full');
    const t0 = Date.now();
    let minY = Infinity;
    const watch = setInterval(() => { minY = Math.min(minY, inst.phys.pos.y); }, 20);
    await inst.goto({ x: 8, y: 6, z: 0 }, 0.5, new AbortController().signal);
    clearInterval(watch);
    const secs = (Date.now() - t0) / 1000;
    expect(Math.floor(inst.phys.pos.x)).toBe(8);
    expect(minY).toBeGreaterThanOrEqual(6 - 1e-6);
    expect(secs).toBeLessThan(4); // ~6.5 blocks at 4.3 b/s walking (the creep took many times longer)

    // mark passable: the bot now falls onto the dirt underneath (y 5 -> feet at y 5)
    h.mgr.setCollision(iid, 'testmod:mystery_block', 'none');
    await until(() => Math.abs(inst.phys.pos.y - 5) < 1e-6, 'fell through the passable block', 5000);
    h.mgr.setCollision(iid, 'testmod:mystery_block', 'auto');
    expect(inst.blocks.info(IDS.modBlock << 4).collisionSource).toBe('assumed');
  });
});
