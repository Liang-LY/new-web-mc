import type { Instance } from '../instance/instance.js';
import { REACH } from '../instance/instance.js';
import type { Manager } from '../instance/manager.js';
import type { ResourceLibrary, Profile } from '../resources/library.js';
import { NameResolver, type NameHow } from '../resources/names.js';
import { HOSTILE_MOBS, type BlockInfo, type ItemRegistry } from '../world/blocks.js';
import { World, type BlockEntityRecord } from '../world/world.js';
import type { InvSlot } from '../inventory/slots.js';
import { versionSpecOf } from '../../shared/versions.js';
import type { Vec3 } from '../../shared/types.js';
import type { McpCoordinator } from './control.js';
import { isSystemChannel } from '../inventory/machines.js';
import type { KnowledgeStore } from './knowledge.js';
import { computeModListHash } from './knowledge.js';
import { simplifyNbt } from './nbt.js';
import { modAdapters } from '../mods/index.js';

export interface McpDeps {
  mgr: Manager;
  library: ResourceLibrary;
  mcp: McpCoordinator;
  knowledge: KnowledgeStore;
}

const resolvers = new WeakMap<Map<string, string>, NameResolver>();
function resolverFor(prof: Profile): NameResolver {
  let r = resolvers.get(prof.lang);
  if (!r) resolvers.set(prof.lang, (r = new NameResolver(prof.lang, prof.matcher)));
  return r;
}

const enResolvers = new WeakMap<Map<string, string>, NameResolver>();
function enResolverFor(prof: Profile): NameResolver {
  let r = enResolvers.get(prof.enLang);
  if (!r) enResolvers.set(prof.enLang, (r = new NameResolver(prof.enLang, null)));
  return r;
}

export const stripMcFormatting = (s: string) => (s.indexOf('§') >= 0 ? s.replace(/§./gu, '') : s);

export const WORLD_HORIZONTAL_LIMIT = 30_000_000;

function checkWorldPosition(pos: Vec3) {
  if (!(Math.abs(pos.x) <= WORLD_HORIZONTAL_LIMIT && Math.abs(pos.z) <= WORLD_HORIZONTAL_LIMIT && Number.isFinite(pos.y))) {
    throw new Error('世界坐标越界，x、z 须在 ±30000000 内且 y 须为有限数值');
  }
}

export function canonicalBlockReg(name: string): string {
  if (!name) return 'minecraft:air';
  return name.includes(':') ? name : `minecraft:${name}`;
}

export function resolveItemMeta(inst: Instance, prof: Profile, s: NonNullable<InvSlot>, includeNbt: boolean) {
  const info = inst.items.info(s.id, s.damage);
  const reg = canonicalBlockReg(info.name);
  const r = resolverFor(prof);
  let name = info.displayName;
  let nameHow: NameHow | 'adapter' | 'vanilla' | 'none' = 'none';
  if (reg.startsWith('minecraft:')) {
    const t = r.vanillaItem(reg.slice(10), s.damage);
    if (t) { name = t; nameHow = 'lang'; }
    else nameHow = 'vanilla';
  } else if (!reg.startsWith('unknown:')) {
    const ad = modAdapters.resolveName(reg, s.damage, s.nbt ? { id: null, nbt: s.nbt } : null, prof.lang, inst.loadedModIdSet(), inst.mcVersion);
    if (ad) {
      name = ad.name;
      nameHow = 'adapter';
    } else {
      const isBlk = inst.items.isBlock(info.name);
      const m = r.modInfo(info.name, isBlk ? 'block' : 'item', s.damage);
      if (m) { name = m.name; nameHow = m.how; }
    }
  }
  const dur = inst.inv.durabilityOf?.(s);
  const isGuess = nameHow !== 'adapter' && (info.guess || nameHow === 'guess');
  return {
    id: s.id,
    meta: s.damage,
    reg: info.name,
    name: stripMcFormatting(name),
    nameHow,
    count: s.count,
    nbtHash: s.nbtHash,
    ...(s.nbtSummary ? { nbtSummary: s.nbtSummary } : {}),
    ...(dur ? { durability: dur } : {}),
    ...(isGuess ? { guess: true } : {}),
    ...(includeNbt && s.nbt ? { nbt: simplifyNbt(s.nbt) } : {}),
  };
}

export function resolveBlockDetail(
  deps: McpDeps,
  inst: Instance,
  prof: Profile,
  pos: Vec3,
  opts?: { includeSubBoxes?: boolean },
) {
  const bx = Math.floor(pos.x), by = Math.floor(pos.y), bz = Math.floor(pos.z);
  const st = inst.world.getState(bx, by, bz);
  if (st === undefined) {
    return { pos: { x: bx, y: by, z: bz }, loaded: false };
  }
  const info = inst.blocks.info(st);
  const reg = canonicalBlockReg(info.name);
  const isAir = inst.blocks.isAirState(st);
  const r = resolverFor(prof);
  const te = isAir ? null : (inst.world.getBlockEntity(bx, by, bz) ?? null);
  const loadedMods = inst.loadedModIdSet();
  const modState = isAir
    ? null
    : inst.modState.getBlockState(
        { dim: inst.world.dimension, pos: { x: bx, y: by, z: bz }, reg, meta: info.meta, mcVersion: inst.mcVersion },
        te,
        loadedMods,
      );
  let name = info.displayName;
  let nameHow: NameHow | 'adapter' | 'vanilla' | 'none' = 'none';
  if (reg.startsWith('minecraft:')) {
    const t = r.vanillaBlock(reg.slice(10), info.meta);
    if (t) { name = t; nameHow = 'lang'; }
    else nameHow = 'vanilla';
  } else if (!reg.startsWith('unknown:')) {
    const ad = modAdapters.resolveName(reg, info.meta, te, prof.lang, loadedMods, inst.mcVersion, modState);
    if (ad) {
      name = ad.name;
      nameHow = 'adapter';
    } else {
      const m = r.blockInfo(reg, info.meta);
      if (m) { name = m.name; nameHow = m.how; }
    }
  }
  const subBoxes = isAir ? null : modAdapters.subBoxesFor(reg, info.meta, loadedMods, inst.mcVersion, modState);
  const modHash = computeModListHash(inst.fmlMods());
  const knowledgeMatches = isAir
    ? []
    : deps.knowledge
        .list(modHash)
        .filter((k) => k.kind === 'block_machine' && k.reg === reg && (k.meta === null || k.meta === info.meta))
        .slice(0, 5);
  return {
    pos: { x: bx, y: by, z: bz },
    loaded: true,
    state: st,
    id: info.id,
    meta: info.meta,
    reg,
    name: stripMcFormatting(name),
    nameHow,
    ...(nameHow === 'guess' ? { guess: true } : {}),
    collision: info.collision,
    collisionSource: info.collisionSource,
    ...(subBoxes?.length && (info.collisionSource === 'assumed' || opts?.includeSubBoxes === false) ? { hasSubBoxes: true } : {}),
    fluid: info.fluid,
    diggable: info.diggable,
    climbable: info.climbable,
    ...(info.boxes.length ? { boxes: info.boxes } : {}),
    ...(opts?.includeSubBoxes !== false && subBoxes?.length ? { subBoxes } : {}),
    ...(modState ? { modState } : {}),
    tileEntity: te ? { id: te.id, nbt: simplifyNbt(te.nbt) } : null,
    ...(!isAir && !te && inst.world.isKnownTeBlock(bx, by, bz) ? { suspectedTileEntity: true } : {}),
    ...(knowledgeMatches.length ? { knowledge: knowledgeMatches } : {}),
  };
}

