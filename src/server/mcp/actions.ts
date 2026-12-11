import crypto from 'node:crypto';
import type { Instance } from '../instance/instance.js';
import { abortReasonError } from '../instance/actions.js';
import { ActionError, REACH, sleep } from '../instance/instance.js';
import { blockFamily } from '../world/blocks.js';
import type { TargetKind, Vec3 } from '../../shared/types.js';
import { taskSchema, type Task } from '../../shared/task.js';
import { versionSpecOf } from '../../shared/versions.js';
import { computeModListHash, makeRecipeKey } from './knowledge.js';
import { isSystemChannel } from '../inventory/machines.js';
import { nbtHash, type InvSlot } from '../inventory/slots.js';
import { modAdapters } from '../mods/index.js';
import type { Ae2MeAction } from '../mods/adapters/ae2.js';
import { effectiveBlockBoxes } from '../physics/physics.js';
import { parseNbtInput, simplifyNbt } from './nbt.js';
import { runWithReceipt } from './receipt.js';
import { canonicalBlockReg, resolveBlockDetail, resolveItemMeta, stripMcFormatting, type McpDeps } from './views.js';

function cursorOf(inst: Instance) {
  return inst.inv.cursor;
}

function invSlotName(inst: Instance, slotIndex: number): string {
  const s = inst.inv.player[slotIndex];
  if (!s) return 'minecraft:air';
  return inst.items.info(s.id, s.damage).name;
}

function assertCleanItemReg(raw: string): string {
  const trimmed = raw.trim();
  const splitMeta = /^([a-z0-9_.-]+:[a-z0-9_./-]+|[a-z0-9_.-]+):(\d+)$/i.exec(trimmed);
  if (splitMeta) {
    const suggested = canonicalBlockReg(splitMeta[1]!);
    throw new ActionError(`物品名不应拼接 :meta 后缀，请拆分为 itemReg="${suggested}" 与 meta=${splitMeta[2]}`, 'invalid');
  }
  return canonicalBlockReg(trimmed);
}

function resolveItemIdByReg(inst: Instance, itemReg: string): number {
  const canonical = assertCleanItemReg(itemReg);
  const id = inst.items.idByName(canonical);
  if (id !== undefined) return id;
  throw new ActionError(`当前实例注册表中找不到物品 ${canonical}`, 'invalid');
}

const SUBPART_INNER_FACES: Record<string, number> = {
  down: 1, // top of down arm touches center
  up: 0, // bottom of up arm touches center
  north: 3, // south of north arm touches center
  south: 2, // north of south arm touches center
  west: 5, // east of west arm touches center
  east: 4, // west of east arm touches center
};

function faceAimFromCandidate(
  eye: Vec3,
  blockPos: Vec3,
  cx: number,
  cy: number,
  cz: number,
  face: number,
): { cursor: { x: number; y: number; z: number }; face: number; yaw: number; pitch: number } {
  const clamp01 = (v: number) => Math.min(0.99, Math.max(0.01, +v.toFixed(4)));
  const cursor = { x: clamp01(cx), y: clamp01(cy), z: clamp01(cz) };
  const dx = blockPos.x + cursor.x - eye.x;
  const dy = blockPos.y + cursor.y - eye.y;
  const dz = blockPos.z + cursor.z - eye.z;
  const yaw = (-Math.atan2(dx, dz) * 180) / Math.PI;
  const pitch = (-Math.atan2(dy, Math.sqrt(dx * dx + dz * dz)) * 180) / Math.PI;
  return { cursor, face, yaw, pitch };
}

export function aimAtSubBox(
  eye: Vec3,
  blockPos: Vec3,
  box: [number, number, number, number, number, number],
  excludeFace?: number,
): { cursor: { x: number; y: number; z: number }; face: number; yaw: number; pitch: number } {
  const [x0, y0, z0, x1, y1, z1] = box;
  const midX = (x0 + x1) / 2;
  const midY = (y0 + y1) / 2;
  const midZ = (z0 + z1) / 2;
  const ex = eye.x - blockPos.x;
  const ey = eye.y - blockPos.y;
  const ez = eye.z - blockPos.z;

  const candidates: Array<{ dist: number; face: number; cx: number; cy: number; cz: number }> = [
    { dist: ex < x0 ? x0 - ex : -1, face: 4, cx: x0, cy: midY, cz: midZ },
    { dist: ex > x1 ? ex - x1 : -1, face: 5, cx: x1, cy: midY, cz: midZ },
    { dist: ey < y0 ? y0 - ey : -1, face: 0, cx: midX, cy: y0, cz: midZ },
    { dist: ey > y1 ? ey - y1 : -1, face: 1, cx: midX, cy: y1, cz: midZ },
    { dist: ez < z0 ? z0 - ez : -1, face: 2, cx: midX, cy: midY, cz: z0 },
    { dist: ez > z1 ? ez - z1 : -1, face: 3, cx: midX, cy: midY, cz: z1 },
  ].filter((c) => c.face !== excludeFace);
  candidates.sort((a, b) => b.dist - a.dist);
  const best = candidates[0] && candidates[0].dist >= 0
    ? candidates[0]
    : { face: 1, cx: midX, cy: midY, cz: midZ };
  return faceAimFromCandidate(eye, blockPos, best.cx, best.cy, best.cz, best.face);
}

function rayHitsWorldBox(
  eye: Vec3,
  targetWorld: Vec3,
  boxOrigin: Vec3,
  box: readonly [number, number, number, number, number, number],
): boolean {
  const dx = targetWorld.x - eye.x;
  const dy = targetWorld.y - eye.y;
  const dz = targetWorld.z - eye.z;
  const bMin = [boxOrigin.x + box[0], boxOrigin.y + box[1], boxOrigin.z + box[2]] as const;
  const bMax = [boxOrigin.x + box[3], boxOrigin.y + box[4], boxOrigin.z + box[5]] as const;

  let tMin = 0;
  let tMax = 1;
  const axes: [number, number, number, number][] = [
    [eye.x, dx, bMin[0], bMax[0]],
    [eye.y, dy, bMin[1], bMax[1]],
    [eye.z, dz, bMin[2], bMax[2]],
  ];
  for (const [orig, dir, mn, mx] of axes) {
    if (Math.abs(dir) < 1e-9) {
      if (orig <= mn + 1e-6 || orig >= mx - 1e-6) return false;
      continue;
    }
    let t1 = (mn - orig) / dir;
    let t2 = (mx - orig) / dir;
    if (t1 > t2) [t1, t2] = [t2, t1];
    tMin = Math.max(tMin, t1);
    tMax = Math.min(tMax, t2);
    if (tMin > tMax) return false;
  }
  const segLen = Math.hypot(dx, dy, dz);
  const endCutoff = Math.max(0.996, 1 - 1e-3 / Math.max(0.1, segLen));
  return tMin >= 0 && tMin < endCutoff && tMin <= tMax;
}

export function isRayOccludedByBox(
  eye: Vec3,
  blockPos: Vec3,
  targetCursor: { x: number; y: number; z: number },
  blockerBox: [number, number, number, number, number, number],
): boolean {
  return rayHitsWorldBox(
    eye,
    { x: blockPos.x + targetCursor.x, y: blockPos.y + targetCursor.y, z: blockPos.z + targetCursor.z },
    blockPos,
    blockerBox,
  );
}

function isTargetWorldOccluded(
  inst: Instance,
  eye: Vec3,
  targetBlockPos: Vec3,
  targetCursor: { x: number; y: number; z: number },
  siblingOccluders: Array<[number, number, number, number, number, number]>,
): boolean {
  const targetWorld = {
    x: targetBlockPos.x + targetCursor.x,
    y: targetBlockPos.y + targetCursor.y,
    z: targetBlockPos.z + targetCursor.z,
  };
  for (const b of siblingOccluders) {
    if (rayHitsWorldBox(eye, targetWorld, targetBlockPos, b)) return true;
  }
  const minX = Math.floor(Math.min(eye.x, targetWorld.x));
  const maxX = Math.floor(Math.max(eye.x, targetWorld.x));
  const minY = Math.floor(Math.min(eye.y, targetWorld.y)) - 1;
  const maxY = Math.floor(Math.max(eye.y, targetWorld.y));
  const minZ = Math.floor(Math.min(eye.z, targetWorld.z));
  const maxZ = Math.floor(Math.max(eye.z, targetWorld.z));
  const tbx = Math.floor(targetBlockPos.x), tby = Math.floor(targetBlockPos.y), tbz = Math.floor(targetBlockPos.z);

  for (let x = minX; x <= maxX; x++) {
    for (let y = minY; y <= maxY; y++) {
      for (let z = minZ; z <= maxZ; z++) {
        if (x === tbx && y === tby && z === tbz) continue;
        const info = inst.world.getInfo(x, y, z);
        if (!info || info.collision === 'none' || info.fluid) continue;
        const rawBoxes = effectiveBlockBoxes(inst.world, x, y, z, info);
        const boxes: readonly (readonly [number, number, number, number, number, number])[] =
          rawBoxes.length
            ? rawBoxes.map((b) => [b[0]!, b[1]!, b[2]!, b[3]!, b[4]!, b[5]!] as const)
            : info.collision === 'full'
              ? [[0, 0, 0, 1, 1, 1]]
              : [];
        for (const wb of boxes) {
          if (rayHitsWorldBox(eye, targetWorld, { x, y, z }, wb)) return true;
        }
      }
    }
  }
  return false;
}

function chooseVisibleUnoccludedAim(
  inst: Instance,
  eye: Vec3,
  blockPos: Vec3,
  box: [number, number, number, number, number, number],
  siblingOccluders: Array<[number, number, number, number, number, number]>,
  partId: string,
  explicitCursor?: { x: number; y: number; z: number },
): { aim: { cursor: { x: number; y: number; z: number }; face: number; yaw: number; pitch: number }; occluded: boolean } {
  const excludeFace = SUBPART_INNER_FACES[partId];
  const [x0, y0, z0, x1, y1, z1] = box;
  if (explicitCursor) {
    const faceDists: Array<[number, number]> = [
      [4, Math.abs(explicitCursor.x - x0)],
      [5, Math.abs(explicitCursor.x - x1)],
      [0, Math.abs(explicitCursor.y - y0)],
      [1, Math.abs(explicitCursor.y - y1)],
      [2, Math.abs(explicitCursor.z - z0)],
      [3, Math.abs(explicitCursor.z - z1)],
    ];
    faceDists.sort((a, b) => a[1] - b[1]);
    const aim = faceAimFromCandidate(eye, blockPos, explicitCursor.x, explicitCursor.y, explicitCursor.z, faceDists[0]![0]);
    const occluded = isTargetWorldOccluded(inst, eye, blockPos, aim.cursor, siblingOccluders);
    return { aim: { ...aim, cursor: explicitCursor }, occluded };
  }
  const midX = (x0 + x1) / 2, midY = (y0 + y1) / 2, midZ = (z0 + z1) / 2;
  const ex = eye.x - blockPos.x, ey = eye.y - blockPos.y, ez = eye.z - blockPos.z;
  const candidates: Array<{ dist: number; face: number; cx: number; cy: number; cz: number }> = [
    { dist: ex < x0 ? x0 - ex : -1, face: 4, cx: x0, cy: midY, cz: midZ },
    { dist: ex > x1 ? ex - x1 : -1, face: 5, cx: x1, cy: midY, cz: midZ },
    { dist: ey < y0 ? y0 - ey : -1, face: 0, cx: midX, cy: y0, cz: midZ },
    { dist: ey > y1 ? ey - y1 : -1, face: 1, cx: midX, cy: y1, cz: midZ },
    { dist: ez < z0 ? z0 - ez : -1, face: 2, cx: midX, cy: midY, cz: z0 },
    { dist: ez > z1 ? ez - z1 : -1, face: 3, cx: midX, cy: midY, cz: z1 },
  ].filter((c) => c.face !== excludeFace && c.dist > 0);
  candidates.sort((a, b) => b.dist - a.dist);
  const samplePointsFor = (c: { face: number; cx: number; cy: number; cz: number }) => {
    const pts: Array<[number, number, number]> = [[c.cx, c.cy, c.cz]];
    if (partId === 'center') {
      const dx = (x1 - x0) * 0.35, dy = (y1 - y0) * 0.35, dz = (z1 - z0) * 0.35;
      if (c.face === 4 || c.face === 5) pts.push([c.cx, midY + dy, midZ + dz], [c.cx, midY - dy, midZ - dz]);
      else if (c.face === 0 || c.face === 1) pts.push([midX + dx, c.cy, midZ + dz], [midX - dx, c.cy, midZ - dz]);
      else pts.push([midX + dx, midY + dy, c.cz], [midX - dx, midY - dy, c.cz]);
    }
    return pts;
  };
  for (const c of candidates) {
    for (const [sx, sy, sz] of samplePointsFor(c)) {
      const aim = faceAimFromCandidate(eye, blockPos, sx, sy, sz, c.face);
      if (!isTargetWorldOccluded(inst, eye, blockPos, aim.cursor, siblingOccluders)) {
        return { aim, occluded: false };
      }
    }
  }
  const fallbackAim = aimAtSubBox(eye, blockPos, box, excludeFace);
  return {
    aim: fallbackAim,
    occluded: isTargetWorldOccluded(inst, eye, blockPos, fallbackAim.cursor, siblingOccluders),
  };
}

const SUBPART_NORMALS: Record<string, Vec3> = {
  down: { x: 0, y: -1, z: 0 },
  up: { x: 0, y: 1, z: 0 },
  north: { x: 0, y: 0, z: -1 },
  south: { x: 0, y: 0, z: 1 },
  west: { x: -1, y: 0, z: 0 },
  east: { x: 1, y: 0, z: 0 },
};

export interface OverwrittenHotbarEntry {
  slot: number;
  hotbar: number;
  previousReg: string;
  previousMeta: number;
  overwriteCount?: number;
}

function isProtectedUtilityItem(inst: Instance, s: NonNullable<InvSlot>): boolean {
  const info = inst.items.info(s.id, s.damage);
  const reg = canonicalBlockReg(info.name);
  const isBlk = inst.items.isBlock(info.name);
  if (!isBlk && info.stackSize === 1) return true;
  return /(pickaxe|shovel|spade|axe|hoe|sword|shears|wrench|configurator|crowbar|twigwand|hammer|paxel|drill|chainsaw|terminal|bucket|beef|porkchop|chicken|mutton|rabbit|cod|salmon|bread|apple|carrot|potato|stew|soup|pie|cookie|melon|steak|food)/i.test(reg);
}

export interface RedirectedHotbarEntry {
  requestedHotbar: number;
  chosenHotbar: number;
  protectedReg: string;
}

export async function ensureHeldItem(
  inst: Instance,
  signal: AbortSignal,
  opts: {
    hotbarSlot?: number;
    itemReg?: string;
    meta?: number;
    nbt?: string | Record<string, unknown>;
    exactNbtHash?: string | null;
    autoCreative?: boolean;
    allowOverwriteNbt?: boolean;
    onOverwrite?: (info: OverwrittenHotbarEntry) => void;
    onRedirect?: (info: RedirectedHotbarEntry) => void;
  },
): Promise<void> {
  const parsedNbt = opts.nbt !== undefined ? parseNbtInput(opts.nbt) : null;
  const wantNbtHash = opts.exactNbtHash !== undefined ? opts.exactNbtHash : parsedNbt ? nbtHash(parsedNbt) : undefined;
  const want = opts.itemReg ? assertCleanItemReg(opts.itemReg) : '';

  const matchAt = (slotIdx: number) => {
    const s = inst.inv.player[slotIdx];
    if (!s) return false;
    if (want && canonicalBlockReg(inst.items.info(s.id, s.damage).name) !== want) return false;
    if (opts.meta !== undefined && s.damage !== opts.meta) return false;
    if (wantNbtHash !== undefined && s.nbtHash !== wantNbtHash) return false;
    return true;
  };

  if (opts.hotbarSlot !== undefined) {
    if (opts.hotbarSlot < 0 || opts.hotbarSlot > 8) throw new ActionError('hotbarSlot 需为 0..8', 'invalid');
    if (!want) {
      inst.holdHotbar(opts.hotbarSlot);
      return;
    }
    let chosenH = opts.hotbarSlot;
    let targetSlot = 36 + chosenH;
    if (matchAt(targetSlot)) {
      inst.holdHotbar(chosenH);
      return;
    }
    // Check if matching item already exists in another hotbar slot before overwriting an occupied tool slot
    for (let h = 0; h < 9; h++) {
      if (matchAt(36 + h)) {
        const requestedPrev = inst.inv.player[targetSlot];
        if (h !== chosenH && requestedPrev) {
          const protInfo = inst.items.info(requestedPrev.id, requestedPrev.damage);
          opts.onRedirect?.({ requestedHotbar: opts.hotbarSlot, chosenHotbar: h, protectedReg: canonicalBlockReg(protInfo.name) });
        }
        inst.holdHotbar(h);
        return;
      }
    }
    if (opts.autoCreative && inst.gameMode === 1 && !inst.inv.open) {
      const itemId = resolveItemIdByReg(inst, want);
      const existing = inst.inv.player[targetSlot];
      if (existing && existing.nbtHash !== null && !opts.allowOverwriteNbt) {
        const emptyH = [8, 7, 6, 5, 4, 3, 2, 1, 0].find((h) => !inst.inv.player[36 + h]);
        if (emptyH === undefined) {
          throw new ActionError(`快捷栏槽 #${opts.hotbarSlot} 存有带 NBT 物品且无空余快捷栏槽；请先清空或显式传 allowOverwriteNbt: true`, 'blocked');
        }
        const protInfo = inst.items.info(existing.id, existing.damage);
        opts.onRedirect?.({ requestedHotbar: opts.hotbarSlot, chosenHotbar: emptyH, protectedReg: canonicalBlockReg(protInfo.name) });
        chosenH = emptyH;
        targetSlot = 36 + chosenH;
      }
      const prev = inst.inv.player[targetSlot];
      if (prev) {
        if (!inst.inv.isReady().ok) await inst.waitInvReady(signal);
        const prevInfo = inst.items.info(prev.id, prev.damage);
        const cleared = await inst.creativeSet(targetSlot, null, 'task');
        if (cleared.status !== 'done') throw new ActionError(cleared.reason ?? `创造模式清理快捷栏槽 #${chosenH} 失败`, 'rejected');
        opts.onOverwrite?.({ slot: targetSlot, hotbar: chosenH, previousReg: canonicalBlockReg(prevInfo.name), previousMeta: prev.damage });
      }
      if (!inst.inv.isReady().ok) await inst.waitInvReady(signal);
      const maxCount = Math.min(64, Math.max(1, inst.items.info(itemId, opts.meta ?? 0).stackSize || 64));
      const res = await inst.creativeSet(
        targetSlot,
        { id: itemId, damage: opts.meta ?? 0, count: maxCount, ...(parsedNbt ? { nbt: parsedNbt } : {}) },
        'task',
      );
      if (res.status !== 'done') throw new ActionError(res.reason ?? `创造模式补充物品 ${want} 失败`, 'rejected');
      inst.holdHotbar(chosenH);
      return;
    }
    throw new ActionError(`快捷栏槽 #${opts.hotbarSlot} 中不是目标物品 ${want}${opts.meta !== undefined ? `@${opts.meta}` : ''}`, 'invalid');
  }
  if (!want) return;
  if (matchAt(36 + inst.inv.heldSlot)) return;
  for (let h = 0; h < 9; h++) {
    if (matchAt(36 + h)) { inst.holdHotbar(h); return; }
  }
  if (!inst.inv.open && !inst.inv.cursor) {
    let mainSlot = -1;
    for (let i = 9; i < 36; i++) {
      if (matchAt(i)) { mainSlot = i; break; }
    }
    if (mainSlot >= 0) {
      let targetH = -1;
      for (let h = 0; h < 9; h++) {
        if (!inst.inv.player[36 + h]) { targetH = h; break; }
      }
      if (targetH < 0) {
        const order = [8, 7, 6, 5, 4, 3, 2, 1, 0];
        const slotOf = (h: number) => inst.inv.player[36 + h];
        const isBlockSlot = (h: number) => {
          const s = slotOf(h);
          if (!s) return false;
          const nm = canonicalBlockReg(inst.items.info(s.id, s.damage).name);
          return inst.items.isBlock(nm) === true;
        };
        // Non-destructive swap with main inventory: always prefer ANY unprotected slot (even NBT-subtyped blocks like ffarm/flowers)
        // before ever evicting a protected tool, wrench, configurator, bucket, or food item off the hotbar!
        targetH =
          order.find((h) => { const s = slotOf(h); return !!s && !isProtectedUtilityItem(inst, s) && isBlockSlot(h) && s.nbtHash === null; })
          ?? order.find((h) => { const s = slotOf(h); return !!s && !isProtectedUtilityItem(inst, s) && s.nbtHash === null; })
          ?? order.find((h) => { const s = slotOf(h); return !!s && !isProtectedUtilityItem(inst, s); })
          ?? order.find((h) => slotOf(h)?.nbtHash === null)
          ?? inst.inv.heldSlot;
      }
      if (targetH >= 0) {
        const gen = inst.inv.playerGen;
        const p1 = await inst.inv.click({ windowId: 0, gen, slot: mainSlot, button: 0, mode: 0, source: 'task' });
        if (p1.status === 'done') {
          const p2 = await inst.inv.click({ windowId: 0, gen, slot: 36 + targetH, button: 0, mode: 0, source: 'task' });
          let p3Done = true;
          if (p2.status === 'done' && inst.inv.cursor) {
            const p3 = await inst.inv.click({ windowId: 0, gen, slot: mainSlot, button: 0, mode: 0, source: 'task' });
            p3Done = p3.status === 'done';
          }
          try { await inst.waitInvReady(signal); } catch { /* continue to cursor check */ }
          if (p2.status === 'done' && p3Done && !inst.inv.cursor && matchAt(36 + targetH)) {
            inst.holdHotbar(targetH);
            return;
          }
          // Recover stranded cursor item cleanly back to mainSlot or any empty non-NBT slot
          if (inst.inv.cursor) {
            const dumpCandidates = [mainSlot, ...Array.from({ length: 36 }, (_, idx) => 9 + idx).filter((s) => !inst.inv.player[s])];
            for (const s of dumpCandidates) {
              if (!inst.inv.cursor) break;
              if (s !== mainSlot && inst.inv.player[s]?.nbtHash !== null && inst.inv.player[s] !== undefined) continue;
              const curGen = inst.inv.playerGen;
              await inst.inv.click({ windowId: 0, gen: curGen, slot: s, button: 0, mode: 0, source: 'task' });
              try { await inst.waitInvReady(signal); } catch { /* continue recovery */ }
            }
            if (inst.inv.cursor) {
              throw new ActionError('背包换位失败，物品停留在游标上且无法自动放回空槽', 'blocked');
            }
          }
        }
      }
    }
  }
  if (opts.autoCreative && inst.gameMode === 1 && !inst.inv.open) {
    const itemId = resolveItemIdByReg(inst, want);
    let targetH = -1;
    for (let h = 0; h < 9; h++) {
      if (!inst.inv.player[36 + h]) { targetH = h; break; }
    }
    if (targetH < 0) {
      const scratchOrder = [8, 7, 6, 5, 4, 3, 2, 1, 0];
      const slotOf = (h: number) => inst.inv.player[36 + h];
      const safeSlot =
        scratchOrder.find((h) => { const s = slotOf(h); return !!s && s.nbtHash === null && !isProtectedUtilityItem(inst, s) && inst.items.isBlock(inst.items.info(s.id, s.damage).name); })
        ?? scratchOrder.find((h) => { const s = slotOf(h); return !!s && s.nbtHash === null && !isProtectedUtilityItem(inst, s); })
        ?? scratchOrder.find((h) => slotOf(h)?.nbtHash === null);
      if (safeSlot !== undefined) {
        targetH = safeSlot;
      } else if (opts.allowOverwriteNbt) {
        targetH = scratchOrder.find((h) => { const s = slotOf(h); return !!s && !isProtectedUtilityItem(inst, s); }) ?? inst.inv.heldSlot;
      } else {
        throw new ActionError('快捷栏 9 格均存有带 NBT 物品且无空槽；请先腾出一格或显式传 allowOverwriteNbt: true', 'blocked');
      }
      const prev = inst.inv.player[36 + targetH];
      if (!inst.inv.isReady().ok) await inst.waitInvReady(signal);
      const cleared = await inst.creativeSet(36 + targetH, null, 'task');
      if (cleared.status !== 'done') throw new ActionError(cleared.reason ?? `创造模式清理快捷栏槽 #${targetH} 失败`, 'rejected');
      if (prev) {
        const prevInfo = inst.items.info(prev.id, prev.damage);
        opts.onOverwrite?.({ slot: 36 + targetH, hotbar: targetH, previousReg: canonicalBlockReg(prevInfo.name), previousMeta: prev.damage });
      }
    }
    if (!inst.inv.isReady().ok) await inst.waitInvReady(signal);
    const maxCount = Math.min(64, Math.max(1, inst.items.info(itemId, opts.meta ?? 0).stackSize || 64));
    const res = await inst.creativeSet(
      36 + targetH,
      { id: itemId, damage: opts.meta ?? 0, count: maxCount, ...(parsedNbt ? { nbt: parsedNbt } : {}) },
      'task',
    );
    if (res.status !== 'done') throw new ActionError(res.reason ?? `创造模式补充物品 ${want} 失败`, 'rejected');
    inst.holdHotbar(targetH);
    return;
  }
  throw new ActionError(`背包中找不到 ${want}${opts.meta !== undefined ? `@${opts.meta}` : ''}`, 'invalid');
}

