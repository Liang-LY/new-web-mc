import { afterEach, describe, expect, it } from 'vitest';
import { IDS } from '../../src/sim/server';
import { startHarness, until, sleep, type Harness } from './harness';

// 2x2 crafting in the player window (window 0) against the simulator's vanilla-equivalent ContainerPlayer:
// result via set_slot(0,0), silent grid consumption on take, close_window 0 returns the grid, logout drops it.
let h: Harness | null = null;
afterEach(async () => { await h?.close(); h = null; });

type Slot = { id: number; count: number; damage: number } | null;
const brief = (s: Slot) => (s ? `${s.id}:${s.damage}x${s.count}` : '-');

async function setup() {
  h = await startHarness();
  const iid = await h.addBot('Crafter');
  const { inst } = h.mgr.get(iid);
  const p = h.sim.players.get('Crafter')!;
  h.sim.addToInv(p, { id: IDS.log, count: 2, damage: 0 });
  const logSlot = await until(() => { const i = inst.inv.player.findIndex((s, k) => k >= 9 && s?.id === IDS.log); return i >= 0 ? i : null; }, 'log in inventory');
  const click = async (slot: number, button: 0 | 1 = 0) => {
    const r = await inst.inv.click({ windowId: 0, gen: inst.inv.playerGen, slot, button, mode: 0, source: 'manual' });
    expect(r.status, `click ${slot}: ${r.reason ?? ''}`).toBe('done');
    await until(() => !inst.inv.hasPending(), 'settled');
  };
  /** client model == simulator (player window incl. grid/result, cursor) */
  const same = () => {
    const sp = h!.sim.players.get('Crafter')!;
    return inst.inv.player.map(brief).join(',') === sp.inv.map(brief).join(',') && brief(inst.inv.cursor) === brief(sp.cursor);
  };
  return { inst, p, logSlot, click, same };
}

describe('2x2 crafting (player window)', () => {
  it('grid -> result shown from the server, taking it consumes the grid, client and server stay identical', async () => {
    const { inst, p, logSlot, click, same } = await setup();
    await click(logSlot); // pick up 2 logs
    await click(1, 1); // put one into the grid
    await until(() => inst.inv.player[0]?.id === IDS.planks, 'result from server');
    expect(inst.inv.player[0]).toMatchObject({ id: IDS.planks, count: 4 });
    await click(logSlot); // put the other log back
    await click(0); // take the result
    expect(inst.inv.cursor).toMatchObject({ id: IDS.planks, count: 4 });
    expect(inst.inv.player[1]).toBeNull(); // predicted consumption
    expect(inst.inv.player[0]).toBeNull(); // server: no more result
    await until(same, 'client == server after take');
    const free = inst.inv.player.findIndex((s, k) => k >= 9 && k < 45 && !s);
    await click(free);
    // 4 planks in the grid -> crafting table
    await click(free);
    for (const g of [1, 2, 3, 4]) await click(g, 1);
    await until(() => inst.inv.player[0]?.id === IDS.craftingTable, 'crafting table result');
    await click(0);
    expect(inst.inv.cursor).toMatchObject({ id: IDS.craftingTable, count: 1 });
    await until(same, 'client == server after 2nd craft');
    expect(p.inv.slice(1, 5).every((s) => !s)).toBe(true);
    expect(h!.sim.stats.rejected).toBe(0);
  });

  it('closing the backpack returns grid items (not while something is on the cursor); a disconnect does too', async () => {
    const { inst, p, logSlot, click, same } = await setup();
    await click(logSlot);
    await click(2, 1); // one log in the grid, one on the cursor
    await until(() => inst.inv.player[0]?.id === IDS.planks, 'result');
    expect(inst.inv.closeBackpack().status).toBe('cursor'); // would drop the cursor stack
    await sleep(100);
    expect(p.inv[2]).toMatchObject({ id: IDS.log, count: 1 });
    await click(logSlot); // cursor empty now
    expect(inst.inv.closeBackpack().status).toBe('sent');
    await until(() => !p.inv[2] && !inst.inv.hasPending() && same(), 'grid returned + resynced');
    expect(p.inv.filter((s) => s?.id === IDS.log).reduce((n, s) => n + s!.count, 0)).toBe(2);
    expect(inst.inv.player[0]).toBeNull();
    expect(inst.inv.closeBackpack().status).toBe('nothing'); // empty grid: nothing sent

    await click(logSlot);
    await click(3, 1);
    await click(logSlot);
    await until(() => same() && !!p.inv[3], 'log in grid');
    inst.disconnect(true);
    await until(() => h!.sim.offline.has('Crafter'), 'logged out');
    const saved = h!.sim.offline.get('Crafter')!.inv;
    expect(saved.filter((s) => s?.id === IDS.log).reduce((n, s) => n + s!.count, 0)).toBe(2);
    expect([...h!.sim.items.values()].filter((i) => i.item.id === IDS.log)).toHaveLength(0); // nothing dropped
  });

  it('armor slots take only their piece (one item); the result slot never accepts a put', async () => {
    const { inst, p, logSlot, click, same } = await setup();
    await click(logSlot);
    // logs on the cursor: the head slot refuses them (prediction and server agree), the cursor keeps them
    await click(5);
    expect(inst.inv.player[5]).toBeNull();
    expect(inst.inv.cursor).toMatchObject({ id: IDS.log, count: 2 });
    await until(same, 'client == server after the refused armor click');
    await click(0); // empty result + cursor: vanilla no-op, cursor keeps the logs
    expect(inst.inv.cursor).toMatchObject({ id: IDS.log, count: 2 });
    expect(inst.inv.player[0]).toBeNull();
    await click(logSlot);
    // an iron helmet: refused by the chest slot, worn on the head (the view carries its armor texture), taken off again
    h!.sim.addToInv(p, { id: IDS.ironHelmet, count: 1, damage: 0 });
    const hs = await until(() => { const i = inst.inv.player.findIndex((s, k) => k >= 9 && s?.id === IDS.ironHelmet); return i >= 0 ? i : null; }, 'helmet in inventory');
    await click(hs);
    await click(6);
    expect(inst.inv.player[6]).toBeNull();
    expect(inst.inv.cursor).toMatchObject({ id: IDS.ironHelmet });
    await click(5);
    expect(inst.inv.player[5]).toMatchObject({ id: IDS.ironHelmet, count: 1 });
    expect(inst.inv.cursor).toBeNull();
    expect(inst.inv.view().player.slots[5]).toMatchObject({ id: IDS.ironHelmet, armor: { tex: 'minecraft:models/armor/iron_layer_1', layer: 1 } });
    await until(same, 'client == server with the helmet on');
    expect(h!.sim.players.get('Crafter')!.inv[5]).toMatchObject({ id: IDS.ironHelmet, count: 1 });
    await click(5);
    await click(hs);
    await until(same, 'client == server with the helmet back in the inventory');
    expect(inst.inv.player[5]).toBeNull();
  });
});