export function observeSnapshot(
  deps: McpDeps,
  args: { instanceId?: string | null; entityRadius?: number; maxEntities?: number; maxChat?: number; includeNbt?: boolean; includeRecentActions?: boolean; recentActionsLimit?: number },
) {
  let targetId = args.instanceId?.trim() || undefined;
  let autoSelectedInstance = false;
  let availableInstances: Array<{ id: string; name: string; mcVersion: string; adapter: string; conn: string; locked: boolean }> | undefined;

  if (!targetId) {
    const all = [...deps.mgr.entries.values()].map((en) => {
      const id = en.inst.config.id;
      const st = deps.mcp.stateView(id);
      return {
        id,
        name: en.inst.config.name,
        mcVersion: en.inst.mcVersion,
        adapter: en.inst.config.adapter,
        conn: en.inst.conn,
        locked: st.locked,
      };
    });
    if (all.length === 0) {
      return {
        needInstanceId: true,
        instances: [],
        hint: '当前尚未配置任何 Minecraft 实例，请先在网页控制台创建并连接实例。',
      };
    }
    const ready = all.filter((x) => x.conn === 'ready');
    if (all.length === 1) {
      targetId = all[0]!.id;
      autoSelectedInstance = true;
    } else if (ready.length === 1) {
      targetId = ready[0]!.id;
      autoSelectedInstance = true;
      availableInstances = all;
    } else {
      return {
        needInstanceId: true,
        instances: all,
        hint: ready.length > 1
          ? '当前有多个已就绪实例，请从 instances 中选择目标 instanceId 再次调用。'
          : '当前有多个未就绪实例，请先在网页控制台连接目标实例，再传入 instanceId 调用。',
      };
    }
  }

  const e = deps.mgr.get(targetId);
  const inst = e.inst;
  deps.mcp.attachInstance(inst);
  const prof = deps.library.profileFor(targetId);
  const spec = versionSpecOf(inst.mcVersion);
  const includeNbt = args.includeNbt !== false;

  const fmtSlot = (slotIdx: number, s: InvSlot) =>
    s ? { slot: slotIdx, ...resolveItemMeta(inst, prof, s, includeNbt) } : null;

  const armor = [5, 6, 7, 8].map((i) => fmtSlot(i, inst.inv.player[i] ?? null)).filter(Boolean);
  const hotbar = [0, 1, 2, 3, 4, 5, 6, 7, 8].map((h) => ({
    hotbar: h,
    slot: 36 + h,
    item: inst.inv.player[36 + h] ? resolveItemMeta(inst, prof, inst.inv.player[36 + h]!, includeNbt) : null,
  }));
  const main = [];
  for (let i = 9; i <= 35; i++) {
    const it = fmtSlot(i, inst.inv.player[i] ?? null);
    if (it) main.push(it);
  }
  const offhand = spec.hasOffhand && inst.inv.player[45] ? resolveItemMeta(inst, prof, inst.inv.player[45]!, includeNbt) : null;

  const radius = Math.min(Math.max(args.entityRadius ?? 24, 1), 64);
  const maxEntities = Math.min(Math.max(args.maxEntities ?? 30, 1), 100);
  const ppos = inst.phys.pos;
  const entities = [...inst.entities.values()]
    .map((ent) => {
      const dist = Math.hypot(ent.pos.x - ppos.x, ent.pos.y - ppos.y, ent.pos.z - ppos.z);
      return { ent, dist };
    })
    .filter((x) => x.dist <= radius)
    .sort((a, b) => a.dist - b.dist)
    .slice(0, maxEntities)
    .map(({ ent, dist }) => ({
      id: ent.id,
      kind: ent.kind,
      type: ent.type,
      ...(ent.name ? { name: stripMcFormatting(ent.name) } : {}),
      pos: { x: +ent.pos.x.toFixed(2), y: +ent.pos.y.toFixed(2), z: +ent.pos.z.toFixed(2) },
      dist: +dist.toFixed(2),
      hostility:
        ent.kind === 'player'
          ? 'player'
          : HOSTILE_MOBS.has(ent.type)
            ? 'vanilla_hostile'
            : inst.observedHostileTypes.has(ent.type)
              ? 'observed_hostile'
              : ent.kind === 'mob'
                ? 'neutral_or_unknown'
                : 'non_mob',
      ...(ent.item ? { item: { id: ent.item.id, meta: ent.item.damage, count: ent.item.count, ...(ent.item.name ? { name: stripMcFormatting(ent.item.name) } : {}), nbtHash: ent.item.nbtHash, nbtSummary: ent.item.nbtSummary } } : {}),
    }));

  const maxChat = Math.min(Math.max(args.maxChat ?? 10, 0), 50);
  const rawCtl = deps.mcp.stateView(inst.config.id);
  const { recentActions = [], ...ctlSummary } = rawCtl;
  const actionLimit = Math.min(Math.max(args.recentActionsLimit ?? 12, 1), 40);
  const recentFiltered = args.includeRecentActions
    ? recentActions.filter((a, idx) => !(idx === recentActions.length - 1 && a.tool === 'observe_snapshot' && a.status === 'running')).slice(-actionLimit)
    : undefined;
  return {
    ...(autoSelectedInstance ? { autoSelectedInstance: true } : {}),
    ...(availableInstances ? { availableInstances } : {}),
    instance: {
      id: inst.config.id,
      name: inst.config.name,
      host: inst.config.host,
      port: inst.config.port,
      mcVersion: inst.mcVersion,
      adapter: inst.config.adapter,
      conn: inst.conn,
      connDetail: inst.connDetail,
      loadingStage: inst.loadingStage,
      serverBrand: inst.serverBrand,
      forge: inst.forgeInfo,
    },
    capabilities: spec,
    control: {
      ...ctlSummary,
      recentActionsCount: recentActions.length,
      ...(recentFiltered ? { recentActions: recentFiltered } : {}),
    },
    taskRuntime: deps.mgr.runtimeView(inst.config.id),
    player: inst.spawned
      ? {
          pos: { x: +ppos.x.toFixed(3), y: +ppos.y.toFixed(3), z: +ppos.z.toFixed(3) },
          yaw: +inst.phys.yaw.toFixed(1),
          pitch: +inst.phys.pitch.toFixed(1),
          onGround: inst.phys.onGround,
          health: inst.health,
          food: inst.food,
          dimension: inst.world.dimension,
          gameMode: inst.gameMode,
          allowFlying: inst.allowFlying,
          flying: !!inst.phys.flying,
          flyingSpeed: inst.flyingSpeed,
          xpLevel: inst.xpLevel,
          dayTime: inst.dayTime,
          moveBlocked: inst.moveBlocked,
          moveBlockedDetail: inst.moveBlockedDetail,
        }
      : null,
    inventory: {
      synced: inst.inv.playerSynced,
      needsResync: inst.inv.playerNeedsResync,
      heldSlot: inst.inv.heldSlot,
      cursor: inst.inv.cursor ? resolveItemMeta(inst, prof, inst.inv.cursor, includeNbt) : null,
      armor,
      ...(spec.hasOffhand ? { offhand } : {}),
      hotbar,
      main,
      openWindow: inst.inv.open
        ? {
            windowId: inst.inv.open.windowId,
            gen: inst.inv.open.gen,
            type: inst.inv.open.type,
            title: stripMcFormatting(inst.inv.open.title),
            containerSlots: inst.inv.open.containerSlots,
            origin: inst.inv.open.origin,
            modData: inst.inv.open.machine.mod,
          }
        : null,
    },
    entities,
    chat: maxChat > 0 ? inst.chatLog.slice(-maxChat).map((l) => ({ t: l.t, kind: l.kind, text: l.text })) : [],
    actionBar: inst.actionBar && Date.now() - inst.actionBar.t < 10_000 ? inst.actionBar.text : null,
    worldStats: inst.world.stats(),
    blockEntityCount: inst.world.blockEntities.size,
  };
}