const VANILLA_PROTECTED_TE_REGS = new Set([
  'minecraft:chest', 'minecraft:trapped_chest', 'minecraft:ender_chest',
  'minecraft:furnace', 'minecraft:lit_furnace', 'minecraft:blast_furnace', 'minecraft:smoker',
  'minecraft:barrel', 'minecraft:hopper', 'minecraft:dispenser', 'minecraft:dropper',
  'minecraft:brewing_stand', 'minecraft:beacon', 'minecraft:jukebox',
  'minecraft:enchanting_table', 'minecraft:spawner', 'minecraft:mob_spawner',
  'minecraft:shulker_box',
]);

function isVanillaProtectedTeBlock(reg: string): boolean {
  return VANILLA_PROTECTED_TE_REGS.has(reg) || (reg.startsWith('minecraft:') && reg.endsWith('_shulker_box'));
}

function assertCanDigPos(deps: McpDeps, inst: Instance, instanceId: string, pos: Vec3, allowTileEntity?: boolean) {
  const info = inst.world.getInfo(pos.x, pos.y, pos.z);
  if (!info) return;
  const reg = canonicalBlockReg(info.name);
  const teId = inst.world.getBlockEntityId(pos.x, pos.y, pos.z);
  if (!allowTileEntity && (inst.world.hasBlockEntity(pos.x, pos.y, pos.z) || inst.world.isKnownTeBlock(pos.x, pos.y, pos.z) || isVanillaProtectedTeBlock(reg))) {
    throw new ActionError(`目标方块「${reg}」包含 TileEntity 或容器${teId ? ` (${teId})` : ''}，默认禁止破坏以防拆毁机器或容器（若确需拆除请显式传入 allowTileEntity: true）`, 'blocked');
  }
  if (!allowTileEntity && deps.knowledge.isProtectedFromDig(reg, info.meta, teId)) {
    throw new ActionError(`知识库将「${reg}」标记为禁止直接挖掘或需要专用扳手；请检查后再试`, 'blocked');
  }
  const protectedTarget = deps.mgr.targets.find(
    (t) => t.instanceId === instanceId && t.dimension === inst.world.dimension &&
      (t.kind === 'container' || t.kind === 'machine') && t.pos &&
      Math.floor(t.pos.x) === Math.floor(pos.x) && Math.floor(t.pos.y) === Math.floor(pos.y) && Math.floor(t.pos.z) === Math.floor(pos.z),
  );
  if (!allowTileEntity && protectedTarget) {
    throw new ActionError(`坐标 (${pos.x},${pos.y},${pos.z}) 是已绑定的目标「${protectedTarget.name}」，默认禁止挖掘（若确需拆除请显式传入 allowTileEntity: true）`, 'blocked');
  }
}

function isOverlappingTarget(p: Vec3, target: Vec3): boolean {
  return (
    Math.abs(target.x + 0.5 - p.x) < 0.8 &&
    Math.abs(target.z + 0.5 - p.z) < 0.8 &&
    target.y >= Math.floor(p.y) &&
    target.y <= Math.floor(p.y + 1.8)
  );
}

async function stepAsideIfOverlapping(inst: Instance, target: Vec3, signal: AbortSignal) {
  if (!isOverlappingTarget(inst.phys.pos, target)) return;
  const p = inst.phys.pos;
  const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1], [2, 0], [-2, 0], [0, 2], [0, -2]];
  const py = Math.floor(p.y);
  for (const [dx, dz] of dirs) {
    const cx = target.x + dx!, cz = target.z + dz!;
    if (Math.abs(target.x + 0.5 - (cx + 0.5)) < 0.85 && Math.abs(target.z + 0.5 - (cz + 0.5)) < 0.85 && target.y >= py && target.y <= py + 1) continue;
    const feet = inst.world.getState(cx, py, cz);
    const head = inst.world.getState(cx, py + 1, cz);
    if (feet === undefined || head === undefined) continue;
    if (!inst.blocks.isAirState(feet) || !inst.blocks.isAirState(head)) continue;
    if (inst.phys.flying && inst.allowFlying) {
      try {
        await inst.flyGoto({ x: cx, y: py, z: cz }, 0.35, signal);
        if (!isOverlappingTarget(inst.phys.pos, target)) return;
      } catch { /* try next candidate */ }
      continue;
    }
    const floor = inst.world.getInfo(cx, py - 1, cz);
    if (!floor || floor.collision !== 'full') continue;
    try {
      await inst.goto({ x: cx, y: py, z: cz }, 0.25, signal);
      if (!isOverlappingTarget(inst.phys.pos, target)) return;
    } catch { /* try next candidate */ }
  }
  // Last-resort when allowFlying: side-step in air even if started on narrow ledge
  if (inst.allowFlying) {
    for (const [dx, dz] of dirs) {
      const cx = target.x + dx!, cz = target.z + dz!;
      const feet = inst.world.getState(cx, py, cz);
      const head = inst.world.getState(cx, py + 1, cz);
      if (feet === undefined || head === undefined || !inst.blocks.isAirState(feet) || !inst.blocks.isAirState(head)) continue;
      try {
        await inst.flyGoto({ x: cx, y: py, z: cz }, 0.35, signal);
        if (!isOverlappingTarget(inst.phys.pos, target)) return;
      } catch { /* try next */ }
    }
  }
}

function isDangerousAt(inst: Instance, p: Vec3): boolean {
  const bx = Math.floor(p.x), by = Math.floor(p.y), bz = Math.floor(p.z);
  for (const dy of [0, -1]) {
    const info = inst.world.getInfo(bx, by + dy, bz);
    if (!info) continue;
    if (info.fluid === 'lava' || info.fluid === 'mod_hazard') return true;
    const reg = canonicalBlockReg(info.name);
    if (
      reg === 'minecraft:cactus' ||
      reg === 'minecraft:fire' ||
      reg === 'minecraft:soul_fire' ||
      reg === 'minecraft:campfire' ||
      reg === 'minecraft:soul_campfire' ||
      reg === 'minecraft:magma' ||
      reg === 'minecraft:magma_block' ||
      reg === 'minecraft:lava_cauldron' ||
      reg === 'minecraft:powder_snow' ||
      reg === 'minecraft:sweet_berry_bush' ||
      reg === 'minecraft:wither_rose'
    ) return true;
  }
  return by < inst.world.minY;
}

export async function mcpMoveTo(
  deps: McpDeps,
  args: { instanceId: string; pos: Vec3; range?: number; timeoutMs?: number; land?: boolean },
) {
  return deps.mcp.runExclusiveAction(args.instanceId, 'move_to', async (signal) => {
    const { inst } = deps.mgr.get(args.instanceId);
    const ac = new AbortController();
    const relay = () => ac.abort(signal.reason);
    signal.addEventListener('abort', relay, { once: true });
    const timer = args.timeoutMs ? setTimeout(() => ac.abort(new ActionError(`寻路移动超时 (${args.timeoutMs}ms)`, 'timeout')), args.timeoutMs) : null;
    try {
      const { receipt } = await runWithReceipt(inst, ac.signal, {
        origin: args.pos,
        coneRadius: 4,
        noiseCheck: deps.mcp.noiseCheckFor(args.instanceId),
        maxWaitMs: 250,
        minWaitMs: 100,
      }, async () => {
        await inst.goto(args.pos, args.range ?? 1.5, ac.signal, undefined, { allowFlyFallback: true });
        if (args.land !== false && inst.phys.flying) {
          const px = Math.floor(inst.phys.pos.x);
          const py = Math.floor(inst.phys.pos.y);
          const pz = Math.floor(inst.phys.pos.z);
          const topSearchY = Math.min(inst.world.maxY - 1, py + 1);
          const ceilCheckY = Math.max(py, Math.floor(inst.phys.pos.y + 0.05));
          let canLand = false;
          for (let by = topSearchY; by >= Math.max(inst.world.minY + 1, py - 2); by--) {
            if (!isStandCellWalkable(inst, px, by, pz)) continue;
            let airClear = true;
            for (let cy = by; cy <= ceilCheckY; cy++) {
              const st = inst.world.getState(px, cy, pz);
              if (st === undefined || !inst.blocks.isAirState(st)) { airClear = false; break; }
            }
            if (airClear) { canLand = true; break; }
          }
          if (canLand) {
            inst.setFlying(false);
            for (let k = 0; k < 14 && !inst.phys.onGround; k++) {
              await sleep(50, ac.signal);
            }
          }
        }
        return null;
      });
      return {
        arrived: true,
        pos: { x: +inst.phys.pos.x.toFixed(3), y: +inst.phys.pos.y.toFixed(3), z: +inst.phys.pos.z.toFixed(3) },
        onGround: inst.phys.onGround,
        ...(inst.allowFlying ? { flying: !!inst.phys.flying } : {}),
        receipt,
      };
    } finally {
      if (timer) clearTimeout(timer);
      signal.removeEventListener('abort', relay);
    }
  });
}

function isStandCellWalkable(inst: Instance, cx: number, cy: number, cz: number): boolean {
  const floor = inst.world.getInfo(cx, cy - 1, cz);
  const feet = inst.world.getInfo(cx, cy, cz);
  const head = inst.world.getInfo(cx, cy + 1, cz);
  if (!floor || !feet || !head) return false;
  const floorBoxes = floor.collision === 'partial' && !floor.fluid ? effectiveBlockBoxes(inst.world, cx, cy - 1, cz, floor) : null;
  const floorOk = floor.collision === 'full' || (
    Array.isArray(floorBoxes) && floorBoxes.length > 0
    && floorBoxes.every((b) => b[4]! <= 1.01)
    && floorBoxes.some((b) => (b[3]! - b[0]!) >= 0.45 && (b[5]! - b[2]!) >= 0.45 && (b[4]! - b[1]!) >= 0.25)
  );
  if (!floorOk) return false;
  if (feet.collision !== 'none' || feet.fluid || head.collision !== 'none' || head.fluid) return false;
  return !isDangerousAt(inst, { x: cx, y: cy, z: cz });
}

function drawerFrontFaceOf(inst: Instance, pos: Vec3): number | null {
  const info = inst.world.getInfo(pos.x, pos.y, pos.z);
  if (!info) return null;
  const reg = canonicalBlockReg(info.name);
  if (!reg.startsWith('storagedrawers:') && !reg.startsWith('framedcompactdrawers:')) return null;
  const te = inst.world.getBlockEntity(pos.x, pos.y, pos.z);
  const nbtVal = (te?.nbt as { value?: Record<string, { value?: unknown }> } | null)?.value;
  const rawDir = nbtVal?.Dir?.value ?? nbtVal?.Facing?.value ?? nbtVal?.facing?.value;
  const dirMap: Record<string, number> = { down: 0, up: 1, north: 2, south: 3, west: 4, east: 5 };
  const dirNum = typeof rawDir === 'number' ? rawDir : typeof rawDir === 'string' ? dirMap[rawDir.toLowerCase()] : undefined;
  return dirNum !== undefined && dirNum >= 0 && dirNum <= 5 ? dirNum : null;
}

function canSeeDrawerNonFrontFace(inst: Instance, eye: Vec3, pos: Vec3, frontFace: number): boolean {
  const dirOffsets: Record<number, Vec3> = {
    0: { x: 0, y: -1, z: 0 }, 1: { x: 0, y: 1, z: 0 },
    2: { x: 0, y: 0, z: -1 }, 3: { x: 0, y: 0, z: 1 },
    4: { x: -1, y: 0, z: 0 }, 5: { x: 1, y: 0, z: 0 },
  };
  const fp = dirOffsets[frontFace]!;
  for (let f = 0; f < 6; f++) {
    if (f === frontFace) continue;
    const o = dirOffsets[f]!;
    const adj = inst.world.getInfo(pos.x + o.x, pos.y + o.y, pos.z + o.z);
    if (adj && adj.collision === 'full') continue;
    const hx = pos.x + 0.5 + o.x * 0.5;
    const hy = pos.y + 0.5 + o.y * 0.5;
    const hz = pos.z + 0.5 + o.z * 0.5;
    if ((eye.x - hx) * o.x + (eye.y - hy) * o.y + (eye.z - hz) * o.z <= 0.05) continue;
    const ddx = hx - eye.x, ddy = hy - eye.y, ddz = hz - eye.z;
    const planeD = fp.x !== 0 ? (pos.x + (fp.x > 0 ? 1 : 0) - eye.x) / (ddx || 1e-9)
      : fp.y !== 0 ? (pos.y + (fp.y > 0 ? 1 : 0) - eye.y) / (ddy || 1e-9)
      : (pos.z + (fp.z > 0 ? 1 : 0) - eye.z) / (ddz || 1e-9);
    if (planeD > 0 && planeD < 0.999) {
      const px = eye.x + planeD * ddx - pos.x;
      const py = eye.y + planeD * ddy - pos.y;
      const pz = eye.z + planeD * ddz - pos.z;
      if (px >= -1e-4 && px <= 1 + 1e-4 && py >= -1e-4 && py <= 1 + 1e-4 && pz >= -1e-4 && pz <= 1 + 1e-4) continue;
    }
    if (!isTargetWorldOccluded(inst, eye, pos, { x: hx - pos.x, y: hy - pos.y, z: hz - pos.z }, [])) {
      return true;
    }
  }
  return false;
}

async function ensureDrawerDigSide(inst: Instance, pos: Vec3, signal: AbortSignal): Promise<void> {
  const front = drawerFrontFaceOf(inst, pos);
  if (front === null) return;
  const eyeH = inst.eyeHeight(inst.isSneaking());
  const curEye = { x: inst.phys.pos.x, y: inst.phys.pos.y + eyeH, z: inst.phys.pos.z };
  if (canSeeDrawerNonFrontFace(inst, curEye, pos, front)) return;
  const offsets = [
    [1, 0], [-1, 0], [0, 1], [0, -1],
    [1, 1], [1, -1], [-1, 1], [-1, -1],
    [2, 0], [-2, 0], [0, 2], [0, -2],
  ];
  const baseY = Math.floor(inst.phys.pos.y);
  for (const dy of [0, 1, -1]) {
    for (const [dx, dz] of offsets) {
      const cx = Math.floor(pos.x) + dx!;
      const cy = baseY + dy;
      const cz = Math.floor(pos.z) + dz!;
      if (!isStandCellWalkable(inst, cx, cy, cz)) continue;
      if (!canSeeDrawerNonFrontFace(inst, { x: cx + 0.5, y: cy + eyeH, z: cz + 0.5 }, pos, front)) continue;
      try {
        await inst.goto({ x: cx, y: cy, z: cz }, 0.5, signal);
        const nowEye = { x: inst.phys.pos.x, y: inst.phys.pos.y + inst.eyeHeight(inst.isSneaking()), z: inst.phys.pos.z };
        if (canSeeDrawerNonFrontFace(inst, nowEye, pos, front)) return;
      } catch {
        // Try next candidate
      }
    }
  }
}

