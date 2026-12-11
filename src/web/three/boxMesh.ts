// Geometry for non-cube blocks (slabs, carpets, snow layers, chests, enchanting tables, fence posts, ...).
// They are drawn as the block state's collision boxes, the same boxes the physics uses, instead of a full cube,
// so a slab looks like a slab and the bot visibly can walk over it. Pure functions (used by the worker, unit-tested).
//
// Texture coordinates follow Minecraft's default face UVs (the texture projected by the box extents, like a model
// element without explicit "uv"), so a bottom slab shows the lower half of its side texture.
import { cornerTexel, faceIndexOf } from './faceUV';

/** same corner order / shading as the cube faces in the mesher */
export const BOX_FACES: { n: [number, number, number]; c: number[][]; s: number }[] = [
  { n: [0, 1, 0], c: [[0, 1, 1], [1, 1, 1], [1, 1, 0], [0, 1, 0]], s: 1.0 },
  { n: [0, -1, 0], c: [[0, 0, 0], [1, 0, 0], [1, 0, 1], [0, 0, 1]], s: 0.55 },
  { n: [1, 0, 0], c: [[1, 0, 1], [1, 0, 0], [1, 1, 0], [1, 1, 1]], s: 0.8 },
  { n: [-1, 0, 0], c: [[0, 0, 0], [0, 0, 1], [0, 1, 1], [0, 1, 0]], s: 0.8 },
  { n: [0, 0, 1], c: [[0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]], s: 0.68 },
  { n: [0, 0, -1], c: [[1, 0, 0], [0, 0, 0], [0, 1, 0], [1, 1, 0]], s: 0.68 },
];

export interface BoxQuad {
  /** outward normal */
  n: [number, number, number];
  /** index into BlockInfoWire.faces (down, up, north, south, west, east) */
  face: number;
  /** 4 corners, world coordinates (x, y, z) * 4 */
  p: number[];
  /** 4 texel coordinates inside the face's tile, 0..1, v = 0 is the top row */
  uv: number[];
  /** face lies on the block boundary: hidden when the neighbour there is a full cube */
  boundary: boolean;
  shade: number;
}

/** at most this many boxes per state are drawn (fences/panes/stairs have a few; more is not a real block shape) */
export const MAX_BOXES = 16;

/** clamp a collision box into the block cell (fences/walls are 1.5 high for collision; the visible part ends at 1) */
export function clampBox(b: readonly number[]): number[] | null {
  if (b.length !== 6) return null;
  const c = b.map((v) => Math.min(1, Math.max(0, Number(v) || 0)));
  const [x0, y0, z0, x1, y1, z1] = c as [number, number, number, number, number, number];
  if (x1 - x0 < 1e-3 || y1 - y0 < 1e-3 || z1 - z0 < 1e-3) return null;
  return c;
}

/** the 6 quads of box `b` (block space) placed at block (x, y, z) */
export function boxQuads(b: readonly number[], x: number, y: number, z: number): BoxQuad[] {
  const c = clampBox(b);
  if (!c) return [];
  const lo = [c[0]!, c[1]!, c[2]!], hi = [c[3]!, c[4]!, c[5]!];
  return BOX_FACES.map((f) => {
    const p: number[] = [], uv: number[] = [];
    for (const k of f.c) {
      const bx = k[0] ? hi[0]! : lo[0]!, by = k[1] ? hi[1]! : lo[1]!, bz = k[2] ? hi[2]! : lo[2]!;
      p.push(x + bx, y + by, z + bz);
      uv.push(...cornerTexel(f.n, [bx, by, bz]));
    }
    const axis = f.n[0] ? 0 : f.n[1] ? 1 : 2;
    const boundary = f.n[axis]! > 0 ? hi[axis]! >= 1 - 1e-6 : lo[axis]! <= 1e-6;
    return { n: f.n, face: faceIndexOf(f.n), p, uv, boundary, shade: f.s };
  });
}

export interface PreparedBoxQuad {
  nx: number;
  ny: number;
  nz: number;
  face: number;
  shade: number;
  boundary: boolean;
  /** true when another box in the SAME blockstate completely covers this internal face */
  occludedInternal: boolean;
  /** true when boundary=true AND the opposite boundary of the SAME blockstate covers this quad */
  selfBoundaryCull: boolean;
  lx0: number; ly0: number; lz0: number;
  lx1: number; ly1: number; lz1: number;
  lx2: number; ly2: number; lz2: number;
  lx3: number; ly3: number; lz3: number;
  tu0: number; tv0: number;
  tu1: number; tv1: number;
  tu2: number; tv2: number;
  tu3: number; tv3: number;
}

