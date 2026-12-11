import type { World } from '../world/world.js';
import type { BlockInfo } from '../world/blocks.js';
import type { Vec3 } from '../../shared/types.js';
import { effectiveBlockBoxes } from './physics.js';

export interface PathResult {
  ok: boolean;
  path: Vec3[]; // block-feet positions (integer x,y,z)
  reason?: string;
  expanded: number;
  nearest?: Vec3;
  blockers?: string[];
}

/**
 * Distance from a standing player (feet position) to the centre of block `b`, measured from the
 * nearest point of the body axis (feet-centre y+0.5 .. eyes y+1.62). Used for "arrived within range"
 * both by the pathfinder goal and by the executor, so small ranges (goto a position, item pickup)
 * are satisfiable. Interaction reach (4.5) is still checked separately with eye distance.
 */
export function bodyDist(feet: Vec3, b: Vec3): number {
  const cy = b.y + 0.5;
  const py = Math.min(Math.max(cy, feet.y + 0.5), feet.y + 1.62);
  const dx = b.x + 0.5 - feet.x, dy = cy - py, dz = b.z + 0.5 - feet.z;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

type Cell = 'free' | 'solid' | 'unknown' | 'unknown_collision' | 'danger';

const DANGER_CELL_BLOCKS = new Set([
  'fire', 'soul_fire', 'campfire', 'soul_campfire', 'cactus', 'magma_block', 'magma', 'lava_cauldron', 'powder_snow', 'sweet_berry_bush', 'wither_rose',
]);

function cellKindInfo(i: BlockInfo | null | undefined, suspectBlocks?: ReadonlySet<string>): Cell {
  if (!i) return 'unknown';
  if (i.fluid === 'lava' || i.fluid === 'mod_hazard') return 'danger';
  const danger = i.dangerCell !== undefined
    ? i.dangerCell
    : DANGER_CELL_BLOCKS.has(i.name.startsWith('minecraft:') ? i.name.slice(10) : i.name);
  if (danger) return 'danger';
  if (suspectBlocks?.has(i.name)) return 'danger';
  if (i.collision === 'unknown') return 'unknown_collision';
  if (i.collision === 'none') return 'free';
  return 'solid';
}

function cellKind(world: World, x: number, y: number, z: number, suspectBlocks?: ReadonlySet<string>): Cell {
  return cellKindInfo(world.getInfo(x, y, z), suspectBlocks);
}

type MoveAxis = 'x' | 'z';

/**
 * Geometric walk-through check for partial blocks (open doors, thin carpets/snow).
 * Projects tall boxes (top > 0.15) onto the horizontal axis perpendicular to motion; requires a clear corridor
 * of width >= 0.65 (fitting a 0.6-wide player; open doors leave 0.8125, fences/closed doors leave <= 0.375).
 */
export function boxesPassableAlong(boxes: number[][], axis: MoveAxis): boolean {
  const spans: [number, number][] = [];
  for (const b of boxes) {
    if ((b[4] ?? 0) <= 0.15) continue;
    const s = axis === 'z' ? Math.max(0, b[0]!) : Math.max(0, b[2]!);
    const e = axis === 'z' ? Math.min(1, b[3]!) : Math.min(1, b[5]!);
    if (e > s) spans.push([s, e]);
  }
  if (spans.length === 0) return true;
  spans.sort((a, b) => a[0] - b[0]);
  let coveredEnd = 0;
  let maxGap = 0;
  for (const [s, e] of spans) {
    if (s > coveredEnd) maxGap = Math.max(maxGap, s - coveredEnd);
    coveredEnd = Math.max(coveredEnd, e);
  }
  maxGap = Math.max(maxGap, 1 - coveredEnd);
  return maxGap >= 0.65;
}

function cellPassableAlongInfo(
  world: World,
  x: number,
  y: number,
  z: number,
  i: BlockInfo | null | undefined,
  c: Cell,
  axis: MoveAxis,
): boolean {
  if (c === 'free') return true;
  if (c !== 'solid') return false;
  if (!i || i.collision !== 'partial') return false;
  return boxesPassableAlong(effectiveBlockBoxes(world, x, y, z, i), axis);
}

function cellPassableAlong(
  world: World,
  x: number,
  y: number,
  z: number,
  axis: MoveAxis,
  suspectBlocks?: ReadonlySet<string>,
): boolean {
  const i = world.getInfo(x, y, z);
  return cellPassableAlongInfo(world, x, y, z, i, cellKindInfo(i, suspectBlocks), axis);
}

function exitPassableAlongInfo(
  world: World,
  x: number,
  y: number,
  z: number,
  feetInfo: BlockInfo | null | undefined,
  headInfo: BlockInfo | null | undefined,
  axis: MoveAxis,
): boolean {
  if (feetInfo && feetInfo.collision === 'partial') {
    const boxes = effectiveBlockBoxes(world, x, y, z, feetInfo);
    if (boxes.some((b) => (b[4] ?? 0) > 0.6) && !boxesPassableAlong(boxes, axis)) return false;
  }
  if (headInfo && headInfo.collision === 'partial') {
    const boxes = effectiveBlockBoxes(world, x, y + 1, z, headInfo);
    if (boxes.some((b) => (b[4] ?? 0) > 0.6) && !boxesPassableAlong(boxes, axis)) return false;
  }
  return true;
}

const THIN_CONDUIT_RE = /(cable|pipe|duct|conduit|transmitter|cable_bus|wire|tube)$/i;
function isThinConduitInfo(i: BlockInfo | null | undefined): boolean {
  if (!i) return false;
  return i.thinConduitAssumed !== undefined
    ? i.thinConduitAssumed
    : (i.collisionSource === 'assumed' && THIN_CONDUIT_RE.test(i.name));
}

const HOLLOW_PIT_BLOCKS = new Set([
  'cauldron', 'water_cauldron', 'lava_cauldron', 'powder_snow_cauldron', 'hopper', 'composter',
]);
function isHollowPitBlock(i: BlockInfo | null | undefined): boolean {
  if (!i) return false;
  const bare = i.name.startsWith('minecraft:') ? i.name.slice(10) : i.name;
  return HOLLOW_PIT_BLOCKS.has(bare);
}

const STAND_SOFT_FLAG = 1;
const STAND_CONDUIT_BELOW_FLAG = 2;

/**
 * Returns -1 when not standable along `axis`; otherwise bitmask of STAND_SOFT_FLAG | STAND_CONDUIT_BELOW_FLAG.
 * Queries world.getInfo exactly once for each of (y-1, y, y+1).
 */
function standableAlong(
  world: World,
  x: number,
  y: number,
  z: number,
  axis: MoveAxis,
  notes: Set<string>,
  suspectBlocks?: ReadonlySet<string>,
): number {
  const infoBelow = world.getInfo(x, y - 1, z);
  const infoFeet = world.getInfo(x, y, z);
  const infoHead = world.getInfo(x, y + 1, z);
  const below = cellKindInfo(infoBelow, suspectBlocks);
  const feet = cellKindInfo(infoFeet, suspectBlocks);
  const head = cellKindInfo(infoHead, suspectBlocks);
  if (below === 'unknown') { notes.add(`区块未加载 (${x},${y - 1},${z})`); return -1; }
  if (below === 'unknown_collision') { notes.add(`未知碰撞方块 ${infoBelow ? infoBelow.name : '?'} (${x},${y - 1},${z})`); return -1; }
  if (feet === 'unknown') { notes.add(`区块未加载 (${x},${y},${z})`); return -1; }
  if (feet === 'unknown_collision') { notes.add(`未知碰撞方块 ${infoFeet ? infoFeet.name : '?'} (${x},${y},${z})`); return -1; }
  if (head === 'unknown') { notes.add(`区块未加载 (${x},${y + 1},${z})`); return -1; }
  if (head === 'unknown_collision') { notes.add(`未知碰撞方块 ${infoHead ? infoHead.name : '?'} (${x},${y + 1},${z})`); return -1; }
  if (feet === 'danger' || head === 'danger' || below === 'danger') return -1;
  const belowOk = (below === 'solid' && !isHollowPitBlock(infoBelow)) || (!!infoBelow && infoBelow.fluid === 'water');
  if (!belowOk) return -1;
  if (!cellPassableAlongInfo(world, x, y, z, infoFeet, feet, axis)) return -1;
  if (!cellPassableAlongInfo(world, x, y + 1, z, infoHead, head, axis)) return -1;
  let flags = 0;
  if (infoFeet?.collisionSource === 'inferred_soft') flags |= STAND_SOFT_FLAG;
  if (isThinConduitInfo(infoBelow)) flags |= STAND_CONDUIT_BELOW_FLAG;
  return flags;
}

function standable(world: World, x: number, y: number, z: number, notes: Set<string>, suspectBlocks?: ReadonlySet<string>): boolean {
  const infoBelow = world.getInfo(x, y - 1, z);
  const infoFeet = world.getInfo(x, y, z);
  const infoHead = world.getInfo(x, y + 1, z);
  const below = cellKindInfo(infoBelow, suspectBlocks);
  const feet = cellKindInfo(infoFeet, suspectBlocks);
  const head = cellKindInfo(infoHead, suspectBlocks);
  // Report the coordinates of the offending block itself (not the candidate standing cell),
  // so the same block reached from different cells is reported once and points at the right spot.
  if (below === 'unknown') { notes.add(`区块未加载 (${x},${y - 1},${z})`); return false; }
  if (below === 'unknown_collision') { notes.add(`未知碰撞方块 ${infoBelow ? infoBelow.name : '?'} (${x},${y - 1},${z})`); return false; }
  if (feet === 'unknown') { notes.add(`区块未加载 (${x},${y},${z})`); return false; }
  if (feet === 'unknown_collision') { notes.add(`未知碰撞方块 ${infoFeet ? infoFeet.name : '?'} (${x},${y},${z})`); return false; }
  if (head === 'unknown') { notes.add(`区块未加载 (${x},${y + 1},${z})`); return false; }
  if (head === 'unknown_collision') { notes.add(`未知碰撞方块 ${infoHead ? infoHead.name : '?'} (${x},${y + 1},${z})`); return false; }
  if (feet === 'danger' || head === 'danger' || below === 'danger') return false;
  const belowOk = (below === 'solid' && !isHollowPitBlock(infoBelow)) || (!!infoBelow && infoBelow.fluid === 'water');
  return belowOk && feet === 'free' && head === 'free';
}

/**
 * Pack relative block offsets (dx, dy, dz) from A* start into an exact 50-bit IEEE-754 safe integer:
 * dx, dz in [-131072, +131071] (18b each), dy in [-8192, +8191] (14b) -> [0, 2^50 - 1].
 * Safe across negative Y (1.20.1 minY=-64) and +/-30M world border coordinates.
 */
export function packRelPathKey(dx: number, dy: number, dz: number): number {
  return ((dx + 131072) * 16384 + (dy + 8192)) * 262144 + (dz + 131072);
}

// Reusable flat node & binary min-heap buffers (single-threaded synchronous A*)
let poolCap = 4096;
let nodeX = new Int32Array(poolCap);
let nodeY = new Int32Array(poolCap);
let nodeZ = new Int32Array(poolCap);
let nodeParent = new Int32Array(poolCap);
let nodeG = new Float64Array(poolCap);

let heapCap = 4096;
let heapNode = new Int32Array(heapCap);
let heapG = new Float64Array(heapCap);
let heapF = new Float64Array(heapCap);
let heapSeq = new Int32Array(heapCap);

function growPool() {
  poolCap *= 2;
  const nx = new Int32Array(poolCap), ny = new Int32Array(poolCap), nz = new Int32Array(poolCap), np = new Int32Array(poolCap);
  const ng = new Float64Array(poolCap);
  nx.set(nodeX); ny.set(nodeY); nz.set(nodeZ); np.set(nodeParent); ng.set(nodeG);
  nodeX = nx; nodeY = ny; nodeZ = nz; nodeParent = np; nodeG = ng;
}

function growHeap() {
  heapCap *= 2;
  const hn = new Int32Array(heapCap), hs = new Int32Array(heapCap);
  const hg = new Float64Array(heapCap), hf = new Float64Array(heapCap);
  hn.set(heapNode); hs.set(heapSeq); hg.set(heapG); hf.set(heapF);
  heapNode = hn; heapSeq = hs; heapG = hg; heapF = hf;
}

const bestByKey = new Map<number, number>();
const HORIZ_DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;

/**
 * A* on the known world. Moves: 4 horizontal, step up 1 (jump), drop up to 3, swim up 1 (feet in water).
 * Water: afloat at the surface (dry feet, water below) nothing is jumped from — vanilla only lifts a swimmer out
 * onto a ledge no higher than the water block itself, so no step-up from there; a swimmer floats up instead.
 * Unknown terrain / unknown collision are never assumed passable; reason reported.
 */
export function findPath(
  world: World,
  from: Vec3,
  to: Vec3,
  range: number,
  maxNodes = 20000,
  suspectBlocks?: ReadonlySet<string>,
  eyeReach = false,
): PathResult {
  const rawSx = Math.floor(from.x), sy = Math.floor(from.y + 0.01), rawSz = Math.floor(from.z);
  let sx = rawSx;
  let sz = rawSz;
  const tx = Math.floor(to.x);
  let ty = Math.floor(to.y);
  const tz = Math.floor(to.z);
  const fracY = to.y - ty;
  if (fracY > 0.15) {
    const tInfo = world.getInfo(tx, ty, tz);
    if (tInfo && tInfo.collision === 'partial' && !tInfo.fluid) {
      const tBoxes = effectiveBlockBoxes(world, tx, ty, tz, tInfo);
      const topY = tBoxes.reduce((m, b) => Math.max(m, b[4] ?? 0), 0);
      if (topY > 0.15 && topY <= 0.75 && fracY >= topY - 0.15 && cellKind(world, tx, ty + 1, tz, suspectBlocks) === 'free') {
        ty += 1;
      }
    }
  }
  const notes = new Set<string>();
  const h = (x: number, y: number, z: number) => Math.abs(x - tx) + Math.abs(y - ty) * 1.5 + Math.abs(z - tz);
  const goalRadius = Math.max(range, 0.5) + (range === 0 ? 0.01 : 0);
  const goal = (x: number, y: number, z: number) => {
    const cy = ty + 0.5;
    const py = eyeReach ? y + 1.62 : Math.min(Math.max(cy, y + 0.5), y + 1.62);
    const dx = tx - x, dy = cy - py, dz = tz - z;
    return dx * dx + dy * dy + dz * dz <= goalRadius * goalRadius;
  };

  // Edge-standing overhang escape: when player center is slightly past a ledge edge (e.g. x=301.105 supported by x=300),
  // `(rawSx, sy, rawSz)` has air underneath, causing A* to assume fake footing at rawSx and step off the ledge.
  // Snap A* root to the supporting AABB-overlapping standable cell and prepend rawSx so followPath steps onto solid ground first.
  const rawAlreadyGoal = goal(rawSx, sy, rawSz) || (range === 0 && rawSx === tx && rawSz === tz && sy === ty);
  if (!rawAlreadyGoal && world.getInfo(rawSx, sy, rawSz)?.fluid !== 'water') {
    const overhangNotes = new Set<string>();
    if (!standable(world, rawSx, sy, rawSz, overhangNotes, suspectBlocks)) {
      const minCx = Math.floor(from.x - 0.3), maxCx = Math.floor(from.x + 0.3);
      const minCz = Math.floor(from.z - 0.3), maxCz = Math.floor(from.z + 0.3);
      let bestSup: { x: number; z: number; d2: number } | null = null;
      for (let cx = minCx; cx <= maxCx; cx++) {
        for (let cz = minCz; cz <= maxCz; cz++) {
          if (cx === rawSx && cz === rawSz) continue;
          if (!standable(world, cx, sy, cz, overhangNotes, suspectBlocks)) continue;
          const d2 = (cx + 0.5 - from.x) ** 2 + (cz + 0.5 - from.z) ** 2;
          if (!bestSup || d2 < bestSup.d2) bestSup = { x: cx, z: cz, d2 };
        }
      }
      if (bestSup) {
        sx = bestSup.x;
        sz = bestSup.z;
      }
    }
  }

  bestByKey.clear();
  let nodeCount = 1;
  nodeX[0] = sx; nodeY[0] = sy; nodeZ[0] = sz; nodeParent[0] = -1; nodeG[0] = 0;
  bestByKey.set(packRelPathKey(0, 0, 0), 0);

  const startH = h(sx, sy, sz);
  let heapSize = 1;
  let pushSeq = 1;
  heapNode[0] = 0; heapG[0] = 0; heapF[0] = startH; heapSeq[0] = 0;

  const heapPush = (nIdx: number, gVal: number, fVal: number) => {
    if (heapSize >= heapCap) growHeap();
    const seq = pushSeq++;
    let i = heapSize++;
    while (i > 0) {
      const p = (i - 1) >> 1;
      const pf = heapF[p]!;
      if (pf < fVal || (pf === fVal && heapSeq[p]! < seq)) break;
      heapNode[i] = heapNode[p]!;
      heapG[i] = heapG[p]!;
      heapF[i] = pf;
      heapSeq[i] = heapSeq[p]!;
      i = p;
    }
    heapNode[i] = nIdx;
    heapG[i] = gVal;
    heapF[i] = fVal;
    heapSeq[i] = seq;
  };

  let expanded = 0;
  let bestX = sx, bestY = sy, bestZ = sz, bestH = startH;

  while (heapSize > 0 && expanded < maxNodes) {
    const curIdx = heapNode[0]!;
    const popG = heapG[0]!;
    heapSize--;
    if (heapSize > 0) {
      const lastN = heapNode[heapSize]!;
      const lastG = heapG[heapSize]!;
      const lastF = heapF[heapSize]!;
      const lastSeq = heapSeq[heapSize]!;
      let i = 0;
      const half = heapSize >> 1;
      while (i < half) {
        let c = (i << 1) + 1;
        const r = c + 1;
        if (r < heapSize) {
          const cf = heapF[c]!, rf = heapF[r]!;
          if (rf < cf || (rf === cf && heapSeq[r]! < heapSeq[c]!)) c = r;
        }
        const cf = heapF[c]!;
        if (lastF < cf || (lastF === cf && lastSeq < heapSeq[c]!)) break;
        heapNode[i] = heapNode[c]!;
        heapG[i] = heapG[c]!;
        heapF[i] = cf;
        heapSeq[i] = heapSeq[c]!;
        i = c;
      }
      heapNode[i] = lastN;
      heapG[i] = lastG;
      heapF[i] = lastF;
      heapSeq[i] = lastSeq;
    }

    if (popG > nodeG[curIdx]!) continue;
    const curX = nodeX[curIdx]!, curY = nodeY[curIdx]!, curZ = nodeZ[curIdx]!;
    const curG = popG;
    expanded++;
    const curH = h(curX, curY, curZ);
    if (curH < bestH) { bestX = curX; bestY = curY; bestZ = curZ; bestH = curH; }

    if (goal(curX, curY, curZ) || (range === 0 && curX === tx && curZ === tz && curY === ty)) {
      const path: Vec3[] = [];
      let p = curIdx;
      while (p >= 0) {
        path.push({ x: nodeX[p]!, y: nodeY[p]!, z: nodeZ[p]! });
        p = nodeParent[p]!;
      }
      path.reverse();
      if (sx !== rawSx || sz !== rawSz) {
        path.unshift({ x: rawSx, y: sy, z: rawSz });
      }
      bestByKey.clear();
      return { ok: true, path, expanded };
    }

    const relax = (nx: number, ny: number, nz: number, cost: number) => {
      const nk = packRelPathKey(nx - sx, ny - sy, nz - sz);
      const g = curG + cost;
      const existing = bestByKey.get(nk);
      if (existing === undefined) {
        if (nodeCount >= poolCap) growPool();
        const idx = nodeCount++;
        nodeX[idx] = nx; nodeY[idx] = ny; nodeZ[idx] = nz;
        nodeParent[idx] = curIdx;
        nodeG[idx] = g;
        bestByKey.set(nk, idx);
        heapPush(idx, g, g + h(nx, ny, nz));
      } else if (g < nodeG[existing]!) {
        nodeG[existing] = g;
        nodeParent[existing] = curIdx;
        heapPush(existing, g, g + h(nx, ny, nz));
      }
    };

    const curFeetInfo = world.getInfo(curX, curY, curZ);
    const curHeadInfo = world.getInfo(curX, curY + 1, curZ);
    const feetWet = curFeetInfo?.fluid === 'water';
    if (feetWet && standable(world, curX, curY + 1, curZ, notes, suspectBlocks)) relax(curX, curY + 1, curZ, 1); // swim up
    const afloat = !feetWet && world.getInfo(curX, curY - 1, curZ)?.fluid === 'water';
    const exitX = exitPassableAlongInfo(world, curX, curY, curZ, curFeetInfo, curHeadInfo, 'x');
    const exitZ = exitPassableAlongInfo(world, curX, curY, curZ, curFeetInfo, curHeadInfo, 'z');
    let jumpHeadFree = -1; // -1 uncomputed, 0 blocked, 1 free

    for (let dirIdx = 0; dirIdx < 4; dirIdx++) {
      const dir = HORIZ_DIRS[dirIdx]!;
      const dx = dir[0], dz = dir[1];
      const axis: MoveAxis = dx !== 0 ? 'x' : 'z';
      if (!(dx !== 0 ? exitX : exitZ)) continue;
      const nx = curX + dx, nz = curZ + dz;
      const stSame = standableAlong(world, nx, curY, nz, axis, notes, suspectBlocks);
      if (stSame >= 0) {
        const softPenalty = (stSame & STAND_SOFT_FLAG) ? 2 : 0;
        const conduitPenalty = (stSame & STAND_CONDUIT_BELOW_FLAG) ? 12 : 0;
        relax(nx, curY, nz, 1 + softPenalty + conduitPenalty);
      } else {
        // jump up one: need head room above current position (and ground to jump from, see above)
        if (!afloat) {
          if (jumpHeadFree < 0) jumpHeadFree = cellKind(world, curX, curY + 2, curZ, suspectBlocks) === 'free' ? 1 : 0;
          if (jumpHeadFree === 1) {
            const stUp = standableAlong(world, nx, curY + 1, nz, axis, notes, suspectBlocks);
            if (stUp >= 0) {
              const conduitPenalty = (stUp & STAND_CONDUIT_BELOW_FLAG) ? 12 : 0;
              relax(nx, curY + 1, nz, 2 + conduitPenalty);
            }
          }
        }
        // drop down up to 3
        for (let d = 1; d <= 3; d++) {
          if (!cellPassableAlong(world, nx, curY - d + 1, nz, axis, suspectBlocks)) break;
          const stDown = standableAlong(world, nx, curY - d, nz, axis, notes, suspectBlocks);
          if (stDown >= 0) {
            const conduitPenalty = (stDown & STAND_CONDUIT_BELOW_FLAG) ? 12 : 0;
            relax(nx, curY - d, nz, 1 + d * 0.5 + conduitPenalty);
            break;
          }
        }
      }
    }
  }
  bestByKey.clear();
  const blockers: string[] = [];
  const seenBlocker = new Set<string>();
  const addBlocker = (bx: number, by: number, bz: number) => {
    if (blockers.length >= 4) return;
    const inf = world.getInfo(bx, by, bz);
    if (!inf || inf.collision === 'none') return;
    const lbl = `${inf.name}@(${bx},${by},${bz})`;
    if (!seenBlocker.has(lbl)) { seenBlocker.add(lbl); blockers.push(lbl); }
  };
  const stepX = Math.sign(tx - bestX), stepZ = Math.sign(tz - bestZ);
  for (const dy of [0, 1]) {
    if (stepX) addBlocker(bestX + stepX, bestY + dy, bestZ);
    if (stepZ) addBlocker(bestX, bestY + dy, bestZ + stepZ);
    addBlocker(tx, ty + dy, tz);
  }
  const nearest = { x: bestX, y: bestY, z: bestZ };
  const base = expanded >= maxNodes ? `搜索上限 ${maxNodes} 节点内未找到路径` : '没有可通行路径';
  const parts = [`${base}，最近可达 (${nearest.x},${nearest.y},${nearest.z})`];
  if (blockers.length) parts.push(`阻挡方块：${blockers.join('、')}`);
  if (notes.size) parts.push(`受阻原因：${[...notes].slice(0, 3).join('；')}`);
  return { ok: false, path: [], reason: parts.join('；'), expanded, nearest, blockers };
}

function airCellPassable(world: World, x: number, y: number, z: number, notes: Set<string>, suspectBlocks?: ReadonlySet<string>): boolean {
  if (y < world.minY || y + 1 >= world.minY + world.worldHeight) return false;
  const f = cellKindInfo(world.getInfo(x, y, z), suspectBlocks);
  if (f === 'unknown') { notes.add(`区块未加载 (${x},${y},${z})`); return false; }
  if (f !== 'free') return false;
  const h = cellKindInfo(world.getInfo(x, y + 1, z), suspectBlocks);
  if (h === 'unknown') { notes.add(`区块未加载 (${x},${y + 1},${z})`); return false; }
  return h === 'free';
}

const AIR_DIRS: ReadonlyArray<readonly [number, number, number, number]> = [
  [1, 0, 0, 1.0],
  [-1, 0, 0, 1.0],
  [0, 0, 1, 1.0],
  [0, 0, -1, 1.0],
  [0, 1, 0, 1.15],
  [0, -1, 0, 1.15],
];

/**
 * 3D A* flight pathfinder for creative / server-authorized flight (`allowFlying === true`).
 * Finds a collision-free 2-block-tall air corridor to hover within `range` of `to` (measured from eye y+1.87 when avoidTargetBlock=true).
 */
export function findAirPath(
  world: World,
  from: Vec3,
  to: Vec3,
  range = 2.5,
  maxNodes = 25000,
  suspectBlocks?: ReadonlySet<string>,
  avoidTargetBlock = false,
): PathResult {
  const sx = Math.floor(from.x), sy = Math.floor(from.y + 0.05), sz = Math.floor(from.z);
  const tx = Math.floor(to.x), ty = Math.floor(to.y), tz = Math.floor(to.z);
  const notes = new Set<string>();
  const goalRadius = Math.max(range, avoidTargetBlock ? 1.35 : 0.5);
  const h = (x: number, y: number, z: number) => Math.hypot(tx - x, ty - y, tz - z);
  const goal = (x: number, y: number, z: number) => {
    if (avoidTargetBlock && x === tx && z === tz && ty >= y && ty <= y + 1) return false;
    const dx = tx - x;
    const dy = avoidTargetBlock ? (ty + 0.5) - (y + 1.87) : ty - y;
    const dz = tz - z;
    return dx * dx + dy * dy + dz * dz <= goalRadius * goalRadius;
  };

  bestByKey.clear();
  let nodeCount = 1;
  nodeX[0] = sx; nodeY[0] = sy; nodeZ[0] = sz; nodeParent[0] = -1; nodeG[0] = 0;
  bestByKey.set(packRelPathKey(0, 0, 0), 0);

  let heapSize = 0;
  let seqCounter = 0;
  const heapPush = (nodeIdx: number, g: number, f: number) => {
    if (heapSize >= heapCap) growHeap();
    let i = heapSize++;
    const seq = seqCounter++;
    while (i > 0) {
      const p = (i - 1) >> 1;
      const pf = heapF[p]!;
      if (pf < f || (pf === f && heapSeq[p]! < seq)) break;
      heapNode[i] = heapNode[p]!;
      heapG[i] = heapG[p]!;
      heapF[i] = pf;
      heapSeq[i] = heapSeq[p]!;
      i = p;
    }
    heapNode[i] = nodeIdx;
    heapG[i] = g;
    heapF[i] = f;
    heapSeq[i] = seq;
  };
  heapPush(0, 0, h(sx, sy, sz));

  let bestX = sx, bestY = sy, bestZ = sz, bestH = h(sx, sy, sz);
  let expanded = 0;

  while (heapSize > 0 && expanded < maxNodes) {
    const curIdx = heapNode[0]!;
    const popG = heapG[0]!;
    heapSize--;
    if (heapSize > 0) {
      const lastN = heapNode[heapSize]!;
      const lastG = heapG[heapSize]!;
      const lastF = heapF[heapSize]!;
      const lastSeq = heapSeq[heapSize]!;
      let i = 0;
      const half = heapSize >> 1;
      while (i < half) {
        let c = (i << 1) + 1;
        const r = c + 1;
        if (r < heapSize && (heapF[r]! < heapF[c]! || (heapF[r]! === heapF[c]! && heapSeq[r]! < heapSeq[c]!))) c = r;
        if (lastF < heapF[c]! || (lastF === heapF[c]! && lastSeq < heapSeq[c]!)) break;
        heapNode[i] = heapNode[c]!;
        heapG[i] = heapG[c]!;
        heapF[i] = heapF[c]!;
        heapSeq[i] = heapSeq[c]!;
        i = c;
      }
      heapNode[i] = lastN;
      heapG[i] = lastG;
      heapF[i] = lastF;
      heapSeq[i] = lastSeq;
    }
    if (popG > nodeG[curIdx]!) continue;
    const curX = nodeX[curIdx]!, curY = nodeY[curIdx]!, curZ = nodeZ[curIdx]!;
    const curG = popG;
    expanded++;
    const curH = h(curX, curY, curZ);
    if (curH < bestH) { bestX = curX; bestY = curY; bestZ = curZ; bestH = curH; }

    if (goal(curX, curY, curZ) && (curIdx !== 0 || airCellPassable(world, curX, curY, curZ, notes, suspectBlocks))) {
      const path: Vec3[] = [];
      let p = curIdx;
      while (p >= 0) {
        path.push({ x: nodeX[p]!, y: nodeY[p]!, z: nodeZ[p]! });
        p = nodeParent[p]!;
      }
      path.reverse();
      bestByKey.clear();
      return { ok: true, path, expanded };
    }

    for (const [dx, dy, dz, stepCost] of AIR_DIRS) {
      const nx = curX + dx, ny = curY + dy, nz = curZ + dz;
      if (!airCellPassable(world, nx, ny, nz, notes, suspectBlocks)) continue;
      const nk = packRelPathKey(nx - sx, ny - sy, nz - sz);
      const g = curG + stepCost;
      const existing = bestByKey.get(nk);
      if (existing === undefined) {
        if (nodeCount >= poolCap) growPool();
        const idx = nodeCount++;
        nodeX[idx] = nx; nodeY[idx] = ny; nodeZ[idx] = nz;
        nodeParent[idx] = curIdx;
        nodeG[idx] = g;
        bestByKey.set(nk, idx);
        heapPush(idx, g, g + h(nx, ny, nz));
      } else if (g < nodeG[existing]!) {
        nodeG[existing] = g;
        nodeParent[existing] = curIdx;
        heapPush(existing, g, g + h(nx, ny, nz));
      }
    }
  }

  bestByKey.clear();
  const nearest = { x: bestX, y: bestY, z: bestZ };
  const base = expanded >= maxNodes ? `飞行搜索上限 ${maxNodes} 节点内未找到路径` : '没有可通行飞行路径';
  return { ok: false, path: [], reason: `${base}，最近可达 (${nearest.x},${nearest.y},${nearest.z})`, expanded, nearest, blockers: [] };
}