interface ScanMatch extends Vec3 {
  d2: number;
  reg: string;
  name: string;
  meta: number;
  teId: string | null;
}

function compareLocations(d2: number, x: number, y: number, z: number, other: ScanMatch) {
  return d2 - other.d2 || x - other.x || y - other.y || z - other.z;
}

const compareMatches = (a: ScanMatch, b: ScanMatch) => compareLocations(a.d2, a.x, a.y, a.z, b);

/** Root is the worst retained match, including the coordinate tie-break. */
function retainScanMatch(heap: ScanMatch[], limit: number, d2: number, x: number, y: number, z: number,
                         reg: string, name: string, meta: number, teId: string | null) {
  const full = heap.length >= limit;
  if (full && compareLocations(d2, x, y, z, heap[0]!) >= 0) return;
  const match: ScanMatch = { x, y, z, d2, reg, name, meta, teId };
  let i = full ? 0 : heap.length;
  if (full) {
    while (2 * i + 1 < heap.length) {
      let child = 2 * i + 1;
      if (child + 1 < heap.length && compareMatches(heap[child + 1]!, heap[child]!) > 0) child++;
      if (compareMatches(match, heap[child]!) >= 0) break;
      heap[i] = heap[child]!;
      i = child;
    }
  } else {
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (compareMatches(heap[parent]!, match) >= 0) break;
      heap[i] = heap[parent]!;
      i = parent;
    }
  }
  heap[i] = match;
}

