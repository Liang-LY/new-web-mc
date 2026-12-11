/// <reference lib="webworker" />
// Chunk mesher running in a Web Worker: keeps its own copy of loaded sections + block info.
// Output: solid cubes + double-sided plants (face-culled, vertex colours with baked directional shading + per-vertex
// ambient occlusion, UVs into the procedural detail atlas from ./detailAtlas), fluids (translucent top faces),
// textured blocks (resource atlas), and translucent glass/portal faces.
import { TILE, pickTile, tileUV } from './detailAtlas';
import { cornerTexel, faceIndexOf } from './faceUV';
import { prepareStateBoxes, type PreparedBoxQuad } from './boxMesh';
import { blockIdOf, blockMetaOf, putBlockState, type ChunkSection } from '../../shared/block-state';

interface Info {
  kind: 'cube' | 'plant' | 'fluid' | 'air' | 'unknown' | 'partial';
  r: number;
  g: number;
  b: number;
  tile: number;
  grass: boolean;
  faces: number[] | null;
  boxes: PreparedBoxQuad[] | null;
  translucent: boolean;
  portal: boolean;
  obsidian: boolean;
}

export interface MeshLayerOut {
  pos: Float32Array;
  col: Uint8Array;
  uv: Float32Array;
  idx: Uint16Array | Uint32Array;
  sphere: [number, number, number, number] | null;
}

export interface MeshChunkOut {
  solid: MeshLayerOut;
  fluid: MeshLayerOut;
  tex: MeshLayerOut;
  glass: MeshLayerOut;
  blocks: number;
}

/** resource atlas geometry once the page has the image; null = draw fallback colours only */
let atlas: { cols: number; rows: number } | null = null;
const infos = new Map<number, Info>();
const chunks = new Map<string, (ChunkSection | null)[]>();
let minY = 0;
let sectionsCount = 16;
let isFlattened = false;
const DIRT_R = 0x86, DIRT_G = 0x60, DIRT_B = 0x3f;

function parseColor(hex: string) {
  const v = parseInt(hex.slice(1), 16);
  return { r: (v >> 16) & 255, g: (v >> 8) & 255, b: v & 255 };
}

const FLUID_REGS = new Set(['water', 'flowing_water', 'bubble_column', 'lava', 'flowing_lava']);
const AIR_REGS = new Set(['air', 'cave_air', 'void_air']);

function classify(name: string, reg: string, collision: string, csrc?: string): Info['kind'] {
  if (collision === 'unknown') return 'unknown';
  if (csrc) return 'cube'; // mod block: the look does not follow the (assumed / user-marked) collision
  if (reg ? FLUID_REGS.has(reg) : /water|lava/i.test(name)) return 'fluid';
  if (collision === 'none') return AIR_REGS.has(reg) || name === 'Air' || name === 'Cave Air' || name === 'Void Air' ? 'air' : 'plant';
  if (collision === 'partial') return 'partial';
  return 'cube';
}

/** the backend's UNKNOWN_COLOR (#ff00ff): no texture/colour is known for this block */
export function isFallbackMagenta(i: { r: number; g: number; b: number }) { return i.r === 255 && i.g === 0 && i.b === 255; }

const AIR_INFO: Info = { kind: 'air', r: 255, g: 0, b: 255, tile: TILE.flat, grass: false, faces: null, boxes: null, translucent: false, portal: false, obsidian: false };
const UNKNOWN_INFO: Info = { kind: 'unknown', r: 255, g: 0, b: 255, tile: TILE.flat, grass: false, faces: null, boxes: null, translucent: false, portal: false, obsidian: false };

function info(st: number): Info {
  return infos.get(st) ?? (st === 0 ? AIR_INFO : UNKNOWN_INFO);
}

function occludes(st: number | undefined) {
  if (st === undefined || st === 0) return false; // unknown neighbour chunk or air: draw the face (never hide)
  const i = info(st);
  if (i.translucent && atlas && i.faces) return false; // drawn see-through (stained glass, ice): what is behind stays
  return i.kind === 'cube' || i.kind === 'unknown';
}

const INIT_BUF_VERTS = 2048;
const INIT_BUF_INDICES = 3072;
const SHRINK_PEAK_VERTS = 32768;
const SHRINK_LOW_VERTS = 4096;

class GrowBuf {
  pos = new Float32Array(INIT_BUF_VERTS * 3);
  col = new Uint8Array(INIT_BUF_VERTS * 4);
  uv = new Float32Array(INIT_BUF_VERTS * 2);
  idx = new Uint32Array(INIT_BUF_INDICES);
  vLen = 0;
  iLen = 0;
  minX = Infinity; minY = Infinity; minZ = Infinity;
  maxX = -Infinity; maxY = -Infinity; maxZ = -Infinity;

