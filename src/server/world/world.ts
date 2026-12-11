import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { BlockRegistry, type BlockInfo } from './blocks.js';
import { decodeLegacyMapChunk, decodeLegacyBulk, type LegacyChunk, type LegacyBulk } from './legacy-chunk.js';
import { captureFailedChunk } from '../diag/chunk-capture.js';
import { inferSkyLightSent } from './chunk-layout.js';
import { putBlockState, type ChunkSection } from '../../shared/block-state.js';
import { versionSpecOf } from '../../shared/versions.js';
const require = createRequire(import.meta.url);
const PChunk = require('prismarine-chunk')('1.12.2');
const PChunk1201 = require('prismarine-chunk')('1.20.1');
const Vec3 = require('vec3');

export type ColumnStatus = 'unknown' | 'loaded' | 'unloaded' | 'error';

export interface Column {
  /** sectionsCount (e.g. 16 or 24) sections of 4096 global state ids; null = section absent (all air) in a FULL column */
  sections: (ChunkSection | null)[];
  receivedAt: number;
  /** Pre-collected non-zero block state ids present in this column (avoids re-scanning 65k-98k voxels per client). */
  uniqueStates?: Set<number>;
}

const SCRATCH_STATES = new Uint32Array(4096);
const SCRATCH_POS = new Vec3(0, 0, 0);

const CHUNK_KEY_BIAS = 0x200000;
const CHUNK_KEY_SPAN = 0x400000;

function inSafeChunkRange(cx: number, cz: number): boolean {
  return cx >= -CHUNK_KEY_BIAS && cx < CHUNK_KEY_BIAS && cz >= -CHUNK_KEY_BIAS && cz < CHUNK_KEY_BIAS;
}

function packChunkKey(cx: number, cz: number): number {
  return (cx + CHUNK_KEY_BIAS) * CHUNK_KEY_SPAN + (cz + CHUNK_KEY_BIAS);
}

function parseChunkKeyString(k: string): number | null {
  const comma = k.indexOf(',');
  if (comma <= 0) return null;
  const cx = Number(k.slice(0, comma));
  const cz = Number(k.slice(comma + 1));
  if (!Number.isInteger(cx) || !Number.isInteger(cz) || !inSafeChunkRange(cx, cz)) return null;
  return packChunkKey(cx, cz);
}

class TrackedColumnMap extends Map<string, Column> {
  readonly byCk = new Map<number, Column>();
  private readonly meta = new Map<string, { sections: number; bytes: number }>();
  totalSections = 0;
  totalBytes = 0;
  lastCk = -1;
  lastCol: Column | undefined = undefined;

  recountColumn(k: string, col: Column) {
    let sections = 0;
    let bytes = 0;
    for (let i = 0; i < col.sections.length; i++) {
      const s = col.sections[i];
      if (s) {
        sections++;
        bytes += s.byteLength;
      }
    }
    const prev = this.meta.get(k);
    if (prev) {
      this.totalSections -= prev.sections;
      this.totalBytes -= prev.bytes;
    }
    this.meta.set(k, { sections, bytes });
    this.totalSections += sections;
    this.totalBytes += bytes;
  }

  adjustSectionDelta(k: string, dSections: number, dBytes: number) {
    const m = this.meta.get(k);
    if (m) {
      m.sections += dSections;
      m.bytes += dBytes;
    }
    this.totalSections += dSections;
    this.totalBytes += dBytes;
  }

  override set(k: string, col: Column): this {
    super.set(k, col);
    const ck = parseChunkKeyString(k);
    if (ck !== null) {
      this.byCk.set(ck, col);
      if (this.lastCk === ck) this.lastCol = col;
    } else {
      this.lastCk = -1;
      this.lastCol = undefined;
    }
    this.recountColumn(k, col);
    return this;
  }

  override delete(k: string): boolean {
    const existed = super.delete(k);
    if (existed) {
      const ck = parseChunkKeyString(k);
      if (ck !== null) {
        this.byCk.delete(ck);
        if (this.lastCk === ck) {
          this.lastCk = -1;
          this.lastCol = undefined;
        }
      } else {
        this.lastCk = -1;
        this.lastCol = undefined;
      }
      const prev = this.meta.get(k);
      if (prev) {
        this.totalSections -= prev.sections;
        this.totalBytes -= prev.bytes;
        this.meta.delete(k);
      }
    }
    return existed;
  }

