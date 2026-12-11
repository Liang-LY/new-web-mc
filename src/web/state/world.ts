// Browser-side read-only mirror of the selected instance's loaded world (for rendering + picking).
// Lives OUTSIDE React so 20Hz player / entity updates / chunk streams never re-render panels.
import type { EntityView, PlayerView } from '../../shared/types';
import type { ChunkSectionWire, BlockInfoWire } from '../../shared/messages';
import { putBlockState, type ChunkSection } from '../../shared/block-state';

export type BlockInfoLite = BlockInfoWire;
export const BINARY_CHUNK_FRAME_TYPE = 0x01;

type Listener = (ev: WorldEvent) => void;
export type WorldEvent =
  | { t: 'reset'; clearInfo: boolean }
  | { t: 'chunk' | 'unload'; x: number; z: number; chunks: string[] }
  | { t: 'blocks'; chunks: string[]; changes: [number, number, number, number][] }
  | { t: 'blockinfo'; states: Record<number, BlockInfoLite>; changed: boolean; changedStates: number[] }
  | { t: 'entities'; upsert: EntityView[]; remove: number[] };

const utf8Decoder = new TextDecoder();
const IS_LE = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
const fromBase64Fn = (Uint8Array as unknown as { fromBase64?: (b64: string) => Uint8Array }).fromBase64;

export function decodeSection(section: ChunkSectionWire): ChunkSection {
  let u8: Uint8Array;
  if (fromBase64Fn) {
    u8 = fromBase64Fn.call(Uint8Array, section.data);
    if ((u8.byteOffset & 3) !== 0) u8 = u8.slice();
  } else {
    const bin = atob(section.data);
    u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  }
  return section.bits === 32
    ? new Uint32Array(u8.buffer, u8.byteOffset, u8.byteLength >>> 2)
    : new Uint16Array(u8.buffer, u8.byteOffset, u8.byteLength >>> 1);
}

export interface BinaryChunkSection {
  y: number;
  bits: 16 | 32;
  section: ChunkSection;
}

export interface BinaryChunkFrame {
  instanceId: string;
  x: number;
  z: number;
  full: boolean;
  sections: BinaryChunkSection[];
}

/**
 * Decode a little-endian 0x01 binary chunk WebSocket frame with strict 4-byte alignment:
 *   [0]: 0x01, [1]: idLen, [2..2+idLen): instanceId UTF-8, zero-padded to headerOffset = (2 + idLen + 3) & ~3
 *   headerOffset + 0: i32 x, +4: i32 z, +8: u16 sectionCount (N), +10: u16 flags (bit 0 = full)
 *   dirOffset = headerOffset + 12: N * 4 bytes of (u16 sy, u8 bits, u8 reserved)
 *   dataOffset = dirOffset + N * 4 (always 4-byte aligned): N raw section payloads (8192B for 16-bit, 16384B for 32-bit)
 */
export function decodeBinaryChunkFrame(buf: ArrayBuffer, expectedInstanceId?: string): BinaryChunkFrame | null {
  if (buf.byteLength < 2) return null;
  const u8 = new Uint8Array(buf);
  if (u8[0] !== BINARY_CHUNK_FRAME_TYPE) return null;
  const idLen = u8[1]!;
  const headerOffset = (2 + idLen + 3) & ~3;
  if (buf.byteLength < headerOffset + 12) return null;
  const instanceId = utf8Decoder.decode(u8.subarray(2, 2 + idLen));
  if (expectedInstanceId !== undefined && instanceId !== expectedInstanceId) return null;
  const dv = new DataView(buf);
  const x = dv.getInt32(headerOffset, true);
  const z = dv.getInt32(headerOffset + 4, true);
  const sectionCount = dv.getUint16(headerOffset + 8, true);
  const flags = dv.getUint16(headerOffset + 10, true);
  const dirOffset = headerOffset + 12;
  const dataOffset = dirOffset + sectionCount * 4;
  if (buf.byteLength < dataOffset) return null;
  const sections: BinaryChunkSection[] = new Array(sectionCount);
  let off = dataOffset;
  for (let i = 0; i < sectionCount; i++) {
    const dir = dirOffset + i * 4;
    const sy = dv.getUint16(dir, true);
    const bits = u8[dir + 2]!;
    if (bits !== 16 && bits !== 32) return null;
    const byteLen = bits === 32 ? 16384 : 8192;
    if (off + byteLen > buf.byteLength) return null;
    let section: ChunkSection;
    if (IS_LE && (off & 3) === 0) {
      section = bits === 32 ? new Uint32Array(buf, off, 4096) : new Uint16Array(buf, off, 4096);
    } else if (bits === 32) {
      const out = new Uint32Array(4096);
      for (let k = 0; k < 4096; k++) out[k] = dv.getUint32(off + k * 4, true);
      section = out;
    } else {
      const out = new Uint16Array(4096);
      for (let k = 0; k < 4096; k++) out[k] = dv.getUint16(off + k * 2, true);
      section = out;
    }
    sections[i] = { y: sy, bits, section };
    off += byteLen;
  }
  return { instanceId, x, z, full: (flags & 1) !== 0, sections };
}