  reset(releaseCapacity = false) {
    this.vLen = 0;
    this.iLen = 0;
    this.minX = Infinity; this.minY = Infinity; this.minZ = Infinity;
    this.maxX = -Infinity; this.maxY = -Infinity; this.maxZ = -Infinity;
    if (releaseCapacity) this.shrinkIfOversized(INIT_BUF_VERTS);
  }

  private shrinkIfOversized(limit = SHRINK_PEAK_VERTS) {
    if (this.pos.length / 3 > limit && this.vLen < SHRINK_LOW_VERTS) {
      this.pos = new Float32Array(INIT_BUF_VERTS * 3);
      this.col = new Uint8Array(INIT_BUF_VERTS * 4);
      this.uv = new Float32Array(INIT_BUF_VERTS * 2);
      this.idx = new Uint32Array(INIT_BUF_INDICES);
    }
  }

  private ensureVerts(addV: number, addI: number) {
    const needV = this.vLen + addV;
    const capV = this.pos.length / 3;
    if (needV > capV) {
      let nextV = capV * 2;
      while (nextV < needV) nextV *= 2;
      const np = new Float32Array(nextV * 3); np.set(this.pos.subarray(0, this.vLen * 3)); this.pos = np;
      const nc = new Uint8Array(nextV * 4); nc.set(this.col.subarray(0, this.vLen * 4)); this.col = nc;
      const nu = new Float32Array(nextV * 2); nu.set(this.uv.subarray(0, this.vLen * 2)); this.uv = nu;
    }
    const needI = this.iLen + addI;
    if (needI > this.idx.length) {
      let nextI = this.idx.length * 2;
      while (nextI < needI) nextI *= 2;
      const ni = new Uint32Array(nextI); ni.set(this.idx.subarray(0, this.iLen)); this.idx = ni;
    }
  }

  quad12(
    x0: number, y0: number, z0: number,
    x1: number, y1: number, z1: number,
    x2: number, y2: number, z2: number,
    x3: number, y3: number, z3: number,
    r: number, g: number, b: number, a: number,
    m0: number, m1: number, m2: number, m3: number,
    u0: number, v0: number, u1: number, v1: number, u2: number, v2: number, u3: number, v3: number,
    flip: boolean,
  ) {
    this.ensureVerts(4, 6);
    const base = this.vLen;
    const po = base * 3;
    const pos = this.pos;
    pos[po] = x0; pos[po + 1] = y0; pos[po + 2] = z0;
    pos[po + 3] = x1; pos[po + 4] = y1; pos[po + 5] = z1;
    pos[po + 6] = x2; pos[po + 7] = y2; pos[po + 8] = z2;
    pos[po + 9] = x3; pos[po + 10] = y3; pos[po + 11] = z3;

    if (x0 < this.minX) this.minX = x0; if (x0 > this.maxX) this.maxX = x0;
    if (x1 < this.minX) this.minX = x1; if (x1 > this.maxX) this.maxX = x1;
    if (x2 < this.minX) this.minX = x2; if (x2 > this.maxX) this.maxX = x2;
    if (x3 < this.minX) this.minX = x3; if (x3 > this.maxX) this.maxX = x3;

    if (y0 < this.minY) this.minY = y0; if (y0 > this.maxY) this.maxY = y0;
    if (y1 < this.minY) this.minY = y1; if (y1 > this.maxY) this.maxY = y1;
    if (y2 < this.minY) this.minY = y2; if (y2 > this.maxY) this.maxY = y2;
    if (y3 < this.minY) this.minY = y3; if (y3 > this.maxY) this.maxY = y3;

    if (z0 < this.minZ) this.minZ = z0; if (z0 > this.maxZ) this.maxZ = z0;
    if (z1 < this.minZ) this.minZ = z1; if (z1 > this.maxZ) this.maxZ = z1;
    if (z2 < this.minZ) this.minZ = z2; if (z2 > this.maxZ) this.maxZ = z2;
    if (z3 < this.minZ) this.minZ = z3; if (z3 > this.maxZ) this.maxZ = z3;

    const co = base * 4;
    const col = this.col;
    col[co] = Math.round(r * m0); col[co + 1] = Math.round(g * m0); col[co + 2] = Math.round(b * m0); col[co + 3] = a;
    col[co + 4] = Math.round(r * m1); col[co + 5] = Math.round(g * m1); col[co + 6] = Math.round(b * m1); col[co + 7] = a;
    col[co + 8] = Math.round(r * m2); col[co + 9] = Math.round(g * m2); col[co + 10] = Math.round(b * m2); col[co + 11] = a;
    col[co + 12] = Math.round(r * m3); col[co + 13] = Math.round(g * m3); col[co + 14] = Math.round(b * m3); col[co + 15] = a;

    const uo = base * 2;
    const uv = this.uv;
    uv[uo] = u0; uv[uo + 1] = v0;
    uv[uo + 2] = u1; uv[uo + 3] = v1;
    uv[uo + 4] = u2; uv[uo + 5] = v2;
    uv[uo + 6] = u3; uv[uo + 7] = v3;

    const io = this.iLen;
    const idx = this.idx;
    if (flip) {
      idx[io] = base + 1; idx[io + 1] = base + 2; idx[io + 2] = base + 3;
      idx[io + 3] = base + 1; idx[io + 4] = base + 3; idx[io + 5] = base;
    } else {
      idx[io] = base; idx[io + 1] = base + 1; idx[io + 2] = base + 2;
      idx[io + 3] = base; idx[io + 4] = base + 2; idx[io + 5] = base + 3;
    }

    this.vLen = base + 4;
    this.iLen = io + 6;
  }