  override clear(): void {
    super.clear();
    this.byCk.clear();
    this.meta.clear();
    this.totalSections = 0;
    this.totalBytes = 0;
    this.lastCk = -1;
    this.lastCol = undefined;
  }
}

export interface MapChunkPacket {
  x: number;
  z: number;
  groundUp: boolean;
  bitMap: number;
  chunkData: Buffer;
}

export class ChunkParseError extends Error {
  constructor(public cx: number, public cz: number, msg: string) {
    super(`区块 (${cx},${cz}) 解析失败: ${msg}`);
  }
}

export interface BlockEntityRecord {
  x: number;
  y: number;
  z: number;
  id: string | null;
  nbt: unknown;
  updatedAt: number;
}

function nbtTagScalar(nbt: unknown, key: string): unknown {
  const root = (nbt as { value?: Record<string, { value?: unknown }> } | null)?.value;
  return root?.[key]?.value;
}

const VANILLA_TE_BLOCKS = new Set([
  'chest', 'trapped_chest', 'ender_chest', 'furnace', 'lit_furnace', 'blast_furnace', 'smoker',
  'hopper', 'dispenser', 'dropper', 'brewing_stand', 'enchanting_table', 'beacon', 'barrel',
  'shulker_box', 'jukebox', 'mob_spawner', 'spawner', 'lectern', 'campfire', 'soul_campfire',
  'bell', 'beehive', 'bee_nest', 'conduit', 'chiseled_bookshelf', 'standing_sign', 'wall_sign',
  'standing_banner', 'wall_banner', 'skull', 'flower_pot', 'daylight_detector', 'daylight_detector_inverted',
  'unpowered_comparator', 'powered_comparator', 'noteblock', 'command_block', 'repeating_command_block',
  'chain_command_block',
]);

function isVanillaTeBlock(name: string): boolean {
  const base = name.replace(/^minecraft:/, '');
  return VANILLA_TE_BLOCKS.has(base) || base.endsWith('_shulker_box');
}

export function extractBlockEntityMeta(nbt: unknown, fallbackPos?: { x: number; y: number; z: number }): BlockEntityRecord | null {
  if (!nbt || typeof nbt !== 'object') return null;
  const rx = nbtTagScalar(nbt, 'x');
  const ry = nbtTagScalar(nbt, 'y');
  const rz = nbtTagScalar(nbt, 'z');
  const x = typeof rx === 'number' && Number.isInteger(rx) ? rx : fallbackPos?.x;
  const y = typeof ry === 'number' && Number.isInteger(ry) ? ry : fallbackPos?.y;
  const z = typeof rz === 'number' && Number.isInteger(rz) ? rz : fallbackPos?.z;
  if (x === undefined || y === undefined || z === undefined) return null;
  const rid = nbtTagScalar(nbt, 'id');
  const id = typeof rid === 'string' && rid.length ? rid : null;
  return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z), id, nbt, updatedAt: Date.now() };
}

/**
 * Authoritative block world of ONE instance and ONE dimension.
 * Status semantics (see docs/ARCHITECTURE.md):
 *  - never received  -> 'unknown'   (NOT air)
 *  - groundUp + bitMap 0 -> 'loaded' and genuinely empty (all air)
 *  - groundUp=false  -> partial update of masked sections of an existing column only
 *  - unload_chunk    -> 'unloaded' (data dropped; queries return undefined like unknown)
 */
export class World extends EventEmitter {
  private readonly trackedColumns = new TrackedColumnMap();
  columns: Map<string, Column> = this.trackedColumns;
  private unloaded = new Set<string>();
  private errored = new Map<string, string>();
  blockEntities = new Map<string, BlockEntityRecord>();
  private chunkBlockEntities = new Map<string, Set<string>>();
  private knownTeBlockRegs = new Set<string>();
  private airTransitions = new Map<string, number>();
  private chunkAirTransitions = new Map<string, Set<string>>();
  readonly registry: BlockRegistry;
  minY = 0;
  worldHeight = 256;

