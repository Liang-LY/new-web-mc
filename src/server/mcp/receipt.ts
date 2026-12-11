import type { Instance } from '../instance/instance.js';
import { sleep } from '../instance/instance.js';
import type { EntityView, Vec3 } from '../../shared/types.js';
import { simplifyNbt } from './nbt.js';
import { modAdapters } from '../mods/index.js';

const NOISE_WINDOW_MS = 3000;
const NOISE_THRESHOLD = 3;
const EXPIRY_BUCKET_MS = 250;

/**
 * Zero-wait 3-second sliding-window coordinate frequency tracker.
 * Coordinates updated >= 3 times within 3s (e.g. conduits/hoppers/ME buses) are classified
 * as ambient noise so ActionReceipt excludes background churn without sleeping before actions.
 */
export class RollingNoiseTracker {
  private buckets = new Map<string, number[]>();
  private expiry: Array<{ end: number; keys: Set<string> }> = [];
  private byChunk = new Map<string, Set<string>>();
  private keyChunk = new Map<string, string>();
  private cleanups: (() => void)[] = [];

  constructor(private inst: Instance) {
    const onBlocks = (changes: [number, number, number, number][]) => {
      const now = Date.now();
      for (const [x, y, z] of changes) this.record(`${x},${y},${z}`, now, x >> 4, z >> 4);
    };
    const onTe = (x: number, y: number, z: number) => {
      this.record(`${x},${y},${z}`, Date.now(), x >> 4, z >> 4);
    };
    const onUnload = (cx: number, cz: number) => {
      const ck = `${cx},${cz}`;
      const s = this.byChunk.get(ck);
      if (!s) return;
      for (const k of s) {
        this.buckets.delete(k);
        this.keyChunk.delete(k);
      }
      this.byChunk.delete(ck);
    };
    const onReset = () => {
      this.buckets.clear();
      this.expiry = [];
      this.byChunk.clear();
      this.keyChunk.clear();
    };

    inst.on('blocks', onBlocks);
    inst.on('blockentity', onTe);
    inst.on('unload', onUnload);
    inst.on('world.reset', onReset);

    this.cleanups.push(
      () => inst.off('blocks', onBlocks),
      () => inst.off('blockentity', onTe),
      () => inst.off('unload', onUnload),
      () => inst.off('world.reset', onReset),
    );
  }

  private removeKey(posKey: string) {
    this.buckets.delete(posKey);
    const ck = this.keyChunk.get(posKey);
    if (ck !== undefined) {
      this.keyChunk.delete(posKey);
      const s = this.byChunk.get(ck);
      if (s) {
        s.delete(posKey);
        if (s.size === 0) this.byChunk.delete(ck);
      }
    }
  }

  record(posKey: string, now = Date.now(), cx?: number, cz?: number) {
    this.evictExpired(now);
    const end = (Math.floor(now / EXPIRY_BUCKET_MS) + 1) * EXPIRY_BUCKET_MS;
    let batch = this.expiry.at(-1);
    if (!batch || batch.end !== end) {
      batch = { end, keys: new Set() };
      this.expiry.push(batch);
    }
    batch.keys.add(posKey);
    let arr = this.buckets.get(posKey);
    if (!arr) {
      arr = [];
      this.buckets.set(posKey, arr);
      let ck: string;
      if (cx !== undefined && cz !== undefined) {
        ck = `${cx},${cz}`;
      } else {
        const c1 = posKey.indexOf(',');
        const c2 = posKey.lastIndexOf(',');
        const px = Number(posKey.slice(0, c1));
        const pz = Number(posKey.slice(c2 + 1));
        ck = `${px >> 4},${pz >> 4}`;
      }
      this.keyChunk.set(posKey, ck);
      let s = this.byChunk.get(ck);
      if (!s) {
        s = new Set();
        this.byChunk.set(ck, s);
      }
      s.add(posKey);
    }
    // Only the latest three updates can affect the threshold.
    if (arr.length === NOISE_THRESHOLD) arr.shift();
    arr.push(now);
  }