function sameFaces(a?: number[], b?: number[]): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function sameBoxes(a?: number[][], b?: number[][]): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const ba = a[i]!, bb = b[i]!;
    if (ba.length !== bb.length) return false;
    for (let j = 0; j < ba.length; j++) if (ba[j] !== bb[j]) return false;
  }
  return true;
}

class WorldMirror {
  instanceId: string | null = null;
  dimension = 0;
  minY = 0;
  worldHeight = 256;
  isFlattened = false;
  chunks = new Map<string, (ChunkSection | null)[]>();
  private readonly columnCounts = new Map<string, Map<number, number>>();
  private readonly stateColumns = new Map<number, Set<string>>();
  info = new Map<number, BlockInfoLite>();
  entities = new Map<number, EntityView>();
  player: PlayerView | null = null;
  prevPlayer: PlayerView | null = null;
  playerAt = 0;
  playerSeq = 0;
  private listeners = new Set<Listener>();
  private playerListeners = new Set<() => void>();

  on(l: Listener) { this.listeners.add(l); return () => { this.listeners.delete(l); }; }
  onPlayer(l: () => void) { this.playerListeners.add(l); return () => { this.playerListeners.delete(l); }; }
  private emit(e: WorldEvent) { for (const l of this.listeners) l(e); }

  clearRenderData() {
    this.chunks.clear();
    this.columnCounts.clear();
    this.stateColumns.clear();
    this.info.clear();
    this.entities.clear();
    this.emit({ t: 'reset', clearInfo: true });
  }

  reset(instanceId: string | null, dim: number, minY = 0, worldHeight = 256, isFlattened = false) {
    // block state ids belong to one server (FML ids differ per server/modpack): when the page switches to another
    // instance its block info must not linger (settings lists showed the other instance's mod blocks). Same
    // instance (dimension change / reconnect): keep it, the backend only sends states the page does not have yet.
    const clearInfo = instanceId !== this.instanceId;
    if (clearInfo) this.info.clear();
    this.instanceId = instanceId;
    this.dimension = dim;
    this.minY = minY;
    this.worldHeight = worldHeight > 0 ? worldHeight : 256;
    this.isFlattened = isFlattened;
    this.chunks.clear();
    this.columnCounts.clear();
    this.stateColumns.clear();
    this.entities.clear();
    this.player = null;
    this.prevPlayer = null;
    this.playerSeq = 0;
    this.emit({ t: 'reset', clearInfo });
    for (const l of this.playerListeners) l();
  }
  get maxY() { return this.minY + this.worldHeight - 1; }
  get sectionsCount() { return this.worldHeight >> 4; }

