// Procedural greyscale "detail" atlas used as a substitute look when no resource pack is imported.
// Generated at runtime from a fixed-seed PRNG: no Minecraft assets, fully deterministic.
// The mesher multiplies it with the per-block vertex colour, so every block keeps its own colour
// but gains grain, block edges and a recognisable pattern (cobble, planks, ore specks, log, leaves).

export const TILE = { flat: 0, noise: 1, cobble: 2, planks: 3, ore: 4, log: 5, leaves: 6, warn: 7 } as const;
export const ATLAS_COLS = 4, ATLAS_ROWS = 2, TILE_PX = 16;
export const ATLAS_W = ATLAS_COLS * TILE_PX, ATLAS_H = ATLAS_ROWS * TILE_PX;

/** Which procedural detail pattern a block gets (vanilla registry names; mod blocks get plain noise). */
export function pickTile(reg: string): number {
  const r = reg.replace(/^minecraft:/, '');
  if (/^(cobblestone|mossy_cobblestone|furnace|lit_furnace|dispenser|dropper|stonebrick|brick_block|nether_brick|stone_bricks?)$/.test(r)) return TILE.cobble;
  if (/(planks|chest|crafting_table|bookshelf|wooden_slab|jukebox|noteblock)$/.test(r)) return TILE.planks;
  if (/_ore$/.test(r)) return TILE.ore;
  if (/^log2?$/.test(r)) return TILE.log;
  if (/leaves2?$/.test(r)) return TILE.leaves;
  return TILE.noise;
}

/** [u0, v0, u1, v1] of a tile, inset by half a texel so neighbouring tiles never bleed in */
export function tileUV(tile: number): [number, number, number, number] {
  const cx = tile % ATLAS_COLS, cy = Math.floor(tile / ATLAS_COLS);
  const e = 0.5;
  return [(cx * TILE_PX + e) / ATLAS_W, (cy * TILE_PX + e) / ATLAS_H, ((cx + 1) * TILE_PX - e) / ATLAS_W, ((cy + 1) * TILE_PX - e) / ATLAS_H];
}

function prng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Painter = (x: number, y: number) => number; // brightness 0..1 for pixel (x,y) inside a 16x16 tile

function edge(x: number, y: number, v: number, k = 0.9) {
  return x === 0 || y === 0 || x === 15 || y === 15 ? v * k : v;
}

function painters(): Painter[] {
  const r = prng(1234567);
  const noise = Array.from({ length: 256 }, () => r());
  const n = (x: number, y: number) => noise[(y & 15) * 16 + (x & 15)]!;

  // cobble: wrapped Voronoi cells with dark mortar where two cells meet
  const seeds = Array.from({ length: 8 }, () => [r() * 16, r() * 16, 0.8 + r() * 0.16] as const);
  const cobble: Painter = (x, y) => {
    let d1 = 1e9, d2 = 1e9, tone = 1;
    for (const [sx, sy, t] of seeds) {
      for (const ox of [-16, 0, 16]) for (const oy of [-16, 0, 16]) {
        const d = Math.hypot(x + 0.5 - sx - ox, y + 0.5 - sy - oy);
        if (d < d1) { d2 = d1; d1 = d; tone = t; } else if (d < d2) d2 = d;
      }
    }
    return d2 - d1 < 1.1 ? 0.6 : tone + (n(x, y) - 0.5) * 0.1;
  };
  // planks: 4 boards of 4px, dark seam under each board, staggered butt joints, fine grain
  const joints = [3, 11, 6, 14];
  const planks: Painter = (x, y) => {
    const board = y >> 2;
    if ((y & 3) === 3) return 0.62;
    if (x === joints[board]) return 0.7;
    return 0.86 + (board % 2) * 0.05 + (n(x, board * 3) - 0.5) * 0.08 + (n(x * 3, y) - 0.5) * 0.04;
  };
  // ore: stone grain with a few bright specks outlined dark
  const specks = [[3, 3], [10, 2], [6, 8], [12, 10], [2, 12], [9, 13]];
  const ore: Painter = (x, y) => {
    for (const [sx, sy] of specks) {
      const dx = x - sx!, dy = y - sy!;
      if (dx >= 0 && dx < 2 && dy >= 0 && dy < 2) return 1;
      if (dx >= -1 && dx < 3 && dy >= -1 && dy < 3) return 0.62;
    }
    return edge(x, y, 0.82 + n(x, y) * 0.12);
  };
  const log: Painter = (x, y) => edge(x, y, 0.78 + n(x, 7) * 0.16 + (n(x, y) - 0.5) * 0.06, 0.85);
  const leaves: Painter = (x, y) => (n(x * 5, y * 3) < 0.22 ? 0.55 : 0.85 + n(x, y) * 0.15);
  const noiseP: Painter = (x, y) => edge(x, y, 0.84 + n(x, y) * 0.14 + (n(x >> 1, y >> 1) - 0.5) * 0.06);
  const flat: Painter = () => 1;
  // warn: diagonal stripes over the block's own colour = "real look known, collision shape unknown"
  const warn: Painter = (x, y) => (((x + y) & 7) < 2 ? 0.42 : edge(x, y, 0.95, 0.7));
  const out: Painter[] = [];
  out[TILE.flat] = flat; out[TILE.noise] = noiseP; out[TILE.cobble] = cobble; out[TILE.planks] = planks;
  out[TILE.ore] = ore; out[TILE.log] = log; out[TILE.leaves] = leaves; out[TILE.warn] = warn;
  return out;
}

/** RGBA pixels, row 0 = v 0 (use with flipY = false) */
export function buildAtlasPixels(): Uint8Array {
  const px = new Uint8Array(ATLAS_W * ATLAS_H * 4).fill(255);
  const ps = painters();
  ps.forEach((paint, tile) => {
    const cx = (tile % ATLAS_COLS) * TILE_PX, cy = Math.floor(tile / ATLAS_COLS) * TILE_PX;
    for (let y = 0; y < TILE_PX; y++) for (let x = 0; x < TILE_PX; x++) {
      const v = Math.max(0, Math.min(255, Math.round(paint(x, y) * 255)));
      const o = ((cy + y) * ATLAS_W + cx + x) * 4;
      px[o] = px[o + 1] = px[o + 2] = v;
    }
  });
  return px;
}