export async function mcpInteractWorld(
  deps: McpDeps,
  args: {
    instanceId: string;
    action: 'use_block' | 'tap_block' | 'place_block' | 'dig_block' | 'use_item' | 'eat' | 'swap_offhand' | 'use_entity' | 'attack_entity';
    pos?: Vec3;
    face?: number;
    cursor?: { x: number; y: number; z: number };
    subPart?: string;
    yaw?: number;
    pitch?: number;
    sneak?: boolean;
    hand?: 0 | 1;
    holdMs?: number;
    entityId?: number;
    allowTileEntity?: boolean;
    hotbarSlot?: number;
    itemReg?: string;
    meta?: number;
    nbt?: string | Record<string, unknown>;
    autoMove?: boolean;
    autoCreative?: boolean;
    allowOverwriteNbt?: boolean;
    lookAt?: Vec3;
    watchCoords?: Vec3[];
  },
) {
  return deps.mcp.runExclusiveAction(args.instanceId, `interact_world:${args.action}`, async (signal) => {
    const { inst } = deps.mgr.get(args.instanceId);
    const prof = deps.library.profileFor(args.instanceId);
    const spec = versionSpecOf(inst.mcVersion);

    if (args.hand === 1 && !spec.hasOffhand) {
      throw new ActionError('当前版本能力不支持副手操作', 'invalid');
    }

    const isBlockAction = args.action === 'use_block' || args.action === 'tap_block' || args.action === 'place_block' || args.action === 'dig_block';
    if (isBlockAction && !args.pos) {
      throw new ActionError(`${args.action} 需要提供目标方块 pos`, 'invalid');
    }

    if (args.action === 'place_block' && !args.itemReg && args.hotbarSlot === undefined && inst.inv.playerSynced) {
      const preHeldIdx = args.hand === 1 && spec.hasOffhand ? 45 : (36 + inst.inv.heldSlot);
      if (invSlotName(inst, preHeldIdx) === 'minecraft:air') {
        throw new ActionError('当前手持槽为空（minecraft:air），无法放置方块；请传入 itemReg（创造模式自动补货）或选择非空 hotbarSlot', 'invalid');
      }
    }

    // Run dig protection checks BEFORE autoMove so protected/TE blocks fail fast without walking across the world.
    if (args.action === 'dig_block' && args.pos) {
      assertCanDigPos(deps, inst, args.instanceId, args.pos, args.allowTileEntity);
    }

    // Fast-fail subPart validity / disconnected pipe arm BEFORE autoMove or protected-area checks.
    let subPartContext: {
      boxMatch: NonNullable<ReturnType<typeof modAdapters.subBoxesFor>>[number];
      siblingOccluders: Array<[number, number, number, number, number, number]>;
    } | null = null;
    if (args.subPart && (args.action === 'use_block' || args.action === 'tap_block') && args.pos) {
      const info = inst.world.getInfo(args.pos.x, args.pos.y, args.pos.z);
      if (!info) throw new ActionError('目标方块所在区块未加载', 'blocked');
      const reg = canonicalBlockReg(info.name);
      const loadedMods = inst.loadedModIdSet();
      const te = inst.world.getBlockEntity(args.pos.x, args.pos.y, args.pos.z) ?? null;
      const modState = inst.modState.getBlockState(
        { dim: inst.world.dimension, pos: args.pos, reg, meta: info.meta, mcVersion: inst.mcVersion },
        te,
        loadedMods,
      );
      const boxes = modAdapters.subBoxesFor(reg, info.meta, loadedMods, inst.mcVersion, modState);
      const wantPart = args.subPart.trim().toLowerCase();
      const boxMatch = boxes?.find((b) => b.id.toLowerCase() === wantPart);
      if (!boxMatch) {
        throw new ActionError(
          `方块 ${reg} 不存在子碰撞箱 "${args.subPart}"${boxes?.length ? `，可用: ${boxes.map((b) => b.id).join(', ')}` : ''}`,
          'invalid',
        );
      }
      if (boxMatch.connected === false) {
        const modeHint = boxMatch.mode === 'None' ? '（当前模式为 None 已断开，可尝试点击 "center" 或在相邻格重连）' : '';
        throw new ActionError(`方块 ${reg} 的 "${boxMatch.id}" 方向当前未连接任何方块或设备${modeHint}`, 'invalid');
      }
      const siblingOccluders = (boxes ?? [])
        .filter((b) => b.id !== boxMatch.id && (boxMatch.id === 'center' ? b.connected === true : b.connected !== false))
        .map((b) => b.box);
      subPartContext = { boxMatch, siblingOccluders };
    }

    if (args.autoMove && args.pos && isBlockAction) {
      if (args.action === 'tap_block' && args.face !== undefined) {
        const normals: Record<number, [number, number, number]> = {
          0: [0, -1, 0],
          1: [0, 1, 0],
          2: [0, 0, -1],
          3: [0, 0, 1],
          4: [-1, 0, 0],
          5: [1, 0, 0],
        };
        const norm = normals[args.face];
        if (norm) {
          const [nx, ny, nz] = norm;
          const fcx = args.pos.x + 0.5 + nx * 0.5;
          const fcy = args.pos.y + 0.5 + ny * 0.5;
          const fcz = args.pos.z + 0.5 + nz * 0.5;
          const dot = (inst.phys.pos.x - fcx) * nx + (inst.phys.pos.y + inst.eyeHeight(inst.isSneaking()) - fcy) * ny + (inst.phys.pos.z - fcz) * nz;
          if (dot <= 0.15) {
            try {
              await inst.goto({ x: args.pos.x + nx, y: args.pos.y, z: args.pos.z + nz }, 1.5, signal);
            } catch {
              // Fallback to standard range check below if exact front tile is occupied
            }
          }
        }
      }
      if (inst.distTo(args.pos) > REACH - 0.35) {
        await inst.goto(args.pos, 3.6, signal, undefined, { eyeReach: true, allowFlyFallback: true });
      }
      if (args.action === 'place_block') {
        await stepAsideIfOverlapping(inst, args.pos, signal);
      }
      if (args.action === 'dig_block' && args.face === undefined) {
        await ensureDrawerDigSide(inst, args.pos, signal);
      }
    }

    if (isBlockAction && inst.distTo(args.pos!) > REACH) {
      throw new ActionError(`目标距离 ${inst.distTo(args.pos!).toFixed(2)} 超出交互范围 ${REACH}${args.autoMove ? '' : '（可传 autoMove: true 自动寻路靠近）'}`, 'blocked');
    }

    const overwrittenHotbarSlots: OverwrittenHotbarEntry[] = [];
    const redirectedHotbarSlots: RedirectedHotbarEntry[] = [];
    if (args.hotbarSlot !== undefined || args.itemReg) {
      await ensureHeldItem(inst, signal, {
        hotbarSlot: args.hotbarSlot,
        itemReg: args.itemReg,
        meta: args.meta,
        nbt: args.nbt,
        autoCreative: args.autoCreative ?? true,
        allowOverwriteNbt: args.allowOverwriteNbt,
        onOverwrite: (o) => overwrittenHotbarSlots.push(o),
        onRedirect: (r) => redirectedHotbarSlots.push(r),
      });
    } else if (args.action === 'dig_block' && args.pos && inst.gameMode !== 1) {
      const digSt = inst.world.getState(args.pos.x, args.pos.y, args.pos.z);
      if (digSt !== undefined && !inst.blocks.isAirState(digSt)) {
        const bestH = inst.bestHotbarToolForState(digSt);
        if (bestH !== null && bestH !== inst.inv.heldSlot) {
          inst.holdHotbar(bestH);
        }
      }
    }

    const heldIdx = 36 + inst.inv.heldSlot;
    const heldReg = args.hand === 1 && spec.hasOffhand ? invSlotName(inst, 45) : invSlotName(inst, heldIdx);

    if (args.action === 'place_block' && heldReg === 'minecraft:air') {
      throw new ActionError('当前手持槽为空（minecraft:air），无法放置方块；请传入 itemReg（创造模式自动补货）或选择非空 hotbarSlot', 'invalid');
    }

    if (args.action === 'dig_block' && args.pos) {
      assertCanDigPos(deps, inst, args.instanceId, args.pos, args.allowTileEntity);
    }

    if (args.action === 'place_block' || args.action === 'use_item' || args.action === 'use_block') {
      const checkPos = args.pos ?? inst.phys.pos;
      if (heldReg !== 'minecraft:air') {
        await deps.mcp.ensureProtectedAreaApproved(args.instanceId, checkPos, inst.world.dimension, heldReg, args.action, signal);
      }
    }

    let resolvedCursor = args.cursor;
    let resolvedFace = args.face ?? 1;
    let resolvedYaw = args.yaw;
    let resolvedPitch = args.pitch;
    if (subPartContext && args.pos) {
      const { boxMatch, siblingOccluders } = subPartContext;
      const effectiveSneak = args.sneak ?? inst.isSneaking();
      const computeEyeAndAim = () => {
        const eye = { x: inst.phys.pos.x, y: inst.phys.pos.y + inst.eyeHeight(effectiveSneak), z: inst.phys.pos.z };
        const res = chooseVisibleUnoccludedAim(inst, eye, args.pos!, boxMatch.box, siblingOccluders, boxMatch.id, args.cursor);
        return { eye, ...res };
      };
      let { aim, occluded } = computeEyeAndAim();
      if (occluded && args.autoMove !== false) {
        const norm = SUBPART_NORMALS[boxMatch.id];
        const px = Math.floor(args.pos.x), py = Math.floor(args.pos.y), pz = Math.floor(args.pos.z);
        const eyeH = inst.eyeHeight(effectiveSneak);
        const candidates: Array<{ pos: Vec3; score: number }> = [];
        for (let dx = -2; dx <= 2; dx++) {
          for (let dy = -2; dy <= 1; dy++) {
            for (let dz = -2; dz <= 2; dz++) {
              if (dx === 0 && dy === 0 && dz === 0) continue;
              const cx = px + dx, cy = py + dy, cz = pz + dz;
              if (!isStandCellWalkable(inst, cx, cy, cz)) continue;
              const testEye = { x: cx + 0.5, y: cy + eyeH, z: cz + 0.5 };
              const eyeDist = Math.hypot(px + 0.5 - testEye.x, py + 0.5 - testEye.y, pz + 0.5 - testEye.z);
              if (eyeDist > REACH - 0.1) continue;
              const check = chooseVisibleUnoccludedAim(inst, testEye, args.pos, boxMatch.box, siblingOccluders, boxMatch.id, args.cursor);
              if (check.occluded) continue;
              const sideAlign = norm ? (dx * norm.x + dy * norm.y + dz * norm.z) / Math.max(1, Math.hypot(dx, dy, dz)) : 0;
              const playerDist = Math.hypot(cx + 0.5 - inst.phys.pos.x, cy - inst.phys.pos.y, cz + 0.5 - inst.phys.pos.z);
              candidates.push({ pos: { x: cx, y: cy, z: cz }, score: sideAlign * 10 - playerDist });
            }
          }
        }
        candidates.sort((a, b) => b.score - a.score);
        for (const c of candidates) {
          try {
            await inst.goto(c.pos, 0.5, signal);
            ({ aim, occluded } = computeEyeAndAim());
            if (!occluded) break;
          } catch {
            // Try next candidate
          }
        }
        if (inst.distTo(args.pos) > REACH) {
          throw new ActionError(`绕位后目标距离 ${inst.distTo(args.pos).toFixed(2)} 超出交互范围 ${REACH}`, 'blocked');
        }
      }
      if (occluded) {
        const msg = args.autoMove === false
          ? `子碰撞箱 "${boxMatch.id}" 从当前站位被障碍物/其他碰撞箱遮挡（当前 autoMove: false，可开启 autoMove: true 或手动移动至无遮挡视角）`
          : `子碰撞箱 "${boxMatch.id}" 从当前站位被障碍物/其他碰撞箱遮挡且无法自动绕至无遮挡视角`;
        throw new ActionError(msg, 'blocked');
      }
      resolvedCursor = args.cursor ?? aim.cursor;
      resolvedFace = args.face ?? aim.face;
      resolvedYaw = args.yaw ?? aim.yaw;
      resolvedPitch = args.pitch ?? aim.pitch;
    } else if (args.lookAt && resolvedYaw === undefined && resolvedPitch === undefined) {
      const la = args.lookAt;
      const allInt = Number.isInteger(la.x) && Number.isInteger(la.y) && Number.isInteger(la.z);
      const aimTarget = allInt ? { x: la.x + 0.5, y: la.y + 0.5, z: la.z + 0.5 } : la;
      const eye = { x: inst.phys.pos.x, y: inst.phys.pos.y + inst.eyeHeight(args.sneak ?? inst.isSneaking()), z: inst.phys.pos.z };
      const dx = aimTarget.x - eye.x, dy = aimTarget.y - eye.y, dz = aimTarget.z - eye.z;
      resolvedYaw = (-Math.atan2(dx, dz) * 180) / Math.PI;
      resolvedPitch = Math.max(-90, Math.min(90, (-Math.atan2(dy, Math.hypot(dx, dz)) * 180) / Math.PI));
    }

    const faceNormals: Record<number, [number, number, number]> = {
      0: [0, -1, 0], 1: [0, 1, 0], 2: [0, 0, -1], 3: [0, 0, 1], 4: [-1, 0, 0], 5: [1, 0, 0],
    };
    const faceCenters: Record<number, { x: number; y: number; z: number }> = {
      0: { x: 0.5, y: 0.02, z: 0.5 },
      1: { x: 0.5, y: 0.98, z: 0.5 },
      2: { x: 0.5, y: 0.5, z: 0.02 },
      3: { x: 0.5, y: 0.5, z: 0.98 },
      4: { x: 0.02, y: 0.5, z: 0.5 },
      5: { x: 0.98, y: 0.5, z: 0.5 },
    };
    const isFluidBucket =
      heldReg !== 'minecraft:milk_bucket' && !/helmet|hat/i.test(heldReg) && (
        heldReg === 'minecraft:bucket' ||
        heldReg === 'minecraft:water_bucket' ||
        heldReg === 'minecraft:lava_bucket' ||
        heldReg === 'forge:bucketfilled' ||
        /:.*bucket/i.test(heldReg)
      );
    const bucketAdjPos = args.action === 'use_block' && isFluidBucket && args.pos
      ? (() => {
          const fn = faceNormals[resolvedFace] ?? [0, 1, 0];
          return { x: args.pos.x + fn[0], y: args.pos.y + fn[1], z: args.pos.z + fn[2] };
        })()
      : null;
    const effectiveWatchCoords = bucketAdjPos
      ? [...(args.watchCoords ?? []), bucketAdjPos]
      : args.watchCoords;

    const posTeHashBefore = args.pos
      ? nbtHash(inst.world.getBlockEntity(args.pos.x, args.pos.y, args.pos.z)?.nbt ?? null)
      : null;
    const fastConfirm = (args.action === 'place_block' || args.action === 'dig_block') && !effectiveWatchCoords?.length;
    const origin = args.pos ?? inst.phys.pos;
    const { receipt } = await runWithReceipt(
      inst,
      signal,
      {
        origin,
        coneRadius: effectiveWatchCoords?.length ? 12 : 4,
        watchCoords: effectiveWatchCoords,
        noiseCheck: deps.mcp.noiseCheckFor(args.instanceId),
        minWaitMs: fastConfirm ? 0 : 150,
        maxWaitMs: 600,
        tailWaitMs: fastConfirm ? 40 : 100,
      },
      async () => {
        switch (args.action) {
          case 'use_block': {
            const posInfo = inst.world.getInfo(args.pos!.x, args.pos!.y, args.pos!.z);
            if (isFluidBucket && posInfo?.fluid) {
              const eye = { x: inst.phys.pos.x, y: inst.phys.pos.y + inst.eyeHeight(args.sneak ?? inst.isSneaking()), z: inst.phys.pos.z };
              const dx = args.pos!.x + 0.5 - eye.x, dy = args.pos!.y + 0.5 - eye.y, dz = args.pos!.z + 0.5 - eye.z;
              const bYaw = resolvedYaw ?? ((-Math.atan2(dx, dz) * 180) / Math.PI);
              const bPitch = resolvedPitch ?? Math.max(-90, Math.min(90, (-Math.atan2(dy, Math.hypot(dx, dz)) * 180) / Math.PI));
              await inst.useItemHold({ hand: args.hand ?? 0, holdMs: 0, sneak: args.sneak, yaw: bYaw, pitch: bPitch }, signal);
              return null;
            }
            const posReg = canonicalBlockReg(posInfo?.name ?? '');
            const blockHandlesBucketDirectly =
              /^minecraft:(cauldron|water_cauldron|lava_cauldron|powder_snow_cauldron|composter)$/.test(posReg)
              || (spec.isFlattened && !args.sneak && /(slab|stairs|fence|wall|iron_bars|glass_pane|trapdoor|ladder|chest|ender_chest|trapped_chest|sign)/i.test(posReg));
            const effCursor = isFluidBucket && !resolvedCursor ? faceCenters[resolvedFace] : resolvedCursor;
            const activeSlotIdx = args.hand === 1 && spec.hasOffhand ? 45 : (36 + inst.inv.heldSlot);
            const slotSigOf = () => {
              const sl = inst.inv.player[activeSlotIdx];
              return sl ? `${sl.id}:${sl.damage}:${sl.count}:${sl.nbtHash ?? ''}` : 'empty';
            };
            const sigBefore = slotSigOf();
            const winGenBefore = inst.inv.open?.gen ?? null;
            const posStBefore = inst.world.getState(args.pos!.x, args.pos!.y, args.pos!.z);
            const adjStBefore = bucketAdjPos ? inst.world.getState(bucketAdjPos.x, bucketAdjPos.y, bucketAdjPos.z) : undefined;
            inst.useBlock(args.pos!, resolvedFace, effCursor, { sneak: args.sneak, hand: args.hand, yaw: resolvedYaw, pitch: resolvedPitch });
            if (isFluidBucket && !blockHandlesBucketDirectly) {
              const hasServerActed = () => {
                if (slotSigOf() !== sigBefore) return true;
                if ((inst.inv.open?.gen ?? null) !== winGenBefore) return true;
                if (inst.world.getState(args.pos!.x, args.pos!.y, args.pos!.z) !== posStBefore) return true;
                if (bucketAdjPos && inst.world.getState(bucketAdjPos.x, bucketAdjPos.y, bucketAdjPos.z) !== adjStBefore) return true;
                const curTeHash = nbtHash(inst.world.getBlockEntity(args.pos!.x, args.pos!.y, args.pos!.z)?.nbt ?? null);
                return curTeHash !== posTeHashBefore;
              };
              for (let w = 0; w < 6; w++) {
                await sleep(20, signal);
                if (hasServerActed()) break;
              }
              if (!hasServerActed()) {
                await inst.useItemHold({ hand: args.hand ?? 0, holdMs: 0, sneak: args.sneak }, signal);
              }
            }
            return null;
          }
          case 'tap_block':
            await inst.tapBlock(args.pos!, resolvedFace, signal, { sneak: args.sneak, cursor: resolvedCursor, yaw: resolvedYaw, pitch: resolvedPitch });
            return null;
          case 'place_block':
            try {
              await inst.place(args.pos!, signal, { face: args.face, cursor: args.cursor, yaw: resolvedYaw, pitch: resolvedPitch, sneak: args.sneak });
            } catch (pe) {
              const msg = (pe as Error).message;
              if (!args.autoMove && msg.includes('放置位置与角色重叠')) {
                throw new ActionError(`${msg}（可传 autoMove: true 自动让位，或改用 batch_blocks）`, 'blocked');
              }
              throw pe;
            }
            return null;
          case 'dig_block':
            await inst.dig(args.pos!, signal, { allowTileEntity: args.allowTileEntity, face: args.face, cursor: args.cursor });
            return null;
          case 'use_item':
            await inst.useItemHold({ hand: args.hand ?? 0, holdMs: args.holdMs ?? 0, sneak: args.sneak, yaw: resolvedYaw, pitch: resolvedPitch }, signal);
            return null;
          case 'eat':
            await inst.eatHeld(signal);
            return null;
          case 'swap_offhand':
            inst.swapOffhand();
            return null;
          case 'use_entity':
            if (args.entityId === undefined) throw new ActionError('use_entity 需要提供 entityId', 'invalid');
            inst.useEntity(args.entityId, { sneak: args.sneak, hand: args.hand });
            return null;
          case 'attack_entity':
            if (args.entityId === undefined) throw new ActionError('attack_entity 需要提供 entityId', 'invalid');
            inst.attack(args.entityId);
            return null;
        }
      },
    );

    const posTeHashAfter = args.pos
      ? nbtHash(inst.world.getBlockEntity(args.pos.x, args.pos.y, args.pos.z)?.nbt ?? null)
      : null;
    const bucketNoOp =
      args.action === 'use_block'
      && isFluidBucket
      && receipt.blockChanges.length === 0
      && receipt.invChanges.length === 0
      && receipt.windowEvents.length === 0
      && posTeHashAfter === posTeHashBefore
      && !inst.inv.open;

    return {
      ok: !bucketNoOp,
      action: args.action,
      ...(bucketNoOp
        ? { hint: '手持流体桶右键未触发任何方块、流体或背包变化（可能视线被中间方块遮挡、超出流体射线距离，或目标方块不接受桶交互）' }
        : {}),
      ...(args.pos ? { blockNow: resolveBlockDetail(deps, inst, prof, args.pos) } : {}),
      ...(bucketAdjPos ? { adjacentBlockNow: resolveBlockDetail(deps, inst, prof, bucketAdjPos) } : {}),
      ...(overwrittenHotbarSlots.length ? { overwrittenHotbarSlots } : {}),
      ...(redirectedHotbarSlots.length ? { redirectedHotbarSlots } : {}),
      receipt,
    };
  });
}

/**
 * Solve Minecraft item-drop pitch (`deg`, where negative = looking up) matching `EntityPlayer.dropItem`
 * + `EntityItem.onUpdate` pre-move gravity (`y0 = eyeY - 0.30`, `vH = 0.3*cos(θ)`, `vy = -0.3*sin(θ) + 0.1`,
 * per-tick `vy -= 0.04` -> move -> `* 0.98`) with dual mouth+floor centering so tossed items clear hollow rims (`rimY`)
 * and ceilings (`maxPeakY`).
 */
export function solveDropPitch(
  eyeY: number,
  horizDist: number,
  targetY: number,
  rimY: number,
  maxPeakY = Infinity,
): { pitchDeg: number; hLand: number; yRim: number | null; yPeak: number } {
  const y0 = eyeY - 0.3;
  const rimH = Math.max(0.1, horizDist - 0.375);
  type Cand = { pitchDeg: number; err: number; hLand: number; yRim: number | null; yPeak: number };
  let bestRimCeiling: Cand | null = null;
  let bestCeiling: Cand | null = null;
  let bestAny: Cand | null = null;

  for (let deg = -75; deg <= 55; deg += 0.5) {
    const th = (deg * Math.PI) / 180;
    let h = 0;
    let y = y0;
    let vH = 0.3 * Math.cos(th);
    let vy = -0.3 * Math.sin(th) + 0.1;
    let yRim: number | null = null;
    let hMouth: number | null = null;
    let hLand: number | null = null;
    let yPeak = y0;

    for (let t = 0; t < 45; t++) {
      const ph = h;
      const py = y;
      vy -= 0.04;
      h += vH;
      y += vy;
      vy *= 0.98;
      vH *= 0.98;
      if (y > yPeak) yPeak = y;
      if (yRim === null && h >= rimH) {
        const f = (rimH - ph) / Math.max(1e-6, h - ph);
        yRim = py + f * (y - py);
      }
      if (hMouth === null && vy < 0 && py >= targetY + 0.3 && y <= targetY + 0.3) {
        const f = (py - (targetY + 0.3)) / Math.max(1e-6, py - y);
        hMouth = ph + f * (h - ph);
      }
      if (hLand === null && vy < 0 && py >= targetY && y <= targetY) {
        const f = (py - targetY) / Math.max(1e-6, py - y);
        hLand = ph + f * (h - ph);
        break;
      }
    }

    if (hLand === null) continue;
    const err = Math.abs(hLand - horizDist) + (hMouth !== null ? Math.abs(hMouth - horizDist) : 0.5);
    const cand: Cand = { pitchDeg: deg, err, hLand, yRim, yPeak };
    if (!bestAny || err < bestAny.err) bestAny = cand;
    if (yPeak < maxPeakY) {
      if (!bestCeiling || err < bestCeiling.err) bestCeiling = cand;
      if (yRim !== null && yRim >= rimY) {
        if (!bestRimCeiling || err < bestRimCeiling.err) bestRimCeiling = cand;
      }
    }
  }

  const chosen = bestRimCeiling ?? bestCeiling ?? bestAny;
  if (chosen) {
    return { pitchDeg: chosen.pitchDeg, hLand: chosen.hLand, yRim: chosen.yRim, yPeak: chosen.yPeak };
  }
  const fallback = (-Math.atan2(targetY - y0, Math.max(0.1, horizDist)) * 180) / Math.PI;
  return { pitchDeg: fallback, hLand: horizDist, yRim: null, yPeak: y0 };
}