  out(): MeshLayerOut {
    if (this.iLen === 0) {
      this.shrinkIfOversized();
      return { pos: new Float32Array(0), col: new Uint8Array(0), uv: new Float32Array(0), idx: new Uint16Array(0), sphere: null };
    }
    const pos = this.pos.slice(0, this.vLen * 3);
    const col = this.col.slice(0, this.vLen * 4);
    const uv = this.uv.slice(0, this.vLen * 2);
    let idx: Uint16Array | Uint32Array;
    if (this.vLen <= 65535) {
      idx = new Uint16Array(this.iLen);
      const src = this.idx;
      for (let i = 0; i < this.iLen; i++) idx[i] = src[i]!;
    } else {
      idx = this.idx.slice(0, this.iLen);
    }
    const cx = (this.minX + this.maxX) * 0.5;
    const cy = (this.minY + this.maxY) * 0.5;
    const cz = (this.minZ + this.maxZ) * 0.5;
    const r = Math.hypot(this.maxX - cx, this.maxY - cy, this.maxZ - cz);
    this.shrinkIfOversized();
    return { pos, col, uv, idx, sphere: [cx, cy, cz, r] };
  }
}

const SOLID_BUF = new GrowBuf();
const FLUID_BUF = new GrowBuf();
const TEX_BUF = new GrowBuf();
const GLASS_BUF = new GrowBuf();

// faces: normal, 4 corners (counter-clockwise from outside), shade, tangent axes (u, v) for AO + UV
const FACES: { n: [number, number, number]; c: number[][]; s: number; u: number; v: number; faceIdx: number; texUV: number[] }[] = [
  { n: [0, 1, 0], c: [[0, 1, 1], [1, 1, 1], [1, 1, 0], [0, 1, 0]], s: 1.0, u: 0, v: 2, faceIdx: 0, texUV: [] },
  { n: [0, -1, 0], c: [[0, 0, 0], [1, 0, 0], [1, 0, 1], [0, 0, 1]], s: 0.55, u: 0, v: 2, faceIdx: 0, texUV: [] },
  { n: [1, 0, 0], c: [[1, 0, 1], [1, 0, 0], [1, 1, 0], [1, 1, 1]], s: 0.8, u: 2, v: 1, faceIdx: 0, texUV: [] },
  { n: [-1, 0, 0], c: [[0, 0, 0], [0, 0, 1], [0, 1, 1], [0, 1, 0]], s: 0.8, u: 2, v: 1, faceIdx: 0, texUV: [] },
  { n: [0, 0, 1], c: [[0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]], s: 0.68, u: 0, v: 1, faceIdx: 0, texUV: [] },
  { n: [0, 0, -1], c: [[1, 0, 0], [0, 0, 0], [0, 1, 0], [1, 1, 0]], s: 0.68, u: 0, v: 1, faceIdx: 0, texUV: [] },
];

