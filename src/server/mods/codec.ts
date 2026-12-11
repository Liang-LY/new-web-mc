// Generic big-endian binary codec & multi-arm pipe hitbox generator shared by mod adapters.
import zlib from 'node:zlib';
import type { ModSubBox } from './types.js';

export function gunzipBuffer(buf: Buffer): Buffer {
  return zlib.gunzipSync(buf, { maxOutputLength: 4 * 1024 * 1024 });
}

export class BufReader {
  private off = 0;
  constructor(private readonly buf: Buffer) {}

  get offset(): number { return this.off; }
  get remaining(): number { return Math.max(0, this.buf.length - this.off); }

  private need(n: number): void {
    if (this.off + n > this.buf.length) throw new RangeError(`BufReader EOF at ${this.off}, need ${n}`);
  }

  u8(): number { this.need(1); return this.buf.readUInt8(this.off++); }
  i8(): number { this.need(1); return this.buf.readInt8(this.off++); }
  bool(): boolean { return this.u8() !== 0; }
  u16(): number { this.need(2); const v = this.buf.readUInt16BE(this.off); this.off += 2; return v; }
  i16(): number { this.need(2); const v = this.buf.readInt16BE(this.off); this.off += 2; return v; }
  i32(): number { this.need(4); const v = this.buf.readInt32BE(this.off); this.off += 4; return v; }
  f32(): number { this.need(4); const v = this.buf.readFloatBE(this.off); this.off += 4; return v; }
  f64(): number { this.need(8); const v = this.buf.readDoubleBE(this.off); this.off += 8; return v; }
  i64(): bigint { this.need(8); const v = this.buf.readBigInt64BE(this.off); this.off += 8; return v; }

  bytes(n: number): Buffer {
    this.need(n);
    const slice = this.buf.subarray(this.off, this.off + n);
    this.off += n;
    return slice;
  }

