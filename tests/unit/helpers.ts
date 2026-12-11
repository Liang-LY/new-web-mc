import { createRequire } from 'node:module';
import { World } from '../../src/server/world/world';
import { BlockRegistry } from '../../src/server/world/blocks';
const require = createRequire(import.meta.url);
const PChunk = require('prismarine-chunk')('1.12.2');
const Vec3 = require('vec3');

/** Build a real 1.12.2 map_chunk payload with prismarine-chunk (same wire format the server sends). */
export function chunkPacket(cx: number, cz: number, fill: (x: number, y: number, z: number) => number) {
  const c = new PChunk();
  for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) for (let y = 0; y < 64; y++) {
    const st = fill(cx * 16 + x, y, cz * 16 + z);
    if (st) c.setBlockStateId(new Vec3(x, y, z), st);
  }
  return { x: cx, z: cz, groundUp: true, bitMap: c.getMask() as number, chunkData: c.dump() as Buffer };
}
export const S = (id: number, meta = 0) => (id << 4) | meta;
/** flat terrain: bedrock y0, stone y1-3, dirt y4, grass y5 */
export type Fill = (x: number, y: number, z: number) => number;
export const flat: Fill = (_x, y) => (y === 0 ? S(7) : y <= 3 ? S(1) : y === 4 ? S(3) : y === 5 ? S(2) : 0);

export function flatWorld(r = 1, fill: Fill = flat) {
  const w = new World(0, new BlockRegistry());
  for (let cx = -r; cx <= r; cx++) for (let cz = -r; cz <= r; cz++) w.applyMapChunk(chunkPacket(cx, cz, fill), true);
  return w;
}
