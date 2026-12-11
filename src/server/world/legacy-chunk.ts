import { inflateSync } from 'node:zlib';
import { packBlockState, putBlockState, type ChunkSection } from '../../shared/block-state.js';

/** Minecraft Java protocol 5 (1.7.10) chunk arrays: block IDs, metadata, block light,
 * optional sky light, optional high ID nibbles, then 256 biome bytes on a full column.
 * This is intentionally separate from prismarine-chunk's 1.12 palette decoder.
 */
export interface LegacyChunk {
  x: number;
  z: number;
  groundUp: boolean;
  bitMap: number;
  addBitMap: number;
  compressedChunkData: Buffer;
}
export interface LegacyBulk {
  skyLightSent: boolean;
  compressedChunkData: Buffer;
  meta: { x: number; z: number; bitMap: number; addBitMap: number }[];
}

const MAX_BULK_COLUMNS = 64;

function count(mask: number): number {
  let n = 0;
  for (let i = 0; i < 16; i++) if (mask & (1 << i)) n++;
  return n;
}
function validateMask(mask: number): void {
  if (!Number.isInteger(mask) || mask < 0 || mask > 0xffff) throw new Error(`非法区块掩码 ${mask}`);
}
function expectedSize(bitMap: number, addBitMap: number, skyLightSent: boolean, groundUp: boolean, extended: boolean): number {
  validateMask(bitMap);
  validateMask(addBitMap);
  if (addBitMap & ~bitMap) throw new Error('附加 ID 掩码不能包含未加载的 section');
  const n = count(bitMap);
  if (extended) {
    if (addBitMap) throw new Error('NEID 区块不应包含附加 ID 掩码');
    return n * (skyLightSent ? 20480 : 18432) + (groundUp ? 256 : 0);
  }
  return n * (4096 + 2048 * (skyLightSent ? 3 : 2)) + count(addBitMap) * 2048 + (groundUp ? 256 : 0);
}
function nibble(buf: Buffer, index: number): number {
  const b = buf[index >> 1]!;
  return index & 1 ? b >> 4 : b & 15;
}

/** Decode an already-inflated 1.7 column to the shared state keys. */
export function decodeLegacyColumn(raw: Buffer, bitMap: number, addBitMap: number, skyLightSent: boolean, groundUp: boolean, extended = false): (ChunkSection | null)[] {
  const want = expectedSize(bitMap, addBitMap, skyLightSent, groundUp, extended);
  if (raw.length !== want) throw new Error(`区块数据大小不符 ${raw.length} != ${want}`);
  if (extended) {
    const sections: (ChunkSection | null)[] = Array(16).fill(null);
    let ids = 0;
    let metas = count(bitMap) * 8192;
    for (let sy = 0; sy < 16; sy++) {
      if (!(bitMap & (1 << sy))) continue;
      let section: ChunkSection | null = null;
      for (let i = 0; i < 4096; i++) {
        const id = raw.readUInt16BE(ids + i * 2);
        if (id > 32767) throw new Error(`NEID 方块 ID 越界 ${id}`);
        if (id) section = putBlockState(section, i, packBlockState(id, raw.readUInt16BE(metas + i * 2)));
      }
      sections[sy] = section;
      ids += 8192;
      metas += 8192;
    }
    return sections;
  }
  const ids = new Map<number, Buffer>(), metas = new Map<number, Buffer>(), adds = new Map<number, Buffer>();
  let at = 0;
  const sections = Array.from({ length: 16 }, (_, i) => i).filter((i) => (bitMap & (1 << i)) !== 0);
  for (const i of sections) { ids.set(i, raw.subarray(at, at + 4096)); at += 4096; }
  for (const i of sections) { metas.set(i, raw.subarray(at, at + 2048)); at += 2048; }
  at += sections.length * 2048; // block light; never used as a collision/block state
  if (skyLightSent) at += sections.length * 2048;
  for (const i of sections) if (addBitMap & (1 << i)) { adds.set(i, raw.subarray(at, at + 2048)); at += 2048; }
  if (at + (groundUp ? 256 : 0) !== raw.length) throw new Error('区块分段长度不符');
  const result: (Uint16Array | null)[] = Array(16).fill(null);
  for (const sy of sections) {
    const states = new Uint16Array(4096);
    const idArray = ids.get(sy)!, metaArray = metas.get(sy)!, addArray = adds.get(sy);
    let nonAir = 0;
    // 1.7 wire indexes are (y << 8) | (z << 4) | x; same as our world sections.
    for (let i = 0; i < 4096; i++) {
      const id = idArray[i]! | (addArray ? nibble(addArray, i) << 8 : 0);
      const state = (id << 4) | nibble(metaArray, i);
      states[i] = state;
      if (state) nonAir++;
    }
    if (nonAir) result[sy] = states;
  }
  return result;
}

/** A single map_chunk is zlib compressed; never trust the advertised masks or inflate indefinitely. */
export function decodeLegacyMapChunk(p: LegacyChunk, skyLightSent: boolean, extended = false): (ChunkSection | null)[] {
  const want = expectedSize(p.bitMap, p.addBitMap, skyLightSent, p.groundUp, extended);
  if (p.compressedChunkData.length > 1024 * 1024) throw new Error('压缩区块超过 1 MiB');
  const raw = inflateSync(p.compressedChunkData, { maxOutputLength: want + 1 });
  if (raw.length !== want) throw new Error(`解压后的区块大小不符 ${raw.length} != ${want}`);
  return decodeLegacyColumn(raw, p.bitMap, p.addBitMap, skyLightSent, p.groundUp, extended);
}

/** A map_chunk_bulk compresses ALL columns together; slice their uncompressed streams in order. */
export function decodeLegacyBulk(p: LegacyBulk, extended = false): { x: number; z: number; sections: (ChunkSection | null)[] }[] {
  if (!Array.isArray(p.meta) || p.meta.length < 1 || p.meta.length > MAX_BULK_COLUMNS) throw new Error('批量区块数量越界');
  const lengths = p.meta.map((m) => expectedSize(m.bitMap, m.addBitMap, p.skyLightSent, true, extended));
  const total = lengths.reduce((a, b) => a + b, 0);
  if (p.compressedChunkData.length > MAX_BULK_COLUMNS * 1024 * 1024) throw new Error('批量压缩区块过大');
  const raw = inflateSync(p.compressedChunkData, { maxOutputLength: total + 1 });
  if (raw.length !== total) throw new Error(`批量解压大小不符 ${raw.length} != ${total}`);
  let at = 0;
  return p.meta.map((m, i) => {
    const sections = decodeLegacyColumn(raw.subarray(at, at + lengths[i]!), m.bitMap, m.addBitMap, p.skyLightSent, true, extended);
    at += lengths[i]!;
    return { x: m.x, z: m.z, sections };
  });
}