// Precompute constant faceIndex, cornerTexel UVs, and 3-neighbour AO offsets (s1, s2, corner) for all 6x4 corners
const AO_OFF = new Int8Array(6 * 4 * 9);
for (let fi = 0; fi < 6; fi++) {
  const f = FACES[fi]!;
  f.faceIdx = faceIndexOf(f.n);
  for (let ci = 0; ci < 4; ci++) {
    const c = f.c[ci]!;
    f.texUV.push(...cornerTexel(f.n, c));
    const du = [0, 0, 0], dv = [0, 0, 0];
    du[f.u] = c[f.u] ? 1 : -1;
    dv[f.v] = c[f.v] ? 1 : -1;
    const o = (fi * 4 + ci) * 9;
    AO_OFF[o] = f.n[0] + du[0]!; AO_OFF[o + 1] = f.n[1] + du[1]!; AO_OFF[o + 2] = f.n[2] + du[2]!;
    AO_OFF[o + 3] = f.n[0] + dv[0]!; AO_OFF[o + 4] = f.n[1] + dv[1]!; AO_OFF[o + 5] = f.n[2] + dv[2]!;
    AO_OFF[o + 6] = f.n[0] + du[0]! + dv[0]!; AO_OFF[o + 7] = f.n[1] + du[1]! + dv[1]!; AO_OFF[o + 8] = f.n[2] + du[2]! + dv[2]!;
  }
}

const AO_CURVE = [0.52, 0.68, 0.84, 1];
const [FLAT_U0, FLAT_V0, FLAT_U1, FLAT_V1] = tileUV(TILE.flat);
const TILE_UV_TABLE = Array.from({ length: 8 }, (_, i) => tileUV(i));