  columnsWithStates(states: readonly number[]): Set<string> {
    const keys = new Set<string>();
    for (const state of states) for (const key of this.stateColumns.get(state) ?? []) keys.add(key);
    return keys;
  }
  private unindexState(state: number, key: string) {
    const keys = this.stateColumns.get(state);
    if (keys?.delete(key) && keys.size === 0) this.stateColumns.delete(state);
  }
  private indexState(state: number, key: string) {
    let keys = this.stateColumns.get(state);
    if (!keys) this.stateColumns.set(state, keys = new Set());
    keys.add(key);
  }
  private columnChanged(t: 'chunk' | 'unload', x: number, z: number) {
    const chunks: string[] = [];
    for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
      const key = `${x + dx},${z + dz}`;
      if (this.chunks.has(key)) chunks.push(key);
    }
    this.emit({ t, x, z, chunks });
  }
  private replaceColumn(x: number, z: number, sections: (ChunkSection | null)[]) {
    const key = `${x},${z}`;
    for (const state of this.columnCounts.get(key)?.keys() ?? []) this.unindexState(state, key);
    const counts = new Map<number, number>();
    for (const section of sections) if (section) {
      for (const state of section) if (state !== 0) counts.set(state, (counts.get(state) ?? 0) + 1);
    }
    for (const state of counts.keys()) this.indexState(state, key);
    this.columnCounts.set(key, counts);
    this.chunks.set(key, sections);
    this.columnChanged('chunk', x, z);
  }
  addChunk(x: number, z: number, sections: ChunkSectionWire[]) {
    const sc = this.sectionsCount;
    const arr: (ChunkSection | null)[] = new Array(sc).fill(null);
    for (const s of sections) if (s.y >= 0 && s.y < sc) arr[s.y] = decodeSection(s);
    this.replaceColumn(x, z, arr);
  }
  addBinaryChunk(x: number, z: number, sections: BinaryChunkSection[]) {
    const sc = this.sectionsCount;
    const arr: (ChunkSection | null)[] = new Array(sc).fill(null);
    for (const s of sections) if (s.y >= 0 && s.y < sc) arr[s.y] = s.section;
    this.replaceColumn(x, z, arr);
  }
  removeChunk(x: number, z: number) {
    const key = `${x},${z}`;
    if (!this.chunks.delete(key)) return;
    for (const state of this.columnCounts.get(key)?.keys() ?? []) this.unindexState(state, key);
    this.columnCounts.delete(key);
    this.columnChanged('unload', x, z);
  }
  setBlocks(changes: [number, number, number, number][]) {
    const touched = new Set<string>();
    const maxY = this.maxY;
    for (const [x, y, z, st] of changes) {
      const cx = x >> 4, cz = z >> 4;
      const key = `${cx},${cz}`, col = this.chunks.get(key);
      if (!col || y < this.minY || y > maxY) continue;
      const ly = y - this.minY;
      const sy = ly >> 4, sec = col[sy] ?? null;
      const ix = ((ly & 15) * 16 + (z & 15)) * 16 + (x & 15), old = sec?.[ix] ?? 0;
      if (old === st) continue;
      const counts = this.columnCounts.get(key)!;
      if (old) {
        const left = counts.get(old)! - 1;
        if (left) counts.set(old, left);
        else { counts.delete(old); this.unindexState(old, key); }
      }
      if (st) {
        if (!counts.has(st)) this.indexState(st, key);
        counts.set(st, (counts.get(st) ?? 0) + 1);
      }
      col[sy] = putBlockState(sec, ix, st);
      touched.add(key);
      const dx = (x & 15) === 0 ? -1 : (x & 15) === 15 ? 1 : 0;
      const dz = (z & 15) === 0 ? -1 : (z & 15) === 15 ? 1 : 0;
      if (dx) touched.add(`${cx + dx},${cz}`);
      if (dz) touched.add(`${cx},${cz + dz}`);
      if (dx && dz) touched.add(`${cx + dx},${cz + dz}`);
    }
    if (touched.size) this.emit({ t: 'blocks', chunks: [...touched], changes });
  }
  addBlockInfo(states: Record<number, BlockInfoLite>) {
    // changed = a state we already had got a different look/collision (not mere translated display name) -> rebuild meshes
    const changedStates: number[] = [];
    for (const [k, v] of Object.entries(states)) {
      const id = Number(k);
      const old = this.info.get(id);
      if (old) {
        const nameMatters = !v.reg && !old.reg && old.name !== v.name;
        if (
          old.color !== v.color ||
          old.collision !== v.collision ||
          old.csrc !== v.csrc ||
          old.reg !== v.reg ||
          Boolean(old.translucent) !== Boolean(v.translucent) ||
          nameMatters ||
          !sameFaces(old.faces, v.faces) ||
          !sameBoxes(old.boxes, v.boxes)
        ) {
          changedStates.push(id);
        }
      }
      this.info.set(id, v);
    }
    this.emit({ t: 'blockinfo', states, changed: changedStates.length > 0, changedStates });
  }
  updateEntities(upsert: EntityView[], remove: number[]) {
    for (const e of upsert) this.entities.set(e.id, e);
    for (const id of remove) this.entities.delete(id);
    if (upsert.length || remove.length) this.emit({ t: 'entities', upsert, remove });
  }
  setPlayer(p: PlayerView) {
    this.prevPlayer = this.player;
    this.player = p;
    this.playerAt = performance.now();
    this.playerSeq++;
    for (const l of this.playerListeners) l();
  }
  /** undefined = not loaded (never assume air) */
  get(x: number, y: number, z: number): number | undefined {
    x = Math.floor(x); y = Math.floor(y); z = Math.floor(z);
    const col = this.chunks.get(`${x >> 4},${z >> 4}`);
    if (!col) return undefined;
    if (y < this.minY || y > this.maxY) return 0;
    const ly = y - this.minY;
    const s = col[ly >> 4];
    return s ? s[((ly & 15) * 16 + (z & 15)) * 16 + (x & 15)] : 0;
  }
}

export const world = new WorldMirror();
