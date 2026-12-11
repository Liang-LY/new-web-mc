const SECTION_VOLUME = 4096;
const LIGHT_BYTES = 2048;
const BIOME_BYTES = 256;

export interface ChunkLayoutCheck {
  skyLightSent: boolean;
  valid: boolean;
  offset: number;
  remaining: number;
}

function readVarInt(data: Buffer, cursor: { offset: number }): number {
  let value = 0;
  for (let i = 0; i < 5; i++) {
    if (cursor.offset >= data.length) throw new Error('truncated varint');
    const byte = data[cursor.offset++]!;
    value |= (byte & 0x7f) << (7 * i);
    if ((byte & 0x80) === 0) return value >>> 0;
  }
  throw new Error('oversized varint');
}

/** Validate the bounded 1.12 section layout without interpreting block IDs or light values. */
export function checkChunkLayout(data: Buffer, bitMap: number, groundUp: boolean, skyLightSent: boolean): ChunkLayoutCheck {
  const cursor = { offset: 0 };
  try {
    for (let section = 0; section < 16; section++) {
      if (!(bitMap & (1 << section))) continue;
      if (cursor.offset >= data.length) throw new Error('truncated section');
      const bits = data[cursor.offset++]!;
      if (bits < 4 || bits > 16) throw new Error('bits out of range');

      if (bits <= 8) {
        const paletteLength = readVarInt(data, cursor);
        if (paletteLength < 1 || paletteLength > 2 ** bits) throw new Error('palette length out of range');
        for (let i = 0; i < paletteLength; i++) readVarInt(data, cursor);
      } else if (readVarInt(data, cursor) !== 0) {
        throw new Error('global palette marker is not empty');
      }

      const longCount = readVarInt(data, cursor);
      const expectedLongCount = Math.ceil((SECTION_VOLUME * bits) / 64);
      if (longCount !== expectedLongCount) throw new Error('packed long count does not match bits per block');
      cursor.offset += longCount * 8;
      cursor.offset += LIGHT_BYTES;
      if (skyLightSent) cursor.offset += LIGHT_BYTES;
      if (cursor.offset > data.length) throw new Error('section payload truncated');
    }

    if (groundUp) cursor.offset += BIOME_BYTES;
    if (cursor.offset > data.length) throw new Error('biome payload truncated');
    return { skyLightSent, valid: true, offset: cursor.offset, remaining: data.length - cursor.offset };
  } catch {
    return { skyLightSent, valid: false, offset: cursor.offset, remaining: data.length - cursor.offset };
  }
}

/** Prefer the sole structurally valid layout; ties prefer the protocol/dimension hint. */
export function inferSkyLightSent(data: Buffer, bitMap: number, groundUp: boolean, hint: boolean): boolean {
  const withoutSky = checkChunkLayout(data, bitMap, groundUp, false);
  const withSky = checkChunkLayout(data, bitMap, groundUp, true);
  if (!withoutSky.valid && !withSky.valid) throw new Error('区块数据不符合完整的 1.12 光照布局（可能截断或格式不兼容）');
  if (withoutSky.valid && !withSky.valid) return false;
  if (withSky.valid && !withoutSky.valid) return true;
  if (withoutSky.valid && withSky.valid) {
    if (withoutSky.remaining < withSky.remaining) return false;
    if (withSky.remaining < withoutSky.remaining) return true;
  }
  return hint;
}
