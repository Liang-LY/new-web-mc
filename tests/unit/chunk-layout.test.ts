import { describe, expect, it } from 'vitest';
import { checkChunkLayout, inferSkyLightSent } from '../../src/server/world/chunk-layout.js';
import { World } from '../../src/server/world/world.js';
import { BlockRegistry } from '../../src/server/world/blocks.js';

function varInt(value: number): Buffer {
  const bytes: number[] = [];
  do {
    let byte = value & 0x7f;
    value >>>= 7;
    if (value) byte |= 0x80;
    bytes.push(byte);
  } while (value);
  return Buffer.from(bytes);
}

function makeChunk(bitMap: number, groundUp: boolean, skyLight: boolean, bits = 4, tail = Buffer.alloc(0)): Buffer {
  const parts: Buffer[] = [];
  const dataLongs = Math.ceil((4096 * bits) / 64);
  for (let section = 0; section < 16; section++) {
    if (!(bitMap & (1 << section))) continue;
    if (bits <= 8) parts.push(Buffer.from([bits]), varInt(1), varInt(1));
    else parts.push(Buffer.from([bits]), varInt(0));
    parts.push(varInt(dataLongs), Buffer.alloc(dataLongs * 8), Buffer.alloc(2048));
    if (skyLight) parts.push(Buffer.alloc(2048));
  }
  if (groundUp) parts.push(Buffer.alloc(256));
  parts.push(tail);
  return Buffer.concat(parts);
}

describe('1.12 chunk sky-light layout inference', () => {
  it('detects skylight in a custom dimension from two section boundaries', () => {
    const data = makeChunk(0b11, true, true);
    expect(checkChunkLayout(data, 0b11, true, false).valid).toBe(false);
    expect(checkChunkLayout(data, 0b11, true, true).valid).toBe(true);
    expect(inferSkyLightSent(data, 0b11, true, false)).toBe(true);
    const world = new World(8, new BlockRegistry());
    world.applyMapChunk({ x: 0, z: 0, groundUp: true, bitMap: 0b11, chunkData: data }, false);
    expect(world.columnStatus(0, 0)).toBe('loaded');
  });

  it('recognizes a chunk without skylight even when the hint says otherwise', () => {
    const data = makeChunk(0b11, false, false);
    expect(checkChunkLayout(data, 0b11, false, false).valid).toBe(true);
    expect(checkChunkLayout(data, 0b11, false, true).valid).toBe(false);
    expect(inferSkyLightSent(data, 0b11, false, true)).toBe(false);
  });

  it('rejects a truncated payload instead of silently reading the wrong layout', () => {
    const data = makeChunk(0b11, true, true).subarray(0, makeChunk(0b11, true, true).length - 1);
    expect(checkChunkLayout(data, 0b11, true, false).valid).toBe(false);
    expect(checkChunkLayout(data, 0b11, true, true).valid).toBe(false);
    expect(() => inferSkyLightSent(data, 0b11, true, false)).toThrow();
    const world = new World(8, new BlockRegistry());
    expect(() => world.applyMapChunk({ x: 0, z: 0, bitMap: 0b11, groundUp: true, chunkData: data }, false)).toThrow();
    expect(world.columnStatus(0, 0)).toBe('error');
  });

  it('allows and leaves uninterpreted a two-byte trailing extension', () => {
    const data = makeChunk(0b11, true, true, 4, Buffer.from([1, 1]));
    const check = checkChunkLayout(data, 0b11, true, true);
    expect(check.valid).toBe(true);
    expect(check.remaining).toBe(2);
    expect(inferSkyLightSent(data, 0b11, true, false)).toBe(true);
  });
});