  isNoisy(posKey: string, now = Date.now()): boolean {
    this.evictExpired(now);
    const arr = this.buckets.get(posKey);
    return !!arr && arr.length === NOISE_THRESHOLD && arr[0]! >= now - NOISE_WINDOW_MS;
  }

  private evictExpired(now: number) {
    const cutoff = now - NOISE_WINDOW_MS;
    while (this.expiry.length && this.expiry[0]!.end <= cutoff) {
      for (const key of this.expiry.shift()!.keys) {
        const times = this.buckets.get(key);
        if (times && times[times.length - 1]! < cutoff) this.removeKey(key);
      }
    }
  }

  dispose() {
    for (const fn of this.cleanups) fn();
    this.cleanups = [];
    this.buckets.clear();
    this.expiry = [];
    this.byChunk.clear();
    this.keyChunk.clear();
  }
}

export interface ReceiptDiff {
  windowMs: number;
  blockChanges: { x: number; y: number; z: number; state: number; reg: string; name: string }[];
  teUpdates: { x: number; y: number; z: number; id: string | null; nbt: unknown }[];
  entitySpawns: { id: number; kind: EntityView['kind']; type: string; pos: Vec3; item?: string }[];
  entityDestroys: number[];
  collects: { collectedEntityId: number; collectorEntityId: number; count: number }[];
  invChanges: { slot: number; reg: string | null; count: number }[];
  windowEvents: { kind: 'open' | 'close'; windowId: number; type?: string; title?: string }[];
  chat: { kind: string; text: string }[];
  actionBar: string | null;
  damageTaken: number;
  outOfCone: { blockChanges: number; teUpdates: number; entitySpawns: number; filteredNoiseCoords: number };
}

export interface ReceiptWatchOptions {
  origin?: Vec3 | null;
  coneRadius?: number;
  watchCoords?: Vec3[];
  noiseCheck?: (posKey: string) => boolean;
  minWaitMs?: number;
  maxWaitMs?: number;
  tailWaitMs?: number;
}

function manhattan(a: Vec3, b: Vec3) {
  return Math.abs(Math.floor(a.x) - Math.floor(b.x)) + Math.abs(Math.floor(a.y) - Math.floor(b.y)) + Math.abs(Math.floor(a.z) - Math.floor(b.z));
}

function invSnapshot(inst: Instance): Map<number, { key: string; reg: string; count: number }> {
  const m = new Map<number, { key: string; reg: string; count: number }>();
  for (let i = 0; i < inst.inv.player.length; i++) {
    const s = inst.inv.player[i];
    if (!s) continue;
    const reg = inst.items.info(s.id, s.damage).name;
    m.set(i, { key: `${s.id}:${s.damage}:${s.nbtHash ?? ''}`, reg, count: s.count });
  }
  return m;
}

