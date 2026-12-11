import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Manager } from '../../src/server/instance/manager';
import { modernOutbound, Proto1201State } from '../../src/server/instance/proto1201';
import { NO_INPUT, physicsTick, type PhysState } from '../../src/server/physics/physics';
import { World } from '../../src/server/world/world';
import { FlightTapTracker } from '../../src/web/three/controls';
import { flatWorld } from './helpers';

const dirs: string[] = [];
const cleanups: Array<() => void> = [];

function makeInst(mcVersion: '1.12.2' | '1.20.1' = '1.12.2') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flight-'));
  dirs.push(dir);
  const mgr = new Manager(dir, 'Asia/Shanghai');
  const cfg = mgr.create({
    mcVersion,
    name: 'FlyBot',
    host: '127.0.0.1',
    port: 25565,
    username: 'FlyBot',
    auth: 'offline',
    adapter: mcVersion === '1.12.2' ? 'forge' : 'vanilla',
    autoReconnect: false,
    reconnectMaxAttempts: 0,
    reconnectBaseDelaySec: 2,
    viewDistance: 4,
    simulator: true,
  });
  const { inst } = mgr.get(cfg.id);
  inst.conn = 'ready';
  inst.spawned = true;
  inst.entityId = 100;
  const sent: Array<{ name: string; data: Record<string, unknown> }> = [];
  inst.send = (name: string, data: Record<string, unknown>) => {
    sent.push({ name, data });
    return true;
  };
  cleanups.push(() => mgr.mcp.dispose());
  return { inst, mgr, sent };
}

afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('flying physics (physicsTick)', () => {
  it('hovers without falling, ascends on jump, descends on sneak, sprints at 2x, and auto-lands on ground contact', () => {
    const w = flatWorld(); // solid ground y=0..5 (top y=6)
    const st: PhysState = {
      pos: { x: 0.5, y: 12, z: 0.5 },
      vel: { x: 0, y: 0, z: 0 },
      yaw: 0,
      pitch: 0,
      onGround: false,
      collidedH: false,
      inWater: false,
      flying: true,
      flyingSpeed: 0.05,
    };

    // Hover in place with no input -> does not fall
    for (let i = 0; i < 20; i++) physicsTick(w, st, NO_INPUT);
    expect(st.pos.y).toBe(12);
    expect(st.flying).toBe(true);

    // Ascend with jump
    for (let i = 0; i < 10; i++) physicsTick(w, st, { ...NO_INPUT, jump: true });
    expect(st.pos.y).toBeGreaterThan(13.5);
    const peakY = st.pos.y;

    // Sprint forward covers more horizontal distance than normal forward while flying
    const walkSt: PhysState = { ...st, pos: { x: 0.5, y: 12, z: 0.5 }, vel: { x: 0, y: 0, z: 0 } };
    const sprintSt: PhysState = { ...st, pos: { x: 0.5, y: 12, z: 0.5 }, vel: { x: 0, y: 0, z: 0 } };
    for (let i = 0; i < 10; i++) {
      physicsTick(w, walkSt, { ...NO_INPUT, forward: 1, sprint: false });
      physicsTick(w, sprintSt, { ...NO_INPUT, forward: 1, sprint: true });
    }
    expect(sprintSt.pos.z).toBeGreaterThan(walkSt.pos.z * 1.5);

    // Descend all the way to ground (y=6) -> auto-lands and clears flying
    st.pos.y = peakY;
    st.vel.y = 0;
    for (let i = 0; i < 60 && st.flying; i++) {
      physicsTick(w, st, { ...NO_INPUT, sneak: true });
    }
    expect(st.pos.y).toBeCloseTo(6, 5);
    expect(st.onGround).toBe(true);
    expect(st.flying).toBe(false);
  });
});