interface RawPrep extends PreparedBoxQuad {
  boxIdx: number;
  plane: number;
  u0: number;
  u1: number;
  v0: number;
  v1: number;
}

/**
 * Precompute clamped local quads + coplanar occlusion flags once per block state in `info` handler.
 * Eliminates per-block `clampBox`, `BOX_FACES.map`, and tuple array allocations inside `mesh()`.
 */
export function prepareStateBoxes(rawBoxes: readonly unknown[]): PreparedBoxQuad[] | null {
  const clamped: number[][] = [];
  for (let i = 0; i < rawBoxes.length && clamped.length < MAX_BOXES; i++) {
    const b = rawBoxes[i];
    if (Array.isArray(b)) {
      const c = clampBox(b);
      if (c) clamped.push(c);
    }
  }
  if (!clamped.length) return null;

  const raw: RawPrep[] = [];
  for (let bi = 0; bi < clamped.length; bi++) {
    const c = clamped[bi]!;
    const x0 = c[0]!, y0 = c[1]!, z0 = c[2]!, x1 = c[3]!, y1 = c[4]!, z1 = c[5]!;
    for (const f of BOX_FACES) {
      const nx = f.n[0], ny = f.n[1], nz = f.n[2];
      const c0 = f.c[0]!, c1 = f.c[1]!, c2 = f.c[2]!, c3 = f.c[3]!;
      const lx0 = c0[0] ? x1 : x0, ly0 = c0[1] ? y1 : y0, lz0 = c0[2] ? z1 : z0;
      const lx1 = c1[0] ? x1 : x0, ly1 = c1[1] ? y1 : y0, lz1 = c1[2] ? z1 : z0;
      const lx2 = c2[0] ? x1 : x0, ly2 = c2[1] ? y1 : y0, lz2 = c2[2] ? z1 : z0;
      const lx3 = c3[0] ? x1 : x0, ly3 = c3[1] ? y1 : y0, lz3 = c3[2] ? z1 : z0;
      const [tu0, tv0] = cornerTexel(f.n, [lx0, ly0, lz0]);
      const [tu1, tv1] = cornerTexel(f.n, [lx1, ly1, lz1]);
      const [tu2, tv2] = cornerTexel(f.n, [lx2, ly2, lz2]);
      const [tu3, tv3] = cornerTexel(f.n, [lx3, ly3, lz3]);

      let plane: number, u0: number, u1: number, v0: number, v1: number, boundary: boolean;
      if (nx !== 0) {
        plane = nx > 0 ? x1 : x0;
        u0 = y0; u1 = y1; v0 = z0; v1 = z1;
        boundary = nx > 0 ? x1 >= 1 - 1e-6 : x0 <= 1e-6;
      } else if (ny !== 0) {
        plane = ny > 0 ? y1 : y0;
        u0 = x0; u1 = x1; v0 = z0; v1 = z1;
        boundary = ny > 0 ? y1 >= 1 - 1e-6 : y0 <= 1e-6;
      } else {
        plane = nz > 0 ? z1 : z0;
        u0 = x0; u1 = x1; v0 = y0; v1 = y1;
        boundary = nz > 0 ? z1 >= 1 - 1e-6 : z0 <= 1e-6;
      }

      raw.push({
        boxIdx: bi,
        nx, ny, nz,
        face: faceIndexOf(f.n),
        shade: f.s,
        boundary,
        occludedInternal: false,
        selfBoundaryCull: false,
        lx0, ly0, lz0, lx1, ly1, lz1, lx2, ly2, lz2, lx3, ly3, lz3,
        tu0, tv0, tu1, tv1, tu2, tv2, tu3, tv3,
        plane, u0, u1, v0, v1,
      });
    }
  }

  const covers = (b: RawPrep, a: RawPrep) =>
    b.u0 <= a.u0 + 1e-5 && b.u1 >= a.u1 - 1e-5 && b.v0 <= a.v0 + 1e-5 && b.v1 >= a.v1 - 1e-5;

  for (let i = 0; i < raw.length; i++) {
    const a = raw[i]!;
    if (!a.boundary) {
      for (let j = 0; j < raw.length; j++) {
        if (i === j) continue;
        const b = raw[j]!;
        if (b.boxIdx !== a.boxIdx && b.nx === -a.nx && b.ny === -a.ny && b.nz === -a.nz && Math.abs(a.plane - b.plane) <= 1e-5 && covers(b, a)) {
          a.occludedInternal = true;
          break;
        }
      }
    } else {
      for (let j = 0; j < raw.length; j++) {
        const b = raw[j]!;
        if (b.boundary && b.nx === -a.nx && b.ny === -a.ny && b.nz === -a.nz && covers(b, a)) {
          a.selfBoundaryCull = true;
          break;
        }
      }
    }
  }

  return raw;
}