describe('creative inventory action', () => {
  it('sets / clears player slots only in creative, confirmed by the following resync; never overwrites another item', async () => {
    h = await startHarness();
    const iid = await h.addBot('Maker');
    const { inst } = h.mgr.get(iid);
    const p = h.sim.players.get('Maker')!;
    const free = inst.inv.player.findIndex((s, k) => k >= 9 && k < 45 && !s);
    // survival: refused before sending
    let r = await inst.creativeSet(free, { id: IDS.stone, damage: 0, count: 64 }, 'manual');
    expect(r.status).toBe('rejected');
    expect(r.reason).toMatch(/创造/);
    expect(p.inv[free]).toBeNull();
    // the client thinks it is creative but the server does not agree -> rejected by the resync result, nothing changed
    p.client.write('game_state_change', { reason: 'change_game_mode', gameMode: 1 });
    await until(() => inst.gameMode === 1, 'client creative');
    r = await inst.creativeSet(free, { id: IDS.stone, damage: 0, count: 64 }, 'manual');
    expect(r.status).toBe('rejected');
    expect(p.inv[free]).toBeNull();
    expect(inst.inv.player[free]).toBeNull();
    // real creative
    await fetch(`http://127.0.0.1:${h.sim.opt.controlPort}/stats`, { method: 'POST', body: JSON.stringify({ username: 'Maker', gameMode: 1 }) });
    await sleep(50);
    r = await inst.creativeSet(free, { id: IDS.stone, damage: 0, count: 64 }, 'manual');
    expect(r.status, r.reason).toBe('done');
    expect(p.inv[free]).toMatchObject({ id: IDS.stone, count: 64 });
    expect(inst.inv.player[free]).toMatchObject({ id: IDS.stone, count: 64 });
    // same item: count replaced
    r = await inst.creativeSet(free, { id: IDS.stone, damage: 0, count: 5 }, 'manual');
    expect(r.status).toBe('done');
    expect(p.inv[free]).toMatchObject({ count: 5 });
    // different item on an occupied slot: refused locally, server untouched
    r = await inst.creativeSet(free, { id: IDS.dirt, damage: 0, count: 1 }, 'manual');
    expect(r.status).toBe('rejected');
    expect(p.inv[free]).toMatchObject({ id: IDS.stone, count: 5 });
    // over the stack size / crafting slots: refused
    expect((await inst.creativeSet(free, { id: IDS.stone, damage: 0, count: 65 }, 'manual')).status).toBe('rejected');
    expect((await inst.creativeSet(2, { id: IDS.stone, damage: 0, count: 1 }, 'manual')).status).toBe('rejected');
    // clear
    r = await inst.creativeSet(free, null, 'manual');
    expect(r.status).toBe('done');
    expect(p.inv[free]).toBeNull();
    await sleep(120); // the next-tick echo changes nothing
    expect(inst.inv.player[free]).toBeNull();
    expect(inst.inv.lastTx.filter((t) => t.kind === 'creative').length).toBeGreaterThanOrEqual(4);
  });
});