export async function mcpDropItems(
  deps: McpDeps,
  args: { instanceId: string; slot?: number; itemReg?: string; count: 'one' | 'all'; aimAt?: Vec3; confirmNbtHash?: string; watchCoords?: Vec3[] },
) {
  return deps.mcp.runExclusiveAction(args.instanceId, 'drop_items', async (signal) => {
    const { inst } = deps.mgr.get(args.instanceId);
    if (!inst.inv.playerSynced) throw new ActionError('背包尚未同步', 'blocked');

    let targetSlot = args.slot;
    if (targetSlot === undefined) {
      if (args.itemReg) {
        const reg = canonicalBlockReg(args.itemReg);
        for (let i = 36; i <= 44; i++) {
          if (invSlotName(inst, i) === reg) { targetSlot = i; break; }
        }
        if (targetSlot === undefined) {
          for (let i = 9; i <= 35; i++) {
            if (invSlotName(inst, i) === reg) { targetSlot = i; break; }
          }
        }
      } else {
        throw new ActionError('drop_items 必须显式指定 slot（玩家槽位号 9..44）或 itemReg（物品纯注册名），为防误丢当前手持物不允许两者均省略', 'invalid');
      }
    }
    if (targetSlot === undefined) throw new ActionError('未找到要丢弃的物品槽位', 'invalid');
    if (targetSlot >= 5 && targetSlot <= 8) {
      throw new ActionError('安全护栏禁止直接从盔甲槽 (5..8) 丢弃装备', 'blocked');
    }
    const item = inst.inv.player[targetSlot];
    if (!item) throw new ActionError(`槽位 ${targetSlot} 为空`, 'invalid');
    if (item.nbtHash !== null && args.confirmNbtHash !== item.nbtHash) {
      throw new ActionError(`物品携带 NBT (nbtHash=${item.nbtHash})，为防误丢神装/重要物品，必须传入匹配的 confirmNbtHash`, 'blocked');
    }
    if (isDangerousAt(inst, args.aimAt ?? inst.phys.pos)) {
      throw new ActionError('投掷目标或当前立足点存在岩浆/危险方块/虚空，安全护栏已拦截丢弃', 'blocked');
    }

    const isIntAim = !!args.aimAt && Number.isInteger(args.aimAt.x) && Number.isInteger(args.aimAt.y) && Number.isInteger(args.aimAt.z);
    const aimCenter = args.aimAt
      ? isIntAim
        ? { x: args.aimAt.x + 0.5, y: args.aimAt.y + 0.5, z: args.aimAt.z + 0.5 }
        : { ...args.aimAt }
      : null;

    if (aimCenter) {
      const dx = aimCenter.x - inst.phys.pos.x;
      const dz = aimCenter.z - inst.phys.pos.z;
      const horiz = Math.hypot(dx, dz);
      if (horiz < 1.6) {
        throw new ActionError(`角色距目标 (${args.aimAt!.x},${args.aimAt!.y},${args.aimAt!.z}) 水平仅 ${horiz.toFixed(2)} 格（< 1.6 格会被自身吸回），请先退后到 1.8~3.0 格再投掷`, 'blocked');
      }
    }

    // Move item onto hotbar if in main inventory (9..35)
    if (targetSlot >= 9 && targetSlot <= 35) {
      if (inst.inv.open) inst.inv.closeWindow();
      let dst = 36 + inst.inv.heldSlot;
      for (let i = 0; i < 9; i++) if (!inst.inv.player[36 + i]) { dst = 36 + i; break; }
      const r1 = await inst.inv.click({ windowId: 0, gen: inst.inv.playerGen, slot: targetSlot, button: 0, mode: 0, source: 'task' });
      if (r1.status !== 'done') throw new ActionError(`拿起物品失败: ${r1.reason}`, 'rejected');
      const r2 = await inst.inv.click({ windowId: 0, gen: inst.inv.playerGen, slot: dst, button: 0, mode: 0, source: 'task' });
      if (r2.status !== 'done') throw new ActionError(`放入快捷栏失败: ${r2.reason}`, 'rejected');
      if (inst.inv.cursor) await inst.inv.click({ windowId: 0, gen: inst.inv.playerGen, slot: targetSlot, button: 0, mode: 0, source: 'task' });
      await inst.waitInvReady(signal);
      targetSlot = dst;
    }

    if (targetSlot < 36 || targetSlot > 44) {
      throw new ActionError(`暂不支持直接从槽位 ${targetSlot} 丢弃，请先整理到背包或快捷栏`, 'invalid');
    }
    const droppedSpec = { id: item.id, damage: item.damage, nbtHash: item.nbtHash };
    const hotbar = targetSlot - 36;
    if (inst.inv.heldSlot !== hotbar) inst.holdHotbar(hotbar);

    let trackedEntityId: number | null = null;
    let trackedDestroyed = false;
    const destroyedIds = new Set<number>();
    const selfCollectedIds = new Set<number>();
    const onEnt = (up: { id: number; kind: string; pos: Vec3; item?: { id: number; damage: number; nbtHash: string | null } | null }[], rm: number[]) => {
      if (trackedEntityId === null) {
        const match = up.find((u) => {
          if (u.kind !== 'item' || !u.item) return false;
          if (u.item.id !== droppedSpec.id || u.item.damage !== droppedSpec.damage || (u.item.nbtHash ?? null) !== (droppedSpec.nbtHash ?? null)) return false;
          const dPlayer = Math.hypot(u.pos.x - inst.phys.pos.x, u.pos.y - inst.phys.pos.y, u.pos.z - inst.phys.pos.z);
          const dAim = aimCenter ? Math.hypot(u.pos.x - aimCenter.x, u.pos.y - aimCenter.y, u.pos.z - aimCenter.z) : dPlayer;
          return dPlayer <= 5.5 || dAim <= 3;
        });
        if (match) {
          trackedEntityId = match.id;
          if (destroyedIds.has(trackedEntityId)) trackedDestroyed = true;
        }
      }
      for (const r of rm) {
        destroyedIds.add(r);
        if (trackedEntityId !== null && r === trackedEntityId) trackedDestroyed = true;
      }
    };
    const onCol = (collectedId: number, collectorId: number) => {
      if (collectorId === inst.entityId) selfCollectedIds.add(collectedId);
    };

    const origin = args.aimAt ?? inst.phys.pos;
    inst.on('entities', onEnt);
    inst.on('collect', onCol);
    try {
      const { receipt } = await runWithReceipt(
        inst,
        signal,
        {
          origin,
          coneRadius: args.watchCoords?.length ? 12 : 6,
          watchCoords: args.watchCoords,
          noiseCheck: deps.mcp.noiseCheckFor(args.instanceId),
          maxWaitMs: 0,
        },
        async () => {
          let ballisticAim: Vec3 | undefined;
          if (aimCenter) {
            const horiz = Math.hypot(aimCenter.x - inst.phys.pos.x, aimCenter.z - inst.phys.pos.z);
            const eyeY = inst.phys.pos.y + inst.eyeHeight(inst.isSneaking());
            const targetY = isIntAim ? Math.floor(args.aimAt!.y) + 0.55 : aimCenter.y;
            const rimY = isIntAim ? Math.floor(args.aimAt!.y) + 1.12 : aimCenter.y + 0.15;
            let maxPeakY = Infinity;
            for (const frac of [0, 0.5, 1]) {
              const sx = Math.floor(inst.phys.pos.x + (aimCenter.x - inst.phys.pos.x) * frac);
              const sz = Math.floor(inst.phys.pos.z + (aimCenter.z - inst.phys.pos.z) * frac);
              for (let by = Math.floor(eyeY) + 1; by <= Math.floor(eyeY + 3.2); by++) {
                const b = inst.world.getInfo(sx, by, sz);
                if (b && b.collision !== 'none') { maxPeakY = Math.min(maxPeakY, by - 0.15); break; }
              }
            }
            const solved = solveDropPitch(eyeY, horiz, targetY, rimY, maxPeakY);
            ballisticAim = {
              x: aimCenter.x,
              y: eyeY - Math.tan((solved.pitchDeg * Math.PI) / 180) * horiz,
              z: aimCenter.z,
            };
          }
          inst.dropHeld(args.count, ballisticAim);
          // Phase 1: up to 400ms to lock spawned item entity
          const p1End = Date.now() + 400;
          while (Date.now() < p1End && trackedEntityId === null && !signal.aborted) {
            await sleep(30, signal);
          }
          // Phase 2: up to 1200ms to observe absorption/transformation or stable resting state
          const p2End = Date.now() + 1200;
          let outcomeAt = 0;
          while (Date.now() < p2End && !signal.aborted) {
            const isSelf = trackedEntityId !== null && selfCollectedIds.has(trackedEntityId);
            if ((trackedDestroyed || isSelf) && !outcomeAt) outcomeAt = Date.now();
            if (outcomeAt && Date.now() - outcomeAt >= 150) break;
            if (trackedEntityId !== null && !trackedDestroyed && Date.now() >= p1End + 350 && !args.aimAt) break;
            await sleep(35, signal);
          }
          return null;
        },
      );

      const selfCollected = trackedEntityId !== null && selfCollectedIds.has(trackedEntityId);
      const outcome = selfCollected
        ? 'picked_back_up'
        : trackedDestroyed
          ? 'absorbed_or_transformed'
          : trackedEntityId !== null
            ? 'resting_in_world'
            : 'unconfirmed';

      return { ok: true, outcome, trackedEntityId, receipt };
    } finally {
      inst.off('entities', onEnt);
      inst.off('collect', onCol);
    }
  });
}

export interface TransferSpec {
  itemReg?: string;
  meta?: number;
  fromSlot?: number;
  toSlot?: number;
  role?: string;
  useShiftClick?: boolean;
  count?: number;
}

async function executeTransferItems(
  deps: McpDeps,
  inst: Instance,
  signal: AbortSignal,
  direction: 'to_container' | 'to_player',
  transfers: TransferSpec[],
  defaultShiftClick?: boolean,
) {
  const open = inst.inv.open;
  if (!open) throw new ActionError('transfer_items 需要先打开容器窗口', 'invalid');
  if (cursorOf(inst)) throw new ActionError('请先清空光标手持物品再使用 transfer_items', 'blocked');

  const wId = open.windowId;
  const gen = open.gen;
  const cs = open.containerSlots;
  const winType = open.type;
  const containerIndices = inst.inv.containerSlotIndices(wId);
  const playerIndices = inst.inv.playerSlotIndices(wId);
  const srcIndices = direction === 'to_container' ? playerIndices : containerIndices;
  const dstIndices = direction === 'to_container' ? containerIndices : playerIndices;

  // Lookup learned knowledge slotRoles for the current machine/container (by windowType+containerSlots or origin block)
  const originInfo = open.origin ? inst.world.getInfo(open.origin.x, open.origin.y, open.origin.z) : null;
  const originReg = originInfo ? canonicalBlockReg(originInfo.name) : null;
  const modHash = computeModListHash(inst.fmlMods());
  const slotRoles: Record<number, string> = {};
  for (const k of deps.knowledge.list(modHash)) {
    if ((k.windowType && k.windowType === winType && k.containerSlots === cs) || (originReg && k.reg === originReg)) {
      if (k.slotRoles) {
        for (const [sk, rv] of Object.entries(k.slotRoles)) slotRoles[Number(sk)] = rv;
      }
    }
  }

  const roleAt = (wireSlot: number): string | undefined => slotRoles[wireSlot];
  const isBlockedRole = (wireSlot: number, requestedRole?: string): boolean => {
    const r = roleAt(wireSlot)?.toLowerCase();
    if (requestedRole) return r !== requestedRole.toLowerCase();
    return r === 'output' || r === 'result' || r === 'upgrade' || r === 'upgrades';
  };
  const isBannedDst = (wireSlot: number, requestedRole?: string) => {
    if (winType === 'minecraft:furnace' && wireSlot === 2) return true;
    if ((winType === 'minecraft:crafting_table' || (cs === 10 && /craft|workbench/i.test(winType))) && wireSlot === 0) return true;
    return isBlockedRole(wireSlot, requestedRole);
  };

  const moved: Array<{ itemReg: string; meta: number; count: number; fromSlot: number; toSlot?: number }> = [];
  const failures: Array<{ index: number; error: string; code?: ActionError['code'] }> = [];
  let totalMovedCount = 0;

  const returnCursor = async (preferSlot: number) => {
    if (!cursorOf(inst)) return;
    const slots = inst.inv.windowSlots(wId);
    const ci = cursorOf(inst)!;
    const prefer = slots[preferSlot];
    if (!prefer || (prefer.id === ci.id && prefer.damage === ci.damage && prefer.nbtHash === ci.nbtHash)) {
      await inst.inv.click({ windowId: wId, gen, slot: preferSlot, button: 0, mode: 0, source: 'task' });
      if (!cursorOf(inst)) return;
    }
    for (const s of playerIndices) {
      if (!cursorOf(inst)) break;
      if (!slots[s]) await inst.inv.click({ windowId: wId, gen, slot: s, button: 0, mode: 0, source: 'task' });
    }
  };

  for (let i = 0; i < transfers.length; i++) {
    if (signal.aborted) throw new ActionError('批量物品转移被中止', 'abort');
    const req = transfers[i]!;
    try {
      if (req.fromSlot === undefined && !req.itemReg) {
        throw new ActionError('每条转移指令需指定 itemReg 或 fromSlot', 'invalid');
      }
      const wantReg = req.itemReg ? assertCleanItemReg(req.itemReg) : null;
      let remaining = req.count ?? Number.MAX_SAFE_INTEGER;
      let movedThisReq = 0;

      const matchSrc = (idx: number): boolean => {
        const s = inst.inv.windowSlots(wId)[idx];
        if (!s) return false;
        if (wantReg) {
          const r = canonicalBlockReg(inst.items.info(s.id, s.damage).name);
          if (r !== wantReg) return false;
        }
        if (req.meta !== undefined && s.damage !== req.meta) return false;
        return true;
      };

      const candidateSrcs: number[] = [];
      if (req.fromSlot !== undefined) {
        const totalSlots = inst.inv.windowSlots(wId).length;
        if (req.fromSlot < 0 || req.fromSlot >= totalSlots) throw new ActionError(`源槽位 ${req.fromSlot} 越界`, 'invalid');
        candidateSrcs.push(req.fromSlot);
      } else {
        for (const s of srcIndices) {
          if (matchSrc(s)) candidateSrcs.push(s);
        }
      }

      if (candidateSrcs.length === 0 || (req.fromSlot !== undefined && !inst.inv.windowSlots(wId)[req.fromSlot])) {
        throw new ActionError(`找不到匹配的源物品${wantReg ? ` (${wantReg})` : ''}`, 'invalid');
      }

      const wantShift = (req.useShiftClick ?? defaultShiftClick) && req.toSlot === undefined;

      for (const sIdx of candidateSrcs) {
        if (remaining <= 0) break;
        const src = inst.inv.windowSlots(wId)[sIdx];
        if (!src) continue;
        const srcReg = canonicalBlockReg(inst.items.info(src.id, src.damage).name);
        const srcMeta = src.damage;
        const tryShift = wantShift && (req.count === undefined || remaining >= src.count);

        if (tryShift) {
          const preCount = src.count;
          const sr = await inst.inv.click({ windowId: wId, gen, slot: sIdx, button: 0, mode: 1, source: 'task' },
            () => signal.aborted ? '转移操作已中止' : null);
          if (sr.status !== 'done') throw new ActionError(sr.reason ?? 'Shift 转移未获服务端确认', sr.status === 'unknown' ? 'unknown' : 'rejected');
          if (sr.movedCount === undefined && (inst.inv.hasPending() || !inst.inv.isReady().ok)) await inst.waitInvReady(signal);
          const post = inst.inv.windowSlots(wId)[sIdx];
          const postCount = post && post.id === src.id && post.damage === src.damage && post.nbtHash === src.nbtHash ? post.count : 0;
          const actual = sr.movedCount ?? Math.max(0, preCount - postCount);
          if (actual === 0) {
            throw new ActionError(sr.reason ?? `Shift 转移源槽 #${sIdx} (${srcReg}) 未被服务端接受`, 'rejected');
          }
          remaining -= actual;
          movedThisReq += actual;
          totalMovedCount += actual;
          moved.push({ itemReg: srcReg, meta: srcMeta, count: actual, fromSlot: sIdx });
          continue;
        }

        const maxStack = inst.items.info(src.id, src.damage).stackSize || 64;
        const rejectedDsts = new Set<number>();

        while (remaining > 0) {
          const curSrc = inst.inv.windowSlots(wId)[sIdx];
          if (!curSrc || curSrc.id !== src.id || curSrc.damage !== src.damage || curSrc.nbtHash !== src.nbtHash) break;
          const takeWant = req.count === undefined ? curSrc.count : Math.min(curSrc.count, remaining);
          const slotsNow = inst.inv.windowSlots(wId);
          let dstIdx = -1;
          let dstRoom = 0;

          if (req.toSlot !== undefined) {
            if (req.toSlot < 0 || req.toSlot >= slotsNow.length) {
              throw new ActionError(`目标槽位 ${req.toSlot} 无效`, 'invalid');
            }
            const d = slotsNow[req.toSlot];
            if (!d) { dstIdx = req.toSlot; dstRoom = maxStack; }
            else if (d.id === src.id && d.damage === src.damage && d.nbtHash === src.nbtHash && d.count < maxStack) {
              dstIdx = req.toSlot; dstRoom = maxStack - d.count;
            }
          } else {
            const orderedDst = [...dstIndices].filter((idx) => !isBannedDst(idx, req.role) && !rejectedDsts.has(idx));
            if (direction === 'to_container') {
              const hasPre = open.playerStart > 0 && orderedDst.some((idx) => idx < open.playerStart);
              const hasPost = open.playerStart >= 0 && orderedDst.some((idx) => idx >= open.playerStart + 36);
              orderedDst.sort((a, b) => {
                if (!req.role) {
                  const ra = roleAt(a)?.toLowerCase() === 'input' ? 0 : 1;
                  const rb = roleAt(b)?.toLowerCase() === 'input' ? 0 : 1;
                  if (ra !== rb) return ra - rb;
                }
                if (hasPre && hasPost) {
                  const pa = a >= open.playerStart + 36 ? 0 : 1;
                  const pb = b >= open.playerStart + 36 ? 0 : 1;
                  if (pa !== pb) return pa - pb;
                }
                return a - b;
              });
            }
            for (const dIdx of orderedDst) {
              const d = slotsNow[dIdx];
              if (d && d.id === src.id && d.damage === src.damage && d.nbtHash === src.nbtHash && d.count < maxStack) {
                dstIdx = dIdx; dstRoom = maxStack - d.count; break;
              }
            }
            if (dstIdx < 0) {
              for (const dIdx of orderedDst) {
                if (!slotsNow[dIdx]) { dstIdx = dIdx; dstRoom = maxStack; break; }
              }
            }
          }

          if (dstIdx < 0 || dstRoom <= 0) {
            if (rejectedDsts.size > 0 && movedThisReq === 0) {
              const lastTried = [...rejectedDsts][rejectedDsts.size - 1]!;
              throw new ActionError(`目标槽位 #${lastTried} 等 ${rejectedDsts.size} 个候选槽均拒绝放入 ${srcReg}（服务器同步后未生效）；请指定正确 toSlot 或开启 useShiftClick`, 'rejected');
            }
            if (movedThisReq === 0) throw new ActionError('目标侧没有可放入的空槽位或可堆叠空间', 'blocked');
            break;
          }

          const preDst = slotsNow[dstIdx];
          const preDstCount = preDst && preDst.id === src.id && preDst.damage === src.damage && preDst.nbtHash === src.nbtHash ? preDst.count : 0;
          const stepMove = Math.min(takeWant, dstRoom);
          const pick = await inst.inv.click({ windowId: wId, gen, slot: sIdx, button: 0, mode: 0, source: 'task' });
          if (pick.status !== 'done') throw new ActionError(`拿起源槽 #${sIdx} 失败: ${pick.reason}`, 'rejected');

          const heldNow = cursorOf(inst);
          if (heldNow && stepMove >= heldNow.count) {
            const put = await inst.inv.click({ windowId: wId, gen, slot: dstIdx, button: 0, mode: 0, source: 'task' });
            if (put.status !== 'done') {
              await returnCursor(sIdx);
              if (req.toSlot === undefined && rejectedDsts.size < 7) {
                rejectedDsts.add(dstIdx);
                continue;
              }
              throw new ActionError(`放入目标槽 #${dstIdx} 失败: ${put.reason}`, 'rejected');
            }
          } else if (heldNow) {
            for (let k = 0; k < stepMove && cursorOf(inst); k++) {
              const putOne = await inst.inv.click({ windowId: wId, gen, slot: dstIdx, button: 1, mode: 0, source: 'task' });
              if (putOne.status !== 'done') break;
            }
          }
          await returnCursor(sIdx);
          if (cursorOf(inst)) throw new ActionError('批量转移后光标未能清空', 'blocked');

          // Reconcile against authoritative server destination slot (never trust optimistic click prediction on Mod GUIs)
          if (!open.trustedPrediction || inst.inv.hasPending() || !inst.inv.isReady().ok) {
            await sleep(60, signal);
            if (inst.inv.hasPending() || !inst.inv.isReady().ok) await inst.waitInvReady(signal);
          }
          const postDst = inst.inv.windowSlots(wId)[dstIdx];
          const sameExact = !!(postDst && postDst.id === src.id && postDst.damage === src.damage && postDst.nbtHash === src.nbtHash);
          const sameNormalizedIntoEmpty = !preDst && !!(postDst && postDst.id === src.id && postDst.damage === src.damage);
          const postDstCount = (sameExact || sameNormalizedIntoEmpty) ? postDst!.count : 0;
          const confirmed = Math.max(0, postDstCount - preDstCount);
          if (confirmed === 0) {
            if (req.toSlot === undefined && rejectedDsts.size < 7) {
              rejectedDsts.add(dstIdx);
              continue;
            }
            throw new ActionError(`目标槽位 #${dstIdx} 拒绝放入 ${srcReg}（服务器同步后未生效）；请指定正确 toSlot 或开启 useShiftClick`, 'rejected');
          }

          remaining -= confirmed;
          movedThisReq += confirmed;
          totalMovedCount += confirmed;
          moved.push({ itemReg: srcReg, meta: srcMeta, count: confirmed, fromSlot: sIdx, toSlot: dstIdx });
          if (req.count === undefined) break;
        }
      }
    } catch (e) {
      if (signal.aborted) throw abortReasonError(signal);
      failures.push({ index: i, error: (e as Error).message, ...(e instanceof ActionError ? { code: e.code } : {}) });
    }
  }

  await sleep(60, signal);
  if (inst.inv.hasPending() || !inst.inv.isReady().ok) await inst.waitInvReady(signal);
  return { ok: failures.length === 0, direction, moved, totalMovedCount, failures };
}