export function inspectWorld(
  deps: McpDeps,
  args: {
    instanceId: string;
    mode: 'block' | 'raycast' | 'scan' | 'surface';
    pos?: Vec3;
    center?: Vec3;
    positions?: Vec3[];
    radius?: number;
    blocks?: string[];
    hasTileEntity?: boolean;
    maxResults?: number;
    includeSummary?: boolean;
    includeSubBoxes?: boolean;
    yaw?: number;
    pitch?: number;
    maxDistance?: number;
  },
) {
  const { inst } = deps.mgr.get(args.instanceId);
  const prof = deps.library.profileFor(args.instanceId);

  if (args.mode === 'block') {
    if (args.positions?.length) {
      args.positions.forEach(checkWorldPosition);
      const includeSubBoxes = args.includeSubBoxes ?? (args.positions.length <= 4);
      return { blocks: args.positions.map((p) => resolveBlockDetail(deps, inst, prof, p, { includeSubBoxes })) };
    }
    const targetPos = args.pos ?? args.center;
    if (!targetPos) throw new Error('mode="block" 需要提供 pos 或 positions 坐标');
    checkWorldPosition(targetPos);
    return resolveBlockDetail(deps, inst, prof, targetPos, { includeSubBoxes: args.includeSubBoxes ?? true });
  }

  if (args.mode === 'raycast') {
    if (!inst.spawned) throw new Error('角色尚未出生，无法执行视线射线检测');
    checkWorldPosition(inst.phys.pos);
    const yawDeg = args.yaw ?? inst.phys.yaw;
    const pitchDeg = args.pitch ?? inst.phys.pitch;
    const yaw = (yawDeg * Math.PI) / 180;
    const pitch = (pitchDeg * Math.PI) / 180;
    const dx = -Math.sin(yaw) * Math.cos(pitch);
    const dy = -Math.sin(pitch);
    const dz = Math.cos(yaw) * Math.cos(pitch);
    const eyeY = inst.phys.pos.y + inst.eyeHeight(inst.isSneaking());
    const ox = inst.phys.pos.x, oy = eyeY, oz = inst.phys.pos.z;
    const maxDist = Math.min(Math.max(args.maxDistance ?? 6, 1), 32);

    let x = Math.floor(ox), y = Math.floor(oy), z = Math.floor(oz);
    const stepX = dx > 0 ? 1 : -1, stepY = dy > 0 ? 1 : -1, stepZ = dz > 0 ? 1 : -1;
    const tDeltaX = dx === 0 ? Infinity : Math.abs(1 / dx);
    const tDeltaY = dy === 0 ? Infinity : Math.abs(1 / dy);
    const tDeltaZ = dz === 0 ? Infinity : Math.abs(1 / dz);
    let tMaxX = dx === 0 ? Infinity : ((dx > 0 ? x + 1 - ox : ox - x) * tDeltaX);
    let tMaxY = dy === 0 ? Infinity : ((dy > 0 ? y + 1 - oy : oy - y) * tDeltaY);
    let tMaxZ = dz === 0 ? Infinity : ((dz > 0 ? z + 1 - oz : oz - z) * tDeltaZ);
    let face = 1;
    let dist = 0;

    while (dist <= maxDist) {
      const st = inst.world.getState(x, y, z);
      if (st === undefined) {
        return { hit: false, reason: 'unloaded_chunk', dist: +dist.toFixed(2), pos: { x, y, z } };
      }
      if (st !== 0 && !inst.blocks.isAirState(st)) {
        return {
          hit: true,
          face,
          dist: +dist.toFixed(2),
          inReach: inst.distTo({ x, y, z }) <= REACH,
          block: resolveBlockDetail(deps, inst, prof, { x, y, z }),
        };
      }
      if (tMaxX < tMaxY && tMaxX < tMaxZ) {
        dist = tMaxX; tMaxX += tDeltaX; x += stepX; face = stepX > 0 ? 4 : 5;
      } else if (tMaxY < tMaxZ) {
        dist = tMaxY; tMaxY += tDeltaY; y += stepY; face = stepY > 0 ? 0 : 1;
      } else {
        dist = tMaxZ; tMaxZ += tDeltaZ; z += stepZ; face = stepZ > 0 ? 2 : 3;
      }
    }
    return { hit: false, reason: 'miss', maxDistance: maxDist };
  }

  const center = args.pos ?? args.center ?? inst.phys.pos;
  checkWorldPosition(center);
  const cx = Math.floor(center.x), cy = Math.floor(center.y), cz = Math.floor(center.z);
  if (args.mode === 'surface') {
    const radius = Math.floor(Math.min(Math.max(args.radius ?? 5, 1), 16));
    const r2Limit = radius * radius;
    const topScanY = Math.min(inst.world.maxY, Math.max(inst.world.minY, cy + 12));
    const botScanY = Math.min(topScanY, Math.max(inst.world.minY, cy - 12));
    const cols: Array<{ x: number; z: number; groundY: number; standY: number; topReg: string; flat?: boolean }> = [];
    const yGrid = new Map<string, number>();
    const unloadedCols = new Set<string>();
    const headroomBlockedCols = new Set<string>();

    const isPassable = (bx: number, by: number, bz: number): boolean => {
      const info = inst.world.getInfo(bx, by, bz);
      if (!info) return false;
      return info.collision === 'none' && !info.fluid;
    };

    const scanBand = (yHi: number, yLo: number) => {
      if (yHi < yLo) return;
      for (let dx = -radius; dx <= radius; dx++) {
        const x = cx + dx;
        if (Math.abs(x) > WORLD_HORIZONTAL_LIMIT) continue;
        for (let dz = -radius; dz <= radius; dz++) {
          const z = cz + dz;
          if (dx * dx + dz * dz > r2Limit || Math.abs(z) > WORLD_HORIZONTAL_LIMIT) continue;
          if (yGrid.has(`${x},${z}`)) continue;
          if (!inst.world.isLoadedAt(x, z)) {
            unloadedCols.add(`${x},${z}`);
            continue;
          }
          let sawBlockedSolid = false;
          for (let y = yHi; y >= yLo; y--) {
            const info = inst.world.getInfo(x, y, z);
            if (!info || inst.blocks.isAirState(info.state) || info.fluid || (info.collision !== 'full' && info.collision !== 'partial')) continue;
            if (/leaves/i.test(info.name)) continue;
            if (!isPassable(x, y + 1, z) || !isPassable(x, y + 2, z)) {
              sawBlockedSolid = true;
              continue;
            }
            const reg = canonicalBlockReg(info.name);
            yGrid.set(`${x},${z}`, y);
            headroomBlockedCols.delete(`${x},${z}`);
            cols.push({ x, z, groundY: y, standY: y + 1, topReg: reg });
            break;
          }
          if (!yGrid.has(`${x},${z}`) && sawBlockedSolid) headroomBlockedCols.add(`${x},${z}`);
        }
      }
    };

    scanBand(topScanY, botScanY);
    let usedBotY = botScanY;
    if (cols.length === 0 && botScanY > inst.world.minY) {
      usedBotY = inst.world.minY;
      scanBand(botScanY - 1, usedBotY);
    }

    let minGroundY = Infinity;
    let maxGroundY = -Infinity;
    const flatSpots: Array<{ x: number; standY: number; z: number; topReg: string }> = [];
    for (const c of cols) {
      if (c.groundY < minGroundY) minGroundY = c.groundY;
      if (c.groundY > maxGroundY) maxGroundY = c.groundY;
      const flat =
        yGrid.get(`${c.x + 1},${c.z}`) === c.groundY &&
        yGrid.get(`${c.x - 1},${c.z}`) === c.groundY &&
        yGrid.get(`${c.x},${c.z + 1}`) === c.groundY &&
        yGrid.get(`${c.x},${c.z - 1}`) === c.groundY;
      if (flat) {
        c.flat = true;
        if (flatSpots.length < 30) flatSpots.push({ x: c.x, standY: c.standY, z: c.z, topReg: c.topReg });
      }
    }
    cols.sort((a, b) => ((a.x - cx) ** 2 + (a.z - cz) ** 2) - ((b.x - cx) ** 2 + (b.z - cz) ** 2));

    const surfaceLimit = Math.floor(Math.min(Math.max(args.maxResults ?? 64, 1), 200));
    return {
      center: { x: cx, y: cy, z: cz },
      radius,
      searchYRange: [usedBotY, topScanY],
      minGroundY: cols.length ? minGroundY : null,
      maxGroundY: cols.length ? maxGroundY : null,
      totalColumns: cols.length,
      ...(unloadedCols.size > 0 ? { unloadedColumns: unloadedCols.size } : {}),
      ...(headroomBlockedCols.size > 0 ? {
        headroomBlockedColumns: headroomBlockedCols.size,
        note: cols.length === 0
          ? `检测到 ${headroomBlockedCols.size} 处实体顶面但上方净空不足 2 格（如低矮树叶/顶棚），已过滤`
          : `另有 ${headroomBlockedCols.size} 处实体顶面因上方净空不足 2 格被过滤`,
      } : {}),
      flatSpots,
      columns: cols.slice(0, surfaceLimit),
    };
  }

  // mode === 'scan'
  const radius = Math.min(Math.max(args.radius ?? 6, 1), 32);
  const maxResults = Math.floor(Math.min(Math.max(args.maxResults ?? 40, 1), 200));
  const wanted = args.blocks?.length ? new Set(args.blocks.map(canonicalBlockReg)) : null;
  const includeSummary = args.includeSummary ?? (!wanted && !args.hasTileEntity);

  const counts = new Map<string, { reg: string; name: string; count: number; nearest: Vec3; nearestD2: number; hasTe: boolean }>();
  const stateMetaCache = new Map<number, { info: BlockInfo; reg: string; isVanilla: boolean; cleanName?: string }>();
  const nearestMatches: ScanMatch[] = [];
  let totalMatches = 0;
  const r2Limit = radius * radius;
  const maxY = Math.min(inst.world.maxY, cy + radius);
  const minY = Math.max(inst.world.minY, cy - radius);
  const worldMinY = inst.world.minY;
  const dim = inst.world.dimension;
  const hasAnyTe = inst.world.blockEntities.size > 0;
  const hasAnyModState = inst.modState.size() > 0;
  const r = resolverFor(prof);
  const loadedMods = inst.loadedModIdSet();

  const resolveScanName = (
    info: BlockInfo,
    reg: string,
    isVanilla: boolean,
    x: number,
    y: number,
    z: number,
    te: BlockEntityRecord | null,
    needModState: boolean,
  ): string => {
    let name = info.displayName;
    if (isVanilla) {
      const t = r.vanillaBlock(reg.slice(10), info.meta);
      if (t) name = t;
    } else if (!reg.startsWith('unknown:')) {
      const modState = needModState
        ? inst.modState.getBlockState(
            { dim, pos: { x, y, z }, reg, meta: info.meta, mcVersion: inst.mcVersion },
            te,
            loadedMods,
          )
        : null;
      const ad = modAdapters.resolveName(reg, info.meta, te, prof.lang, loadedMods, inst.mcVersion, modState);
      if (ad) name = ad.name;
      else {
        const m = r.blockInfo(reg, info.meta);
        if (m) name = m.name;
      }
    }
    return stripMcFormatting(name) || stripMcFormatting(info.displayName);
  };

  if (minY <= maxY) {
    const minX = Math.max(cx - radius, -WORLD_HORIZONTAL_LIMIT), maxX = Math.min(cx + radius, WORLD_HORIZONTAL_LIMIT);
    const minZ = Math.max(cz - radius, -WORLD_HORIZONTAL_LIMIT), maxZ = Math.min(cz + radius, WORLD_HORIZONTAL_LIMIT);
    const minCx = minX >> 4, maxCx = maxX >> 4;
    const minCz = minZ >> 4, maxCz = maxZ >> 4;
    const minSy = (minY - worldMinY) >> 4, maxSy = (maxY - worldMinY) >> 4;

    for (let chunkX = minCx; chunkX <= maxCx; chunkX++) {
      const xStart = Math.max(minX, chunkX * 16);
      const xEnd = Math.min(maxX, chunkX * 16 + 15);
      for (let chunkZ = minCz; chunkZ <= maxCz; chunkZ++) {
        const col = inst.world.getColumn(chunkX, chunkZ);
        if (!col) continue;
        const chunkHasTe = hasAnyTe && inst.world.hasChunkBlockEntities(chunkX, chunkZ);
        const chunkHasModState = hasAnyModState && inst.modState.hasChunkStates(dim, chunkX, chunkZ);
        const zStart = Math.max(minZ, chunkZ * 16);
        const zEnd = Math.min(maxZ, chunkZ * 16 + 15);
        for (let sy = minSy; sy <= maxSy; sy++) {
          const sec = col.sections[sy];
          if (!sec) continue;
          const secBaseY = worldMinY + sy * 16;
          const yStart = Math.max(minY, secBaseY);
          const yEnd = Math.min(maxY, secBaseY + 15);
          for (let y = yStart; y <= yEnd; y++) {
            const dy = y - cy;
            const dy2 = dy * dy;
            if (dy2 > r2Limit) continue;
            const lyBase = (y - secBaseY) * 256;
            for (let z = zStart; z <= zEnd; z++) {
              const dz = z - cz;
              const dyz2 = dy2 + dz * dz;
              if (dyz2 > r2Limit) continue;
              const lzBase = lyBase + (z & 15) * 16;
              for (let x = xStart; x <= xEnd; x++) {
                const dx = x - cx;
                const d2 = dyz2 + dx * dx;
                if (d2 > r2Limit) continue;
                const st = sec[lzBase + (x & 15)]!;
                if (st === 0 || inst.blocks.isAirState(st)) continue;
                let stMeta = stateMetaCache.get(st);
                if (!stMeta) {
                  const info = inst.blocks.info(st);
                  const reg = canonicalBlockReg(info.name);
                  stMeta = { info, reg, isVanilla: reg.startsWith('minecraft:') };
                  stateMetaCache.set(st, stMeta);
                }
                const { info, reg, isVanilla } = stMeta;
                const te = chunkHasTe ? (inst.world.getBlockEntity(x, y, z) ?? null) : null;
                const hasTe = te !== null;
                const hasLocalModState = !isVanilla && chunkHasModState && inst.modState.hasBlockStateAt(dim, x, y, z);
                const canCacheName = isVanilla || (!hasTe && !hasLocalModState);
                let cleanName = canCacheName ? stMeta.cleanName : undefined;
                if (cleanName === undefined) {
                  cleanName = resolveScanName(info, reg, isVanilla, x, y, z, te, hasTe || hasLocalModState);
                  if (canCacheName) stMeta.cleanName = cleanName;
                }

                const sumKey = `${reg}|${cleanName}`;
                let entry = counts.get(sumKey);
                if (!entry) {
                  entry = { reg, name: cleanName, count: 0, nearest: { x, y, z }, nearestD2: d2, hasTe };
                  counts.set(sumKey, entry);
                }
                entry.count++;
                if (
                  d2 < entry.nearestD2 ||
                  (d2 === entry.nearestD2 && (x < entry.nearest.x || (x === entry.nearest.x && (y < entry.nearest.y || (y === entry.nearest.y && z < entry.nearest.z)))))
                ) {
                  entry.nearest = { x, y, z };
                  entry.nearestD2 = d2;
                }
                if (hasTe) entry.hasTe = true;

                const filterOk = (!wanted || wanted.has(reg) || wanted.has(info.name)) && (!args.hasTileEntity || hasTe);
                if (filterOk && (wanted || args.hasTileEntity)) {
                  totalMatches++;
                  retainScanMatch(nearestMatches, maxResults, d2, x, y, z, reg, entry.name, info.meta, te?.id ?? null);
                }
              }
            }
          }
        }
      }
    }
  }

  const matches = nearestMatches.sort(compareMatches).map(({ x, y, z, d2, reg, name, meta, teId }) =>
    ({ pos: { x, y, z }, reg, name, meta, dist: +Math.sqrt(d2).toFixed(2), teId }));
  const summary = includeSummary ? [...counts.values()]
    .sort((a, b) => a.nearestD2 - b.nearestD2)
    .slice(0, 60)
    .map(({ reg, name, count, nearest, nearestD2, hasTe }) => ({ reg, name, count, nearest, dist: +Math.sqrt(nearestD2).toFixed(2), hasTe })) : undefined;

  const tileEntities = !wanted || args.hasTileEntity || args.includeSummary
    ? inst.world.blockEntitiesInRadius({ x: cx, y: cy, z: cz }, radius)
        .slice(0, 40)
        .map((te) => ({ x: te.x, y: te.y, z: te.z, id: te.id, nbt: simplifyNbt(te.nbt, { maxDepth: 3, maxKeys: 24 }) }))
    : undefined;

  return {
    center: { x: cx, y: cy, z: cz },
    radius,
    distinctBlockTypes: counts.size,
    ...(includeSummary ? { summary } : {}),
    ...(wanted || args.hasTileEntity
      ? { matches, totalMatches, truncated: totalMatches > matches.length }
      : {}),
    ...(tileEntities !== undefined ? { tileEntities } : {}),
  };
}

