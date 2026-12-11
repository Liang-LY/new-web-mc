// Path following through water (OPEN_ISSUES #9b): the A* route is driven tick by tick with the same decision
// Instance.followPath uses (followTick) and the real player physics, so "arrived" means the physics got there.
import { describe, expect, it } from 'vitest';
import { findPath } from '../../src/server/physics/pathfind';
import { followFineTick, followTick } from '../../src/server/physics/follow';
import { physicsTick, NO_INPUT, type PhysState } from '../../src/server/physics/physics';
import type { Vec3 } from '../../src/shared/types';
import { flatWorld, flat, S, type Fill } from './helpers';

const st = (p: Vec3): PhysState => ({ pos: { ...p }, vel: { x: 0, y: 0, z: 0 }, yaw: 0, pitch: 0, onGround: false, collidedH: false, inWater: false });
const WATER = S(9);

function drive(fill: Fill, from: Vec3, to: Vec3, maxTicks = 600) {
  const w = flatWorld(1, fill);
  const s = st(from);
  for (let k = 0; k < 10; k++) physicsTick(w, s, NO_INPUT); // settle (on the ground or floating)
  const pr = findPath(w, s.pos, to, 0);
  if (!pr.ok) return { planned: false, arrived: false, pos: s.pos, path: [] as Vec3[], reason: pr.reason };
  let i = 1, t = 0;
  while (i < pr.path.length && t < maxTicks) {
    const f = followTick(w, s, pr.path[i]!, i === pr.path.length - 1);
    if (f.reached) { i++; continue; }
    s.yaw = f.yaw;
    physicsTick(w, s, f.input);
    t++;
  }
  return { planned: true, arrived: i >= pr.path.length, pos: s.pos, path: pr.path, ticks: t };
}