export async function mcpOperateWindow(
  deps: McpDeps,
  args: {
    instanceId: string;
    action: 'open' | 'close' | 'close_backpack' | 'click' | 'button' | 'rename' | 'hold_hotbar' | 'creative_set' | 'preview_craft' | 'transfer_items';
    pos?: Vec3;
    autoMove?: boolean;
    windowId?: number;
    gen?: number;
    slot?: number;
    button?: 0 | 1;
    mode?: 0 | 1;
    splitCount?: number;
    name?: string;
    hotbarSlot?: number;
    itemReg?: string | null;
    meta?: number;
    nbt?: string | Record<string, unknown>;
    count?: number;
    times?: number;
    pattern?: Array<{ gridSlot: number; itemReg: string; meta?: number }>;
    take?: boolean;
    direction?: 'to_container' | 'to_player';
    useShiftClick?: boolean;
    transfers?: TransferSpec[];
  },
) {
  return deps.mcp.runExclusiveAction(args.instanceId, `operate_window:${args.action}`, async (signal) => {
    const { inst } = deps.mgr.get(args.instanceId);
    const prof = deps.library.profileFor(args.instanceId);

    const { result, receipt } = await runWithReceipt(inst, signal, {
      origin: args.pos ?? inst.inv.open?.origin ?? inst.phys.pos,
      noiseCheck: deps.mcp.noiseCheckFor(args.instanceId),
      maxWaitMs: 0,
    }, async () => {
      switch (args.action) {
        case 'open': {
          if (!args.pos) throw new ActionError('open 需要提供容器 pos', 'invalid');
          if (args.autoMove && inst.distTo(args.pos) > REACH - 0.35) {
            await inst.goto(args.pos, 3.6, signal, undefined, { eyeReach: true, allowFlyFallback: true });
          }
          await inst.openContainer(args.pos, signal);
          const w = inst.inv.open;
          const mapOpenSlot = (idx: number, s: InvSlot) => (s ? { slot: idx, ...resolveItemMeta(inst, prof, s, false) } : null);
          const cIdx = w ? inst.inv.containerSlotIndices(w.windowId) : [];
          const pIdx = w ? inst.inv.playerSlotIndices(w.windowId) : [];
          const wSlots = w ? inst.inv.windowSlots(w.windowId) : [];
          return {
            opened: true,
            windowId: w?.windowId,
            gen: w?.gen,
            type: w?.type,
            title: w ? stripMcFormatting(w.title) : undefined,
            containerSlots: w?.containerSlots,
            playerSlotRange: w && w.playerStart >= 0 ? [w.playerStart, w.playerStart + 35] : null,
            containerNonEmpty: cIdx.map((idx) => mapOpenSlot(idx, wSlots[idx] ?? null)).filter(Boolean),
            playerNonEmpty: pIdx.map((idx) => mapOpenSlot(idx, wSlots[idx] ?? null)).filter(Boolean),
          };
        }
        case 'transfer_items': {
          const list = args.transfers ?? [];
          if (list.length === 0) throw new ActionError('transfer_items 需要提供非空 transfers 列表', 'invalid');
          return executeTransferItems(deps, inst, signal, args.direction ?? 'to_container', list, args.useShiftClick);
        }
        case 'close':
          inst.inv.closeWindow();
          return { closed: true };
        case 'close_backpack':
          return inst.inv.closeBackpack();
        case 'hold_hotbar':
          if (args.hotbarSlot === undefined || args.hotbarSlot < 0 || args.hotbarSlot > 8) throw new ActionError('hotbarSlot 需为 0..8', 'invalid');
          inst.holdHotbar(args.hotbarSlot);
          return { heldSlot: args.hotbarSlot };
        case 'creative_set': {
          if (inst.gameMode !== 1) throw new ActionError('creative_set 仅支持创造模式', 'blocked');
          if (inst.inv.open) throw new ActionError('请先关闭容器窗口再使用 creative_set', 'blocked');
          if (args.itemReg === undefined) {
            throw new ActionError('creative_set 必须显式提供 itemReg（字符串注册名如 "minecraft:stone"；若需清空槽位请显式传 itemReg: null 或 "minecraft:air"）', 'invalid');
          }
          const slot = args.slot ?? (36 + inst.inv.heldSlot);
          if (slot < 9 || slot > 45) throw new ActionError('creative_set 槽位需在 9..45 之间', 'invalid');
          const rawReg = args.itemReg;
          const clearing = rawReg === null || rawReg === 'minecraft:air' || rawReg === 'air';
          const parsedNbt = !clearing && args.nbt !== undefined ? parseNbtInput(args.nbt) : null;
          const item = clearing
            ? null
            : {
                id: resolveItemIdByReg(inst, rawReg),
                damage: args.meta ?? 0,
                count: Math.min(Math.max(args.count ?? 64, 1), 64),
                ...(parsedNbt ? { nbt: parsedNbt } : {}),
              };
          const res = await inst.creativeSet(slot, item, 'task');
          if (res.status !== 'done') throw new ActionError(res.reason ?? 'creative_set 未被服务器确认', 'rejected');
          if (slot >= 36 && slot <= 44) inst.holdHotbar(slot - 36);
          const slotAfter = inst.inv.player[slot] ?? null;
          return {
            slot,
            status: res.status,
            reason: res.reason,
            item: item
              ? {
                  reg: canonicalBlockReg(args.itemReg!),
                  meta: item.damage,
                  count: item.count,
                  nbtHash: slotAfter?.nbtHash ?? null,
                  ...(slotAfter?.nbt ? { nbt: simplifyNbt(slotAfter.nbt) } : {}),
                }
              : null,
          };
        }
        case 'click': {
          const wId = args.windowId ?? (inst.inv.open ? inst.inv.open.windowId : 0);
          const gen = args.gen ?? (wId === 0 ? inst.inv.playerGen : inst.inv.open?.gen ?? 0);
          if (args.slot === undefined) throw new ActionError('click 需要提供 slot', 'invalid');
          const mode = (args.mode ?? 0) as 0 | 1;
          let clickSlot = args.slot;
          if (args.splitCount !== undefined && mode !== 1) {
            throw new ActionError('splitCount 仅在 mode=1 (Shift 精确分拆转移) 时生效；精准搬运指定数量请使用 action="transfer_items"', 'invalid');
          }

          // Precision Shift-click (`splitCount`):
          // - player -> container: stage exact N items into an empty player slot via mode=0 before Shift-clicking it
          // - container -> player: place exact N items directly into an empty player slot via mode=0 (or mode=1 if exact)
          if (mode === 1 && args.splitCount !== undefined) {
            if (args.splitCount <= 0) throw new ActionError('splitCount 必须为正整数', 'invalid');
            const slots = inst.inv.windowSlots(wId);
            const src = slots[args.slot];
            if (!src || src.count < args.splitCount) throw new ActionError(`源槽位 ${args.slot} 数量不足 ${args.splitCount}`, 'invalid');
            if (cursorOf(inst)) throw new ActionError('请先清空光标手持物品再使用 splitCount', 'blocked');
            const playerSlots = inst.inv.playerSlotIndices(wId);
            const containerSet = new Set(inst.inv.containerSlotIndices(wId));
            let staging = -1;
            for (const i of playerSlots) {
              if (i !== args.slot && !slots[i]) { staging = i; break; }
            }
            if (staging < 0) throw new ActionError('玩家背包没有空暂存槽可用', 'blocked');
            if (src.count > args.splitCount) {
              const pickup = await inst.inv.click({ windowId: wId, gen, slot: args.slot, button: 0, mode: 0, source: 'task' });
              if (pickup.status !== 'done') throw new ActionError(`分拆拿起失败: ${pickup.reason}`, 'rejected');
              for (let k = 0; k < args.splitCount; k++) {
                const putOne = await inst.inv.click({ windowId: wId, gen, slot: staging, button: 1, mode: 0, source: 'task' });
                if (putOne.status !== 'done') throw new ActionError(`放入暂存槽失败: ${putOne.reason}`, 'rejected');
              }
              if (cursorOf(inst)) {
                const putBack = await inst.inv.click({ windowId: wId, gen, slot: args.slot, button: 0, mode: 0, source: 'task' });
                if (putBack.status !== 'done') throw new ActionError(`归还余量失败: ${putBack.reason}`, 'rejected');
              }
              if (wId !== 0 && containerSet.has(args.slot)) {
                if (inst.inv.open?.origin && !inst.inv.allowResyncClick && !inst.inv.open.trustedPrediction) {
                  const origin = { ...inst.inv.open.origin };
                  inst.inv.closeWindow();
                  await sleep(50, signal);
                  await inst.openContainer(origin, signal);
                } else {
                  await sleep(120, signal);
                  if (inst.inv.hasPending() || !inst.inv.isReady().ok) await inst.waitInvReady(signal);
                }
                return { txId: `split_${Date.now().toString(36)}`, status: 'done', reason: `已从容器精确分拆取出 ${args.splitCount} 个` };
              }
              await inst.waitInvReady(signal);
              clickSlot = staging;
            }
          }

          const res = await inst.inv.click({
            windowId: wId,
            gen,
            slot: clickSlot,
            button: (args.button ?? 0) as 0 | 1,
            mode,
            source: 'task',
          });
          if (res.status === 'rejected') {
            throw new ActionError(res.reason ?? '窗口点击被拒绝', 'rejected');
          }
          if (res.needsReopenResync && inst.inv.open?.origin) {
            const origin = { ...inst.inv.open.origin };
            inst.inv.closeWindow();
            await sleep(50, signal);
            await inst.openContainer(origin, signal);
          } else {
            await sleep(120, signal);
            if (inst.inv.hasPending() || !inst.inv.isReady().ok) {
              await inst.waitInvReady(signal);
            }
          }
          return res;
        }
        case 'button': {
          if (!inst.inv.open) throw new ActionError('当前没有打开容器窗口', 'invalid');
          const wId = args.windowId ?? inst.inv.open.windowId;
          const gen = args.gen ?? inst.inv.open.gen;
          if (args.button === undefined) throw new ActionError('button 需要提供按钮编号', 'invalid');
          return inst.buttonClick({ windowId: wId, gen, button: args.button, source: 'task' });
        }
        case 'rename': {
          if (!inst.inv.open) throw new ActionError('当前没有打开铁砧窗口', 'invalid');
          const wId = args.windowId ?? inst.inv.open.windowId;
          const gen = args.gen ?? inst.inv.open.gen;
          return inst.inv.renameItem({ windowId: wId, gen, name: args.name ?? '' });
        }
        case 'preview_craft': {
          const open = inst.inv.open;
          const valid3x3 = open && (
            open.type === 'minecraft:crafting_table' ||
            (open.containerSlots >= 10 && open.containerSlots <= 20 && (open.playerStart < 0 || open.playerStart >= 10))
          );
          if (open && !valid3x3) {
            throw new ActionError(`当前打开窗口类型「${open.type}」不是 3x3 工作台，请先关闭或打开工作台`, 'invalid');
          }
          const isTable = !!open;
          const wId = open ? open.windowId : 0;
          const gen = open ? open.gen : inst.inv.playerGen;
          const gridMax = isTable ? 9 : 4;
          const workbenchType = isTable ? open.type : 'player_2x2';
          const playerIndices = inst.inv.playerSlotIndices(wId);
          const playerIndexSet = new Set(playerIndices);

          const pattern = args.pattern ?? [];
          if (pattern.length === 0) throw new ActionError('preview_craft 需要提供非空 pattern', 'invalid');
          const seenGrid = new Set<number>();
          for (const p of pattern) {
            if (p.gridSlot < 1 || p.gridSlot > gridMax) {
              throw new ActionError(`gridSlot=${p.gridSlot} 超出 ${workbenchType} 合成格范围 (1..${gridMax})`, 'invalid');
            }
            if (seenGrid.has(p.gridSlot)) throw new ActionError(`gridSlot=${p.gridSlot} 重复`, 'invalid');
            seenGrid.add(p.gridSlot);
          }
          if (cursorOf(inst)) throw new ActionError('请先清空光标手持物品再探测配方', 'blocked');

          const curGrid = inst.inv.windowSlots(wId);
          for (let g = 1; g <= gridMax; g++) {
            if (curGrid[g]) throw new ActionError(`合成格 ${g} 非空，请先清空`, 'blocked');
          }

          const putCursorAway = async (preferSlot?: number) => {
            if (!cursorOf(inst)) return;
            const slotsNow = inst.inv.windowSlots(wId);
            const curItem = cursorOf(inst)!;
            if (preferSlot !== undefined && playerIndexSet.has(preferSlot)) {
              const target = slotsNow[preferSlot];
              if (!target || (target.id === curItem.id && target.damage === curItem.damage && target.nbtHash === curItem.nbtHash && target.count + curItem.count <= inst.items.info(target.id, target.damage).stackSize)) {
                const r = await inst.inv.click({ windowId: wId, gen, slot: preferSlot, button: 0, mode: 0, source: 'task' });
                if (r.status === 'done' && !cursorOf(inst)) return;
              }
            }
            for (let pass = 0; pass < 2 && cursorOf(inst); pass++) {
              const sl = inst.inv.windowSlots(wId);
              const ci = cursorOf(inst)!;
              for (const idx of playerIndices) {
                const s = sl[idx];
                if (pass === 0) {
                  if (s && s.id === ci.id && s.damage === ci.damage && s.nbtHash === ci.nbtHash && s.count < inst.items.info(s.id, s.damage).stackSize) {
                    await inst.inv.click({ windowId: wId, gen, slot: idx, button: 0, mode: 0, source: 'task' });
                    if (!cursorOf(inst)) return;
                  }
                } else if (!s) {
                  await inst.inv.click({ windowId: wId, gen, slot: idx, button: 0, mode: 0, source: 'task' });
                  if (!cursorOf(inst)) return;
                }
              }
            }
          };

          const findInputSlot = (itemReg: string, meta?: number): number => {
            const wantReg = assertCleanItemReg(itemReg);
            const slotsNow = inst.inv.windowSlots(wId);
            for (const idx of playerIndices) {
              const s = slotsNow[idx];
              if (!s) continue;
              const reg = canonicalBlockReg(inst.items.info(s.id, s.damage).name);
              if (reg !== wantReg) continue;
              if (meta !== undefined && s.damage !== meta) continue;
              return idx;
            }
            return -1;
          };

          const requestedTimes = Math.min(Math.max(args.times ?? args.count ?? 1, 1), 64);
          const needByKey = new Map<string, { itemReg: string; meta?: number; perCraft: number }>();
          for (const p of pattern) {
            const wantReg = assertCleanItemReg(p.itemReg);
            const k = `${wantReg}|${p.meta ?? '*'}`;
            const cur = needByKey.get(k);
            if (cur) cur.perCraft++;
            else needByKey.set(k, { itemReg: wantReg, meta: p.meta, perCraft: 1 });
          }

          let maxAffordable = 64;
          let minIngredientStack = 64;
          const invSlotsNow = inst.inv.windowSlots(wId);
          for (const req of needByKey.values()) {
            let have = 0;
            for (const idx of playerIndices) {
              const s = invSlotsNow[idx];
              if (!s) continue;
              const reg = canonicalBlockReg(inst.items.info(s.id, s.damage).name);
              if (reg !== req.itemReg) continue;
              if (req.meta !== undefined && s.damage !== req.meta) continue;
              have += s.count;
              minIngredientStack = Math.min(minIngredientStack, inst.items.info(s.id, s.damage).stackSize || 64);
            }
            if (have < req.perCraft) {
              throw new ActionError(`背包中缺少配方材料 ${req.itemReg}${req.meta !== undefined ? `@${req.meta}` : ''}`, 'invalid');
            }
            maxAffordable = Math.min(maxAffordable, Math.floor(have / req.perCraft));
          }
          const batch = args.take ? Math.min(requestedTimes, maxAffordable, minIngredientStack) : 1;

          let taken = false;
          let craftedTimes = 0;
          let totalOutputCount = 0;
          let output: ReturnType<typeof resolveItemMeta> | null = null;
          let verifiedKey: string | null = null;
          try {
            for (const p of pattern) {
              let rem = batch;
              while (rem > 0) {
                const srcIdx = findInputSlot(p.itemReg, p.meta);
                if (srcIdx < 0) throw new ActionError(`背包中缺少配方材料 ${p.itemReg}${p.meta !== undefined ? `@${p.meta}` : ''}`, 'invalid');
                const pick = await inst.inv.click({ windowId: wId, gen, slot: srcIdx, button: 0, mode: 0, source: 'task' });
                if (pick.status !== 'done') throw new ActionError(`拿起材料失败: ${pick.reason}`, 'rejected');
                const held = cursorOf(inst);
                if (!held) throw new ActionError('拿起材料后光标为空', 'rejected');
                if (held.count <= rem) {
                  const placeAll = await inst.inv.click({ windowId: wId, gen, slot: p.gridSlot, button: 0, mode: 0, source: 'task' });
                  if (placeAll.status !== 'done') throw new ActionError(`放入合成格 ${p.gridSlot} 失败: ${placeAll.reason}`, 'rejected');
                  rem -= held.count;
                } else {
                  for (let k = 0; k < rem; k++) {
                    const placeOne = await inst.inv.click({ windowId: wId, gen, slot: p.gridSlot, button: 1, mode: 0, source: 'task' });
                    if (placeOne.status !== 'done') throw new ActionError(`放入合成格 ${p.gridSlot} 失败: ${placeOne.reason}`, 'rejected');
                  }
                  rem = 0;
                }
                await putCursorAway(srcIdx);
                if (cursorOf(inst)) throw new ActionError('无法将多余材料放回背包', 'blocked');
              }
            }

            await sleep(120, signal);
            if (inst.inv.hasPending() || !inst.inv.isReady().ok) {
              await inst.waitInvReady(signal);
            }

            const outSlot = inst.inv.windowSlots(wId)[0] ?? null;
            if (outSlot) {
              output = resolveItemMeta(inst, prof, outSlot, false);
              const outReg = canonicalBlockReg(output.reg);
              const canonicalInputs = [...pattern]
                .sort((a, b) => a.gridSlot - b.gridSlot)
                .map((p) => ({ slot: p.gridSlot, reg: canonicalBlockReg(p.itemReg), meta: p.meta ?? null }));
              const key = makeRecipeKey(workbenchType, canonicalInputs);
              if (!/^\d+$/.test(outReg)) {
                deps.knowledge.signVerified({
                  key,
                  kind: 'recipe',
                  reg: outReg,
                  meta: output.meta,
                  modListHash: computeModListHash(inst.fmlMods()),
                  recipe: {
                    workbenchType,
                    inputs: canonicalInputs,
                    output: { reg: outReg, meta: output.meta, count: outSlot.count, nbtHash: outSlot.nbtHash },
                  },
                });
                verifiedKey = key;
              }
              if (args.take) {
                for (let t = 0; t < batch; t++) {
                  let curOut = inst.inv.windowSlots(wId)[0] ?? null;
                  if (!curOut && t > 0) {
                    await sleep(60, signal);
                    curOut = inst.inv.windowSlots(wId)[0] ?? null;
                  }
                  if (!curOut) break;
                  const outStackMax = inst.items.info(curOut.id, curOut.damage).stackSize || 64;
                  const c = cursorOf(inst);
                  if (c) {
                    if (c.id !== curOut.id || c.damage !== curOut.damage || c.nbtHash !== curOut.nbtHash || c.count + curOut.count > outStackMax) {
                      await putCursorAway();
                      if (cursorOf(inst)) break;
                    }
                  }
                  const takeRes = await inst.inv.click({ windowId: wId, gen, slot: 0, button: 0, mode: 0, source: 'task', craftingOutput: true });
                  if (takeRes.status !== 'done') break;
                  taken = true;
                  craftedTimes++;
                  totalOutputCount += curOut.count;
                  if (outStackMax <= curOut.count || t === batch - 1) {
                    await sleep(40, signal);
                    if (inst.inv.hasPending() || !inst.inv.isReady().ok) await inst.waitInvReady(signal);
                    await putCursorAway();
                  }
                }
                if (inst.inv.hasPending() || !inst.inv.isReady().ok) await inst.waitInvReady(signal);
                await putCursorAway();
              }
            }
          } finally {
            if (!signal.aborted && inst.conn === 'ready' && (!isTable || inst.inv.open?.gen === gen)) {
              try {
                await putCursorAway();
                const slAfter = inst.inv.windowSlots(wId);
                for (let g = 1; g <= gridMax; g++) {
                  if (!slAfter[g]) continue;
                  const grab = await inst.inv.click({ windowId: wId, gen, slot: g, button: 0, mode: 0, source: 'task' });
                  if (grab.status === 'done') await putCursorAway();
                }
                if (inst.inv.hasPending()) await inst.waitInvReady(signal);
              } catch {
                // ignore cleanup errors if connection dropped
              }
            }
          }

          return {
            matched: !!output,
            workbenchType,
            output,
            taken,
            ...(args.take ? { craftedTimes, totalOutputCount, requestedTimes: batch } : {}),
            verifiedKey,
          };
        }
      }
    });

    const curOpen = inst.inv.open;
    const curWire = curOpen ? inst.inv.windowSlots(curOpen.windowId) : [];
    const curContainerIndices = curOpen ? inst.inv.containerSlotIndices(curOpen.windowId) : [];
    return {
      result,
      window: curOpen
        ? {
            windowId: curOpen.windowId,
            gen: curOpen.gen,
            type: curOpen.type,
            title: curOpen.title,
            containerSlots: curOpen.containerSlots,
            playerSlotRange: curOpen.playerStart >= 0 ? [curOpen.playerStart, curOpen.playerStart + 35] : null,
            containerNonEmpty: curContainerIndices
              .map((idx) => (curWire[idx] ? { slot: idx, ...resolveItemMeta(inst, prof, curWire[idx]!, false) } : null))
              .filter(Boolean),
          }
        : null,
      receipt,
    };
  });
}