export function meshChunk(cx: number, cz: number): MeshChunkOut | null {
  const col = chunks.get(`${cx},${cz}`) ?? null;
  if (!col) return null;
  // Prefetch 3x3 chunk neighbourhood once: eliminates ~80k string concatenations + Map.get calls per chunk
  const grid: ((ChunkSection | null)[] | null)[] = [
    chunks.get(`${cx - 1},${cz - 1}`) ?? null,
    chunks.get(`${cx},${cz - 1}`) ?? null,
    chunks.get(`${cx + 1},${cz - 1}`) ?? null,
    chunks.get(`${cx - 1},${cz}`) ?? null,
    col,
    chunks.get(`${cx + 1},${cz}`) ?? null,
    chunks.get(`${cx - 1},${cz + 1}`) ?? null,
    chunks.get(`${cx},${cz + 1}`) ?? null,
    chunks.get(`${cx + 1},${cz + 1}`) ?? null,
  ];
  const maxYExcl = minY + sectionsCount * 16;
  const getLocal = (x: number, y: number, z: number): number | undefined => {
    if (y < minY || y >= maxYExcl) return 0;
    // x/z are relative to this column. Face culling and all three AO samples stay in the 3x3 grid.
    const dcx = (x >> 4) + 1, dcz = (z >> 4) + 1;
    const targetCol = grid[dcz * 3 + dcx];
    if (!targetCol) return undefined;
    const ly = y - minY;
    const s = targetCol[ly >> 4];
    return s ? s[((ly & 15) * 16 + (z & 15)) * 16 + (x & 15)]! : 0;
  };
  const aoSolid = (x: number, y: number, z: number): number => (occludes(getLocal(x, y, z)) ? 1 : 0);
  const calcCornerAO = (x: number, y: number, z: number, fi: number, ci: number): number => {
    const o = (fi * 4 + ci) * 9;
    const s1 = aoSolid(x + AO_OFF[o]!, y + AO_OFF[o + 1]!, z + AO_OFF[o + 2]!);
    const s2 = aoSolid(x + AO_OFF[o + 3]!, y + AO_OFF[o + 4]!, z + AO_OFF[o + 5]!);
    if (s1 && s2) return 0;
    const cr = aoSolid(x + AO_OFF[o + 6]!, y + AO_OFF[o + 7]!, z + AO_OFF[o + 8]!);
    return 3 - (s1 + s2 + cr);
  };

  SOLID_BUF.reset();
  FLUID_BUF.reset();
  TEX_BUF.reset();
  GLASS_BUF.reset();
  const solid = SOLID_BUF, fluid = FLUID_BUF, tex = TEX_BUF, glass = GLASS_BUF;
  const hasAtlas = atlas !== null;
  const atlasCols = atlas?.cols ?? 1, atlasRows = atlas?.rows ?? 1;
  const invCols = 1 / atlasCols, invRows = 1 / atlasRows;
  const epsU = 0.02 * invCols, epsV = 0.02 * invRows;
  let blocks = 0;

  for (let sy = 0; sy < sectionsCount; sy++) {
    const sec = col[sy];
    if (!sec) continue;
    const baseY = minY + sy * 16;
    for (let i = 0; i < 4096; i++) {
      const st = sec[i]!;
      if (!st) continue;
      const inf = info(st);
      if (inf.kind === 'air') continue;
      const x = i & 15, z = (i >> 4) & 15, y = baseY + (i >> 8);
      blocks++;
      if (inf.portal) {
        const meta = isFlattened ? 0 : blockMetaOf(st);
        const nx = getLocal(x - 1, y, z), px = getLocal(x + 1, y, z);
        const isPortalFrame = (n: number | undefined) => n !== undefined && n !== 0 && (info(n).portal || info(n).obsidian || (!isFlattened && blockIdOf(n) === 49));
        const alongX = meta === 1 || (meta !== 2 && (isPortalFrame(nx) || isPortalFrame(px)));
        const x0 = alongX ? x : x + 0.5, z0 = alongX ? z + 0.5 : z + 1;
        const x1 = alongX ? x + 1 : x + 0.5, z1 = alongX ? z + 0.5 : z;
        let t = -1;
        if (hasAtlas && inf.faces) {
          for (let fk = 2; fk <= 5; fk++) { const tv = inf.faces[fk] ?? -1; if (tv >= 0) { t = tv; break; } }
        }
        if (t >= 0) {
          const tc = t % atlasCols, tr = (t / atlasCols) | 0;
          const u0 = tc * invCols + epsU, u1 = (tc + 1) * invCols - epsU;
          const v0 = tr * invRows + epsV, v1 = (tr + 1) * invRows - epsV;
          (inf.translucent ? glass : tex).quad12(
            x0, y, z0, x1, y, z1, x1, y + 1, z1, x0, y + 1, z0,
            255, 255, 255, 255, 1, 1, 1, 1, u0, v1, u1, v1, u1, v0, u0, v0, false,
          );
        } else {
          fluid.quad12(
            x0, y, z0, x1, y, z1, x1, y + 1, z1, x0, y + 1, z0,
            inf.r, inf.g, inf.b, 170, 1, 1, 1, 1, FLAT_U0, FLAT_V0, FLAT_U1, FLAT_V0, FLAT_U1, FLAT_V1, FLAT_U0, FLAT_V1, false,
          );
        }
        continue;
      }
      if (inf.kind === 'plant') {
        // Double-sided crossed quads emitted directly into `solid` (eliminates separate `matPlant` draw call per chunk)
        const r = inf.r, g = inf.g, b = inf.b;
        const xa = x + 0.15, xb = x + 0.85, za = z + 0.15, zb = z + 0.85, yt = y + 0.8;
        solid.quad12(xa, y, za, xb, y, zb, xb, yt, zb, xa, yt, za, r, g, b, 255, 0.8, 0.8, 1, 1, FLAT_U0, FLAT_V0, FLAT_U1, FLAT_V0, FLAT_U1, FLAT_V1, FLAT_U0, FLAT_V1, false);
        solid.quad12(xa, yt, za, xb, yt, zb, xb, y, zb, xa, y, za, r, g, b, 255, 1, 1, 0.8, 0.8, FLAT_U0, FLAT_V1, FLAT_U1, FLAT_V1, FLAT_U1, FLAT_V0, FLAT_U0, FLAT_V0, false);
        solid.quad12(xb, y, za, xa, y, zb, xa, yt, zb, xb, yt, za, r, g, b, 255, 0.8, 0.8, 1, 1, FLAT_U0, FLAT_V0, FLAT_U1, FLAT_V0, FLAT_U1, FLAT_V1, FLAT_U0, FLAT_V1, false);
        solid.quad12(xb, yt, za, xa, yt, zb, xa, y, zb, xb, y, za, r, g, b, 255, 1, 1, 0.8, 0.8, FLAT_U0, FLAT_V1, FLAT_U1, FLAT_V1, FLAT_U1, FLAT_V0, FLAT_U0, FLAT_V0, false);
        continue;
      }
      if (inf.kind === 'fluid') {
        const above = getLocal(x, y + 1, z);
        if (above !== undefined && above !== st && !(above && info(above).kind === 'fluid')) {
          const yh = y + 0.88;
          fluid.quad12(
            x, yh, z + 1, x + 1, yh, z + 1, x + 1, yh, z, x, yh, z,
            inf.r, inf.g, inf.b, 150, 1, 1, 1, 1, FLAT_U0, FLAT_V0, FLAT_U1, FLAT_V0, FLAT_U1, FLAT_V1, FLAT_U0, FLAT_V1, false,
          );
        }
        continue;
      }
      const partial = inf.kind === 'partial', unknown = inf.kind === 'unknown';
      if (partial && inf.boxes) {
        const tiled = hasAtlas && inf.faces !== null;
        const [fu0, fv0, fu1, fv1] = TILE_UV_TABLE[inf.tile]!;
        const fdu = fu1 - fu0, fdv = fv1 - fv0;
        const qList = inf.boxes;
        for (let qi = 0; qi < qList.length; qi++) {
          const q = qList[qi]!;
          const t = tiled ? inf.faces![q.face] ?? -1 : -1;
          // Guardrail 3: cutout `tex` (`matTex`, alphaTest 0.5, FrontSide) may contain transparent holes (iron bars,
          // spawner, windowed fluid pipes) — NEVER cull internal box walls or partial-to-partial seams on `tex`!
          // Only cull them on opaque `solid` (t < 0) or DoubleSide blended `glass` (t >= 0 && inf.translucent).
          const isCutoutTex = t >= 0 && !inf.translucent;
          if (!isCutoutTex && q.occludedInternal) continue;
          if (q.boundary) {
            const nb = getLocal(x + q.nx, y + q.ny, z + q.nz);
            if (occludes(nb)) continue;
            if (!isCutoutTex && nb === st && q.selfBoundaryCull) continue;
          }
          const sh = q.shade;
          if (t >= 0) {
            const tc = t % atlasCols, tr = (t / atlasCols) | 0;
            const u0 = tc * invCols + epsU, du = (tc + 1) * invCols - epsU - u0;
            const v0 = tr * invRows + epsV, dv = (tr + 1) * invRows - epsV - v0;
            (inf.translucent ? glass : tex).quad12(
              x + q.lx0, y + q.ly0, z + q.lz0,
              x + q.lx1, y + q.ly1, z + q.lz1,
              x + q.lx2, y + q.ly2, z + q.lz2,
              x + q.lx3, y + q.ly3, z + q.lz3,
              255, 255, 255, 255, sh, sh, sh, sh,
              u0 + du * q.tu0, v0 + dv * q.tv0,
              u0 + du * q.tu1, v0 + dv * q.tv1,
              u0 + du * q.tu2, v0 + dv * q.tv2,
              u0 + du * q.tu3, v0 + dv * q.tv3,
              false,
            );
          } else {
            solid.quad12(
              x + q.lx0, y + q.ly0, z + q.lz0,
              x + q.lx1, y + q.ly1, z + q.lz1,
              x + q.lx2, y + q.ly2, z + q.lz2,
              x + q.lx3, y + q.ly3, z + q.lz3,
              inf.r, inf.g, inf.b, 255, sh, sh, sh, sh,
              fu0 + fdu * q.tu0, fv0 + fdv * q.tv0,
              fu0 + fdu * q.tu1, fv0 + fdv * q.tv1,
              fu0 + fdu * q.tu2, fv0 + fdv * q.tv2,
              fu0 + fdu * q.tu3, fv0 + fdv * q.tv3,
              false,
            );
          }
        }
        continue;
      }
      if (hasAtlas && inf.faces && !partial) {
        const out = inf.translucent ? glass : tex;
        for (let fi = 0; fi < 6; fi++) {
          const f = FACES[fi]!;
          const nb = getLocal(x + f.n[0], y + f.n[1], z + f.n[2]);
          if (occludes(nb) || (out === glass && nb === st)) continue;
          const t = inf.faces[f.faceIdx] ?? -1;
          const a0 = calcCornerAO(x, y, z, fi, 0);
          const a1 = calcCornerAO(x, y, z, fi, 1);
          const a2 = calcCornerAO(x, y, z, fi, 2);
          const a3 = calcCornerAO(x, y, z, fi, 3);
          const m0 = AO_CURVE[a0]! * f.s, m1 = AO_CURVE[a1]! * f.s, m2 = AO_CURVE[a2]! * f.s, m3 = AO_CURVE[a3]! * f.s;
          const flip = a0 + a2 < a1 + a3;
          const c0 = f.c[0]!, c1 = f.c[1]!, c2 = f.c[2]!, c3 = f.c[3]!;
          if (t < 0) {
            solid.quad12(
              x + c0[0]!, y + c0[1]!, z + c0[2]!,
              x + c1[0]!, y + c1[1]!, z + c1[2]!,
              x + c2[0]!, y + c2[1]!, z + c2[2]!,
              x + c3[0]!, y + c3[1]!, z + c3[2]!,
              inf.r, inf.g, inf.b, 255, m0, m1, m2, m3,
              FLAT_U0, FLAT_V0, FLAT_U1, FLAT_V0, FLAT_U1, FLAT_V1, FLAT_U0, FLAT_V1, flip,
            );
            continue;
          }
          const tc = t % atlasCols, tr = (t / atlasCols) | 0;
          const u0 = tc * invCols + epsU, du = (tc + 1) * invCols - epsU - u0;
          const v0 = tr * invRows + epsV, dv = (tr + 1) * invRows - epsV - v0;
          const tuv = f.texUV;
          out.quad12(
            x + c0[0]!, y + c0[1]!, z + c0[2]!,
            x + c1[0]!, y + c1[1]!, z + c1[2]!,
            x + c2[0]!, y + c2[1]!, z + c2[2]!,
            x + c3[0]!, y + c3[1]!, z + c3[2]!,
            255, 255, 255, 255, m0, m1, m2, m3,
            u0 + du * tuv[0]!, v0 + dv * tuv[1]!,
            u0 + du * tuv[2]!, v0 + dv * tuv[3]!,
            u0 + du * tuv[4]!, v0 + dv * tuv[5]!,
            u0 + du * tuv[6]!, v0 + dv * tuv[7]!,
            flip,
          );
        }
        continue;
      }
      const noLook = unknown && isFallbackMagenta(inf);
      const tileIdx = unknown ? (noLook ? TILE.flat : TILE.warn) : inf.tile;
      const [u0, v0, u1, v1] = TILE_UV_TABLE[tileIdx]!;
      const dv = v1 - v0;
      for (let fi = 0; fi < 6; fi++) {
        const f = FACES[fi]!;
        const nb = getLocal(x + f.n[0], y + f.n[1], z + f.n[2]);
        if (occludes(nb)) continue;
        let r = inf.r, g = inf.g, b = inf.b;
        if (noLook && ((x + y + z) & 1)) { r = 30; g = 0; b = 30; }
        const shade = f.s * (partial ? 0.85 : 1);
        const inset = partial ? 0.06 : 0;
        let a0 = 3, a1 = 3, a2 = 3, a3 = 3;
        if (!partial && !unknown) {
          a0 = calcCornerAO(x, y, z, fi, 0);
          a1 = calcCornerAO(x, y, z, fi, 1);
          a2 = calcCornerAO(x, y, z, fi, 2);
          a3 = calcCornerAO(x, y, z, fi, 3);
        }
        const m0 = AO_CURVE[a0]! * shade, m1 = AO_CURVE[a1]! * shade, m2 = AO_CURVE[a2]! * shade, m3 = AO_CURVE[a3]! * shade;
        const flip = a0 + a2 < a1 + a3;
        const c0 = f.c[0]!, c1 = f.c[1]!, c2 = f.c[2]!, c3 = f.c[3]!;
        const xMin = x + inset, xMax = x + 1 - inset;
        const zMin = z + inset, zMax = z + 1 - inset;
        const yTop = y + 1 - inset * 2;
        if (inf.grass && f.n[1] === 0) {
          // All 4 side faces in FACES have c0,c1 at y=0 and c2,c3 at y=1, with vertical partners (0<->3, 1<->2)
          const S = 0.78;
          const yMid = y + S - inset * 2;
          const vMid = v0 + dv * S;
          const mMid03 = m0 + (m3 - m0) * S;
          const mMid12 = m1 + (m2 - m1) * S;
          const px0 = c0[0] ? xMax : xMin, pz0 = c0[2] ? zMax : zMin;
          const px1 = c1[0] ? xMax : xMin, pz1 = c1[2] ? zMax : zMin;
          const px2 = c2[0] ? xMax : xMin, pz2 = c2[2] ? zMax : zMin;
          const px3 = c3[0] ? xMax : xMin, pz3 = c3[2] ? zMax : zMin;
          const cu0 = c0[f.u] ? u1 : u0, cu1 = c1[f.u] ? u1 : u0, cu2 = c2[f.u] ? u1 : u0, cu3 = c3[f.u] ? u1 : u0;
          solid.quad12(
            px0, y, pz0, px1, y, pz1, px2, yMid, pz2, px3, yMid, pz3,
            DIRT_R, DIRT_G, DIRT_B, 255, m0, m1, mMid12, mMid03,
            cu0, v0, cu1, v0, cu2, vMid, cu3, vMid, flip,
          );
          solid.quad12(
            px0, yMid, pz0, px1, yMid, pz1, px2, yTop, pz2, px3, yTop, pz3,
            r, g, b, 255, mMid03, mMid12, m2, m3,
            cu0, vMid, cu1, vMid, cu2, v1, cu3, v1, flip,
          );
          continue;
        }
        const uvCornerV = (c: number[]) => v0 + dv * (f.v === 1 ? (c[1] ? 1 : 0) : c[f.v]!);
        solid.quad12(
          c0[0] ? xMax : xMin, c0[1] ? yTop : y, c0[2] ? zMax : zMin,
          c1[0] ? xMax : xMin, c1[1] ? yTop : y, c1[2] ? zMax : zMin,
          c2[0] ? xMax : xMin, c2[1] ? yTop : y, c2[2] ? zMax : zMin,
          c3[0] ? xMax : xMin, c3[1] ? yTop : y, c3[2] ? zMax : zMin,
          r, g, b, 255, m0, m1, m2, m3,
          c0[f.u] ? u1 : u0, uvCornerV(c0),
          c1[f.u] ? u1 : u0, uvCornerV(c1),
          c2[f.u] ? u1 : u0, uvCornerV(c2),
          c3[f.u] ? u1 : u0, uvCornerV(c3),
          flip,
        );
      }
    }
  }
  return { solid: solid.out(), fluid: fluid.out(), tex: tex.out(), glass: glass.out(), blocks };
}

