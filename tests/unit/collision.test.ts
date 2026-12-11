import { describe, expect, it } from 'vitest';
import { physicsTick, NO_INPUT, type PhysState } from '../../src/server/physics/physics';
import { findPath } from '../../src/server/physics/pathfind';
import { World } from '../../src/server/world/world';
import { BlockRegistry } from '../../src/server/world/blocks';
import { chunkPacket, flat, S } from './helpers';

// Named mod blocks without collision data default to a full cube (user decision, round 12); the user can mark a block
// type passable/solid per instance. Blocks without any registry name stay "unknown" (neither air nor solid).
const MOD = 300, NAMELESS = 301;
function reg() {
  const r = new BlockRegistry();
  r.setForgeBlocks(new Map([[MOD, 'testmod:machine']])); // vanilla ids < 256 stay vanilla
  return r;
}
function world(r: BlockRegistry, floor: number) {
  const w = new World(0, r);
  for (let cx = -1; cx <= 1; cx++) for (let cz = -1; cz <= 1; cz++) w.applyMapChunk(chunkPacket(cx, cz, (x, y, z) => (y === 5 && x >= 0 && x < 8 ? floor : flat(x, y, z))), true);
  return w;
}
const st = (x: number, y: number, z: number, yaw = -90): PhysState => ({ pos: { x, y, z }, vel: { x: 0, y: 0, z: 0 }, yaw, pitch: 0, onGround: false, collidedH: false, inWater: false });
const walk = (w: World, s: PhysState, n: number) => { let r; for (let i = 0; i < n; i++) r = physicsTick(w, s, { ...NO_INPUT, forward: 1 }); return r!; };

describe('mod block collision', () => {
  it('named mod block = full cube (assumed); nameless ids stay unknown; vanilla untouched', () => {
    const r = reg();
    const m = r.info(S(MOD));
    expect(m.collision).toBe('full');
    expect(m.collisionSource).toBe('assumed');
    expect(m.known).toBe(false); // an assumption, not data
    expect(r.info(S(NAMELESS)).collision).toBe('unknown');
    expect(r.info(S(1)).collisionSource).toBe('vanilla');
  });

  it('walking on a mod block is as fast as walking on stone (was: stop-go creep on "unknown" collision)', () => {
    const onStone = st(0.5, 6, 0.5), onMod = st(0.5, 6, 0.5);
    const ws = world(reg(), S(1)), wm = world(reg(), S(MOD));
    for (let i = 0; i < 5; i++) { physicsTick(ws, onStone, NO_INPUT); physicsTick(wm, onMod, NO_INPUT); }
    const rs = walk(ws, onStone, 20), rm = walk(wm, onMod, 20);
    expect(rm.blocked ?? 'none').toBe('none');
    expect(onMod.pos.y).toBe(6);
    expect(onMod.onGround).toBe(true);
    expect(onMod.pos.x).toBeCloseTo(onStone.pos.x, 6);
    expect(onMod.pos.x - 0.5).toBeGreaterThan(2); // ~0.13 b/tick walking
    expect(rs.blocked ?? 'none').toBe('none');
  });

  it('user mark "none" makes it passable (player falls through), "full" or removal restores; vanilla marks are ignored', () => {
    const r = reg();
    r.setOverrides({ 'testmod:machine': 'none', 'minecraft:stone': 'none' });
    expect(r.info(S(MOD)).collision).toBe('none');
    expect(r.info(S(MOD)).collisionSource).toBe('user');
    expect(r.info(S(1)).collision).toBe('full');
    const w = world(r, S(MOD));
    const s = st(2.5, 6, 0.5);
    for (let i = 0; i < 40; i++) physicsTick(w, s, NO_INPUT);
    expect(s.pos.y).toBe(5); // fell onto the dirt below the passable block
    r.setOverrides({ 'testmod:machine': 'full' });
    expect(r.info(S(MOD)).collisionSource).toBe('user');
    r.setOverrides({});
    expect(r.info(S(MOD)).collisionSource).toBe('assumed');
    r.setOverrides({ bad: 'none', 'x:y': 'maybe' } as never);
    r.setOverrides(undefined);
    expect(r.info(S(MOD)).collision).toBe('full');
  });

  it('path finding crosses a floor of mod blocks', () => {
    const w = world(reg(), S(MOD));
    const p = findPath(w, { x: 0.5, y: 6, z: 0.5 }, { x: 6.5, y: 6, z: 0.5 }, 0);
    expect(p.ok).toBe(true);
  });
});

describe('collision marks per instance', () => {
  it('persist in instances.json, survive instance.update and a restart, and stay per instance', async () => {
    const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
    const { Manager } = await import('../../src/server/instance/manager');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'colmark-'));
    const base = { name: 'a', host: '127.0.0.1', port: 25565, username: 'Tester', auth: 'offline' as const, adapter: 'forge' as const, autoReconnect: false, reconnectMaxAttempts: 0, reconnectBaseDelaySec: 5, viewDistance: 4, simulator: false };
    const m = new Manager(dir, 'UTC');
    const a = m.create(base), b = m.create({ ...base, name: 'b' });
    m.setCollision(a.id, 'testmod:cable', 'none');
    m.setCollision(a.id, 'testmod:machine', 'full');
    m.setCollision(a.id, 'testmod:machine', 'auto');
    const ea = m.get(a.id).inst;
    ea.blocks.setForgeBlocks(new Map([[MOD, 'testmod:cable']]));
    expect(ea.blocks.info(S(MOD)).collision).toBe('none');
    const eb = m.get(b.id).inst;
    eb.blocks.setForgeBlocks(new Map([[MOD, 'testmod:cable']]));
    expect(eb.blocks.info(S(MOD)).collision).toBe('full'); // other instance unaffected
    m.update(a.id, { ...base, name: 'renamed' }); // the edit dialog does not carry marks: they are kept
    expect(m.get(a.id).inst.config.collisionOverrides).toEqual({ 'testmod:cable': 'none' });
    const again = new Manager(dir, 'UTC').get(a.id).inst;
    expect(again.config.collisionOverrides).toEqual({ 'testmod:cable': 'none' });
    again.blocks.setForgeBlocks(new Map([[MOD, 'testmod:cable']]));
    expect(again.blocks.info(S(MOD)).collision).toBe('none');
  });
});
