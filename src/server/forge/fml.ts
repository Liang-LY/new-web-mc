// Forge 1.12.2 FML|HS handshake (client side) + FML runtime messages we need (OpenGui).
// Implemented from the public protocol description (wiki.vg "Minecraft Forge Handshake").
// Evidence level: verified against the project's own protocol simulator only; a real Forge
// server has NOT been tested yet (see docs/COMPATIBILITY.md).

import type { VersionSpec } from '../../shared/versions.js';

export class FmlDecodeError extends Error {}

export class Reader {
  o = 0;
  constructor(private b: Buffer) {}
  need(n: number) {
    if (n < 0 || this.o + n > this.b.length) throw new FmlDecodeError(`截断: 需要 ${n} 字节 @${this.o}/${this.b.length}`);
  }
  u8() { this.need(1); return this.b[this.o++]!; }
  i8() { this.need(1); return this.b.readInt8(this.o++); }
  bool() { return this.u8() !== 0; }
  i32() { this.need(4); const v = this.b.readInt32BE(this.o); this.o += 4; return v; }
  f64() { this.need(8); const v = this.b.readDoubleBE(this.o); this.o += 8; return v; }
  uuid16() {
    this.need(16);
    const hex = this.b.subarray(this.o, this.o + 16).toString('hex');
    this.o += 16;
    return hex;
  }
  varint() {
    let v = 0, shift = 0;
    for (let i = 0; i < 5; i++) {
      const byte = this.u8();
      v |= (byte & 0x7f) << shift;
      if (!(byte & 0x80)) return v;
      shift += 7;
    }
    throw new FmlDecodeError('varint is too big');
  }
  count(max: number) {
    const n = this.varint();
    if (n < 0 || n > max) throw new FmlDecodeError(`数组长度非法 ${n}`);
    return n;
  }
  str(max = 32767) {
    const n = this.varint();
    if (n < 0 || n > max * 4) throw new FmlDecodeError(`字符串长度非法 ${n}`);
    this.need(n);
    const s = this.b.toString('utf8', this.o, this.o + n);
    this.o += n;
    return s;
  }
  remaining() { return this.b.length - this.o; }
}

export class Writer {
  parts: Buffer[] = [];
  u8(v: number) { this.parts.push(Buffer.from([v & 0xff])); return this; }
  i32(v: number) { const b = Buffer.alloc(4); b.writeInt32BE(v); this.parts.push(b); return this; }
  bool(v: boolean) { return this.u8(v ? 1 : 0); }
  varint(v: number) {
    const out: number[] = [];
    v >>>= 0;
    do { let byte = v & 0x7f; v >>>= 7; if (v) byte |= 0x80; out.push(byte); } while (v);
    this.parts.push(Buffer.from(out));
    return this;
  }
  str(s: string) { const b = Buffer.from(s, 'utf8'); this.varint(b.length); this.parts.push(b); return this; }
  buf() { return Buffer.concat(this.parts); }
}

export interface ModEntry { modid: string; version: string }

export type FmlEvent =
  | { kind: 'send'; channel: string; data: Buffer }
  | { kind: 'registry'; name: string; ids: Map<number, string> }
  | { kind: 'state'; phase: string }
  | { kind: 'done' }
  | { kind: 'error'; message: string };

/** Pure state machine: feed server messages, get events (sends / registries). Unit testable. */
export class FmlClientHandshake {
  phase = 'START';
  registries = new Map<string, Map<number, string>>();
  serverMods: ModEntry[] = [];
  constructor(private mods: ModEntry[]) {}

  static hostSuffix = '\0FML\0';

  handle(channel: string, data: Buffer): FmlEvent[] {
    if (channel !== 'FML|HS') return [];
    const out: FmlEvent[] = [];
    const r = new Reader(data);
    const disc = r.i8();
    const ack = (phase: number) => out.push({ kind: 'send', channel: 'FML|HS', data: new Writer().u8(0xff).u8(phase).buf() });
    switch (disc) {
      case 0: { // ServerHello
        const ver = r.u8();
        if (ver > 1 && r.remaining() >= 4) r.i32(); // overrideDimension
        out.push({ kind: 'send', channel: 'REGISTER', data: Buffer.from('FML|HS\0FML\0FML|MP\0FML\0FORGE', 'utf8') });
        out.push({ kind: 'send', channel: 'FML|HS', data: new Writer().u8(1).u8(2).buf() }); // ClientHello v2
        const w = new Writer().u8(2).varint(this.mods.length);
        for (const m of this.mods) w.str(m.modid).str(m.version);
        out.push({ kind: 'send', channel: 'FML|HS', data: w.buf() });
        this.phase = 'HELLO';
        break;
      }
      case 2: { // server ModList
        const n = r.count(4096);
        this.serverMods = [];
        for (let i = 0; i < n; i++) this.serverMods.push({ modid: r.str(256), version: r.str(256) });
        ack(2); // WAITINGSERVERDATA
        this.phase = 'WAITINGSERVERDATA';
        break;
      }
      case 3: { // RegistryData
        const hasMore = r.bool();
        const name = r.str(256);
        const n = r.count(200000);
        // 一个注册表可能被拆成多个 RegistryData 包（hasMore / 相邻同名包）：
        // 必须**合并**进同一张表，否则只留下最后一块，物品 ID 就会大面积对不上。
        const ids = this.registries.get(name) ?? new Map<number, string>();
        for (let i = 0; i < n; i++) {
          const key = r.str(512);
          const id = r.varint();
          ids.set(id, key);
        }
        const subs = r.count(200000);
        for (let i = 0; i < subs; i++) r.str(512);
        if (r.remaining() > 0) { const d = r.count(200000); for (let i = 0; i < d; i++) r.str(512); }
        this.registries.set(name, ids);
        out.push({ kind: 'registry', name, ids });
        if (!hasMore) { ack(3); this.phase = 'WAITINGSERVERCOMPLETE'; }
        break;
      }
      case -1: { // HandshakeAck from server
        const p = r.u8();
        if (p === 2) { ack(4); this.phase = 'PENDINGCOMPLETE'; } // server WAITINGCACK
        else if (p === 3) { ack(5); this.phase = 'COMPLETE'; out.push({ kind: 'done' }); } // server COMPLETE
        break;
      }
      case -2:
        // 服务器重置握手后所有注册表都会重发：先清空，避免把上一轮的 ID 混进来
        this.registries.clear();
        out.push({ kind: 'error', message: '服务器重置了FML握手' });
        break;
      default:
        out.push({ kind: 'error', message: `未知FML|HS判别码 ${disc}` });
    }
    out.push({ kind: 'state', phase: this.phase });
    return out;
  }
}