  varInt(): number {
    let num = 0;
    for (let shift = 0; shift < 35; shift += 7) {
      const b = this.u8();
      num |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) return num | 0;
    }
    throw new RangeError('VarInt too long');
  }

  /** Forge ByteBufUtils.readUTF8String: unsigned VarInt length + UTF-8 bytes */
  mcString(): string {
    const len = this.varInt();
    if (len < 0 || len > 32767) throw new RangeError(`Bad mcString len ${len}`);
    return this.bytes(len).toString('utf8');
  }

  uuid(): string {
    const b = this.bytes(16);
    const hex = b.toString('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  }

  /** Java DataOutput-style u16 length + UTF-8 string */
  utf8(): string {
    const len = this.u16();
    return this.bytes(len).toString('utf8');
  }

  /** CompressedStreamTools-style i16 length + gzipped binary NBT (used by CoFH PacketBase.readNBT). */
  readGzipNbt(maxDepth = 12): Record<string, unknown> | null {
    const len = this.i16();
    if (len < 0) return null;
    const raw = gunzipBuffer(this.bytes(len));
    return new BufReader(raw).readNbtTag(maxDepth);
  }

  /**
   * Minimal uncompressed MC binary NBT reader matching Forge ByteBufUtils.writeTag.
   * Returns unwrapped plain object for TAG_Compound, or null for empty TAG_End.
   */
  readNbtTag(maxDepth = 12): Record<string, unknown> | null {
    const tagType = this.u8();
    if (tagType === 0) return null;
    const nameLen = this.u16();
    if (nameLen > 0) this.bytes(nameLen);
    return (this.readNbtPayload(tagType, 0, maxDepth) as Record<string, unknown>) ?? null;
  }

  private readNbtPayload(type: number, depth: number, maxDepth: number): unknown {
    if (depth > maxDepth) throw new RangeError('NBT depth exceeded');
    switch (type) {
      case 0: return null;
      case 1: return this.i8();
      case 2: return this.i16();
      case 3: return this.i32();
      case 4: {
        const v = this.i64();
        return v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v.toString();
      }
      case 5: return this.f32();
      case 6: return this.f64();
      case 7: {
        const len = this.i32();
        if (len < 0 || len > 65536) throw new RangeError(`Bad ByteArray len ${len}`);
        return [...this.bytes(len)];
      }
      case 8: return this.utf8();
      case 9: {
        const elemType = this.u8();
        const len = this.i32();
        if (len < 0 || len > 4096) throw new RangeError(`Bad List len ${len}`);
        const out: unknown[] = [];
        for (let i = 0; i < len; i++) out.push(this.readNbtPayload(elemType, depth + 1, maxDepth));
        return out;
      }
      case 10: {
        const obj: Record<string, unknown> = {};
        let guard = 0;
        while (true) {
          if (++guard > 1024) throw new RangeError('Compound key limit exceeded');
          const t = this.u8();
          if (t === 0) break;
          const k = this.utf8();
          obj[k] = this.readNbtPayload(t, depth + 1, maxDepth);
        }
        return obj;
      }
      case 11: {
        const len = this.i32();
        if (len < 0 || len > 4096) throw new RangeError(`Bad IntArray len ${len}`);
        const out: number[] = [];
        for (let i = 0; i < len; i++) out.push(this.i32());
        return out;
      }
      case 12: {
        const len = this.i32();
        if (len < 0 || len > 4096) throw new RangeError(`Bad LongArray len ${len}`);
        const out: (number | string)[] = [];
        for (let i = 0; i < len; i++) {
          const v = this.i64();
          out.push(v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v.toString());
        }
        return out;
      }
      default:
        throw new RangeError(`Unknown NBT tag type ${type}`);
    }
  }
}

export class BufWriter {
  private readonly chunks: Buffer[] = [];

  u8(v: number): this { const b = Buffer.allocUnsafe(1); b.writeUInt8(v & 0xff, 0); this.chunks.push(b); return this; }
  i8(v: number): this { const b = Buffer.allocUnsafe(1); b.writeInt8(v, 0); this.chunks.push(b); return this; }
  bool(v: boolean): this { return this.u8(v ? 1 : 0); }
  u16(v: number): this { const b = Buffer.allocUnsafe(2); b.writeUInt16BE(v & 0xffff, 0); this.chunks.push(b); return this; }
  i16(v: number): this { const b = Buffer.allocUnsafe(2); b.writeInt16BE(v, 0); this.chunks.push(b); return this; }
  i32(v: number): this { const b = Buffer.allocUnsafe(4); b.writeInt32BE(v | 0, 0); this.chunks.push(b); return this; }
  f32(v: number): this { const b = Buffer.allocUnsafe(4); b.writeFloatBE(v, 0); this.chunks.push(b); return this; }
  f64(v: number): this { const b = Buffer.allocUnsafe(8); b.writeDoubleBE(v, 0); this.chunks.push(b); return this; }
  i64(v: bigint | number): this { const b = Buffer.allocUnsafe(8); b.writeBigInt64BE(BigInt(v), 0); this.chunks.push(b); return this; }
  bytes(b: Buffer): this { this.chunks.push(b); return this; }

  varInt(v: number): this {
    let x = v >>> 0;
    const out: number[] = [];
    while (true) {
      if ((x & ~0x7f) === 0) { out.push(x); break; }
      out.push((x & 0x7f) | 0x80);
      x >>>= 7;
    }
    this.chunks.push(Buffer.from(out));
    return this;
  }

  mcString(s: string): this {
    const raw = Buffer.from(s, 'utf8');
    return this.varInt(raw.length).bytes(raw);
  }

  build(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

/** Standard 6-arm pipe/cable/conduit sub-hitboxes in block space [0..1]^3 (center + 6 directional arms). */
export function pipeSubBoxes(
  halfCore = 0.22,
  halfArm = 0.22,
  sides?: Record<string, { connected: boolean; mode?: string }>,
): ModSubBox[] {
  const c0 = +(0.5 - halfCore).toFixed(3);
  const c1 = +(0.5 + halfCore).toFixed(3);
  const a0 = +(0.5 - halfArm).toFixed(3);
  const a1 = +(0.5 + halfArm).toFixed(3);
  const sideFields = (id: string) => {
    const s = sides?.[id];
    if (!s) return {};
    return {
      connected: s.connected,
      ...(s.mode ? { mode: s.mode } : {}),
    };
  };
  return [
    { id: 'center', label: '中心节点', box: [c0, c0, c0, c1, c1, c1], connected: true },
    { id: 'down', label: '下臂(-Y)', box: [a0, 0, a0, a1, c0, a1], ...sideFields('down') },
    { id: 'up', label: '上臂(+Y)', box: [a0, c1, a0, a1, 1, a1], ...sideFields('up') },
    { id: 'north', label: '北臂(-Z)', box: [a0, a0, 0, a1, a1, c0], ...sideFields('north') },
    { id: 'south', label: '南臂(+Z)', box: [a0, a0, c1, a1, a1, 1], ...sideFields('south') },
    { id: 'west', label: '西臂(-X)', box: [0, a0, a0, c0, a1, a1], ...sideFields('west') },
    { id: 'east', label: '东臂(+X)', box: [c1, a0, a0, 1, a1, a1], ...sideFields('east') },
  ];
}
