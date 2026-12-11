import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { physicsTick, NO_INPUT, type PhysState } from '../../src/server/physics/physics';
import { findPath } from '../../src/server/physics/pathfind';
import { BlockRegistry } from '../../src/server/world/blocks';
import { World } from '../../src/server/world/world';
import { flatWorld, flat, S } from './helpers';
const require = createRequire(import.meta.url);
const PChunk1201 = require('prismarine-chunk')('1.20.1');
const Vec3 = require('vec3');
const mcData1201 = require('minecraft-data')('1.20.1');

const st = (x: number, y: number, z: number, yaw = 0): PhysState => ({ pos: { x, y, z }, vel: { x: 0, y: 0, z: 0 }, yaw, pitch: 0, onGround: false, collidedH: false, inWater: false });
const run = (w: any, s: PhysState, n: number, input = NO_INPUT) => { let r; for (let i = 0; i < n; i++) r = physicsTick(w, s, input); return r!; };

describe('physics', () => {
  it('falls under gravity and lands exactly on the block top', () => {
    const w = flatWorld();
    const s = st(0.5, 10, 0.5);
    run(w, s, 60);
    expect(s.pos.y).toBeCloseTo(6, 6);
    expect(s.onGround).toBe(true);
  });
  it('standing on ground stays on ground (no sinking, no fake floor)', () => {
    const w = flatWorld();
    const s = st(0.5, 6, 0.5);
    run(w, s, 40);
    expect(s.pos.y).toBe(6);
    expect(s.onGround).toBe(true);
  });
  it('walking off a cliff falls normally', () => {
    // pit: x>=3 has no ground above y=0 (bedrock only)
    const w = flatWorld(1, (x, y, z) => (x >= 3 && y > 0 ? 0 : flat(x, y, z)));
    const s = st(1.5, 6, 0.5, -90); // yaw -90 => +X
    run(w, s, 5);
    run(w, s, 80, { ...NO_INPUT, forward: 1 });
    expect(s.pos.x).toBeGreaterThan(3);
    expect(s.pos.y).toBeLessThan(2);
    run(w, s, 60);
    expect(s.pos.y).toBeCloseTo(1, 5);
  });
  it('does not move into an unloaded column: blocked, position unchanged', () => {
    const w = flatWorld(0); // only chunk 0,0 loaded
    const s = st(15.5, 6, 8.5, -90);
    run(w, s, 5);
    const r = run(w, s, 40, { ...NO_INPUT, forward: 1 });
    expect(r.blocked).toBe('chunk_not_loaded');
    expect(s.pos.x).toBeLessThan(16.3);
    expect(s.pos.y).toBe(6);
  });
  it('player in an unknown column does not fall (no terrain = no simulation)', () => {
    const w = flatWorld(0);
    const s = st(40.5, 30, 40.5);
    const r = run(w, s, 20);
    expect(r.blocked).toBe('chunk_not_loaded');
    expect(s.pos.y).toBe(30);
  });
  it('unknown collision block ahead blocks movement instead of passing through or treating as solid', () => {
    const w = flatWorld(1, (x, y, z) => (x === 3 && (y === 6 || y === 7) ? S(300) : flat(x, y, z)));
    const s = st(1.5, 6, 0.5, -90);
    run(w, s, 3);
    const r = run(w, s, 40, { ...NO_INPUT, forward: 1 });
    expect(r.blocked).toBe('unknown_collision');
    expect(s.pos.x).toBeLessThan(2.7);
  });
  it('jump reaches ~1.25 blocks and lands again', () => {
    const w = flatWorld();
    const s = st(0.5, 6, 0.5);
    run(w, s, 2);
    let maxY = 0;
    physicsTick(w, s, { ...NO_INPUT, jump: true });
    for (let i = 0; i < 30; i++) { physicsTick(w, s, NO_INPUT); maxY = Math.max(maxY, s.pos.y); }
    expect(maxY - 6).toBeGreaterThan(1.1);
    expect(maxY - 6).toBeLessThan(1.3);
    expect(s.pos.y).toBe(6);
  });
  it('walls stop horizontal movement', () => {
    const w = flatWorld(1, (x, y, z) => (x === 3 && y >= 6 && y <= 8 ? S(4) : flat(x, y, z)));
    const s = st(1.5, 6, 0.5, -90);
    run(w, s, 60, { ...NO_INPUT, forward: 1 });
    expect(s.pos.x).toBeCloseTo(2.7, 5);
    expect(s.collidedH).toBe(true);
  });
  it('pathfinder routes around a wall through the gap and refuses unknown terrain', () => {
    const w = flatWorld(1, (x, y, z) => (x === 0 && y >= 6 && y <= 7 && z >= -4 && z <= 4 && z !== 2 ? S(4) : flat(x, y, z)));
    const p = findPath(w, { x: -2.5, y: 6, z: 0.5 }, { x: 2.5, y: 6, z: 0.5 }, 0.5);
    expect(p.ok).toBe(true);
    const far = findPath(w, { x: -2.5, y: 6, z: 0.5 }, { x: 60.5, y: 6, z: 0.5 }, 0.5);
    expect(far.ok).toBe(false);
  });
  it('pathfinder refuses a target inside an unknown-collision (mod) block and reports the block itself', () => {
    // Mirrors the real Forge case: a 1-block mod furnace on the floor as the goto target.
    const w = flatWorld(1, (x, y, z) => (x === 0 && y === 6 && z === 0 ? S(300) : flat(x, y, z)));
    const p = findPath(w, { x: 0.5, y: 6, z: -2.5 }, { x: 0, y: 6, z: 0 }, 0);
    expect(p.ok).toBe(false);
    expect(p.reason).toContain('未知碰撞方块');
    expect(p.reason).toContain('(0,6,0)');
    // Previously the candidate standing cell above the block was reported as "(0,7,0)".
    expect(p.reason).not.toContain('(0,7,0)');
    // Routing around the same block to a cell behind it still works.
    const around = findPath(w, { x: 0.5, y: 6, z: -2.5 }, { x: 0.5, y: 6, z: 2.5 }, 0.5);
    expect(around.ok).toBe(true);
  });

  it('pathfinder walks through open wooden_door (even right-hinged upper half) and reports closed door blockers', () => {
    const enclosedWithDoor = (doorLow: number, doorUp: number) => (x: number, y: number, z: number) => {
      const inRoomWalls =
        y >= 6 && y <= 8 &&
        (((z === 0 || z === 4) && x >= -2 && x <= 2) || ((x === -2 || x === 2) && z >= 0 && z <= 4));
      if (inRoomWalls) {
        if (x === 0 && z === 0) return y === 6 ? doorLow : y === 7 ? doorUp : S(4);
        return S(4);
      }
      return flat(x, y, z);
    };
    const wOpen = flatWorld(1, enclosedWithDoor(S(64, 7), S(64, 9)));
    const prOpen = findPath(wOpen, { x: 0.5, y: 6, z: 2.5 }, { x: 0.5, y: 6, z: -2.5 }, 0.4);
    expect(prOpen.ok).toBe(true);
    expect(prOpen.path.some((p) => p.x === 0 && p.z === 0)).toBe(true);

    // Closed door at z=0 seals the room and returns nearest + blockers diagnostics
    const wClosed = flatWorld(1, enclosedWithDoor(S(64, 3), S(64, 8)));
    const prClosed = findPath(wClosed, { x: 0.5, y: 6, z: 2.5 }, { x: 0.5, y: 6, z: -2.5 }, 0.4);
    expect(prClosed.ok).toBe(false);
    expect(prClosed.nearest).toBeDefined();
    expect(prClosed.blockers?.some((b) => b.includes('wooden_door'))).toBe(true);
    expect(prClosed.reason).toContain('最近可达');
    expect(prClosed.reason).toContain('阻挡方块');

    // 1.20.1 flattened open oak_door passes cleanly as well
    const reg1201 = new BlockRegistry('1.20.1');
    const w1201 = new World(0, reg1201);
    const stone = mcData1201.blocksByName.stone.defaultState;
    const cobble = mcData1201.blocksByName.cobblestone.defaultState;
    const openDoorLow = mcData1201.blocksByName.oak_door.minStateId + 8; // facing=north, half=lower, hinge=left, open=true
    const openDoorUp = mcData1201.blocksByName.oak_door.minStateId + 0;  // facing=north, half=upper, hinge=left, open=true
    const c = new PChunk1201();
    for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) {
      c.setBlockStateId(new Vec3(x, 0, z), stone);
      const roomWall = ((z === 5 || z === 9) && x >= 3 && x <= 7) || ((x === 3 || x === 7) && z >= 5 && z <= 9);
      if (roomWall) {
        if (x === 5 && z === 5) {
          c.setBlockStateId(new Vec3(x, 1, z), openDoorLow);
          c.setBlockStateId(new Vec3(x, 2, z), openDoorUp);
          c.setBlockStateId(new Vec3(x, 3, z), cobble);
        } else {
          c.setBlockStateId(new Vec3(x, 1, z), cobble);
          c.setBlockStateId(new Vec3(x, 2, z), cobble);
          c.setBlockStateId(new Vec3(x, 3, z), cobble);
        }
      }
    }
    w1201.applyFlattenedChunk({ x: 0, z: 0, chunkData: c.dump() });
    const pr1201 = findPath(w1201, { x: 5.5, y: 1, z: 7.5 }, { x: 5.5, y: 1, z: 3.5 }, 0.4);
    expect(pr1201.ok).toBe(true);
  });
});