export function inspectWindow(deps: McpDeps, args: { instanceId: string; expandSlot?: number; includeRawHex?: boolean }) {
  const { inst } = deps.mgr.get(args.instanceId);
  const prof = deps.library.profileFor(args.instanceId);
  const o = inst.inv.open;
  const rawMachine = o ? inst.inv.machineView(o) : null;
  const mapSlot = (idx: number, s: InvSlot) =>
    s ? { slot: idx, ...resolveItemMeta(inst, prof, s, false) } : null;

  let expandedSlot: unknown = null;
  if (args.expandSlot !== undefined) {
    const rawSlots = o ? inst.inv.windowSlots(o.windowId) : inst.inv.player;
    const target = rawSlots[args.expandSlot] ?? null;
    expandedSlot = target
      ? { slot: args.expandSlot, ...resolveItemMeta(inst, prof, target, false), nbt: simplifyNbt(target.nbt, { maxDepth: 6, maxKeys: 80, maxArray: 64, maxText: 1200 }) }
      : { slot: args.expandSlot, item: null };
  }

  const modInfo = rawMachine?.modData;
  const modHash = computeModListHash(inst.fmlMods());
  const originBlock = o?.origin ? resolveBlockDetail(deps, inst, prof, o.origin) : null;
  const kbMatches = o
    ? deps.knowledge.list(modHash).filter((k) =>
        (k.windowType && k.windowType === o.type && k.containerSlots === o.containerSlots) ||
        (originBlock && 'reg' in originBlock && k.reg === originBlock.reg),
      ).slice(0, 5)
    : [];
  const learnedSlotRoles: Record<number, string> = {};
  for (const k of kbMatches) {
    if (k.slotRoles) for (const [sk, sv] of Object.entries(k.slotRoles)) learnedSlotRoles[Number(sk)] = sv;
  }

  const cIndices = o ? inst.inv.containerSlotIndices(o.windowId) : [];
  const pIndices = o ? inst.inv.playerSlotIndices(o.windowId) : [];
  const winRaw = o ? inst.inv.windowSlots(o.windowId) : [];

  const modChannelsRegistered = [...inst.registeredChannels].filter((c) => !isSystemChannel(c));
  const modChannelsSeen = [...inst.seenModChannels];
  const hasModChannelTelemetry = modChannelsRegistered.length > 0 || modChannelsSeen.length > 0 || inst.recentModMessages.length > 0;

  const loadedMods = inst.loadedModIdSet();
  const originTe = o?.origin ? (inst.world.getBlockEntity(o.origin.x, o.origin.y, o.origin.z) ?? null) : null;
  const loadedOrigin = originBlock && 'reg' in originBlock ? originBlock : null;
  const modUi = o
    ? inst.modState.getWindowUi(
        {
          dim: inst.world.dimension,
          pos: o.origin ?? null,
          reg: loadedOrigin ? String(loadedOrigin.reg) : null,
          meta: originBlock && 'meta' in originBlock ? Number(originBlock.meta) : null,
          mcVersion: inst.mcVersion,
          modState: loadedOrigin && 'modState' in loadedOrigin ? (loadedOrigin.modState as any) : null,
          tileEntity: originTe,
          windowType: o.type,
          windowTitle: o.title,
        },
        loadedMods,
      )
    : null;
  const cleanTitle = stripMcFormatting(o?.title ?? '');
  const friendlyTitle = loadedOrigin && 'name' in loadedOrigin
    ? `${stripMcFormatting(String(loadedOrigin.name))}${cleanTitle ? ` (${cleanTitle})` : ''}`
    : cleanTitle;
  if (modUi && friendlyTitle) modUi.friendlyTitle = friendlyTitle;
  const tileKind = (modUi?.state?.extra as { tileKind?: string } | undefined)?.tileKind;
  const hasMeGrid = !!(o && o.meGrid !== null);
  const ae2CoversTerminal = !!(hasMeGrid && (!modInfo || modInfo.channel === 'AE2'));
  const adapterCoversChannel = ae2CoversTerminal || !!(
    modUi?.state && modInfo
    && tileKind !== 'basic'
    && modUi.state.adapterId === modUi.adapterId
    && modAdapters.activeFor(loadedMods, inst.mcVersion).some((a) => a.id === modUi.adapterId && a.channels.includes(modInfo.channel))
  );
  const machineView = rawMachine && adapterCoversChannel
    ? {
        ...rawMachine,
        notes: [
          ae2CoversTerminal
            ? '已由 ae2 适配器实时解析 ME 网络存储网格（可通过 mod_control 的 me_click 进行存取，或 Shift+点击背包物品存入）'
            : modUi!.controls.length > 0
              ? `已由 ${modUi!.adapterId} 适配器实时解析（可通过 mod_control 进行查询与控制）`
              : `已由 ${modUi!.adapterId} 适配器实时解析状态与字段`,
          ...rawMachine.notes.filter((n) => !n.includes('不解析') && !n.includes('按通用槽位')),
        ],
      }
    : rawMachine;
  const meGridList = hasMeGrid ? inst.inv.getAe2GridList() : null;
  let meGridTotalItems = 0;
  if (meGridList) {
    for (let i = 0; i < meGridList.length; i++) meGridTotalItems += meGridList[i]!.count;
  }

  return {
    heldSlot: inst.inv.heldSlot,
    cursor: inst.inv.cursorView(),
    cursorKnown: inst.inv.cursorKnown,
    playerSynced: inst.inv.playerSynced,
    playerNeedsResync: inst.inv.playerNeedsResync,
    open: o
      ? {
          windowId: o.windowId,
          gen: o.gen,
          type: o.type,
          title: cleanTitle,
          ...(friendlyTitle ? { friendlyTitle } : {}),
          origin: o.origin,
          synced: o.synced,
          needsResync: o.needsResync,
          containerSlots: o.containerSlots,
          playerSlotRange: o.playerStart >= 0 ? [o.playerStart, o.playerStart + 35] : null,
          containerNonEmpty: cIndices.map((idx) => mapSlot(idx, winRaw[idx] ?? null)).filter(Boolean),
          playerNonEmpty: pIndices.map((idx) => mapSlot(idx, winRaw[idx] ?? null)).filter(Boolean),
          ...(meGridList !== null
            ? {
                meGrid: {
                  totalTypes: meGridList.length,
                  totalItems: meGridTotalItems,
                  items: meGridList.slice(0, 120).map((it) => {
                    const resolvedName = it.id > 0 ? inst.items.info(it.id, it.damage).displayName : '';
                    return {
                      key: it.key,
                      reg: it.reg,
                      meta: it.damage,
                      name: resolvedName || it.reg.replace(/^[^:]+:/, ''),
                      count: it.count,
                      ...(it.craftable ? { craftable: true } : {}),
                      ...(it.nbtHash ? { nbtHash: it.nbtHash } : {}),
                      ...(it.nbtSummary ? { nbtSummary: it.nbtSummary } : {}),
                    };
                  }),
                },
              }
            : {}),
          machine: machineView,
          ...(modUi ? { modUi } : {}),
          ...(Object.keys(learnedSlotRoles).length ? { learnedSlotRoles } : {}),
          ...(modInfo && !adapterCoversChannel
            ? {
                modChannelWarning: {
                  active: true,
                  channel: modInfo.channel,
                  count: modInfo.count,
                  message: `检测到 mod 私有频道 ${modInfo.channel} 同步数据（${modInfo.count} 条）；可用 send_plugin_message 按协议向该频道发送真实请求，或调用 request_human_help 请求人类处理`,
                },
              }
            : {}),
          ...(kbMatches.length ? { knowledge: kbMatches } : {}),
        }
      : null,
    ...(hasModChannelTelemetry
      ? {
          modChannels: {
            registered: modChannelsRegistered,
            seen: modChannelsSeen,
            recent: inst.recentModMessages.slice(-8).map((m) =>
              args.includeRawHex || m.hex.length <= 64
                ? m
                : { ...m, hex: `${m.hex.slice(0, 64)}...(truncated,${m.bytes}B)` },
            ),
          },
        }
      : {}),
    ...(!o || o.playerStart < 0
      ? { playerInventoryNonEmpty: inst.inv.player.map((s, i) => mapSlot(i, s)).filter(Boolean) }
      : {}),
    lastTx: inst.inv.lastTx.slice(-12),
    ...(expandedSlot ? { expandedSlot } : {}),
  };
}

