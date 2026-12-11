import { afterEach, describe, expect, it, vi } from 'vitest';
import { IDS } from '../../src/sim/server';
import { startHarness, until, type Harness } from './harness';

// Manual right-click = one use-block packet (vanilla client behaviour); the server decides what happens.
let h: Harness | null = null;
afterEach(async () => { await h?.close(); h = null; });

describe('manual use block (right-click)', () => {
  it('waits for a player inventory check before opening a container', async () => {
    h = await startHarness();
    const { inst } = h.mgr.get(await h.addBot('UserSync'));
    const send = vi.spyOn(inst, 'send');
    const resync = inst.inv.requestResync();
    const open = inst.openContainer({ x: 3, y: 6, z: 0 }, new AbortController().signal);
    expect(send.mock.calls.some(([packet]) => packet === 'block_place')).toBe(false);
    await resync;
    await open;
    expect(send.mock.calls.some(([packet]) => packet === 'block_place')).toBe(true);
    expect(inst.inv.open?.synced).toBe(true);
    expect(inst.inv.isReady().ok).toBe(true);
  });

  it('a block with a GUI: the server opens its window, which gets the clicked block as origin; nothing is placed', async () => {
    h = await startHarness({ forge: true });
    const iid = await h.addBot('User1');
    const { inst } = h.mgr.get(iid);
    const places = h.sim.stats.places;
    inst.useBlock({ x: 3, y: 6, z: 0 }, 4, { x: 0, y: 0.5, z: 0.5 }); // west face of the chest
    await until(() => inst.inv.open?.synced ? inst.inv.open : null, 'window opened by the server');
    expect(inst.inv.open!.origin).toEqual({ x: 3, y: 6, z: 0 });
    expect(h.sim.stats.places).toBe(places);
    inst.inv.closeWindow();
    // the mod machine (FML OpenGui) the same way, whatever block name the position has
    h.sim.setState(3, 6, 6, 300 << 4); // testmod:mystery_block
    h.sim.teleport(h.sim.players.get('User1')!, { x: 3.5, y: 6, z: 4.5 }, 0, { yaw: 0, pitch: 0 }); // in reach (server checks 6)
    await until(() => (Math.abs(inst.phys.pos.z - 4.5) < 0.01 ? true : null), 'teleported');
    inst.useBlock({ x: 3, y: 6, z: 6 }, 2);
    await until(() => (inst.inv.open?.type.startsWith('fml:') && inst.inv.open.synced ? inst.inv.open : null), 'mod GUI opened');
    expect(inst.inv.open!.origin).toEqual({ x: 3, y: 6, z: 6 });
  });

  it('a block without a GUI while holding a block: the server places it against the clicked face', async () => {
    h = await startHarness();
    const iid = await h.addBot('User2');
    const { inst } = h.mgr.get(iid);
    const sim = h.sim;
    const p = sim.players.get('User2')!;
    // a free spot on the ground in reach, not where the player stands
    let spot: { x: number; z: number } | null = null;
    for (const [x, z] of [[2, -1], [2, 1], [1, -1], [1, 1], [2, 0]] as const) {
      if (sim.stateAt(x, 6, z) === 0 && sim.stateAt(x, 5, z) !== 0) { spot = { x, z }; break; }
    }
    expect(spot).not.toBeNull();
    const held = p.inv[36 + p.held];
    expect(held?.id).toBe(IDS.cobble);
    inst.useBlock({ x: spot!.x, y: 5, z: spot!.z }, 1, { x: 0.5, y: 1, z: 0.5 }); // top face of the ground block
    await until(() => (inst.world.getState(spot!.x, 6, spot!.z) === IDS.cobble << 4 ? true : null), 'block placed (seen by the client)');
    expect(sim.stateAt(spot!.x, 6, spot!.z) >> 4).toBe(IDS.cobble);
    expect(inst.inv.open).toBeNull();
    // air / not loaded are refused locally, nothing is sent
    expect(() => inst.useBlock({ x: spot!.x, y: 20, z: spot!.z }, 1)).toThrow(/空气/);
  });
});

describe('other players for the model', () => {
  it('carry the facing sent by the server (spawn, look, head rotation)', async () => {
    h = await startHarness();
    const a = await h.addBot('Watcher');
    const b = await h.addBot('Walker');
    const A = h.mgr.get(a).inst, B = h.mgr.get(b).inst;
    const peer = () => [...A.entities.values()].find((e) => e.kind === 'player' && e.id === B.entityId);
    await until(() => peer() ?? null, 'Walker visible to Watcher');
    B.setLook(90, 20); // backend look (the physics tick sends the look packet)
    await until(() => { const e = peer(); return e && Math.abs((e.headYaw ?? 0) - 90) < 2 && Math.abs((e.pitch ?? 0) - 20) < 2 ? e : null; }, 'facing relayed');
    expect(peer()!.yaw).toBeCloseTo(90, -0.5);
  });
});