export async function mcpSendChat(deps: McpDeps, args: { instanceId: string; text: string }) {
  return deps.mcp.runExclusiveAction(
    args.instanceId,
    'send_chat',
    async (signal) => {
      const { inst } = deps.mgr.get(args.instanceId);
      const { result, receipt } = await runWithReceipt(inst, signal, {
        noiseCheck: deps.mcp.noiseCheckFor(args.instanceId),
        maxWaitMs: 350,
        minWaitMs: 120,
        tailWaitMs: 100,
      }, async () => {
        return inst.sendChat(args.text);
      });
      return { ...result, receipt };
    },
    { allowWhileLoading: true },
  );
}

export type PluginFieldType =
  | 'u8'
  | 'i8'
  | 'u16'
  | 'i16'
  | 'i32'
  | 'i64'
  | 'f32'
  | 'f64'
  | 'bool'
  | 'varint'
  | 'utf8'
  | 'mc_string'
  | 'hex';

export interface PluginField {
  type: PluginFieldType;
  value: number | string | boolean;
}

function encodeVarInt(v: number): Buffer {
  const bytes: number[] = [];
  let u = v | 0;
  do {
    let b = u & 0x7f;
    u >>>= 7;
    if (u !== 0) b |= 0x80;
    bytes.push(b);
  } while (u !== 0);
  return Buffer.from(bytes);
}

function asNum(v: number | string | boolean, type: string): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  if (!Number.isFinite(n)) throw new ActionError(`字段 ${type} 需要有效数值`, 'invalid');
  return n;
}

export function encodePluginPayload(input: { dataHex?: string; dataBase64?: string; fields?: PluginField[] }): Buffer {
  const modes = [input.dataHex !== undefined, input.dataBase64 !== undefined, input.fields !== undefined].filter(Boolean).length;
  if (modes !== 1) {
    throw new ActionError('dataHex、dataBase64 与 fields 必须三选一传入', 'invalid');
  }

  let out: Buffer;
  if (input.dataHex !== undefined) {
    const clean = input.dataHex.replace(/\s+/g, '');
    if (clean.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(clean)) {
      throw new ActionError('dataHex 必须为偶数长度的十六进制字符串', 'invalid');
    }
    out = Buffer.from(clean, 'hex');
  } else if (input.dataBase64 !== undefined) {
    const clean = input.dataBase64.replace(/\s+/g, '');
    if (clean && !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) {
      throw new ActionError('dataBase64 格式无效', 'invalid');
    }
    out = Buffer.from(clean, 'base64');
  } else {
    const chunks: Buffer[] = [];
    for (const f of input.fields!) {
      switch (f.type) {
        case 'bool': {
          if (typeof f.value === 'boolean') chunks.push(Buffer.from([f.value ? 1 : 0]));
          else if (f.value === 0 || f.value === 1) chunks.push(Buffer.from([f.value]));
          else throw new ActionError('bool 字段只接受 true/false 或 0/1', 'invalid');
          break;
        }
        case 'u8': {
          const n = asNum(f.value, 'u8');
          if (!Number.isInteger(n) || n < 0 || n > 255) throw new ActionError(`u8 超出范围 0..255: ${n}`, 'invalid');
          const b = Buffer.allocUnsafe(1); b.writeUInt8(n, 0); chunks.push(b);
          break;
        }
        case 'i8': {
          const n = asNum(f.value, 'i8');
          if (!Number.isInteger(n) || n < -128 || n > 127) throw new ActionError(`i8 超出范围 -128..127: ${n}`, 'invalid');
          const b = Buffer.allocUnsafe(1); b.writeInt8(n, 0); chunks.push(b);
          break;
        }
        case 'u16': {
          const n = asNum(f.value, 'u16');
          if (!Number.isInteger(n) || n < 0 || n > 65535) throw new ActionError(`u16 超出范围 0..65535: ${n}`, 'invalid');
          const b = Buffer.allocUnsafe(2); b.writeUInt16BE(n, 0); chunks.push(b);
          break;
        }
        case 'i16': {
          const n = asNum(f.value, 'i16');
          if (!Number.isInteger(n) || n < -32768 || n > 32767) throw new ActionError(`i16 超出范围 -32768..32767: ${n}`, 'invalid');
          const b = Buffer.allocUnsafe(2); b.writeInt16BE(n, 0); chunks.push(b);
          break;
        }
        case 'i32': {
          const n = asNum(f.value, 'i32');
          if (!Number.isInteger(n) || n < -2147483648 || n > 2147483647) throw new ActionError(`i32 超出 32 位整数范围: ${n}`, 'invalid');
          const b = Buffer.allocUnsafe(4); b.writeInt32BE(n, 0); chunks.push(b);
          break;
        }
        case 'i64': {
          let bi: bigint;
          try {
            if (typeof f.value === 'bigint') bi = f.value;
            else if (typeof f.value === 'number') {
              if (!Number.isSafeInteger(f.value)) throw new Error('unsafe');
              bi = BigInt(f.value);
            } else if (typeof f.value === 'string' && /^-?\d+$/.test(f.value.trim())) {
              bi = BigInt(f.value.trim());
            } else throw new Error('bad');
          } catch {
            throw new ActionError('i64 需要安全整数或整数字符串', 'invalid');
          }
          if (bi < -(1n << 63n) || bi > (1n << 63n) - 1n) throw new ActionError(`i64 超出 64 位有符号范围`, 'invalid');
          const b = Buffer.allocUnsafe(8); b.writeBigInt64BE(bi, 0); chunks.push(b);
          break;
        }
        case 'f32': {
          const n = asNum(f.value, 'f32');
          const b = Buffer.allocUnsafe(4); b.writeFloatBE(n, 0); chunks.push(b);
          break;
        }
        case 'f64': {
          const n = asNum(f.value, 'f64');
          const b = Buffer.allocUnsafe(8); b.writeDoubleBE(n, 0); chunks.push(b);
          break;
        }
        case 'varint': {
          const n = asNum(f.value, 'varint');
          if (!Number.isInteger(n) || n < -2147483648 || n > 2147483647) throw new ActionError(`varint 超出 32 位整数范围: ${n}`, 'invalid');
          chunks.push(encodeVarInt(n));
          break;
        }
        case 'utf8': {
          chunks.push(Buffer.from(String(f.value), 'utf8'));
          break;
        }
        case 'mc_string': {
          const sb = Buffer.from(String(f.value), 'utf8');
          chunks.push(encodeVarInt(sb.length), sb);
          break;
        }
        case 'hex': {
          const clean = String(f.value).replace(/\s+/g, '');
          if (clean.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(clean)) {
            throw new ActionError('hex 字段必须为偶数长度十六进制字符串', 'invalid');
          }
          chunks.push(Buffer.from(clean, 'hex'));
          break;
        }
      }
    }
    out = Buffer.concat(chunks);
  }

  if (out.length > 32767) {
    throw new ActionError(`编码后的负载超过 32767 字节上限 (${out.length})`, 'invalid');
  }
  return out;
}

export async function mcpSendPluginMessage(
  deps: McpDeps,
  args: {
    instanceId: string;
    channel: string;
    dataHex?: string;
    dataBase64?: string;
    fields?: PluginField[];
    allowUnregistered?: boolean;
    waitMs?: number;
    captureAllChannels?: boolean;
    watchCoords?: Vec3[];
  },
) {
  const ch = args.channel.trim();
  if (!ch || ch.length > 64 || /[\x00-\x1f]/.test(ch)) {
    throw new ActionError('插件频道名无效（须为 1..64 个可见字符）', 'invalid');
  }
  if (isSystemChannel(ch)) {
    throw new ActionError(`禁止向系统内部频道「${ch}」发送自定义插件负载`, 'invalid');
  }

  return deps.mcp.runExclusiveAction(args.instanceId, `send_plugin_message:${ch}`, async (signal) => {
    const { inst } = deps.mgr.get(args.instanceId);
    const registeredModChannels = [...inst.registeredChannels].filter((c) => !isSystemChannel(c));
    if (!args.allowUnregistered && !inst.maySendPluginChannel(ch)) {
      throw new ActionError(
        `频道「${ch}」不在服务端已注册 Mod 频道列表中（可用：${registeredModChannels.slice(0, 20).join(', ') || '无'}）；如确认需强制发送请传 allowUnregistered: true`,
        'invalid',
      );
    }

    const buf = encodePluginPayload(args);
    const waitMs = Math.min(Math.max(args.waitMs ?? 400, 0), 3000);
    const replies: Array<{ t: number; channel: string; bytes: number; hex: string }> = [];
    const onReply = (ev: { t: number; channel: string; bytes: number; hex: string }) => {
      if ((args.captureAllChannels || ev.channel === ch) && replies.length < 16) {
        replies.push(ev);
      }
    };
    inst.on('mod_channel', onReply);
    try {
      const { receipt } = await runWithReceipt(
        inst,
        signal,
        {
          origin: inst.inv.open?.origin ?? inst.phys.pos,
          watchCoords: args.watchCoords,
          noiseCheck: deps.mcp.noiseCheckFor(args.instanceId),
          minWaitMs: Math.min(waitMs, 250),
          maxWaitMs: waitMs,
          tailWaitMs: 80,
        },
        async () => {
          inst.sendPluginMessage(ch, buf, args.allowUnregistered);
          return null;
        },
      );
      return {
        ok: true,
        channel: ch,
        bytesSent: buf.length,
        hexSent: buf.subarray(0, 128).toString('hex'),
        replies,
        registeredModChannels,
        receipt,
      };
    } finally {
      inst.off('mod_channel', onReply);
    }
  });
}

export async function mcpModControl(
  deps: McpDeps,
  args: {
    instanceId: string;
    action: 'list' | 'exec';
    adapterId?: string;
    pos?: Vec3;
    control?: string;
    params?: Record<string, unknown>;
    waitMs?: number;
    watchCoords?: Vec3[];
    verbose?: boolean;
  },
) {
  const { inst } = deps.mgr.get(args.instanceId);
  deps.mcp.attachInstance(inst);
  const loadedMods = inst.loadedModIdSet();
  const resolveTargetCtx = () => {
    const targetPos = args.pos ?? inst.inv.open?.origin ?? null;
    const info = targetPos ? inst.world.getInfo(targetPos.x, targetPos.y, targetPos.z) : undefined;
    const isAir = info ? inst.blocks.isAirState(info.state) : false;
    const reg = info && !isAir ? canonicalBlockReg(info.name) : null;
    const meta = info && !isAir ? info.meta : null;
    const te = targetPos && !isAir ? (inst.world.getBlockEntity(targetPos.x, targetPos.y, targetPos.z) ?? null) : null;
    const modState = targetPos && reg
      ? inst.modState.getBlockState({ dim: inst.world.dimension, pos: targetPos, reg, meta: meta ?? 0, mcVersion: inst.mcVersion }, te, loadedMods)
      : null;
    return {
      targetPos,
      reg,
      meta,
      te,
      modState,
      ctx: {
        dim: inst.world.dimension,
        pos: targetPos,
        reg,
        meta,
        mcVersion: inst.mcVersion,
        modState,
        tileEntity: te,
        windowType: inst.inv.open?.type ?? null,
        windowTitle: inst.inv.open?.title ?? null,
      },
    };
  };

  if (args.action === 'list') {
    const active = modAdapters.activeFor(loadedMods, inst.mcVersion);
    const activeAdapters = active.map((a) => ({
      id: a.id,
      name: a.name,
      modIds: a.modIds,
      channels: a.channels,
      priority: a.priority ?? 0,
    }));
    const { targetPos, reg, meta, modState, ctx } = resolveTargetCtx();
    const controls = [...inst.modState.getControls(ctx, loadedMods)];
    if (inst.inv.open && inst.inv.open.meGrid !== null) {
      controls.push({
        adapterId: 'ae2',
        controls: [{
          id: 'me_click',
          label: 'AE2 ME 网格存取',
          description: '操作已打开 AE2 终端的 ME 存储网格（取出、拆分、Shift 直接取出，或把当前光标物品存入 ME 网络）',
          params: [
            { name: 'key', type: 'string', description: 'inspect_window 返回的 meGrid 项 key；留空且不传 itemReg 时表示点击 ME 网格空白处（用于存入光标物品）' },
            { name: 'itemReg', type: 'string', description: '按物品注册名匹配 ME 网格中的物品（未传 key 时使用）' },
            { name: 'meta', type: 'number', description: '可选 damage/meta 值过滤（配合 itemReg 使用）' },
            { name: 'action', type: 'enum', values: ['pickup', 'split', 'shift', 'single'], description: '操作模式：pickup（左键取整组或存入）| split（右键取半组或存1个）| shift（Shift 直接进背包）| single（取1个）' },
          ],
        }],
      });
    }
    const subBoxes = reg !== null ? modAdapters.subBoxesFor(reg, meta ?? 0, loadedMods, inst.mcVersion, modState) : null;
    return {
      ok: true,
      activeAdapterIds: active.map((a) => a.id),
      ...(args.verbose || !targetPos ? { activeAdapters } : {}),
      targetPos,
      reg,
      meta,
      modState,
      controls,
      ...(subBoxes?.length ? { subBoxes } : {}),
      ...(args.verbose ? {
        registeredModChannels: [...inst.registeredChannels].filter((c) => !isSystemChannel(c)),
        seenModChannels: [...inst.seenModChannels],
      } : {}),
    };
  }

  return deps.mcp.runExclusiveAction(args.instanceId, `mod_control:${args.control ?? 'exec'}`, async (signal) => {
    if (!args.control) throw new ActionError('action="exec" 时必须提供 control 名称', 'invalid');
    if (args.control === 'me_click' && (!args.adapterId || args.adapterId === 'ae2')) {
      const o = inst.inv.open;
      if (!o || o.meGrid === null) {
        throw new ActionError('当前未打开 AE2 ME 终端窗口，无法执行 me_click', 'blocked');
      }
      const p = (args.params ?? {}) as Record<string, unknown>;
      const rawAct = typeof p.action === 'string' ? p.action.trim().toLowerCase() : 'pickup';
      if (rawAct !== 'pickup' && rawAct !== 'split' && rawAct !== 'shift' && rawAct !== 'single') {
        throw new ActionError(`不支持的 me_click action "${rawAct}"（可选 pickup | split | shift | single）`, 'invalid');
      }
      const meAction: Ae2MeAction = rawAct;
      let resolvedKey: string | null = null;
      if (typeof p.key === 'string' && p.key.trim()) {
        resolvedKey = p.key.trim();
      } else if (typeof p.itemReg === 'string' && p.itemReg.trim()) {
        const wantReg = assertCleanItemReg(p.itemReg);
        const wantMeta = p.meta !== undefined ? Number(p.meta) : undefined;
        const hit = inst.inv.getAe2GridList().find((e) => canonicalBlockReg(e.reg) === wantReg && (wantMeta === undefined || e.damage === wantMeta));
        if (!hit) {
          throw new ActionError(`ME 网络中未找到物品 ${wantReg}${wantMeta !== undefined ? `@${wantMeta}` : ''}`, 'invalid');
        }
        resolvedKey = hit.key;
      }
      const tx = await inst.ae2GridClick(o.windowId, o.gen, resolvedKey, meAction, args.waitMs, signal);
      const current = inst.inv.open === o;
      const c = current ? inst.inv.cursor : null;
      return {
        ...tx,
        adapterId: 'ae2',
        control: 'me_click',
        action: meAction,
        key: resolvedKey,
        targetSynced: tx.ok,
        cursor: c ? { id: c.id, reg: canonicalBlockReg(inst.items.info(c.id, c.damage).name), damage: c.damage, count: c.count } : null,
        meGridTotalTypes: current ? o.meGrid.size : null,
      };
    }
    const { targetPos, reg, meta, te, modState: stateBefore, ctx } = resolveTargetCtx();
    let encoded: ReturnType<typeof inst.modState.encodeControl>;
    try {
      encoded = inst.modState.encodeControl(ctx, loadedMods, args.adapterId, args.control, args.params ?? {});
    } catch (e) {
      throw new ActionError(`${(e as Error).message}。请先传目标方块 pos 调用 mod_control({ instanceId, action: "list", pos }) 查询该方块支持的 adapterId、control 与 params`, 'invalid');
    }
    const { adapterId, action } = encoded;

    if (action.kind === 'window_button') {
      const o = inst.inv.open;
      if (!o) throw new ActionError(`控制动作 "${args.control}" 需要在已打开容器中执行`, 'blocked');
      const res = await inst.inv.buttonClick({ windowId: o.windowId, gen: o.gen, button: action.buttonId, source: 'task' }, () => null);
      return {
        ok: res.status === 'done',
        adapterId,
        control: args.control,
        description: action.description,
        buttonId: action.buttonId,
        targetSynced: res.status === 'done',
        tx: res,
      };
    }

    if (isSystemChannel(action.channel)) {
      throw new ActionError(`禁止适配器通过系统频道 ${action.channel} 发送报文`, 'invalid');
    }
    const waitMs = Math.min(Math.max(args.waitMs ?? 350, 0), 3000);
    const matchedReplies: Array<{ channel: string; bytes: number; hex: string }> = [];
    let ignoredOtherReplies = 0;
    const onReply = (entry: { channel: string; bytes: number; hex: string; pos?: Vec3; dim?: number }) => {
      if (entry.channel !== action.channel) return;
      if (targetPos) {
        const pktPos = entry.pos
          ? { pos: entry.pos, dim: entry.dim }
          : modAdapters.extractPacketPos(entry.channel, Buffer.from(entry.hex, 'hex'), loadedMods, inst.mcVersion);
        if (
          !pktPos
          || (pktPos.dim !== undefined && pktPos.dim !== inst.world.dimension)
          || Math.floor(pktPos.pos.x) !== Math.floor(targetPos.x)
          || Math.floor(pktPos.pos.y) !== Math.floor(targetPos.y)
          || Math.floor(pktPos.pos.z) !== Math.floor(targetPos.z)
        ) {
          ignoredOtherReplies++;
          return;
        }
      }
      if (matchedReplies.length < 16) matchedReplies.push({ channel: entry.channel, bytes: entry.bytes, hex: entry.hex });
    };
    inst.on('mod_channel', onReply);
    try {
      const { receipt } = await runWithReceipt(
        inst,
        signal,
        {
          origin: targetPos ?? inst.phys.pos,
          watchCoords: args.watchCoords ?? (targetPos ? [targetPos] : undefined),
          noiseCheck: deps.mcp.noiseCheckFor(args.instanceId),
          minWaitMs: Math.min(waitMs, 200),
          maxWaitMs: waitMs,
          tailWaitMs: 60,
        },
        async () => {
          inst.sendPluginMessage(action.channel, action.payload);
          return null;
        },
      );
      const teAfter = targetPos ? (inst.world.getBlockEntity(targetPos.x, targetPos.y, targetPos.z) ?? null) : null;
      const modStateNow = targetPos && reg
        ? inst.modState.getBlockState({ dim: inst.world.dimension, pos: targetPos, reg, meta: meta ?? 0, mcVersion: inst.mcVersion }, teAfter, loadedMods)
        : null;
      const stateChanged = Boolean(
        modStateNow
        && (
          modStateNow.updatedAt !== stateBefore?.updatedAt
          || JSON.stringify(modStateNow.extra ?? null) !== JSON.stringify(stateBefore?.extra ?? null)
        ),
      );
      const replyReceived = matchedReplies.length > 0;
      const targetSynced = replyReceived || stateChanged;
      return {
        ok: true,
        adapterId,
        control: args.control,
        description: action.description,
        channel: action.channel,
        bytesSent: action.payload.length,
        targetSynced,
        replyReceived,
        stateChanged,
        matchedReplies,
        ignoredOtherReplies,
        ...(modStateNow ? { modStateNow } : {}),
        ...(!targetSynced ? { note: '已发送控制报文，但服务端未针对目标坐标回推同步包（部分 Mod 仅在窗口打开后推送更新）' } : {}),
        receipt,
      };
    } finally {
      inst.off('mod_channel', onReply);
    }
  });
}

export async function mcpRunTaskPlan(
  deps: McpDeps,
  args: { instanceId: string; taskId?: string; task?: unknown; save?: boolean; waitMs?: number },
) {
  const e = deps.mgr.get(args.instanceId);
  deps.mcp.attachInstance(e.inst);
  const st = deps.mcp.stateView(args.instanceId);
  if (st.locked || e.inst.controlOwner) {
    throw new Error(`实例处于锁定或人类控制中（${st.lockDetail || st.lockReason}），不能启动自动化任务`);
  }
  if (e.runner.isBusy()) {
    throw new Error('该实例已有任务正在运行');
  }

  let useTaskId = args.taskId;
  if (args.task) {
    const raw = { ...(args.task as Record<string, unknown>) };
    if (!raw.id) raw.id = `task_mcp_${crypto.randomBytes(4).toString('hex')}`;
    if (!raw.instanceId) raw.instanceId = args.instanceId;
    if (!raw.updatedAt) raw.updatedAt = Date.now();
    if (!raw.layout) raw.layout = {};
    if (!raw.events) raw.events = [];
    if (!raw.auth) {
      raw.auth = { areas: [], allowMine: false, allowPlace: false, allowAttack: false, allowAttackPlayers: false };
    }
    const parsed = taskSchema.safeParse(raw);
    if (!parsed.success) {
      throw new Error(`任务结构校验失败: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}。提示：每个步骤须包含 id 与 kind（不是 type），例：{ name:"搬运", steps:[{ id:"s1", kind:"goto", target:"tg_xxx", range:2 }], auth:{ areas:[], allowMine:false, allowPlace:false, allowAttack:false, allowAttackPlayers:false } }`);
    }
    const task: Task = parsed.data;
    if (task.instanceId !== args.instanceId) throw new Error('任务 instanceId 与参数不一致');
    if (args.save) {
      deps.mgr.saveTask(task);
    } else {
      deps.mgr.setEphemeralTask(task);
    }
    useTaskId = task.id;
  }

  if (!useTaskId) throw new Error('必须提供 taskId 或 task 定义');
  const startRes = e.runner.start(useTaskId);
  if (!startRes.ok) throw new Error(startRes.error ?? '启动任务失败');

  const waitMs = Math.min(Math.max(args.waitMs ?? 0, 0), 30_000);
  if (waitMs > 0) {
    const t0 = Date.now();
    while (Date.now() - t0 < waitMs) {
      if (!e.runner.isBusy()) break;
      await new Promise((r) => setTimeout(r, 80));
    }
  }
  return { taskId: useTaskId, runtime: deps.mgr.runtimeView(args.instanceId) };
}