export function getWorkerInfoCount(): number {
  return infos.size;
}

export function getWorkerSolidBufCapVerts(): number {
  return SOLID_BUF.pos.length / 3;
}

export function handleWorkerMessage(m: any, post: (msg: any, transfer?: Transferable[]) => void) {
  switch (m.t) {
    case 'reset':
      chunks.clear();
      for (const layer of [SOLID_BUF, FLUID_BUF, TEX_BUF, GLASS_BUF]) layer.reset(true);
      if (m.clearInfo) infos.clear();
      minY = typeof m.minY === 'number' ? m.minY : 0;
      sectionsCount = typeof m.worldHeight === 'number' && m.worldHeight > 0 ? m.worldHeight >> 4 : 16;
      isFlattened = typeof m.isFlattened === 'boolean' ? m.isFlattened : (minY < 0 || sectionsCount > 16);
      break;
    case 'info':
      for (const [k, v] of Object.entries(m.states as Record<string, { name: string; reg?: string; collision: string; csrc?: string; color: string; faces?: number[]; boxes?: number[][]; translucent?: boolean }>)) {
        const c = parseColor(v.color);
        const reg = (v.reg ?? '').replace(/^minecraft:/, '');
        const faces = Array.isArray(v.faces) && v.faces.length === 6 ? v.faces : null;
        const boxes = Array.isArray(v.boxes) ? prepareStateBoxes(v.boxes) : null;
        const id = Number(k);
        infos.set(id, {
          kind: id === 0 ? 'air' : classify(v.name, reg, v.collision, v.csrc),
          ...c,
          tile: pickTile(reg),
          grass: reg === 'grass' || reg === 'grass_block',
          faces,
          boxes,
          translucent: v.translucent === true,
          portal: reg === 'portal' || reg === 'nether_portal',
          obsidian: reg === 'obsidian',
        });
      }
      break;
    case 'atlas':
      atlas = m.atlas && m.atlas.cols > 0 && m.atlas.rows > 0 ? { cols: m.atlas.cols, rows: m.atlas.rows } : null;
      break;
    case 'chunk':
      chunks.set(m.key, m.sections);
      break;
    case 'unload':
      chunks.delete(m.key);
      break;
    case 'blocks':
      for (const [x, y, z, st] of m.changes as [number, number, number, number][]) {
        if (y < minY || y >= minY + sectionsCount * 16) continue;
        const col = chunks.get(`${x >> 4},${z >> 4}`);
        if (!col) continue;
        const ly = y - minY;
        const sy = ly >> 4, section = col[sy] ?? null;
        if (section || st) col[sy] = putBlockState(section, ((ly & 15) * 16 + (z & 15)) * 16 + (x & 15), st);
      }
      break;
    case 'mesh': {
      const t0 = performance.now();
      const r = meshChunk(m.cx, m.cz);
      const ms = performance.now() - t0;
      if (!r) { post({ t: 'mesh', key: m.key, gen: m.gen, empty: true, ms }); break; }
      const transfer: ArrayBuffer[] = [];
      for (const b of [r.solid, r.fluid, r.tex, r.glass]) {
        if (b.idx.length > 0) transfer.push(b.pos.buffer as ArrayBuffer, b.col.buffer as ArrayBuffer, b.uv.buffer as ArrayBuffer, b.idx.buffer as ArrayBuffer);
      }
      post({ t: 'mesh', key: m.key, cx: m.cx, cz: m.cz, gen: m.gen, ...r, ms }, transfer);
      break;
    }
  }
}

if (typeof self !== 'undefined' && 'onmessage' in self) {
  self.onmessage = (ev: MessageEvent) => {
    handleWorkerMessage(ev.data, (msg, transfer) => (self as unknown as Worker).postMessage(msg, transfer ?? []));
  };
}