  constructor(public dimension: number, registry: BlockRegistry) {
    super();
    this.registry = registry;
    const spec = versionSpecOf(registry.mcVersion);
    this.minY = spec.defaultMinY;
    this.worldHeight = spec.defaultWorldHeight;
  }

  get maxY() { return this.minY + this.worldHeight - 1; }
  get sectionsCount() { return this.worldHeight >> 4; }

  setDimensionBounds(minY: number, worldHeight: number) {
    if (!Number.isInteger(minY) || minY % 16 !== 0 || minY < -2032 || minY > 2032) return;
    if (!Number.isInteger(worldHeight) || worldHeight % 16 !== 0 || worldHeight < 16 || worldHeight > 4064) return;
    this.minY = minY;
    this.worldHeight = worldHeight;
  }

  static key(cx: number, cz: number) {
    return `${cx},${cz}`;
  }
  /** 44-bit IEEE-754 safe integer chunk key for cx, cz in [-2097152, 2097151] (+/-33.5M blocks). */
  static chunkKey(cx: number, cz: number): number {
    return packChunkKey(cx, cz);
  }
  static posKey(x: number, y: number, z: number) {
    return `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;
  }

  private recordErrored(k: string, msg: string) {
    if (this.errored.has(k)) this.errored.delete(k);
    this.errored.set(k, msg);
    if (this.errored.size > 2048) {
      const oldest = this.errored.keys().next().value;
      if (oldest !== undefined) this.errored.delete(oldest);
    }
  }

  private lookupColumn(cx: number, cz: number): Column | undefined {
    const tc = this.trackedColumns;
    if (this.columns === tc && inSafeChunkRange(cx, cz)) {
      const ck = packChunkKey(cx, cz);
      if (ck === tc.lastCk) return tc.lastCol;
      const col = tc.byCk.get(ck);
      tc.lastCk = ck;
      tc.lastCol = col;
      return col;
    }
    return this.columns.get(World.key(cx, cz));
  }

  getColumn(cx: number, cz: number): Column | undefined {
    return this.lookupColumn(cx, cz);
  }

  hasChunkBlockEntities(cx: number, cz: number): boolean {
    return this.blockEntities.size > 0 && this.chunkBlockEntities.has(World.key(cx, cz));
  }

  getBlockEntity(x: number, y: number, z: number): BlockEntityRecord | undefined {
    if (this.blockEntities.size === 0) return undefined;
    return this.blockEntities.get(World.posKey(x, y, z));
  }

  hasBlockEntity(x: number, y: number, z: number): boolean {
    if (this.blockEntities.size === 0) return false;
    return this.blockEntities.has(World.posKey(x, y, z));
  }

  recordKnownTeBlock(x: number, y: number, z: number) {
    const name = this.getInfo(x, y, z)?.name;
    if (name && name.includes(':') && !name.startsWith('minecraft:') && this.knownTeBlockRegs.size < 2048) {
      this.knownTeBlockRegs.add(name);
    }
  }

  isKnownTeBlock(x: number, y: number, z: number): boolean {
    if (this.hasBlockEntity(x, y, z)) return true;
    const name = this.getInfo(x, y, z)?.name;
    return !!name && this.knownTeBlockRegs.has(name);
  }

  getBlockEntityId(x: number, y: number, z: number): string | null {
    if (this.blockEntities.size === 0) return null;
    return this.blockEntities.get(World.posKey(x, y, z))?.id ?? null;
  }

  airTransitionCount(x: number, y: number, z: number): number {
    return this.airTransitions.get(World.posKey(x, y, z)) ?? 0;
  }

  private removeBlockEntityAtKey(pk: string, emitEvent = true) {
    const prev = this.blockEntities.get(pk);
    if (!prev) return;
    this.blockEntities.delete(pk);
    const ck = World.key(prev.x >> 4, prev.z >> 4);
    const set = this.chunkBlockEntities.get(ck);
    if (set) {
      set.delete(pk);
      if (set.size === 0) this.chunkBlockEntities.delete(ck);
    }
    if (emitEvent) this.emit('blockentity', prev.x, prev.y, prev.z, null);
  }

  private clearChunkBlockEntities(cx: number, cz: number) {
    const ck = World.key(cx, cz);
    const set = this.chunkBlockEntities.get(ck);
    if (!set) return;
    for (const pk of set) this.blockEntities.delete(pk);
    this.chunkBlockEntities.delete(ck);
  }

  setBlockEntity(x: number, y: number, z: number, nbt: unknown) {
    x = Math.floor(x); y = Math.floor(y); z = Math.floor(z);
    const pk = World.posKey(x, y, z);
    if (nbt === null || nbt === undefined) {
      this.removeBlockEntityAtKey(pk, true);
      return;
    }
    const rec = extractBlockEntityMeta(nbt, { x, y, z });
    if (!rec) return;
    this.blockEntities.set(pk, rec);
    this.recordKnownTeBlock(rec.x, rec.y, rec.z);
    const ck = World.key(rec.x >> 4, rec.z >> 4);
    let set = this.chunkBlockEntities.get(ck);
    if (!set) { set = new Set(); this.chunkBlockEntities.set(ck, set); }
    set.add(pk);
    this.emit('blockentity', rec.x, rec.y, rec.z, rec);
  }

  /** Register a lightweight TE record when a block-change or container-open observes a newly placed TE without NBT. */
  ensurePlaceholderBlockEntity(x: number, y: number, z: number, id: string) {
    x = Math.floor(x); y = Math.floor(y); z = Math.floor(z);
    const pk = World.posKey(x, y, z);
    if (this.blockEntities.has(pk)) return;
    const rec: BlockEntityRecord = {
      x,
      y,
      z,
      id,
      nbt: {
        type: 'compound',
        name: '',
        value: {
          id: { type: 'string', value: id },
          x: { type: 'int', value: x },
          y: { type: 'int', value: y },
          z: { type: 'int', value: z },
          _placeholder: { type: 'byte', value: 1 },
        },
      },
      updatedAt: Date.now(),
    };
    this.blockEntities.set(pk, rec);
    const ck = World.key(x >> 4, z >> 4);
    let set = this.chunkBlockEntities.get(ck);
    if (!set) { set = new Set(); this.chunkBlockEntities.set(ck, set); }
    set.add(pk);
    this.emit('blockentity', x, y, z, rec);
  }

  setBlockEntitiesForChunk(cx: number, cz: number, list: unknown[], replace: boolean, resolveTypeId?: (typeNum: number) => string | null) {
    if (replace) this.clearChunkBlockEntities(cx, cz);
    for (const item of list) {
      const be = item as { x?: number; y?: number; z?: number; type?: number; nbtData?: unknown } | null;
      if (be && typeof be.x === 'number' && typeof be.z === 'number' && typeof be.y === 'number' && 'nbtData' in be) {
        const wx = cx * 16 + (be.x & 15), wy = Math.floor(be.y), wz = cz * 16 + (be.z & 15);
        const typeId = typeof be.type === 'number' ? (resolveTypeId?.(be.type) ?? null) : null;
        const nbtPayload = be.nbtData ?? { type: 'compound', name: '', value: {} };
        const rec = extractBlockEntityMeta(nbtPayload, { x: wx, y: wy, z: wz });
        const finalRec: BlockEntityRecord = {
          x: wx, y: wy, z: wz,
          id: rec?.id ?? typeId,
          nbt: rec?.nbt ?? nbtPayload,
          updatedAt: Date.now(),
        };
        const pk = World.posKey(wx, wy, wz);
        this.blockEntities.set(pk, finalRec);
        this.recordKnownTeBlock(wx, wy, wz);
        const ck = World.key(cx, cz);
        let set = this.chunkBlockEntities.get(ck);
        if (!set) { set = new Set(); this.chunkBlockEntities.set(ck, set); }
        set.add(pk);
        this.emit('blockentity', wx, wy, wz, finalRec);
        continue;
      }
      const rec = extractBlockEntityMeta(item);
      if (!rec) continue;
      if ((rec.x >> 4) !== cx || (rec.z >> 4) !== cz) continue;
      this.setBlockEntity(rec.x, rec.y, rec.z, item);
    }
  }

  blockEntitiesInRadius(center: { x: number; y: number; z: number }, radius: number): BlockEntityRecord[] {
    const out: BlockEntityRecord[] = [];
    const r2 = radius * radius;
    for (const rec of this.blockEntities.values()) {
      const dx = rec.x + 0.5 - center.x, dy = rec.y + 0.5 - center.y, dz = rec.z + 0.5 - center.z;
      if (dx * dx + dy * dy + dz * dz <= r2) out.push(rec);
    }
    return out;
  }

  columnStatus(cx: number, cz: number): ColumnStatus {
    const k = World.key(cx, cz);
    if (this.columns.has(k)) return 'loaded';
    if (this.errored.has(k)) return 'error';
    if (this.unloaded.has(k)) return 'unloaded';
    return 'unknown';
  }

  isLoadedAt(x: number, z: number) {
    return this.lookupColumn(Math.floor(x) >> 4, Math.floor(z) >> 4) !== undefined;
  }

  /** undefined => unknown (column not loaded). Never guesses air. */
  getState(x: number, y: number, z: number): number | undefined {
    x = Math.floor(x); y = Math.floor(y); z = Math.floor(z);
    const col = this.lookupColumn(x >> 4, z >> 4);
    if (!col) return undefined;
    if (y < this.minY || y > this.maxY) return 0;
    const ly = y - this.minY;
    const sec = col.sections[ly >> 4];
    if (!sec) return 0;
    return sec[((ly & 15) * 16 + (z & 15)) * 16 + (x & 15)]!;
  }

  getInfo(x: number, y: number, z: number): BlockInfo | undefined {
    const s = this.getState(x, y, z);
    return s === undefined ? undefined : this.registry.info(s);
  }

  applyMapChunk(p: MapChunkPacket, skyLightSent: boolean) {
    const k = World.key(p.x, p.z);
    if (!Number.isInteger(p.bitMap) || p.bitMap < 0 || p.bitMap > 0xffff) {
      this.recordErrored(k, 'bitMap out of range');
      throw new ChunkParseError(p.x, p.z, `bitMap 越界 ${p.bitMap}`);
    }
    const existing = this.columns.get(k);
    if (!p.groundUp && !existing) {
      // partial update for a column we don't have: cannot be applied safely; keep unknown.
      throw new ChunkParseError(p.x, p.z, '收到部分更新但该区块尚未完整加载，已忽略（保持未知）');
    }
    let parsed: InstanceType<typeof PChunk>;
    let effectiveSkyLightSent = skyLightSent;
    try {
      effectiveSkyLightSent = inferSkyLightSent(p.chunkData, p.bitMap, p.groundUp, skyLightSent);
      parsed = new PChunk();
      parsed.load(p.chunkData, p.bitMap, effectiveSkyLightSent, p.groundUp);
    } catch (e) {
      captureFailedChunk({
        x: p.x,
        z: p.z,
        groundUp: p.groundUp,
        bitMap: p.bitMap,
        skyLightSent: effectiveSkyLightSent,
        chunkData: p.chunkData,
        error: (e as Error).message,
      });
      if (p.groundUp) {
        this.columns.delete(k);
        this.recordErrored(k, (e as Error).message);
      }
      throw new ChunkParseError(p.x, p.z, (e as Error).message);
    }
    const col: Column = existing && !p.groundUp
      ? existing
      : { sections: new Array(16).fill(null), receivedAt: Date.now(), uniqueStates: new Set<number>() };
    const uniqueStates = p.groundUp ? new Set<number>() : (col.uniqueStates ?? new Set<number>());
    col.uniqueStates = uniqueStates;
    if (p.groundUp) this.clearChunkBlockEntities(p.x, p.z);
    const pos = SCRATCH_POS;
    const hasDirectSections = Array.isArray(parsed.sections);
    let lastAdded = 0;
    for (let sy = 0; sy < 16; sy++) {
      if (!(p.bitMap & (1 << sy))) {
        if (p.groundUp) col.sections[sy] = null; // genuinely empty in a full column
        continue;
      }
      let nonAir = 0;
      let maxState = 0;
      const pSec = hasDirectSections ? parsed.sections[sy] : undefined;
      if (hasDirectSections && (!pSec || (typeof pSec.isEmpty === 'function' && pSec.isEmpty()))) {
        col.sections[sy] = null;
        continue;
      }
      if (pSec?.data && typeof pSec.data.get === 'function') {
        const data = pSec.data;
        const pal = Array.isArray(pSec.palette) ? pSec.palette : null;
        for (let idx = 0; idx < 4096; idx++) {
          const raw = data.get(idx) as number;
          const st = (pal !== null ? (pal[raw] ?? 0) : raw) >>> 0;
          SCRATCH_STATES[idx] = st;
          if (st !== 0) {
            nonAir++;
            if (st > maxState) maxState = st;
            if (st !== lastAdded) {
              uniqueStates.add(st);
              lastAdded = st;
            }
          }
        }
      } else {
        const baseY = sy * 16;
        for (let y = 0; y < 16; y++) {
          pos.y = baseY + y;
          for (let z = 0; z < 16; z++) {
            pos.z = z;
            const rowBase = (y * 16 + z) * 16;
            for (let x = 0; x < 16; x++) {
              pos.x = x;
              const st = (parsed.getBlockStateId(pos) as number) >>> 0;
              SCRATCH_STATES[rowBase + x] = st;
              if (st !== 0) {
                nonAir++;
                if (st > maxState) maxState = st;
                if (st !== lastAdded) {
                  uniqueStates.add(st);
                  lastAdded = st;
                }
              }
            }
          }
        }
      }
      if (nonAir > 0) {
        const arr: ChunkSection = maxState > 0xffff ? new Uint32Array(4096) : new Uint16Array(4096);
        arr.set(SCRATCH_STATES);
        col.sections[sy] = arr;
      } else {
        col.sections[sy] = null;
      }
    }
    col.receivedAt = Date.now();
    this.columns.set(k, col);
    this.unloaded.delete(k);
    this.errored.delete(k);
    this.emit('chunk', p.x, p.z, col, p.groundUp);
  }

  /** 1.7.10 compressed column. A full map_chunk with no sections is an unload marker in protocol 5. */
  applyLegacyChunk(p: LegacyChunk, skyLightSent: boolean, extended = false) {
    if (p.groundUp && p.bitMap === 0) { this.applyUnload(p.x, p.z); return; }
    const k = World.key(p.x, p.z);
    const existing = this.columns.get(k);
    if (!p.groundUp && !existing) throw new ChunkParseError(p.x, p.z, '收到尚未加载的区块的部分更新（保持未知）');
    try {
      const sections = decodeLegacyMapChunk(p, skyLightSent, extended);
      this.applyLegacySections(p.x, p.z, sections, p.bitMap, p.groundUp);
    } catch (e) {
      if (p.groundUp) { this.columns.delete(k); this.recordErrored(k, (e as Error).message); }
      throw new ChunkParseError(p.x, p.z, (e as Error).message);
    }
  }

  /** Bulk zlib stream is decoded atomically: invalid data cannot partially replace the world. */
  applyLegacyBulk(p: LegacyBulk, extended = false) {
    const columns = decodeLegacyBulk(p, extended);
    for (const c of columns) this.applyLegacySections(c.x, c.z, c.sections, 0xffff, true);
  }

  private applyLegacySections(x: number, z: number, sections: (ChunkSection | null)[], bitMap: number, full: boolean) {
    const k = World.key(x, z);
    if (full) this.clearChunkBlockEntities(x, z);
    const existing = !full ? this.columns.get(k) : undefined;
    const col: Column = existing ?? { sections: Array(16).fill(null), receivedAt: Date.now(), uniqueStates: new Set<number>() };
    const uniqueStates = full ? new Set<number>() : (col.uniqueStates ?? new Set<number>());
    col.uniqueStates = uniqueStates;
    let lastAdded = 0;
    for (let i = 0; i < 16; i++) {
      if (full || (bitMap & (1 << i))) {
        const sec = sections[i]!;
        col.sections[i] = sec;
        if (sec) {
          for (let j = 0; j < sec.length; j++) {
            const st = sec[j]!;
            if (st !== 0 && st !== lastAdded) {
              uniqueStates.add(st);
              lastAdded = st;
            }
          }
        }
      }
    }
    col.receivedAt = Date.now();
    this.columns.set(k, col);
    this.unloaded.delete(k);
    this.errored.delete(k);
    this.emit('chunk', x, z, col, full);
  }

  applyUnload(cx: number, cz: number) {
    const k = World.key(cx, cz);
    this.columns.delete(k);
    this.errored.delete(k);
    this.unloaded.add(k);
    this.clearChunkBlockEntities(cx, cz);
    const airSet = this.chunkAirTransitions.get(k);
    if (airSet) {
      for (const pk of airSet) this.airTransitions.delete(pk);
      this.chunkAirTransitions.delete(k);
    }
    if (this.unloaded.size > 20000) this.unloaded.clear();
    this.emit('unload', cx, cz);
  }

  /** Decode a 1.13+ (e.g. 1.20.1) flattened full column chunk packet using dynamic [minY, minY + worldHeight). */
  applyFlattenedChunk(p: { x: number; z: number; chunkData: Buffer }) {
    const k = World.key(p.x, p.z);
    const secCount = this.sectionsCount;
    let parsed: any;
    try {
      parsed = new PChunk1201({ minY: this.minY, worldHeight: this.worldHeight });
      parsed.load(p.chunkData);
    } catch (e) {
      this.columns.delete(k);
      this.recordErrored(k, (e as Error).message);
      throw new ChunkParseError(p.x, p.z, (e as Error).message);
    }
    const sections: (ChunkSection | null)[] = new Array(secCount).fill(null);
    const uniqueStates = new Set<number>();
    const pos = SCRATCH_POS;
    const hasDirectSections = Array.isArray(parsed.sections);
    let lastAdded = 0;
    for (let sy = 0; sy < secCount; sy++) {
      const pSec = hasDirectSections ? parsed.sections[sy] : undefined;
      if (hasDirectSections) {
        if (!pSec || (typeof pSec.isEmpty === 'function' && pSec.isEmpty())) continue;
        const data = pSec.data;
        if (data && data.bitsPerValue === 0 && typeof data.value === 'number') {
          const v = data.value >>> 0;
          if (v === 0) continue;
          if (v !== lastAdded) {
            uniqueStates.add(v);
            lastAdded = v;
          }
          const arr: ChunkSection = v > 0xffff ? new Uint32Array(4096) : new Uint16Array(4096);
          arr.fill(v);
          sections[sy] = arr;
          continue;
        }
        if (data && typeof data.get === 'function') {
          let nonAir = 0;
          let maxState = 0;
          for (let idx = 0; idx < 4096; idx++) {
            const st = (data.get(idx) as number) >>> 0;
            SCRATCH_STATES[idx] = st;
            if (st !== 0) {
              nonAir++;
              if (st > maxState) maxState = st;
              if (st !== lastAdded) {
                uniqueStates.add(st);
                lastAdded = st;
              }
            }
          }
          if (nonAir > 0) {
            const arr: ChunkSection = maxState > 0xffff ? new Uint32Array(4096) : new Uint16Array(4096);
            arr.set(SCRATCH_STATES);
            sections[sy] = arr;
          }
          continue;
        }
      }
      let nonAir = 0;
      let maxState = 0;
      const baseY = this.minY + sy * 16;
      for (let y = 0; y < 16; y++) {
        pos.y = baseY + y;
        for (let z = 0; z < 16; z++) {
          pos.z = z;
          const rowBase = (y * 16 + z) * 16;
          for (let x = 0; x < 16; x++) {
            pos.x = x;
            const st = (parsed.getBlockStateId(pos) as number) >>> 0;
            SCRATCH_STATES[rowBase + x] = st;
            if (st !== 0) {
              nonAir++;
              if (st > maxState) maxState = st;
              if (st !== lastAdded) {
                uniqueStates.add(st);
                lastAdded = st;
              }
            }
          }
        }
      }
      if (nonAir > 0) {
        const arr: ChunkSection = maxState > 0xffff ? new Uint32Array(4096) : new Uint16Array(4096);
        arr.set(SCRATCH_STATES);
        sections[sy] = arr;
      }
    }
    const col: Column = { sections, receivedAt: Date.now(), uniqueStates };
    this.columns.set(k, col);
    this.clearChunkBlockEntities(p.x, p.z);
    this.unloaded.delete(k);
    this.errored.delete(k);
    this.emit('chunk', p.x, p.z, col, true);
  }

  /** Returns false when the block is in an unknown column (change dropped, logged by caller). */
  setBlock(x: number, y: number, z: number, state: number): boolean {
    const cx = x >> 4, cz = z >> 4;
    const col = this.lookupColumn(cx, cz);
    if (!col || y < this.minY || y > this.maxY) return false;
    const ly = y - this.minY;
    const sy = ly >> 4;
    const idx = ((ly & 15) * 16 + (z & 15)) * 16 + (x & 15);
    const sec = col.sections[sy] ?? null;
    const prev = sec ? sec[idx]! : 0;
    if (sec || state) {
      const nextSec = putBlockState(sec, idx, state);
      col.sections[sy] = nextSec;
      if (nextSec !== sec && this.columns === this.trackedColumns) {
        const dSec = (nextSec ? 1 : 0) - (sec ? 1 : 0);
        const dBytes = (nextSec ? nextSec.byteLength : 0) - (sec ? sec.byteLength : 0);
        this.trackedColumns.adjustSectionDelta(World.key(cx, cz), dSec, dBytes);
      }
    }
    if (state !== 0) col.uniqueStates?.add(state);
    const becomesAir = this.registry.isAirState(state);
    const pk = World.posKey(x, y, z);
    if (becomesAir) {
      this.removeBlockEntityAtKey(pk, true);
    } else {
      const info = this.registry.info(state);
      const prevInfo = this.registry.info(prev);
      const baseFam = (n: string) => n.replace(/^minecraft:/, '').replace(/_active$|^lit_/, '');
      const familyChanged = !this.registry.sameBlockFamily(prev, state) && baseFam(prevInfo.name) !== baseFam(info.name);
      if (familyChanged) {
        this.removeBlockEntityAtKey(pk, true);
      }
      if (isVanillaTeBlock(info.name)) {
        this.ensurePlaceholderBlockEntity(x, y, z, 'minecraft:' + info.name.replace(/^minecraft:/, ''));
      }
    }
    if (!this.registry.isAirState(prev) && becomesAir) {
      const nextCount = (this.airTransitions.get(pk) ?? 0) + 1;
      const isNew = !this.airTransitions.has(pk);
      this.airTransitions.set(pk, nextCount);
      if (isNew) {
        const ck = World.key(cx, cz);
        let s = this.chunkAirTransitions.get(ck);
        if (!s) { s = new Set(); this.chunkAirTransitions.set(ck, s); }
        s.add(pk);
        if (this.airTransitions.size > 8192) {
          const oldest = this.airTransitions.keys().next().value;
          if (oldest !== undefined) {
            this.airTransitions.delete(oldest);
            const c1 = oldest.indexOf(','), c2 = oldest.lastIndexOf(',');
            const ock = World.key(Number(oldest.slice(0, c1)) >> 4, Number(oldest.slice(c2 + 1)) >> 4);
            const os = this.chunkAirTransitions.get(ock);
            if (os) {
              os.delete(oldest);
              if (os.size === 0) this.chunkAirTransitions.delete(ock);
            }
          }
        }
      }
    }
    return true;
  }

  applyBlockChanges(changes: [number, number, number, number][]) {
    const applied: [number, number, number, number][] = [];
    for (const c of changes) if (this.setBlock(c[0], c[1], c[2], c[3])) applied.push(c);
    if (applied.length) this.emit('blocks', applied);
    return applied.length;
  }

  /** Release everything (dimension change / disconnect). */
  clear() {
    this.columns.clear();
    this.unloaded.clear();
    this.errored.clear();
    this.blockEntities.clear();
    this.chunkBlockEntities.clear();
    this.knownTeBlockRegs.clear();
    this.airTransitions.clear();
    this.chunkAirTransitions.clear();
  }

  stats() {
    if (this.columns === this.trackedColumns) {
      return {
        columns: this.trackedColumns.size,
        sections: this.trackedColumns.totalSections,
        bytes: this.trackedColumns.totalBytes,
      };
    }
    let sections = 0, bytes = 0;
    for (const c of this.columns.values()) for (const s of c.sections) if (s) { sections++; bytes += s.byteLength; }
    return { columns: this.columns.size, sections, bytes };
  }
}