export async function mcpManageTask(
  deps: McpDeps,
  args: { instanceId: string; action: 'status' | 'pause' | 'resume' | 'step' | 'cancel' | 'set_queue' | 'start_queue'; ack?: 'normal' | 'confirm_unknown'; taskIds?: string[] },
) {
  const e = deps.mgr.get(args.instanceId);
  const st = deps.mcp.stateView(args.instanceId);
  if (args.action !== 'status' && (st.locked || e.inst.controlOwner)) {
    throw new Error(`实例处于锁定或人类控制中（${st.lockDetail || st.lockReason}），不能通过 MCP 修改任务状态`);
  }
  switch (args.action) {
    case 'status':
      return deps.mgr.runtimeView(args.instanceId);
    case 'pause':
      e.runner.pause();
      return deps.mgr.runtimeView(args.instanceId);
    case 'resume': {
      const r = await e.runner.resume(args.ack ?? 'normal');
      if (!r.ok) throw new Error(r.error ?? '继续任务失败');
      return deps.mgr.runtimeView(args.instanceId);
    }
    case 'step': {
      const r = await e.runner.step();
      if (!r.ok) throw new Error(r.error ?? '单步执行失败');
      return deps.mgr.runtimeView(args.instanceId);
    }
    case 'cancel':
      e.runner.cancel();
      return deps.mgr.runtimeView(args.instanceId);
    case 'set_queue':
      e.runner.setQueue(args.taskIds ?? []);
      return deps.mgr.runtimeView(args.instanceId);
    case 'start_queue': {
      const r = e.runner.startQueue();
      if (!r.ok) throw new Error(r.error ?? '启动队列失败');
      return deps.mgr.runtimeView(args.instanceId);
    }
  }
}

export function mcpManageTarget(
  deps: McpDeps,
  args: {
    instanceId: string;
    action: 'list' | 'upsert' | 'delete';
    id?: string;
    name?: string;
    group?: string;
    kind?: TargetKind;
    pos?: Vec3;
    min?: Vec3;
    max?: Vec3;
    points?: Vec3[];
    note?: string;
    slotNotes?: Record<string, string>;
    protected?: boolean;
  },
) {
  const e = deps.mgr.get(args.instanceId);
  if (args.action === 'list') {
    return {
      instanceId: args.instanceId,
      targets: deps.mgr.targets.filter((t) => t.instanceId === args.instanceId),
    };
  }
  const st = deps.mcp.stateView(args.instanceId);
  if (st.locked || e.inst.controlOwner) {
    throw new Error(`实例处于锁定或人类控制中（${st.lockDetail || st.lockReason}），不能通过 MCP 修改作业目标`);
  }
  if (args.action === 'delete') {
    if (!args.id) throw new Error('delete 需要提供目标 id');
    deps.mgr.deleteTarget(args.instanceId, args.id);
    return { ok: true, deleted: args.id };
  }
  if (!args.name || !args.kind) {
    throw new Error('upsert 需要提供 name 与 kind (container|machine|position|area|route)');
  }
  const slotNotes: Record<number, string> | undefined = args.slotNotes
    ? Object.fromEntries(Object.entries(args.slotNotes).map(([k, v]) => [Number(k), v]))
    : undefined;
  const saved = deps.mgr.upsertTarget(args.instanceId, {
    ...(args.id ? { id: args.id } : {}),
    name: args.name,
    group: args.group ?? 'ai',
    kind: args.kind,
    ...(args.pos ? { pos: args.pos } : {}),
    ...(args.min ? { min: args.min } : {}),
    ...(args.max ? { max: args.max } : {}),
    ...(args.points ? { points: args.points } : {}),
    ...(args.note !== undefined ? { note: args.note } : {}),
    ...(slotNotes !== undefined ? { slotNotes } : {}),
    ...(args.protected !== undefined ? { protected: args.protected } : {}),
  });
  return { ok: true, target: saved };
}

export function mcpAnnotateKnowledge(
  deps: McpDeps,
  args: {
    instanceId: string;
    kind: 'target_note' | 'collision' | 'hypothesis';
    targetId?: string;
    note?: string;
    slotNotes?: Record<string, string>;
    protected?: boolean;
    reg?: string;
    collisionMode?: 'full' | 'none' | 'auto';
    meta?: number | null;
    teId?: string | null;
    windowType?: string | null;
    containerSlots?: number | null;
    noDig?: boolean;
    wrenchOnly?: boolean;
  },
) {
  const { inst } = deps.mgr.get(args.instanceId);

  const assertEditable = () => {
    const state = deps.mcp.stateView(args.instanceId);
    if (state.locked || inst.controlOwner) {
      throw new ActionError(`控制已锁定（${state.lockDetail || state.lockReason}），不能修改会影响实例操作的知识`, 'blocked');
    }
  };
  if (args.kind === 'collision') {
    assertEditable();
    if (!args.reg || !args.collisionMode) throw new Error('collision 需要 reg 和 collisionMode');
    deps.mgr.setCollision(args.instanceId, args.reg, args.collisionMode);
    return { ok: true, reg: args.reg, mode: args.collisionMode };
  }

  if (args.kind === 'target_note') {
    if (args.protected !== undefined || args.slotNotes !== undefined) assertEditable();
    if (!args.targetId) throw new Error('target_note 需要 targetId');
    const convertedSlots: Record<number, string> = {};
    if (args.slotNotes) {
      for (const [k, v] of Object.entries(args.slotNotes)) convertedSlots[Number(k)] = v;
    }
    const updated = deps.mgr.annotateTarget(args.instanceId, args.targetId, {
      ...(args.note !== undefined ? { note: args.note } : {}),
      ...(args.slotNotes !== undefined ? { slotNotes: convertedSlots } : {}),
      ...(args.protected !== undefined ? { protected: args.protected } : {}),
    });
    return { ok: true, target: updated };
  }

  if (!args.reg || /^\d+$/.test(args.reg.trim())) throw new Error('知识库严禁存储数字 ID，请使用命名空间注册名');
  const reg = canonicalBlockReg(args.reg.trim());
  if (/^minecraft:\d+$/.test(reg)) throw new Error('知识库严禁存储数字 ID，请使用命名空间注册名');
  const key = `${reg}|${args.meta ?? '*'}|${args.teId ?? ''}|${args.windowType ?? ''}|${args.containerSlots ?? ''}`;
  const previous = deps.knowledge.get(key);
  if (args.noDig !== undefined || args.wrenchOnly !== undefined || args.slotNotes !== undefined
    || (previous?.provenance === 'invalidated' && (previous.noDig || previous.wrenchOnly || previous.slotRoles))) {
    assertEditable();
  }
  const slotRoles: Record<number, string> = {};
  if (args.slotNotes) {
    for (const [k, v] of Object.entries(args.slotNotes)) slotRoles[Number(k)] = v;
  }
  const modListHash = computeModListHash(inst.fmlMods());
  const saved = deps.knowledge.writeHypothesis({
    key,
    kind: 'block_machine',
    reg,
    meta: args.meta ?? null,
    teId: args.teId ?? null,
    windowType: args.windowType ?? null,
    containerSlots: args.containerSlots ?? null,
    modListHash,
    note: args.note,
    ...(args.noDig !== undefined ? { noDig: args.noDig } : {}),
    ...(args.wrenchOnly !== undefined ? { wrenchOnly: args.wrenchOnly } : {}),
    ...(args.slotNotes !== undefined ? { slotRoles } : {}),
  });
  return { ok: true, entry: saved };
}

export interface BatchBlockOp {
  op: 'place' | 'dig';
  pos: Vec3;
  itemReg?: string;
  meta?: number;
  ignoreMeta?: boolean;
  nbt?: string | Record<string, unknown>;
  hotbarSlot?: number;
  face?: number;
  cursor?: { x: number; y: number; z: number };
  yaw?: number;
  pitch?: number;
  sneak?: boolean;
  allowTileEntity?: boolean;
}

const PURE_ORIENTATION_BLOCKS = new Set([
  'minecraft:furnace',
  'minecraft:lit_furnace',
  'minecraft:chest',
  'minecraft:trapped_chest',
  'minecraft:ender_chest',
  'minecraft:ladder',
  'minecraft:hopper',
  'minecraft:dispenser',
  'minecraft:dropper',
  'minecraft:observer',
  'minecraft:piston',
  'minecraft:sticky_piston',
  'minecraft:pumpkin',
  'minecraft:lit_pumpkin',
  'minecraft:lever',
  'minecraft:torch',
  'minecraft:redstone_torch',
  'minecraft:unlit_redstone_torch',
  'minecraft:tripwire_hook',
  'minecraft:end_rod',
  'minecraft:vine',
  'minecraft:trapdoor',
  'minecraft:iron_trapdoor',
  'minecraft:standing_sign',
  'minecraft:wall_sign',
  'minecraft:standing_banner',
  'minecraft:wall_banner',
]);

function isPlacedBlockMetaCompatible(
  reg: string,
  curMeta: number,
  wantMeta: number | undefined,
  isFlattened: boolean,
  ignoreMeta?: boolean,
): boolean {
  if (isFlattened || wantMeta === undefined || ignoreMeta || curMeta === wantMeta) return true;
  if (reg === 'minecraft:anvil') {
    const wantTier = wantMeta >= 4 ? (wantMeta >> 2) : wantMeta;
    return (curMeta >> 2) === wantTier;
  }
  if (reg === 'minecraft:log' || reg === 'minecraft:log2') return (curMeta & 3) === (wantMeta & 3);
  if (reg === 'minecraft:hay_block' || reg === 'minecraft:bone_block') return (curMeta & 3) === (wantMeta & 3);
  if (reg === 'minecraft:quartz_block') return (curMeta >= 2 ? 2 : curMeta) === (wantMeta >= 2 ? 2 : wantMeta);
  if (reg === 'minecraft:stone_slab' || reg === 'minecraft:stone_slab2' || reg === 'minecraft:wooden_slab' || reg === 'minecraft:purpur_slab') {
    return (curMeta & 7) === (wantMeta & 7);
  }
  return (
    PURE_ORIENTATION_BLOCKS.has(reg)
    || /^minecraft:[a-z_]+_stairs$/.test(reg)
    || /^minecraft:[a-z_]+_fence_gate$/.test(reg)
    || /^minecraft:[a-z_]+_button$/.test(reg)
    || /^minecraft:[a-z_]+_glazed_terracotta$/.test(reg)
  );
}

function isSamePlacedBlockReg(curReg: string, wantReg: string): boolean {
  if (!wantReg) return false;
  if (curReg === wantReg) return true;
  return curReg === 'minecraft:lit_furnace' && wantReg === 'minecraft:furnace';
}

function snapshotInvTotals(inst: Instance): Map<string, { reg: string; meta: number; name: string; count: number }> {
  const out = new Map<string, { reg: string; meta: number; name: string; count: number }>();
  for (let i = 9; i <= 44; i++) {
    const s = inst.inv.player[i];
    if (!s) continue;
    const info = inst.items.info(s.id, s.damage);
    const k = `${info.name}|${s.damage}`;
    const cur = out.get(k);
    if (cur) cur.count += s.count;
    else out.set(k, { reg: info.name, meta: s.damage, name: info.displayName, count: s.count });
  }
  return out;
}

async function collectNearbyDrops(inst: Instance, dugPositions: Vec3[], signal: AbortSignal): Promise<{ pickupAttempts: number; remainingDrops: number }> {
  await sleep(250, signal);
  const visitedIds = new Set<number>();
  const deadline = Date.now() + 12_000;
  let attempts = 0;

  const isNearDugOrPlayer = (pos: Vec3) => {
    const pd = Math.hypot(pos.x - inst.phys.pos.x, pos.y - inst.phys.pos.y, pos.z - inst.phys.pos.z);
    if (pd <= 6) return true;
    return dugPositions.some((d) => Math.hypot(pos.x - (d.x + 0.5), pos.y - (d.y + 0.5), pos.z - (d.z + 0.5)) <= 6);
  };

  while (!signal.aborted && Date.now() < deadline && attempts < 8) {
    const drops = [...inst.entities.values()]
      .filter((ent) => ent.kind === 'item' && !visitedIds.has(ent.id) && isNearDugOrPlayer(ent.pos))
      .map((ent) => ({ ent, d: Math.hypot(ent.pos.x - inst.phys.pos.x, ent.pos.y - inst.phys.pos.y, ent.pos.z - inst.phys.pos.z) }))
      .sort((a, b) => a.d - b.d);
    if (drops.length === 0) break;
    const next = drops[0]!.ent;
    visitedIds.add(next.id);
    attempts++;
    try {
      await inst.goto(next.pos, 1.0, signal);
      await sleep(120, signal);
    } catch {
      // Unreachable drop (leaf pocket / pit); skip cleanly without failing batch
    }
  }
  const remainingDrops = [...inst.entities.values()].filter((ent) => ent.kind === 'item' && isNearDugOrPlayer(ent.pos)).length;
  return { pickupAttempts: attempts, remainingDrops };
}

const PLACE_SUPPORT_FACES: ReadonlyArray<readonly [number, number, number, number]> = [
  [0, -1, 0, 1],
  [0, 1, 0, 0],
  [0, 0, -1, 3],
  [0, 0, 1, 2],
  [-1, 0, 0, 5],
  [1, 0, 0, 4],
];

function hasPlaceSupportNow(inst: Instance, step: BatchBlockOp): boolean {
  const { x, y, z } = step.pos;
  if (step.face !== undefined) {
    const match = PLACE_SUPPORT_FACES.find((f) => f[3] === step.face);
    if (!match) return false;
    const nx = x + match[0], ny = y + match[1], nz = z + match[2];
    const n = inst.world.getInfo(nx, ny, nz);
    const ns = inst.world.getState(nx, ny, nz);
    return !!(n && ns !== undefined && !inst.blocks.isAirState(ns) && !n.fluid);
  }
  for (const [dx, dy, dz] of PLACE_SUPPORT_FACES) {
    const nx = x + dx, ny = y + dy, nz = z + dz;
    const n = inst.world.getInfo(nx, ny, nz);
    if (!n || n.fluid) continue;
    if (n.collision === 'full') return true;
    if (n.collision === 'partial') {
      const ns = inst.world.getState(nx, ny, nz);
      if (ns !== undefined && !inst.blocks.isAirState(ns)) return true;
    }
  }
  return false;
}

interface IndexedBatchBlockOp {
  origIdx: number;
  step: BatchBlockOp;
}

function matchesPlacement(inst: Instance, pos: Vec3, reg: string, meta?: number, ignoreMeta?: boolean): boolean {
  const block = inst.world.getInfo(pos.x, pos.y, pos.z);
  if (!block || inst.blocks.isAirState(block.state)) return false;
  const actual = canonicalBlockReg(block.name);
  return isSamePlacedBlockReg(actual, reg)
    && isPlacedBlockMetaCompatible(actual, block.meta, meta, inst.blocks.isFlattened, ignoreMeta);
}

