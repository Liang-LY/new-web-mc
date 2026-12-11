import { afterEach, describe, expect, it } from 'vitest';
import { IDS, sleep, startHarness, until, type Harness } from './harness';

let h: Harness;
afterEach(async () => { await h?.close(); });

describe('connection lifecycle & world authority (simulator)', () => {
  it('join waits for terrain, lands on the ground (no fake floor / no fall-through)', async () => {
    h = await startHarness();
    const iid = await h.addBot('BotA');
    const { inst } = h.mgr.get(iid);
    await sleep(500);
    expect(inst.phys.pos.y).toBe(6);
    expect(inst.phys.onGround).toBe(true);
    expect(h.sim.players.get('BotA')!.pos.y).toBeCloseTo(6, 5);
  });

  it('absolute and relative server teleports: confirmed, velocity reset, server and client agree', async () => {
    h = await startHarness();
    const iid = await h.addBot('BotA');
    const { inst } = h.mgr.get(iid);
    const p = h.sim.players.get('BotA')!;
    h.sim.teleport(p, { x: -1.5, y: 9, z: -1.5 }, 0);
    await until(() => p.pendingTeleport === null, 'teleport confirmed');
    // the client really applied the absolute teleport (in the air at y=9, falling takes ~0.7s)...
    await until(() => Math.abs(inst.phys.pos.x + 1.5) < 1e-9, 'absolute teleport applied');
    expect(inst.phys.pos.y).toBeGreaterThan(6);
    // ...then falls onto the grass. (onGround alone is not enough: it is still true from before the
    // teleport until the next physics tick, which made this check racy on coarse Windows timers.)
    await until(() => inst.phys.onGround && inst.phys.pos.y < 6.5, 'landed after absolute teleport');
    expect(inst.phys.pos.y).toBe(6); // fell from 9 onto the grass
    // relative X/Z (flags 0x01|0x04), absolute Y
    h.sim.teleport(p, { x: 2, y: 6, z: 1 }, 0x01 | 0x04);
    await until(() => p.pendingTeleport === null, 'relative teleport confirmed');
    await until(() => Math.abs(inst.phys.pos.x - 0.5) < 1e-9 && Math.abs(inst.phys.pos.z + 0.5) < 1e-9, 'relative applied');
    await until(() => Math.abs(h.sim.players.get('BotA')!.pos.x - 0.5) < 1e-6, 'server received position');
  });

  it('chunk unloaded under the player: movement stops (blocked), no simulated falling', async () => {
    h = await startHarness();
    const iid = await h.addBot('BotA');
    const { inst } = h.mgr.get(iid);
    const p = h.sim.players.get('BotA')!;
    p.client.write('unload_chunk', { chunkX: 0, chunkZ: 0 });
    await until(() => inst.world.columnStatus(0, 0) === 'unloaded', 'unloaded');
    const y = inst.phys.pos.y;
    await sleep(400);
    expect(inst.phys.pos.y).toBe(y);
    expect(inst.moveBlocked).toBe('chunk_not_loaded');
  });

  it('respawn into another dimension resets the world and waits for new terrain', async () => {
    h = await startHarness();
    const iid = await h.addBot('BotA');
    const { inst } = h.mgr.get(iid);
    const resets: number[] = [];
    inst.on('world.reset', (dim: number) => resets.push(dim));
    h.sim.respawn(h.sim.players.get('BotA')!, -1);
    await until(() => resets.includes(-1), 'world reset to nether');
    await until(() => inst.world.dimension === -1 && inst.conn === 'ready' && inst.phys.onGround, 'ready in nether');
    expect(inst.world.columnStatus(0, 0)).toBe('loaded');
    expect(inst.inv.isReady().ok).toBe(true);
  });

  it('kick -> lost; auto-reconnect is bounded and restores the same player data', async () => {
    h = await startHarness();
    const iid = await h.addBot('BotA', { autoReconnect: true, reconnectMaxAttempts: 1, reconnectBaseDelaySec: 2 });
    const { inst } = h.mgr.get(iid);
    h.sim.players.get('BotA')!.client.end('test kick');
    await until(() => inst.conn === 'lost' || inst.conn === 'error', 'lost');
    await until(() => inst.conn === 'ready', 'auto-reconnected', 15000);
    expect(inst.inv.countPlayer({ id: IDS.cobble, damage: 0 })).toBe(16);
    // second kick: attempts exhausted? counter resets after a successful join, so one more attempt allowed
    h.sim.players.get('BotA')!.client.end('test kick 2');
    await until(() => inst.conn === 'ready', 'reconnected again', 15000);
  });

  it('no auto-reconnect when disabled; manual disconnect is never undone', async () => {
    h = await startHarness();
    const iid = await h.addBot('BotA', { autoReconnect: false });
    const { inst } = h.mgr.get(iid);
    h.sim.players.get('BotA')!.client.end('bye');
    await until(() => inst.conn === 'lost' || inst.conn === 'error', 'lost');
    await sleep(3000);
    expect(['lost', 'error']).toContain(inst.conn);
  });

  it('multi-instance isolation: two bots, separate inventories/worlds; one task does not touch the other', async () => {
    h = await startHarness();
    const a = await h.addBot('BotA');
    const b = await h.addBot('BotB');
    const A = h.mgr.get(a), B = h.mgr.get(b);
    expect(A.inst.world).not.toBe(B.inst.world);
    expect(A.inst.inv).not.toBe(B.inst.inv);
    h.sim.addToInv(h.sim.players.get('BotA')!, { id: IDS.ironIngot, count: 5, damage: 0 });
    await until(() => A.inst.inv.countPlayer({ id: IDS.ironIngot, damage: 0 }) === 5, 'A got ingots');
    // sim only notifies the owning client; B unaffected
    expect(B.inst.inv.countPlayer({ id: IDS.ironIngot, damage: 0 })).toBe(0);
    // control ownership is per instance
    expect(A.inst.claimControl('c1').ok).toBe(true);
    expect(B.inst.controlOwner).toBeNull();
    expect(A.inst.claimControl('c2').ok).toBe(false);
    // max instances enforced
    await h.addBot('BotC');
    expect(() => h.mgr.create({ ...A.inst.config, name: 'D', username: 'BotD' } as any)).toThrow();
  });
});

describe('reconnect limits', () => {
  it('auto-reconnect stops after the configured number of attempts when the server is gone', async () => {
    h = await startHarness();
    const iid = await h.addBot('BotA', { autoReconnect: true, reconnectMaxAttempts: 1, reconnectBaseDelaySec: 2 });
    const { inst } = h.mgr.get(iid);
    h.sim.server.close(); // stop accepting new connections
    h.sim.players.get('BotA')!.client.end('server stopping');
    await until(() => inst.conn === 'lost' || inst.conn === 'error', 'lost');
    await sleep(9000); // attempt 1 at +2s fails; a 2nd would be at +4s after that
    expect((inst as any).reconnectAttempts).toBe(1);
    expect((inst as any).reconnectTimer).toBeNull();
    expect(inst.conn).not.toBe('ready');
  }, 30000);
});
