// Texture orientation for real (imported) block textures, matching Minecraft's default face UVs:
// side faces are upright (top of the image at the top of the block) and read left->right when looking at the face
// from outside; the top face has north at the top of the image. Pure functions (used by the worker, unit-tested).

/** server face order of BlockInfoWire.faces */
export const FACE_INDEX = { down: 0, up: 1, north: 2, south: 3, west: 4, east: 5 } as const;

/** face normal -> index into BlockInfoWire.faces */
export function faceIndexOf(n: readonly number[]): number {
  if (n[1] === 1) return FACE_INDEX.up;
  if (n[1] === -1) return FACE_INDEX.down;
  if (n[0] === 1) return FACE_INDEX.east;
  if (n[0] === -1) return FACE_INDEX.west;
  if (n[2] === 1) return FACE_INDEX.south;
  return FACE_INDEX.north;
}

/** (u, v) in 0..1 inside the tile for a block corner c (0/1 per axis); v = 0 is the TOP row of the image */
export function cornerTexel(n: readonly number[], c: readonly number[]): [number, number] {
  const [x, y, z] = c as [number, number, number];
  if (n[1] === 1) return [x, z];
  if (n[1] === -1) return [x, 1 - z];
  if (n[0] === 1) return [1 - z, 1 - y];
  if (n[0] === -1) return [z, 1 - y];
  if (n[2] === 1) return [x, 1 - y];
  return [1 - x, 1 - y];
}

/** atlas UV rectangle of tile t (image not flipped: v grows downwards), shrunk slightly against bleeding */
export function atlasRect(t: number, cols: number, rows: number): [number, number, number, number] {
  const col = t % cols, row = Math.floor(t / cols);
  const eu = 0.02 / cols, ev = 0.02 / rows;
  return [col / cols + eu, row / rows + ev, (col + 1) / cols - eu, (row + 1) / rows - ev];
}