describe('path following through water (vanilla swimming)', () => {
  it('crosses a 1-deep water trench and climbs out onto the far bank', () => {
    // grass at y=5 (stand at y=6); trench x=3 is water at y=5 on dirt (y=4) for every z of the test world
    const fill: Fill = (x, y, z) => (x === 3 && y === 5 ? WATER : flat(x, y, z));
    const r = drive(fill, { x: 1.5, y: 6, z: 0.5 }, { x: 5, y: 6, z: 0 });
    expect(r.planned).toBe(true);
    expect(r.path.some((n) => n.x === 3)).toBe(true); // the straight route really goes through the water
    expect(r.arrived).toBe(true);
    expect(r.pos.x).toBeCloseTo(5.5, 0);
    expect(r.pos.y).toBeCloseTo(6, 5);
  });

  it('crosses a 2-wide, 2-deep channel', () => {
    const fill: Fill = (x, y, z) => ((x === 3 || x === 4) && (y === 4 || y === 5) ? WATER : flat(x, y, z));
    const r = drive(fill, { x: 1.5, y: 6, z: 0.5 }, { x: 6, y: 6, z: 0 });
    expect(r.arrived).toBe(true);
    expect(r.pos.x).toBeCloseTo(6.5, 0);
    expect(r.pos.y).toBeCloseTo(6, 5);
  });

  it('starting while floating in deep water: swims up and gets out', () => {
    const fill: Fill = (x, y, z) => (x === 3 && (y === 4 || y === 5) ? WATER : flat(x, y, z));
    const r = drive(fill, { x: 3.5, y: 4, z: 0.5 }, { x: 5, y: 6, z: 0 });
    expect(r.arrived).toBe(true);
    expect(r.pos.y).toBeCloseTo(6, 5);
  });

  it('never plans a jump from the water surface onto a bank two blocks above the water', () => {
    // far bank x>=4 is solid up to y=6 (stand at y=7): from the water (surface block y=5) vanilla cannot get out
    const fill: Fill = (x, y, z) => (x === 3 && y === 5 ? WATER : x >= 4 && y === 6 ? S(1) : flat(x, y, z));
    const w = flatWorld(1, fill);
    const pr = findPath(w, { x: 1.5, y: 6, z: 0.5 }, { x: 5, y: 7, z: 0 }, 0);
    expect(pr.ok).toBe(false);
    // the physics agrees: swimming into that bank with jump held for 10 s never gets onto it
    const s = st({ x: 3.5, y: 5, z: 0.5 });
    s.yaw = -90; // +X
    for (let k = 0; k < 200; k++) physicsTick(w, s, { ...NO_INPUT, forward: 1, jump: true });
    expect(s.pos.x).toBeLessThan(3.8);
  });

  it('land routes are unchanged: step up one block and drop down again', () => {
    const fill: Fill = (x, y, z) => (x >= 3 && x <= 4 && y === 6 ? S(1) : flat(x, y, z));
    const r = drive(fill, { x: 1.5, y: 6, z: 0.5 }, { x: 6, y: 6, z: 0 });
    expect(r.path.some((n) => n.y === 7)).toBe(true);
    expect(r.arrived).toBe(true);
    expect(r.pos.x).toBeCloseTo(6.5, 0);
    expect(r.pos.y).toBeCloseTo(6, 5);
  });

  it('accepts physical standing height on bottom slabs (y + 0.5) and fine-tunes strict sub-0.5 range cleanly', () => {
    // Bottom stone_slab (44:0) at (4, 6, 0): standing pos has y = 6.5
    const fill: Fill = (x, y, z) => (x === 4 && y === 6 && z === 0 ? S(44, 0) : flat(x, y, z));
    const rSlab = drive(fill, { x: 1.5, y: 6, z: 0.5 }, { x: 4.5, y: 6.5, z: 0.5 });
    expect(rSlab.planned).toBe(true);
    expect(rSlab.arrived).toBe(true);
    expect(Math.floor(rSlab.pos.x)).toBe(4);
    expect(rSlab.pos.y).toBeCloseTo(6.5, 2);

    // Fine-positioning tick converges within tol=0.05 without overshooting
    const w = flatWorld(1, flat);
    const s = st({ x: 1.752, y: 6, z: 0.489 });
    for (let k = 0; k < 10; k++) physicsTick(w, s, NO_INPUT);
    let ticks = 0;
    let reached = false;
    while (ticks < 80) {
      const f = followFineTick(w, s, 1.28, 0.5, 6, 0.05);
      if (f.reached) { reached = true; break; }
      s.yaw = f.yaw;
      physicsTick(w, s, f.input);
      ticks++;
    }
    expect(reached).toBe(true);
    expect(Math.hypot(s.pos.x - 1.28, s.pos.z - 0.5)).toBeLessThanOrEqual(0.05);

    // Cliff edge safety: sneaking prevents falling into void/pit at x>=2
    const cliffFill: Fill = (x, y, z) => (x >= 2 ? 0 : flat(x, y, z));
    const cw = flatWorld(1, cliffFill);
    const cs = st({ x: 1.5, y: 6, z: 0.5 });
    for (let k = 0; k < 10; k++) physicsTick(cw, cs, NO_INPUT);
    for (let k = 0; k < 40; k++) {
      const f = followFineTick(cw, cs, 2.2, 0.5, 6, 0.05);
      if (f.reached) break;
      cs.yaw = f.yaw;
      physicsTick(cw, cs, f.input);
    }
    expect(cs.pos.y).toBe(6);
    expect(cs.pos.x).toBeLessThan(2.3);
  });

  it('penalizes walking atop assumed-collision mod cables/pipes and prefers solid ground detours', () => {
    const w = flatWorld(1, flat);
    // Replace (2, 5, 0) and (3, 5, 0) with assumed-collision Mekanism cable; solid ground exists at z=1
    const origGetInfo = w.getInfo.bind(w);
    w.getInfo = (x: number, y: number, z: number) => {
      if ((x === 2 || x === 3) && y === 5 && z === 0) {
        return {
          state: 500 << 4, id: 500, meta: 0, known: true, color: '#888',
          name: 'mekanism:transmitter', displayName: 'Cable',
          collision: 'full', collisionSource: 'assumed', fluid: null, diggable: true, climbable: false, boxes: [[0, 0, 0, 1, 1, 1]],
        };
      }
      return origGetInfo(x, y, z);
    };
    const pr = findPath(w, { x: 1.5, y: 6, z: 0.5 }, { x: 4.5, y: 6, z: 0.5 }, 0);
    expect(pr.ok).toBe(true);
    if (pr.ok) {
      const steppedOnCable = pr.path.some((p) => (Math.floor(p.x) === 2 || Math.floor(p.x) === 3) && Math.floor(p.z) === 0);
      expect(steppedOnCable).toBe(false);
    }
  });
});