function batchPosKey(x: number, y: number, z: number): string {
  return `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;
}

function* batchExecutionOrder(inst: Instance, steps: IndexedBatchBlockOp[], optimize: boolean, ignoreMeta?: boolean) {
  if (!optimize || steps.length < 2) { yield* steps; return; }
  type Node = IndexedBatchBlockOp & { status: 'waiting' | 'ready' | 'satisfied' | 'done' };
  const nodes: Node[] = steps.map(step => ({ ...step, status: 'waiting' }));
  const byPos = new Map<string, Node>();
  const readyCells = new Map<string, Set<Node>>();
  const ready: Node[] = [], satisfied: Node[] = [];
  let nextReady = 0, nextSatisfied = 0, nextInput = 0;
  const cell = (x: number, y: number, z: number) => batchPosKey(x / 8, y / 8, z / 8);
  const refresh = (node: Node | undefined) => {
    if (!node || node.status === 'done') return;
    const s = node.step, p = s.pos;
    const st = inst.world.getState(p.x, p.y, p.z);
    const isSatisfied = s.op === 'dig' ? st !== undefined && inst.blocks.isAirState(st)
      : !!s.itemReg && st !== undefined && !inst.blocks.isAirState(st)
        && matchesPlacement(inst, p, canonicalBlockReg(s.itemReg), s.meta, s.ignoreMeta ?? ignoreMeta);
    const status = isSatisfied ? 'satisfied' : s.op === 'dig' || hasPlaceSupportNow(inst, s) ? 'ready' : 'waiting';
    if (node.status === status) return;
    const k = cell(p.x, p.y, p.z);
    if (node.status === 'ready') readyCells.get(k)?.delete(node);
    node.status = status;
    if (status === 'satisfied') satisfied.push(node);
    if (status === 'ready') {
      let bucket = readyCells.get(k);
      if (!bucket) readyCells.set(k, bucket = new Set());
      bucket.add(node);
      ready.push(node);
    }
  };
  for (const n of nodes) {
    const p = n.step.pos;
    byPos.set(batchPosKey(p.x, p.y, p.z), n);
    refresh(n);
  }
  const score = (n: Node) => {
    const p = n.step.pos;
    const d = inst.distTo(p);
    if (n.step.op === 'dig') return -p.y * 8 + d;
    return d + (!inst.phys.flying ? Math.max(0, p.y - inst.phys.pos.y - 5) * 12 : 0);
  };
  ready.sort((a, b) => score(a) - score(b) || a.origIdx - b.origIdx);
  const refreshNear = (x: number, y: number, z: number) => {
    refresh(byPos.get(batchPosKey(x, y, z)));
    if (nodes[0]!.step.op === 'place') {
      for (const [dx, dy, dz] of PLACE_SUPPORT_FACES) refresh(byPos.get(batchPosKey(x + dx, y + dy, z + dz)));
    }
  };
  const reachable = (): Node | undefined => {
    const p = inst.phys.pos;
    const held = inst.inv.player[36 + inst.inv.heldSlot];
    const heldReg = held && canonicalBlockReg(inst.items.info(held.id, held.damage).name);
    let best: Node | undefined, bestScore = Infinity;
    for (let x = Math.floor((p.x - REACH - 1) / 8); x <= Math.floor((p.x + REACH + 1) / 8); x++) {
      for (let y = Math.floor((p.y - REACH - 1) / 8); y <= Math.floor((p.y + REACH + 2) / 8); y++) {
        for (let z = Math.floor((p.z - REACH - 1) / 8); z <= Math.floor((p.z + REACH + 1) / 8); z++) {
          const bucket = readyCells.get(batchPosKey(x, y, z));
          if (!bucket) continue;
          for (const n of bucket) {
            const s = n.step, d = inst.distTo(s.pos);
            if (d > REACH - 0.35) continue;
            if (s.op === 'place' && isOverlappingTarget(p, s.pos)) continue;
            const standing = !inst.phys.flying && Math.abs(s.pos.x + 0.5 - p.x) < 0.805
              && Math.abs(s.pos.z + 0.5 - p.z) < 0.805 && Math.floor(s.pos.y) === Math.floor(p.y - 0.05);
            const value = s.op === 'dig' ? -s.pos.y * 8 - d * 0.2 + (standing ? 100 : 0)
              : -d * 0.5 + s.pos.y * 0.05 - (s.itemReg && canonicalBlockReg(s.itemReg) === heldReg
                && (inst.blocks.isFlattened || s.meta === undefined || s.meta === held?.damage) ? 0.35 : 0);
            if (value < bestScore || (value === bestScore && best && n.origIdx < best.origIdx)) { best = n; bestScore = value; }
          }
        }
      }
    }
    return best;
  };
  inst.on('blockchange', refreshNear);
  try {
    for (let count = 0; count < nodes.length; count++) {
      while (nextSatisfied < satisfied.length && satisfied[nextSatisfied]!.status !== 'satisfied') nextSatisfied++;
      let pick: Node | undefined = satisfied[nextSatisfied];
      if (pick) nextSatisfied++;
      if (!pick) {
        pick = reachable();
      }
      if (!pick) {
        while (nextReady < ready.length && ready[nextReady]!.status !== 'ready') nextReady++;
        pick = ready[nextReady];
      }
      if (!pick) {
        while (nodes[nextInput]?.status === 'done') nextInput++;
        pick = nodes[nextInput]!;
      }
      const p = pick.step.pos;
      readyCells.get(cell(p.x, p.y, p.z))?.delete(pick);
      pick.status = 'done';
      yield pick;
      refreshNear(p.x, p.y, p.z);
    }
  } finally {
    inst.off('blockchange', refreshNear);
  }
}

function partitionBatchSegments(actions: BatchBlockOp[], optimizeOrder: boolean): IndexedBatchBlockOp[][] {
  if (!optimizeOrder || actions.length <= 1) {
    return [actions.map((step, origIdx) => ({ origIdx, step }))];
  }
  const segments: IndexedBatchBlockOp[][] = [];
  let cur: IndexedBatchBlockOp[] = [];
  let curOp: 'place' | 'dig' | null = null;
  let seenCoords = new Set<string>();
  for (let i = 0; i < actions.length; i++) {
    const step = actions[i]!;
    const pk = `${Math.floor(step.pos.x)},${Math.floor(step.pos.y)},${Math.floor(step.pos.z)}`;
    if (curOp !== null && (step.op !== curOp || seenCoords.has(pk))) {
      segments.push(cur);
      cur = [];
      seenCoords = new Set<string>();
    }
    curOp = step.op;
    seenCoords.add(pk);
    cur.push({ origIdx: i, step });
  }
  if (cur.length > 0) segments.push(cur);
  return segments;
}

export async function mcpBatchBlocks(
  deps: McpDeps,
  args: {
    instanceId: string;
    actions: BatchBlockOp[];
    hotbarSlot?: number;
    ignoreMeta?: boolean;
    autoMove?: boolean;
    autoHold?: boolean;
    autoCreative?: boolean;
    allowOverwriteNbt?: boolean;
    collectDrops?: boolean;
    stopOnError?: boolean;
    stepDelayMs?: number;
    optimizeOrder?: boolean;
  },
) {
  let releaseScaffoldWatch: (() => void) | undefined;
  return deps.mcp.runExclusiveAction(args.instanceId, 'batch_blocks', async (signal) => {
    const { inst } = deps.mgr.get(args.instanceId);
    const spec = versionSpecOf(inst.mcVersion);
    const autoMove = args.autoMove !== false;
    const autoHold = args.autoHold !== false;
    const autoCreative = args.autoCreative !== false;
    const optimizeOrder = args.optimizeOrder !== false && autoMove;
    const stepDelayMs = Math.min(Math.max(args.stepDelayMs ?? 20, 0), 500);
    const t0 = Date.now();
    let succeeded = 0;
    let skipped = 0;
    const skippedPositions: Vec3[] = [];
    const overwrittenHotbarSlots: OverwrittenHotbarEntry[] = [];
    const redirectedHotbarSlots: RedirectedHotbarEntry[] = [];
    const recordOverwrite = (o: OverwrittenHotbarEntry) => {
      const existing = overwrittenHotbarSlots.find((e) => e.slot === o.slot);
      if (existing) {
        existing.overwriteCount = (existing.overwriteCount ?? 1) + 1;
      } else {
        overwrittenHotbarSlots.push({ ...o });
      }
    };
    const failures: Array<{ index: number; op: 'place' | 'dig'; pos: Vec3; error: string }> = [];
    const dugPositions: Vec3[] = [];
    const invBefore = args.collectDrops && inst.gameMode !== 1 ? snapshotInvTotals(inst) : null;
    const allDigSet = new Set(
      args.actions
        .filter((a) => a.op === 'dig')
        .map((a) => `${Math.floor(a.pos.x)},${Math.floor(a.pos.y)},${Math.floor(a.pos.z)}`),
    );

    const isStandingOnBlock = (pos: Vec3) => {
      if (inst.phys.flying) return false;
      const p = inst.phys.pos;
      return (
        Math.abs(Math.floor(pos.x) + 0.5 - p.x) < 0.805
        && Math.abs(Math.floor(pos.z) + 0.5 - p.z) < 0.805
        && Math.floor(pos.y) === Math.floor(p.y - 0.05)
      );
    };

    const stepOffBlockBeforeDig = async (pos: Vec3) => {
      if (!isStandingOnBlock(pos)) return;
      const px = Math.floor(inst.phys.pos.x), py = Math.floor(inst.phys.pos.y), pz = Math.floor(inst.phys.pos.z);
      const ringOffsets = [
        [0, 0],
        [1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1],
        [2, 0], [-2, 0], [0, 2], [0, -2], [2, 1], [2, -1], [-2, 1], [-2, -1], [1, 2], [-1, 2], [1, -2], [-1, -2],
        [3, 0], [-3, 0], [0, 3], [0, -3],
      ];
      for (const dy of [0, 1, -1]) {
        for (const [dx, dz] of ringOffsets) {
          const cx = px + dx!, cy = py + dy, cz = pz + dz!;
          const floorKey = `${cx},${cy - 1},${cz}`;
          if (allDigSet.has(floorKey)) continue;
          if (Math.hypot(cx + 0.5 - (pos.x + 0.5), cy + 1 - (pos.y + 0.5), cz + 0.5 - (pos.z + 0.5)) > REACH - 0.35) continue;
          if (!isStandCellWalkable(inst, cx, cy, cz)) continue;
          try {
            if (cx === px && cy === py && cz === pz) {
              await inst.followPath([{ ...inst.phys.pos }, { x: cx, y: cy, z: cz }], signal);
            } else {
              await inst.goto({ x: cx, y: cy, z: cz }, 0.25, signal);
            }
            if (!isStandingOnBlock(pos)) return;
          } catch {
            // Try next safe cell
          }
        }
      }
      if (isStandingOnBlock(pos)) {
        throw new ActionError(`安全保护：脚下正踩着待挖掘方块 (${pos.x},${pos.y},${pos.z}) 且附近无非拆区安全落脚点，已跳过以防高空坠落`, 'blocked');
      }
    };


    const SCAFFOLD_REGS = [
      'minecraft:dirt',
      'minecraft:cobblestone',
      'minecraft:netherrack',
      'minecraft:stone',
      'minecraft:planks',
      'minecraft:sandstone',
      'minecraft:end_stone',
    ];
    type Scaffold = { pos: Vec3; reg: string; dimension: number; state?: number; confirmed: boolean; replaced: boolean };
    const tempScaffoldBlocks = new Map<string, Scaffold>();
    const scaffoldCleanupSkipped: Array<{ pos: Vec3; reason: string }> = [];
    const onScaffoldChange = (x: number, y: number, z: number, state: number) => {
      const entry = tempScaffoldBlocks.get(batchPosKey(x, y, z));
      if (!entry) return;
      if (entry.state === undefined && !inst.blocks.isAirState(state)) entry.state = state;
      else if (entry.state !== undefined && entry.state !== state) entry.replaced = true;
    };
    const invalidateScaffoldChunk = (cx: number, cz: number) => {
      for (const e of tempScaffoldBlocks.values()) {
        if (e.pos.x >> 4 === cx && e.pos.z >> 4 === cz) e.replaced = true;
      }
    };
    const invalidateScaffolds = () => { for (const e of tempScaffoldBlocks.values()) e.replaced = true; };
    const assertOwnedScaffold = (e: Scaffold) => {
      const { x, y, z } = e.pos;
      if (!e.confirmed || e.replaced || e.state === undefined || inst.world.dimension !== e.dimension
        || inst.world.getState(x, y, z) !== e.state || !matchesPlacement(inst, e.pos, e.reg)) {
        throw new ActionError('脚手架已被替换或无法确认原方块', 'blocked');
      }
      assertCanDigPos(deps, inst, args.instanceId, e.pos);
    };

    const findInventoryScaffoldSpec = (): { itemReg: string; meta: number } | null => {
      for (const want of SCAFFOLD_REGS) {
        for (let slot = 9; slot <= 44; slot++) {
          const s = inst.inv.player[slot];
          if (!s || s.nbt || s.count <= 0) continue;
          const info = inst.items.info(s.id, s.damage);
          if (canonicalBlockReg(info.name) === want) {
            return { itemReg: want, meta: s.damage };
          }
        }
      }
      return null;
    };

    const autoPillarScaffoldToReach = async (target: Vec3, forceStepUp = false): Promise<boolean> => {
      if (inst.allowFlying) return false;
      const curFeetY = Math.floor(inst.phys.pos.y);
      if (target.y <= curFeetY + 1) return false;
      const scaf = findInventoryScaffoldSpec();
      if (!scaf) return false;
      const candidateOffsets = [
        [1, 0], [-1, 0], [0, 1], [0, -1],
        [1, 1], [1, -1], [-1, 1], [-1, -1],
        [2, 0], [-2, 0], [0, 2], [0, -2],
      ];
      let chosenCol: { x: number; baseY: number; z: number } | null = null;
      for (const [dx, dz] of candidateOffsets) {
        const sx = Math.floor(target.x) + dx!;
        const sz = Math.floor(target.z) + dz!;
        for (let by = Math.min(curFeetY + 2, Math.floor(target.y) - 1); by >= Math.max(inst.world.minY + 1, curFeetY - 4); by--) {
          if (!isStandCellWalkable(inst, sx, by, sz)) continue;
          let shaftClear = true;
          for (let cy = by; cy <= Math.floor(target.y); cy++) {
            const st = inst.world.getState(sx, cy, sz);
            if (st === undefined || !inst.blocks.isAirState(st)) { shaftClear = false; break; }
          }
          if (!shaftClear) continue;
          try {
            await inst.goto({ x: sx, y: by, z: sz }, 0.3, signal);
            chosenCol = { x: sx, baseY: Math.floor(inst.phys.pos.y), z: sz };
            break;
          } catch { /* try next */ }
        }
        if (chosenCol) break;
      }
      if (!chosenCol) return false;

      let curY = chosenCol.baseY;
      let steps = 0;
      while ((forceStepUp ? steps < 2 || inst.distTo(target) > REACH - 0.45 : inst.distTo(target) > REACH - 0.45) && curY < Math.floor(target.y) && steps < 16) {
        const landing = { x: chosenCol.x, y: curY, z: chosenCol.z };
        const dimension = inst.world.dimension;
        await deps.mcp.ensureProtectedAreaApproved(args.instanceId, landing, dimension, scaf.itemReg, 'place_block', signal);
        await ensureHeldItem(inst, signal, { itemReg: scaf.itemReg, meta: scaf.meta, autoCreative: false });
        inst.autoInput = { forward: 0, strafe: 0, jump: true, sneak: false, sprint: false };
        try {
          const jumpStart = Date.now();
          while (Date.now() - jumpStart < 650 && inst.phys.pos.y < curY + 1.02) {
            await sleep(30, signal);
          }
        } finally {
          inst.autoInput = null;
        }
        if (inst.phys.pos.y < curY + 0.95) break;
        const before = inst.world.getState(landing.x, landing.y, landing.z);
        const hand = inst.inv.player[36 + inst.inv.heldSlot];
        if (dimension !== inst.world.dimension || before === undefined || !inst.blocks.isAirState(before)
          || !hand || canonicalBlockReg(inst.items.info(hand.id, hand.damage).name) !== scaf.itemReg || hand.damage !== scaf.meta) {
          throw new ActionError('脚手架落点或手持材料已变化', 'blocked');
        }
        if (!releaseScaffoldWatch) {
          inst.on('blockchange', onScaffoldChange);
          inst.on('chunk', invalidateScaffoldChunk);
          inst.on('unload', invalidateScaffoldChunk);
          inst.on('world.reset', invalidateScaffolds);
          releaseScaffoldWatch = () => {
            inst.off('blockchange', onScaffoldChange);
            inst.off('chunk', invalidateScaffoldChunk);
            inst.off('unload', invalidateScaffoldChunk);
            inst.off('world.reset', invalidateScaffolds);
          };
        }
        const record: Scaffold = { pos: landing, reg: scaf.itemReg, dimension, replaced: false, confirmed: false };
        tempScaffoldBlocks.set(batchPosKey(landing.x, landing.y, landing.z), record);
        await inst.place(landing, signal, { face: 1 });
        const state = inst.world.getState(landing.x, landing.y, landing.z);
        if (record.replaced || state === undefined || (record.state !== undefined && record.state !== state)
          || !matchesPlacement(inst, landing, scaf.itemReg, scaf.meta)) {
          record.replaced = true;
          throw new ActionError('服务器确认的脚手架与放置材料不符', 'unknown');
        }
        record.state = state;
        record.confirmed = true;
        curY++;
        steps++;
        await sleep(120, signal);
      }
      return inst.distTo(target) <= REACH - 0.25 && (!forceStepUp || steps > 0);
    };

    const reachForBatchTarget = async (target: Vec3, op: 'place' | 'dig') => {
      if (inst.distTo(target) <= REACH - 0.35) return;
      try {
        await inst.goto(target, 3.75, signal, undefined, { eyeReach: true, allowFlyFallback: true });
      } catch (ge) {
        if (op === 'place' && !inst.allowFlying) {
          const ok = await autoPillarScaffoldToReach(target);
          if (ok) return;
        }
        throw ge;
      }
    };

    const segments = partitionBatchSegments(args.actions, optimizeOrder);
    let processedCount = 0;
    let stopAll = false;

    for (const seg of segments) {
      if (stopAll) break;
      for (const { origIdx, step } of batchExecutionOrder(inst, seg, optimizeOrder, args.ignoreMeta)) {
        if (signal.aborted) throw abortReasonError(signal, '批量方块操作被中止');
        processedCount++;
        deps.mcp.setActiveToolLabel(args.instanceId, `batch_blocks (${processedCount}/${args.actions.length})`);
        try {
          if (step.op === 'place') {
            const wantReg = step.itemReg ? assertCleanItemReg(step.itemReg) : '';
            const curSt = inst.world.getState(step.pos.x, step.pos.y, step.pos.z);
            const curInfo = inst.world.getInfo(step.pos.x, step.pos.y, step.pos.z);
            if (curSt !== undefined && !inst.blocks.isAirState(curSt)) {
              const curReg = curInfo ? canonicalBlockReg(curInfo.name) : '';
              const curMeta = curInfo?.meta ?? 0;
              const metaOk = isPlacedBlockMetaCompatible(curReg, curMeta, step.meta, spec.isFlattened, step.ignoreMeta ?? args.ignoreMeta);
              if (isSamePlacedBlockReg(curReg, wantReg) && metaOk) {
                skipped++;
                if (skippedPositions.length < 20) skippedPositions.push({ ...step.pos });
                continue;
              }
              if (!curInfo || curInfo.collision !== 'none' || !curInfo.fluid) {
                throw new ActionError(`放置位置已被 ${curReg || '其他方块'}${!spec.isFlattened && curInfo ? `@${curMeta}` : ''} 占用`, 'invalid');
              }
            }
            const effPlaceHotbar = step.hotbarSlot ?? args.hotbarSlot;
            const selectRequested = () => ensureHeldItem(inst, signal, {
              hotbarSlot: effPlaceHotbar, itemReg: step.itemReg, meta: step.meta, nbt: step.nbt,
              autoCreative, allowOverwriteNbt: args.allowOverwriteNbt, onOverwrite: recordOverwrite,
              onRedirect: r => redirectedHotbarSlots.push(r),
            });
            if (autoHold && (effPlaceHotbar !== undefined || step.itemReg)) await selectRequested();
            const intent = inst.inv.player[36 + inst.inv.heldSlot];
            if (!intent) {
              throw new ActionError('当前手持槽为空（minecraft:air），无法放置方块；请传入 itemReg 或选择非空 hotbarSlot', 'invalid');
            }
            const requestedReg = canonicalBlockReg(inst.items.info(intent.id, intent.damage).name);
            if ((wantReg && wantReg !== requestedReg) || (step.meta !== undefined && step.meta !== intent.damage && !spec.isFlattened)) {
              throw new ActionError('当前手持物与放置请求不匹配', 'blocked');
            }
            const { id, damage, nbtHash: hash } = intent;
            const matchesHand = (s: InvSlot | undefined) => !!s && s.id === id && s.damage === damage && s.nbtHash === hash;
            const approvedDimension = inst.world.dimension;
            await deps.mcp.ensureProtectedAreaApproved(args.instanceId, step.pos, approvedDimension, requestedReg, 'place_block', signal);
            if (autoMove) {
              await reachForBatchTarget(step.pos, 'place');
              await stepAsideIfOverlapping(inst, step.pos, signal);
            }
            const place = async (sneak = step.sneak) => {
              if (!matchesHand(inst.inv.player[36 + inst.inv.heldSlot])) {
                const hotbar = inst.inv.player.slice(36, 45).findIndex(matchesHand);
                if (hotbar >= 0) inst.holdHotbar(hotbar);
                else if (inst.inv.player.slice(9, 36).some(matchesHand)) {
                  await ensureHeldItem(inst, signal, { itemReg: requestedReg, meta: damage, exactNbtHash: hash });
                } else if (autoHold && step.itemReg) await selectRequested();
              }
              if (!matchesHand(inst.inv.player[36 + inst.inv.heldSlot]) || inst.world.dimension !== approvedDimension) {
                throw new ActionError('放置前手持物或所在维度已变化', 'blocked');
              }
              await inst.place(step.pos, signal, { face: step.face, cursor: step.cursor, yaw: step.yaw, pitch: step.pitch, sneak });
            };
            const climbAndPlace = async (error: unknown) => {
              if (inst.allowFlying || !autoMove || step.pos.y <= Math.floor(inst.phys.pos.y) + 1
                || !await autoPillarScaffoldToReach(step.pos, true)) throw error;
              await stepAsideIfOverlapping(inst, step.pos, signal);
              await place();
            };
            try {
              await place();
            } catch (error) {
              const message = (error as Error).message;
              if (message.includes('右键相邻方块打开了界面') && step.sneak !== false) {
                if (inst.inv.open) inst.inv.closeWindow();
                await sleep(80, signal);
                await place(true);
              } else if (message === '服务器未确认放置') {
                await sleep(150, signal);
                const state = inst.world.getState(step.pos.x, step.pos.y, step.pos.z);
                if (state === undefined || inst.blocks.isAirState(state)) {
                  try { await place(); } catch (second) { await climbAndPlace(second); }
                }
              } else if (message.startsWith('放置位置超出')) {
                await climbAndPlace(error);
              } else {
                throw error;
              }
            }
            if (!matchesPlacement(inst, step.pos, requestedReg, step.meta ?? damage, step.ignoreMeta ?? args.ignoreMeta)) {
              const actual = inst.world.getInfo(step.pos.x, step.pos.y, step.pos.z);
              throw new ActionError(`服务端放置结果 ${actual ? canonicalBlockReg(actual.name) + '@' + actual.meta : '未知'} 与请求 ${requestedReg}@${step.meta ?? damage} 不符`, 'unknown');
            }
            succeeded++;
          } else {
            const curSt = inst.world.getState(step.pos.x, step.pos.y, step.pos.z);
            if (curSt !== undefined && inst.blocks.isAirState(curSt)) {
              skipped++;
              if (skippedPositions.length < 20) skippedPositions.push({ ...step.pos });
              continue;
            }
            assertCanDigPos(deps, inst, args.instanceId, step.pos, step.allowTileEntity);
            if (autoHold && (step.hotbarSlot !== undefined || step.itemReg)) {
              await ensureHeldItem(inst, signal, {
                hotbarSlot: step.hotbarSlot,
                itemReg: step.itemReg,
                meta: step.meta,
                autoCreative: false,
              });
            } else if (autoHold && inst.gameMode !== 1 && curSt !== undefined) {
              const bestH = inst.bestHotbarToolForState(curSt);
              if (bestH !== null && bestH !== inst.inv.heldSlot) {
                inst.holdHotbar(bestH);
              }
            }
            if (autoMove) {
              await stepOffBlockBeforeDig(step.pos);
              if (inst.distTo(step.pos) > REACH - 0.35) {
                await reachForBatchTarget(step.pos, 'dig');
                await stepOffBlockBeforeDig(step.pos);
              }
              if (step.face === undefined) {
                await ensureDrawerDigSide(inst, step.pos, signal);
              }
            }
            await inst.dig(step.pos, signal, { allowTileEntity: step.allowTileEntity, face: step.face, cursor: step.cursor });
            allDigSet.delete(`${Math.floor(step.pos.x)},${Math.floor(step.pos.y)},${Math.floor(step.pos.z)}`);
            dugPositions.push({ ...step.pos });
            succeeded++;
          }
          if (stepDelayMs > 0 && processedCount < args.actions.length) {
            await sleep(stepDelayMs, signal);
          }
        } catch (e) {
          if (e instanceof ActionError && e.code === 'abort') throw e;
          const msg = (e as Error).message;
          failures.push({ index: origIdx, op: step.op, pos: step.pos, error: msg });
          if (args.stopOnError) {
            stopAll = true;
            break;
          }
        }
      }
    }

    // Auto-cleanup any temporary survival scaffold blocks top-to-bottom
    if (tempScaffoldBlocks.size > 0 && !signal.aborted) {
      deps.mcp.setActiveToolLabel(args.instanceId, 'batch_blocks (回收临时脚手架)');
      const topDown = [...tempScaffoldBlocks.values()].sort((a, b) => b.pos.y - a.pos.y);
      for (const record of topDown) {
        const sp = record.pos;
        try {
          assertOwnedScaffold(record);
          if (inst.distTo(sp) > REACH - 0.35) {
            await inst.goto(sp, 3.6, signal, undefined, { eyeReach: true, allowFlyFallback: true });
          }
          await deps.mcp.ensureProtectedAreaApproved(args.instanceId, sp, record.dimension, record.reg, 'dig_block', signal);
          assertOwnedScaffold(record);
          await inst.dig(sp, signal, { beforeFinish: () => assertOwnedScaffold(record) });
          dugPositions.push({ ...sp });
        } catch (error) {
          if (signal.aborted) throw abortReasonError(signal);
          scaffoldCleanupSkipped.push({ pos: sp, reason: (error as Error).message });
        }
      }
    }

    let dropCollection: {
      pickupAttempts: number;
      remainingDrops: number;
      collectedItems: Array<{ reg: string; meta: number; name: string; count: number }>;
    } | undefined;
    if (args.collectDrops && dugPositions.length > 0 && inst.gameMode !== 1) {
      deps.mcp.setActiveToolLabel(args.instanceId, 'batch_blocks (收集掉落物)');
      const stats = await collectNearbyDrops(inst, dugPositions, signal);
      const invAfter = snapshotInvTotals(inst);
      const collectedItems: Array<{ reg: string; meta: number; name: string; count: number }> = [];
      if (invBefore) {
        for (const [k, after] of invAfter) {
          const prevCount = invBefore.get(k)?.count ?? 0;
          if (after.count > prevCount) {
            collectedItems.push({ reg: after.reg, meta: after.meta, name: after.name, count: after.count - prevCount });
          }
        }
      }
      dropCollection = { ...stats, collectedItems };
    }

    return {
      ok: failures.length === 0,
      total: args.actions.length,
      succeeded,
      skipped,
      ...(skippedPositions.length ? { skippedPositions } : {}),
      ...(overwrittenHotbarSlots.length ? { overwrittenHotbarSlots } : {}),
      ...(redirectedHotbarSlots.length ? { redirectedHotbarSlots } : {}),
      failed: failures.length,
      durationMs: Date.now() - t0,
      playerPos: { x: +inst.phys.pos.x.toFixed(2), y: +inst.phys.pos.y.toFixed(2), z: +inst.phys.pos.z.toFixed(2) },
      failures: failures.slice(0, 20),
      ...(scaffoldCleanupSkipped.length ? { scaffoldCleanupSkipped } : {}),
      ...(dropCollection ? { collectDrops: dropCollection } : {}),
    };
  }).finally(() => releaseScaffoldWatch?.());
}

export { blockFamily };