export async function runWithReceipt<T>(
  inst: Instance,
  signal: AbortSignal,
  opts: ReceiptWatchOptions,
  fn: () => Promise<T>,
): Promise<{ result: T; receipt: ReceiptDiff }> {
  const startedAt = Date.now();
  const origin = opts.origin ?? { ...inst.phys.pos };
  const coneRadius = opts.coneRadius ?? 4;
  const watchSet = new Set((opts.watchCoords ?? []).map((c) => `${Math.floor(c.x)},${Math.floor(c.y)},${Math.floor(c.z)}`));
  const inCone = (pos: Vec3) => {
    const k = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
    if (watchSet.has(k)) return true;
    return manhattan(pos, origin) <= coneRadius || manhattan(pos, inst.phys.pos) <= coneRadius;
  };
  const isTargeted = (pos: Vec3) => {
    const k = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
    return watchSet.has(k) || (!!opts.origin && manhattan(pos, opts.origin) <= 1);
  };

  const beforeInv = invSnapshot(inst);
  const beforeWindowId = inst.inv.open?.windowId ?? null;
  const beforeWindowGen = inst.inv.open?.gen ?? null;
  const beforeNear = new Map<string, number | undefined>();
  const ox = Math.floor(origin.x), oy = Math.floor(origin.y), oz = Math.floor(origin.z);
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dz = -1; dz <= 1; dz++) {
        const bx = ox + dx, by = oy + dy, bz = oz + dz;
        beforeNear.set(`${bx},${by},${bz}`, inst.world.getState(bx, by, bz));
      }
    }
  }

  const blockChanges: ReceiptDiff['blockChanges'] = [];
  const seenBlockCoords = new Set<string>();
  const seenBlockStates = new Set<string>();
  const teUpdates: ReceiptDiff['teUpdates'] = [];
  const entitySpawns: ReceiptDiff['entitySpawns'] = [];
  const entityDestroys: number[] = [];
  const collects: ReceiptDiff['collects'] = [];
  const windowEvents: ReceiptDiff['windowEvents'] = [];
  const chat: ReceiptDiff['chat'] = [];
  let actionBar: string | null = null;
  let damageTaken = 0;
  const outOfCone = { blockChanges: 0, teUpdates: 0, entitySpawns: 0, filteredNoiseCoords: 0 };
  let anchorAt = 0;
  const markAnchor = () => { if (!anchorAt) anchorAt = Date.now(); };

  const onBlock = (x: number, y: number, z: number, state: number) => {
    const pk = `${x},${y},${z}`;
    const p = { x, y, z };
    if (!inCone(p)) { outOfCone.blockChanges++; return; }
    if (!isTargeted(p) && opts.noiseCheck?.(pk)) { outOfCone.filteredNoiseCoords++; return; }
    if (!seenBlockCoords.has(pk) && beforeNear.has(pk) && beforeNear.get(pk) === state) return;
    const sk = `${pk}|${state}`;
    if (seenBlockStates.has(sk)) return;
    seenBlockCoords.add(pk);
    seenBlockStates.add(sk);
    const info = inst.blocks.info(state);
    const reg = info.name.includes(':') ? info.name : `minecraft:${info.name}`;
    let adName: string | undefined;
    if (reg.includes(':') && !reg.startsWith('minecraft:')) {
      const te = inst.world.getBlockEntity(x, y, z) ?? null;
      const loadedMods = inst.loadedModIdSet();
      const modState = inst.modState.getBlockState(
        { dim: inst.world.dimension, pos: { x, y, z }, reg, meta: info.meta, mcVersion: inst.mcVersion },
        te,
        loadedMods,
      );
      adName = modAdapters.resolveName(reg, info.meta, te, inst.items.names?.lang ?? new Map(), loadedMods, inst.mcVersion, modState)?.name;
    }
    const rawName = adName ?? inst.items.names?.blockInfo(info.name, info.meta)?.name ?? info.displayName;
    const locName = rawName.replace(/§./gu, '');
    blockChanges.push({ x, y, z, state, reg, name: locName });
    markAnchor();
  };

  const onBlockEntity = (x: number, y: number, z: number, rec: { id: string | null; nbt: unknown } | null) => {
    const pk = `${x},${y},${z}`;
    const p = { x, y, z };
    if (!inCone(p)) { outOfCone.teUpdates++; return; }
    if (!isTargeted(p) && opts.noiseCheck?.(pk)) { outOfCone.filteredNoiseCoords++; return; }
    teUpdates.push({ x, y, z, id: rec?.id ?? null, nbt: rec ? simplifyNbt(rec.nbt, { maxDepth: 3, maxKeys: 16, maxArray: 16 }) : null });
    markAnchor();
  };

  const spawnById = new Map<number, ReceiptDiff['entitySpawns'][number]>();
  const onEntities = (up: EntityView[], rm: number[]) => {
    for (const u of up) {
      const existing = spawnById.get(u.id);
      if (existing) {
        existing.kind = u.kind;
        existing.type = u.type;
        if (u.item?.name) existing.item = u.item.name;
        continue;
      }
      if (inCone(u.pos)) {
        const entry: ReceiptDiff['entitySpawns'][number] = {
          id: u.id,
          kind: u.kind,
          type: u.type,
          pos: { ...u.pos },
          ...(u.item?.name ? { item: u.item.name } : {}),
        };
        spawnById.set(u.id, entry);
        entitySpawns.push(entry);
        markAnchor();
      } else {
        outOfCone.entitySpawns++;
      }
    }
    for (const r of rm) entityDestroys.push(r);
  };

  const onCollect = (collectedEntityId: number, collectorEntityId: number, count: number) => {
    collects.push({ collectedEntityId, collectorEntityId, count });
    markAnchor();
  };

  let curWinId = beforeWindowId;
  let curWinGen = beforeWindowGen;
  const onInventory = () => {
    const w = inst.inv.open;
    if (w && (w.windowId !== curWinId || w.gen !== curWinGen)) {
      curWinId = w.windowId; curWinGen = w.gen;
      windowEvents.push({ kind: 'open', windowId: w.windowId, type: w.type, title: w.title.replace(/§./gu, '') });
      markAnchor();
    } else if (!w && curWinId !== null) {
      windowEvents.push({ kind: 'close', windowId: curWinId });
      curWinId = null; curWinGen = null;
      markAnchor();
    }
  };

  const onChat = (line: { kind: string; text: string }) => {
    if (line.kind !== 'sent') { chat.push({ kind: line.kind, text: line.text }); markAnchor(); }
  };
  const onActionBar = (a: { text: string }) => { actionBar = a.text; markAnchor(); };
  const onDamage = (amt: number) => { damageTaken += Math.round(amt * 100) / 100; markAnchor(); };

  inst.on('blockchange', onBlock);
  inst.on('blockentity', onBlockEntity);
  inst.on('entities', onEntities);
  inst.on('collect', onCollect);
  inst.on('inventory', onInventory);
  inst.on('chatline', onChat);
  inst.on('actionbar', onActionBar);
  inst.on('damage', onDamage);

  try {
    const result = await fn();
    const minWait = opts.minWaitMs ?? 0;
    const maxWait = opts.maxWaitMs ?? 0;
    const tailWait = opts.tailWaitMs ?? 100;
    const actionDoneAt = Date.now();
    if (maxWait > 0) {
      while (!signal.aborted) {
        const elapsed = Date.now() - actionDoneAt;
        if (elapsed >= maxWait) break;
        if (elapsed >= minWait && anchorAt && Date.now() - anchorAt >= tailWait) break;
        await sleep(30, signal);
      }
    }
    const afterInv = invSnapshot(inst);
    const invChanges: ReceiptDiff['invChanges'] = [];
    for (let i = 0; i < inst.inv.player.length; i++) {
      const b = beforeInv.get(i), a = afterInv.get(i);
      if (b?.key !== a?.key || b?.count !== a?.count) {
        invChanges.push({ slot: i, reg: a?.reg ?? null, count: a?.count ?? 0 });
      }
    }
    return {
      result,
      receipt: {
        windowMs: Date.now() - startedAt,
        blockChanges: blockChanges.slice(0, 32),
        teUpdates: teUpdates.slice(0, 24),
        entitySpawns: entitySpawns.slice(0, 24),
        entityDestroys: entityDestroys.slice(0, 32),
        collects: collects.slice(0, 16),
        invChanges: invChanges.slice(0, 24),
        windowEvents,
        chat: chat.slice(-10),
        actionBar,
        damageTaken,
        outOfCone,
      },
    };
  } finally {
    inst.off('blockchange', onBlock);
    inst.off('blockentity', onBlockEntity);
    inst.off('entities', onEntities);
    inst.off('collect', onCollect);
    inst.off('inventory', onInventory);
    inst.off('chatline', onChat);
    inst.off('actionbar', onActionBar);
    inst.off('damage', onDamage);
  }
}