export interface OpenGui { windowId: number; modId: string; guiId: number; x: number; y: number; z: number }

/**
 * 诊断用：把 FML|HS 报文摊平成可读文本（MC_LOG_FML=1 时由 instance 打印）。
 * 只用于排查握手时序（例如服务器为什么中途重置握手），不影响状态机本身。
 */
export function describeFmlMessage(data: Buffer): string {
  try {
    const r = new Reader(data);
    const disc = r.i8();
    switch (disc) {
      case 0: {
        const ver = r.u8();
        const extra = ver > 1 && r.remaining() >= 4 ? ` overrideDim=${r.i32()}` : '';
        return `ServerHello v${ver}${extra}`;
      }
      case 1: return `ClientHello v${r.u8()}`;
      case 2: {
        const n = r.count(4096);
        return `ModList(${n} 个，首项 ${r.str(64)})`;
      }
      case 3: {
        const more = r.bool();
        const name = r.str(256);
        const n = r.count(200000);
        return `RegistryData(${name}, ${n} 项, hasMore=${more})`;
      }
      case -1: return `HandshakeAck(phase=${r.u8()})`;
      case -2: return 'Reset(-2)';
      default: return `判别码 ${disc}`;
    }
  } catch {
    return `<无法解析 ${data.length} 字节>`;
  }
}

/** 'FML' channel runtime messages; only OpenGui (discriminator 1) is interpreted (legacy API preserved). */
export function parseFmlRuntime(data: Buffer): OpenGui | null {
  const r = new Reader(data);
  const disc = r.u8();
  if (disc !== 1) return null;
  return { windowId: r.i32(), modId: r.str(256), guiId: r.i32(), x: r.i32(), y: r.i32(), z: r.i32() };
}

export type FmlRuntimeMessage =
  | ({ kind: 'open_gui' } & OpenGui)
  | {
      kind: 'entity_spawn';
      entityId: number;
      modId: string;
      modEntityTypeId: number;
      uuid?: string;
      x: number;
      y: number;
      z: number;
      yaw: number;
      pitch: number;
      headYaw: number;
    }
  | { kind: 'entity_adjust'; entityId: number; x: number; y: number; z: number };

/**
 * Decode FML runtime messages (OpenGui + mod EntitySpawn / EntityAdjust fixed headers,
 * stopping before variable mod spawn data streams) using VersionSpec capabilities.
 */
export function parseFmlRuntimeMessage(
  data: Buffer,
  spec: Pick<VersionSpec, 'fmlEntitySpawnFormat' | 'hasEntityAdjust'>,
): FmlRuntimeMessage | null {
  const r = new Reader(data);
  const disc = r.u8();
  if (disc === 1) {
    return { kind: 'open_gui', windowId: r.i32(), modId: r.str(256), guiId: r.i32(), x: r.i32(), y: r.i32(), z: r.i32() };
  }
  if (disc === 2) {
    try {
      const entityId = r.i32();
      const modId = r.str(256);
      const modEntityTypeId = r.i32();
      let uuid: string | undefined;
      let x: number, y: number, z: number;
      if (spec.fmlEntitySpawnFormat === 'v2_double_uuid') {
        uuid = r.uuid16();
        x = r.f64();
        y = r.f64();
        z = r.f64();
      } else {
        x = r.i32() / 32;
        y = r.i32() / 32;
        z = r.i32() / 32;
      }
      const yaw = (r.i8() * 360) / 256;
      const pitch = (r.i8() * 360) / 256;
      const headYaw = (r.i8() * 360) / 256;
      return { kind: 'entity_spawn', entityId, modId, modEntityTypeId, ...(uuid ? { uuid } : {}), x, y, z, yaw, pitch, headYaw };
    } catch (e) {
      if (e instanceof FmlDecodeError) return null;
      throw e;
    }
  }
  if (disc === 3 && spec.hasEntityAdjust) {
    try {
      return { kind: 'entity_adjust', entityId: r.i32(), x: r.i32() / 32, y: r.i32() / 32, z: r.i32() / 32 };
    } catch (e) {
      if (e instanceof FmlDecodeError) return null;
      throw e;
    }
  }
  return null;
}
