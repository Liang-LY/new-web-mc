// Special-block movement against vanilla 1.12.2 rules (EntityLivingBase.travel / Entity.move / Block.onLanded /
// onEntityCollidedWithBlock). Expected numbers are derived from those formulas, not from our own output.
import { describe, expect, it } from 'vitest';
import { physicsTick, NO_INPUT, type MoveInput, type PhysState } from '../../src/server/physics/physics';
import { flatWorld, flat, S, type Fill } from './helpers';

const st = (x: number, y: number, z: number, yaw = 0): PhysState => ({ pos: { x, y, z }, vel: { x: 0, y: 0, z: 0 }, yaw, pitch: 0, onGround: false, collidedH: false, inWater: false });
const run = (w: ReturnType<typeof flatWorld>, s: PhysState, n: number, input: MoveInput = NO_INPUT) => { for (let i = 0; i < n; i++) physicsTick(w, s, input); };
const FWD: MoveInput = { ...NO_INPUT, forward: 1 };
/** floor block (y = 5) replaced by `id` */
const floorOf = (id: number): Fill => (x, y, z) => (y === 5 ? S(id) : flat(x, y, z));
/** walk +X for `walk` ticks from rest, then release; returns [distance while walking, extra slide after release] */
function walkAndSlide(fill: Fill, walk = 30) {
  const w = flatWorld(1, fill);
  const s = st(0.5, 6, 0.5, -90); // yaw -90 => +X
  run(w, s, 3);
  const x0 = s.pos.x;
  run(w, s, walk, FWD);
  const x1 = s.pos.x;
  run(w, s, 60);
  return [x1 - x0, s.pos.x - x1] as const;
}

describe('special blocks (vanilla 1.12.2 physics)', () => {
  it('ice: slipperiness 0.98 -> keeps sliding long after the key is released; normal ground stops almost at once', () => {
    const [, slideStone] = walkAndSlide(flat);
    const [, slideIce] = walkAndSlide(floorOf(79)); // ice (the block UNDER the feet counts)
    expect(slideStone).toBeLessThan(0.35);
    expect(slideIce).toBeGreaterThan(slideStone * 5);
  });

  it('soul sand: x/z speed * 0.4 per tick -> ~0.58x walking speed (0.1/(1-0.4*0.546) vs 0.1/(1-0.546)); 0.875 top', () => {
    const [dStone] = walkAndSlide(flat);
    const w = flatWorld(1, floorOf(88));
    const s = st(0.5, 7, 0.5, -90);
    run(w, s, 20);
    expect(s.pos.y).toBeCloseTo(5.875, 6); // soul sand box height
    const x0 = s.pos.x;
    run(w, s, 30, FWD);
    const ratio = (s.pos.x - x0) / dStone;
    expect(ratio).toBeGreaterThan(0.5);
    expect(ratio).toBeLessThan(0.66);
  });

  it('cobweb: movement scaled (0.25 horizontal, 0.05 vertical) and motion reset -> crawling and slow falling', () => {
    const [dStone] = walkAndSlide(flat);
    const webs: Fill = (x, y, z) => (x >= 2 && x <= 8 && (y === 6 || y === 7) ? S(30) : flat(x, y, z));
    const [dWeb] = walkAndSlide(webs);
    expect(dWeb).toBeLessThan(dStone * 0.45);
    // falling through a tall web column
    const col: Fill = (x, y, z) => (y >= 6 && y <= 20 ? S(30) : flat(x, y, z));
    const w = flatWorld(1, col);
    const s = st(0.5, 20, 0.5);
    run(w, s, 20);
    expect(20 - s.pos.y).toBeLessThan(0.2); // free fall would drop ~ 5.6 blocks in 20 ticks
  });

  it('ladder: pushing into it climbs at ~0.1176 blocks/tick; no input slides down at most 0.15/tick; sneaking holds', () => {
    // wall at z=2, ladders (meta 2, box z 0.8125..1) in the column z=1 from y=6 up
    const fill: Fill = (x, y, z) => (x === 0 && z === 2 && y >= 6 && y <= 20 ? S(1) : x === 0 && z === 1 && y >= 6 && y <= 20 ? S(65, 2) : flat(x, y, z));
    const w = flatWorld(1, fill);
    const s = st(0.5, 6, 1.4, 0); // yaw 0 => +Z (towards the wall)
    run(w, s, 3, FWD);
    const y0 = s.pos.y;
    run(w, s, 20, FWD);
    const perTick = (s.pos.y - y0) / 20;
    expect(perTick).toBeGreaterThan(0.11);
    expect(perTick).toBeLessThan(0.125);
    // sneak: holds position
    run(w, s, 3, { ...NO_INPUT, sneak: true });
    const ys = s.pos.y;
    run(w, s, 20, { ...NO_INPUT, sneak: true });
    expect(s.pos.y).toBeCloseTo(ys, 6);
    // released: slides down, never faster than 0.15 per tick
    let prev = s.pos.y, maxDrop = 0;
    for (let i = 0; i < 15; i++) { physicsTick(w, s, NO_INPUT); maxDrop = Math.max(maxDrop, prev - s.pos.y); prev = s.pos.y; }
    expect(maxDrop).toBeGreaterThan(0.1);
    expect(maxDrop).toBeLessThanOrEqual(0.15 + 1e-9);
  });

  it('vine counts as a ladder (Forge isLadder), even without collision box', () => {
    const fill: Fill = (x, y, z) => (x === 0 && z === 2 && y >= 6 && y <= 20 ? S(1) : x === 0 && z === 1 && y >= 6 && y <= 20 ? S(106, 1) : flat(x, y, z));
    const w = flatWorld(1, fill);
    const s = st(0.5, 10, 1.5, 0);
    run(w, s, 10);
    expect(10 - s.pos.y).toBeLessThanOrEqual(10 * 0.15 + 1e-9); // slid, did not free-fall
  });

  it('slime block: landing bounces back up (motion reversed); sneaking lands without bounce', () => {
    const fill = floorOf(165);
    const w = flatWorld(1, fill);
    const s = st(0.5, 16, 0.5);
    let landed = false, maxAfter = 0;
    for (let i = 0; i < 80; i++) {
      physicsTick(w, s, NO_INPUT);
      if (s.pos.y <= 6 + 1e-9) landed = true;
      else if (landed) maxAfter = Math.max(maxAfter, s.pos.y);
    }
    expect(landed).toBe(true);
    expect(maxAfter).toBeGreaterThan(6 + 5); // from 10 blocks high, a real bounce goes up far (drag loses some)
    const s2 = st(0.5, 16, 0.5);
    run(w, s2, 60, { ...NO_INPUT, sneak: true });
    expect(s2.pos.y).toBe(6);
    expect(s2.onGround).toBe(true);
  });

  it('water: pushing against a 1-block ledge while swimming climbs out (vanilla motionY = 0.3)', () => {
    // pool x<3 with water at y=5..6 on a floor at y=4; ledge x>=3 solid up to y=6 (top 7)
    const fill: Fill = (x, y, z) => (y <= 4 ? flat(x, y <= 3 ? y : 3, z) : x < 3 && (y === 5 || y === 6) ? S(9) : x >= 3 && y <= 6 ? S(1) : 0);
    const w = flatWorld(1, fill);
    const s = st(1.5, 5, 0.5, -90);
    run(w, s, 5);
    run(w, s, 80, { ...FWD, jump: true });
    run(w, s, 40); // release, settle
    expect(s.pos.x).toBeGreaterThan(3);
    expect(s.pos.y).toBeCloseTo(7, 5);
  });
});