interface IndexedLangEntry {
  key: string;
  keyLower: string;
  clean: string;
  cleanLower: string;
}

interface IndexedLangCache {
  version: number;
  zh: IndexedLangEntry[];
  en: IndexedLangEntry[];
}

const langSearchCache = new WeakMap<Profile, IndexedLangCache>();

function getLangSearchIndex(prof: Profile): IndexedLangCache {
  const cached = langSearchCache.get(prof);
  if (cached && cached.version === prof.version) return cached;
  const zh: IndexedLangEntry[] = [];
  for (const [k, v] of prof.lang) {
    const clean = stripMcFormatting(v);
    zh.push({ key: k, keyLower: k.toLowerCase(), clean, cleanLower: clean.toLowerCase() });
  }
  const en: IndexedLangEntry[] = [];
  for (const [k, v] of prof.enLang) {
    const clean = stripMcFormatting(v);
    en.push({ key: k, keyLower: k.toLowerCase(), clean, cleanLower: clean.toLowerCase() });
  }
  const built: IndexedLangCache = { version: prof.version, zh, en };
  langSearchCache.set(prof, built);
  return built;
}

interface CatalogBaseEntry {
  reg: string;
  name: string;
  enName?: string;
  damage: number | null;
  source: string;
  guess?: boolean;
  haystack: string;
  dedupKey: string;
}

