import { describe, expect, it } from 'vitest';
import { boxQuads, clampBox } from '../../src/web/three/boxMesh';
import { FACE_INDEX } from '../../src/web/three/faceUV';
import { BlockRegistry } from '../../src/server/world/blocks';

const byFace = (qs: ReturnType<typeof boxQuads>) => Object.fromEntries(qs.map((q) => [Object.entries(FACE_INDEX).find(([, i]) => i === q.face)![0], q]));
const ys = (p: number[]) => [p[1], p[4], p[7], p[10]];

describe('non-cube blocks are drawn as their collision boxes', () => {
  it('bottom slab: half height, the top face is inside the cell (never culled), sides show the lower half of the texture', () => {
    const f = byFace(boxQuads([0, 0, 0, 1, 0.5, 1], 10, 64, -3));
    expect(Object.keys(f).sort()).toEqual(['down', 'east', 'north', 'south', 'up', 'west']);
    expect(ys(f.up!.p)).toEqual([64.5, 64.5, 64.5, 64.5]);
    expect(f.up!.boundary).toBe(false);
    expect(f.down!.boundary).toBe(true);
    expect(f.north!.boundary).toBe(true);
    expect(Math.max(...ys(f.north!.p))).toBe(64.5);
    // v = 0 is the image top row: the slab side uses v 0.5..1 (lower half), like vanilla's default element UVs
    const v = [1, 3, 5, 7].map((i) => f.north!.uv[i]!);
    expect(Math.min(...v)).toBeCloseTo(0.5);
    expect(Math.max(...v)).toBeCloseTo(1);
    const u = [0, 2, 4, 6].map((i) => f.north!.uv[i]!);
    expect([Math.min(...u), Math.max(...u)]).toEqual([0, 1]);
  });

  it('top slab: the bottom face is inside the cell; fence post collision (1.5 high) is clamped to the cell', () => {
    const top = byFace(boxQuads([0, 0.5, 0, 1, 1, 1], 0, 0, 0));
    expect(top.down!.boundary).toBe(false);
    expect(top.up!.boundary).toBe(true);
    const post = byFace(boxQuads([0.375, 0, 0.375, 0.625, 1.5, 0.625], 0, 0, 0));
    expect(Math.max(...ys(post.north!.p))).toBe(1);
    expect(post.up!.boundary).toBe(true); // reaches the top of the cell
    expect(post.north!.boundary).toBe(false); // thin post: side faces are inside the cell
  });

  it('carpet is a thin plate; degenerate or malformed boxes draw nothing', () => {
    const c = byFace(boxQuads([0, 0, 0, 1, 0.0625, 1], 0, 0, 0));
    expect(ys(c.up!.p)[0]).toBeCloseTo(0.0625);
    expect(boxQuads([0, 0, 0, 1, 0, 1], 0, 0, 0)).toEqual([]);
    expect(boxQuads([0, 0, 0, 1], 0, 0, 0)).toEqual([]);
    expect(clampBox([-1, 0, 0, 2, 1, 1])).toEqual([0, 0, 0, 1, 1, 1]);
  });

  it('the registry gives real per-state boxes for vanilla partial blocks (what the gateway sends)', () => {
    const reg = new BlockRegistry();
    const slabBottom = reg.info((44 << 4) | 0), slabTop = reg.info((44 << 4) | 8);
    expect(slabBottom.collision).toBe('partial');
    expect(slabBottom.boxes).toEqual([[0, 0, 0, 1, 0.5, 1]]);
    expect(slabTop.boxes).toEqual([[0, 0.5, 0, 1, 1, 1]]);
    const carpet = reg.info((171 << 4) | 5);
    expect(carpet.collision).toBe('partial');
    expect(carpet.boxes[0]![4]).toBeCloseTo(0.0625);
    expect(reg.info(1 << 4).collision).toBe('full'); // stone: full cube path, no boxes sent
  });
});