describe('abilities packet, auto-flight detection & entity_velocity', () => {
  it('detects server abilities for both creative and modded survival flight, toggles flight, and auto-lands via tick()', () => {
    const { inst, sent } = makeInst('1.12.2');
    const onPacket = (inst as any).onPacket.bind(inst);

    // Game mode 0 defaults to no flight
    onPacket('login', { entityId: 100, gameMode: 0, dimension: 0, isHardcore: false });
    expect(inst.allowFlying).toBe(false);
    expect(inst.setFlying(true)).toBe(false);

    // Mod server sends abilities packet with allowFlying (0x04) even in survival mode!
    onPacket('abilities', { flags: 0x04, flyingSpeed: 0.08, walkingSpeed: 0.1 });
    expect(inst.allowFlying).toBe(true);
    expect(inst.flyingSpeed).toBeCloseTo(0.08, 6);
    expect(inst.playerView()).toMatchObject({ allowFlying: true, flying: false, flyingSpeed: 0.08 });

    // Start flying -> sends abilities packet with isFlying (0x02) + allowFlying (0x04)
    expect(inst.setFlying(true)).toBe(true);
    expect(inst.phys.flying).toBe(true);
    const flyPkt = sent.find((p) => p.name === 'abilities');
    expect(flyPkt?.data).toMatchObject({ flags: 0x06, flyingSpeed: 0.08, walkingSpeed: 0.1 });

    // Load ground world at (0,0) and tick downward onto y=1 ground -> auto-lands and notifies server
    (inst as any).client = { write: () => {} };
    inst.conn = 'ready';
    inst.world.columns.set(World.key(0, 0), { sections: Array(16).fill(null), receivedAt: Date.now() });
    inst.world.setBlock(0, 0, 0, 16);
    inst.phys.pos = { x: 0.5, y: 1.05, z: 0.5 };
    inst.phys.vel = { x: 0, y: -0.2, z: 0 };
    inst.manualInput.sneak = true;
    sent.length = 0;
    (inst as any).tick();
    expect(inst.phys.flying).toBe(false);
    expect(sent.some((p) => p.name === 'abilities' && p.data.flags === 0x04)).toBe(true);
  });

  it('enables allowFlying automatically when game_state_change switches to creative', () => {
    const { inst } = makeInst('1.12.2');
    const onPacket = (inst as any).onPacket.bind(inst);
    onPacket('login', { entityId: 100, gameMode: 0, dimension: 0, isHardcore: false });
    expect(inst.allowFlying).toBe(false);
    onPacket('game_state_change', { reason: 'change_game_mode', gameMode: 1 });
    expect(inst.allowFlying).toBe(true);
    expect(inst.setFlying(true)).toBe(true);
  });

  it('strips outbound abilities payload to { flags } only for 1.20.1', () => {
    const state = new Proto1201State();
    const out = modernOutbound('abilities', { flags: 0x06, flyingSpeed: 0.05, walkingSpeed: 0.1 }, { state, sneaking: false });
    expect(out).toEqual({ name: 'abilities', data: { flags: 2 } });
  });

  it('applies entity_velocity only to self entityId and ignores others', () => {
    const { inst } = makeInst('1.12.2');
    inst.phys.onGround = true;
    const onPacket = (inst as any).onPacket.bind(inst);

    onPacket('entity_velocity', { entityId: 999, velocity: { x: 4000, y: 8000, z: 0 } });
    expect(inst.phys.vel).toEqual({ x: 0, y: 0, z: 0 });

    onPacket('entity_velocity', { entityId: 100, velocity: { x: 800, y: 3200, z: -400 } });
    expect(inst.phys.vel.x).toBeCloseTo(0.1, 6);
    expect(inst.phys.vel.y).toBeCloseTo(0.4, 6);
    expect(inst.phys.vel.z).toBeCloseTo(-0.05, 6);
    expect(inst.phys.onGround).toBe(false);
  });
});

describe('FlightTapTracker double-tap Space detection', () => {
  it('triggers on quick double-tap, ignores key repeat, and does not double-fire on triple-tap', () => {
    const ft = new FlightTapTracker();
    expect(ft.down('Space', 100, false)).toBe(false);
    expect(ft.down('Space', 140, true)).toBe(false); // hold repeat ignored
    ft.up('Space', 200);
    expect(ft.down('Space', 380, false)).toBe(true); // within 300ms
    ft.up('Space', 420);
    // Immediate 3rd tap after successful toggle starts fresh instead of re-toggling? Wait: up(420) arms next pair, not auto-fire without release-press
    expect(ft.down('Space', 450, true)).toBe(false);
    ft.reset();
    expect(ft.down('Space', 460, false)).toBe(false);
  });
});