interface CatalogBaseIndex {
  allRef: unknown;
  profRef: Profile;
  profVersion: number;
  modHash: string;
  entries: CatalogBaseEntry[];
}

const catalogBaseCache = new WeakMap<ItemRegistry, CatalogBaseIndex>();

export function searchCatalog(
  deps: McpDeps,
  args: { instanceId?: string; query: string; limit?: number; includeLang?: boolean },
) {
  const ql = args.query.trim().toLowerCase();
  const limit = Math.min(Math.max(args.limit ?? 30, 1), 100);
  const inst = args.instanceId ? deps.mgr.entries.get(args.instanceId)?.inst : deps.mgr.entries.values().next().value?.inst;
  const prof = deps.library.profileFor(args.instanceId && deps.mgr.entries.has(args.instanceId) ? args.instanceId : null);
  const modHash = inst ? computeModListHash(inst.fmlMods()) : undefined;

  const items: Array<{ reg: string; name: string; enName?: string; damage: number | null; source: string; nbtHash?: string | null; guess?: boolean }> = [];
  if (inst) {
    const flat = versionSpecOf(inst.mcVersion).isFlattened;
    const r = resolverFor(prof);
    const rEn = enResolverFor(prof);
    const loadedMods = inst.loadedModIdSet();
    const allList = inst.items.all();

    const displayFor = (reg: string, damage: number, fallback: string, isBlock: boolean): { name: string; enName?: string; guess: boolean } => {
      if (reg.startsWith('minecraft:')) {
        const name = stripMcFormatting(r.vanillaItem(reg.slice(10), damage) ?? fallback);
        const enName = stripMcFormatting(rEn.vanillaItem(reg.slice(10), damage) ?? fallback);
        return { name, ...(enName && enName !== name ? { enName } : {}), guess: false };
      }
      if (!reg.startsWith('unknown:')) {
        const ad = modAdapters.resolveName(canonicalBlockReg(reg), damage, null, prof.lang, loadedMods, inst.mcVersion);
        if (ad) {
          const adEn = prof.enLang.size ? modAdapters.resolveName(canonicalBlockReg(reg), damage, null, prof.enLang, loadedMods, inst.mcVersion) : null;
          const enName = stripMcFormatting(adEn?.name ?? ad.fallbackName ?? '');
          const name = stripMcFormatting(ad.name);
          return { name, ...(enName && enName !== name ? { enName } : {}), guess: false };
        }
        const m = r.modInfoWithKey(reg, isBlock ? 'block' : 'item', damage);
        if (m) {
          const name = stripMcFormatting(m.name);
          const enRaw = m.key ? (prof.enLang.get(m.key) ?? '') : '';
          const mEn = !enRaw && prof.enLang.size ? rEn.modInfo(reg, isBlock ? 'block' : 'item', damage) : null;
          const enName = stripMcFormatting(enRaw || mEn?.name || '');
          return { name, ...(enName && enName !== name ? { enName } : {}), guess: m.how === 'guess' };
        }
      }
      return { name: stripMcFormatting(fallback), guess: false };
    };

    let baseIdx = catalogBaseCache.get(inst.items);
    if (
      !baseIdx ||
      baseIdx.allRef !== allList ||
      baseIdx.profRef !== prof ||
      baseIdx.profVersion !== prof.version ||
      baseIdx.modHash !== (modHash ?? '')
    ) {
      const builtEntries: CatalogBaseEntry[] = [];
      const builtSeen = new Set<string>();
      const pushBase = (reg: string, disp: string, resolved: { name: string; enName?: string; guess: boolean }, damage: number | null, source: string) => {
        const dedupKey = `${reg}|${damage ?? ''}`;
        if (builtSeen.has(dedupKey)) return;
        builtSeen.add(dedupKey);
        const cleanDisp = stripMcFormatting(disp);
        const haystack = `${reg}\0${resolved.name}\0${resolved.enName ?? ''}\0${cleanDisp}`.toLowerCase();
        builtEntries.push({
          reg,
          name: resolved.name,
          ...(resolved.enName ? { enName: resolved.enName } : {}),
          damage,
          source,
          ...(resolved.guess ? { guess: true } : {}),
          haystack,
          dedupKey,
        });
      };

      for (const it of allList) {
        const reg = it.name;
        const isMod = !reg.startsWith('minecraft:') && !reg.startsWith('unknown:');
        const isBlk = isMod ? !!inst.items.isBlock(reg) : false;
        const adapterMetas = isMod && !flat
          ? modAdapters.knownMetaVariants(canonicalBlockReg(reg), loadedMods, inst.mcVersion)
          : [];
        const variants = isMod && !flat
          ? Math.max(1, Math.min(16, prof.matcher.variantCount(reg, isBlk ? 'block' : 'item')))
          : 1;
        const metaSet = new Set<number>(adapterMetas);
        if (adapterMetas.length === 0) {
          for (let d = 0; d < variants; d++) metaSet.add(d);
        }
        if (metaSet.size > 1) {
          const metas = [...metaSet].sort((a, b) => a - b);
          for (const d of metas) {
            const resolved = displayFor(reg, d, it.displayName, isBlk);
            pushBase(reg, it.displayName, resolved, d, it.source);
          }
        } else {
          const d = metaSet.size === 1 && adapterMetas.length ? adapterMetas[0]! : (it.damage ?? 0);
          const resolved = displayFor(reg, d, it.displayName, !!inst.items.isBlock(reg));
          pushBase(reg, it.displayName, resolved, adapterMetas.length ? d : it.damage, it.source);
        }
      }
      baseIdx = { allRef: allList, profRef: prof, profVersion: prof.version, modHash: modHash ?? '', entries: builtEntries };
      catalogBaseCache.set(inst.items, baseIdx);
    }

    const seenKey = new Set<string>();
    const singleRegsWithoutMeta = new Set<string>();
    for (let i = 0; i < baseIdx.entries.length && items.length < limit; i++) {
      const e = baseIdx.entries[i]!;
      if (ql && !e.haystack.includes(ql)) continue;
      seenKey.add(e.dedupKey);
      if (e.damage === null) singleRegsWithoutMeta.add(e.reg);
      items.push({
        reg: e.reg,
        name: e.name,
        ...(e.enName ? { enName: e.enName } : {}),
        damage: e.damage,
        source: e.source,
        ...(e.guess ? { guess: true } : {}),
      });
    }

    if (items.length < limit) {
      for (const s of inst.seenItems.values()) {
        const info = inst.items.info(s.id, s.damage);
        const reg = canonicalBlockReg(info.name);
        const dk = `${reg}|${s.damage}`;
        if (seenKey.has(dk) || (s.damage === 0 && singleRegsWithoutMeta.has(reg))) continue;
        const resolved = displayFor(reg, s.damage, info.displayName, !!inst.items.isBlock(reg));
        if (ql) {
          const ok =
            reg.toLowerCase().includes(ql) ||
            resolved.name.toLowerCase().includes(ql) ||
            (resolved.enName?.toLowerCase().includes(ql) ?? false) ||
            stripMcFormatting(info.displayName).toLowerCase().includes(ql);
          if (!ok) continue;
        }
        seenKey.add(dk);
        items.push({
          reg,
          name: resolved.name,
          ...(resolved.enName ? { enName: resolved.enName } : {}),
          damage: s.damage,
          source: info.known ? 'server-seen-variant' : 'server-seen',
          ...(resolved.guess ? { guess: true } : {}),
        });
        if (items.length >= limit) break;
      }
    }
  }

  const langMatches: Array<{ key: string; text: string }> = [];
  if (args.includeLang !== false && ql) {
    const langIdx = getLangSearchIndex(prof);
    const seenLangKeys = new Set<string>();
    for (let i = 0; i < langIdx.zh.length && langMatches.length < limit; i++) {
      const entry = langIdx.zh[i]!;
      if (entry.cleanLower.includes(ql) || entry.keyLower.includes(ql)) {
        seenLangKeys.add(entry.key);
        langMatches.push({ key: entry.key, text: entry.clean.slice(0, 300) });
      }
    }
    if (langMatches.length < limit) {
      for (let i = 0; i < langIdx.en.length && langMatches.length < limit; i++) {
        const entry = langIdx.en[i]!;
        if (seenLangKeys.has(entry.key)) continue;
        if (entry.cleanLower.includes(ql) || entry.keyLower.includes(ql)) {
          const zh = prof.lang.get(entry.key);
          const text = zh ? `${stripMcFormatting(zh)} [${entry.clean}]` : entry.clean;
          langMatches.push({ key: entry.key, text: text.slice(0, 300) });
        }
      }
    }
  }

  const knowledgeMatches = deps.knowledge
    .list(modHash)
    .filter((k) => !ql || k.reg.toLowerCase().includes(ql) || (k.note ?? '').toLowerCase().includes(ql) || k.key.toLowerCase().includes(ql))
    .slice(0, 20);

  const staticHints = [...(prof.recipes ?? []), ...deps.knowledge.externalStaticHints()];
  const recipeHints = staticHints
    .filter((r) => !ql
      || r.id.toLowerCase().includes(ql)
      || r.output.reg.toLowerCase().includes(ql)
      || r.inputs.some((x) => x.toLowerCase().includes(ql)))
    .slice(0, 20);

  return {
    query: args.query,
    items,
    langMatches,
    knowledgeMatches,
    recipeHints,
  };
}
