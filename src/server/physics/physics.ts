import type { World } from '../world/world.js';
import type { BlockInfo } from '../world/blocks.js';
import type { MoveBlockReason, Vec3 } from '../../shared/types.js';

/**
 * In pre-1.13 worlds, a door's upper half (`meta & 8`) only carries hinge/powered bits while its facing/open
 * state lives in the lower half below it. Mirror the lower half's collision boxes so head-height physics &
 * pathfinding match open doors accurately.
 */
export function effectiveBlockBoxes(world: World, x: number, y: number, z: number, info: BlockInfo): number[][] {
  if (!world.registry.isFlattened && info.name.endsWith('_door') && (info.meta & 8) !== 0) {
    const lower = world.getInfo(x, y - 1, z);
    if (lower && lower.name === info.name && (lower.meta & 8) === 0) return lower.boxes;
  }
  return info.boxes;
}

export interface MoveInput {
  forward: number; // -1..1
  strafe: number; // -1..1 (positive = left, vanilla convention)
  jump: boolean;
  sneak: boolean;
  sprint: boolean;
}
export const NO_INPUT: MoveInput = { forward: 0, strafe: 0, jump: false, sneak: false, sprint: false };

const WIDTH = 0.6;
const HEIGHT = 1.8;
const STEP = 0.6;
const GRAVITY = 0.08;
const DRAG_Y = 0.98;
const EPS = 1e-7;

interface AABB { x0: number; y0: number; z0: number; x1: number; y1: number; z1: number }

export interface PhysState {
  pos: Vec3;
  vel: Vec3;
  yaw: number; // degrees, minecraft convention
  pitch: number;
  onGround: boolean;
  collidedH: boolean;
  inWater: boolean;
  /** touched a cobweb during the last move (vanilla Entity.isInWeb: slows the NEXT move, then zeroes motion) */
  inWeb?: boolean;
  /** player flight state (creative, spectator, or server-authorized mod flight via abilities packet) */
  flying?: boolean;
  /** vanilla abilities flyingSpeed (default 0.05) */
  flyingSpeed?: number;
}

// ---- special blocks (vanilla names across 1.7.10..1.20.1; mod blocks keep default behaviour — their Forge hooks are not known)
/** Block.slipperiness (default 0.6) */
const SLIPPERY: Record<string, number> = { ice: 0.98, packed_ice: 0.98, frosted_ice: 0.98, blue_ice: 0.989, slime: 0.8, slime_block: 0.8 };
const nameAt = (world: World, x: number, y: number, z: number) => world.getInfo(Math.floor(x), Math.floor(y), Math.floor(z))?.name;

/** vanilla EntityLivingBase.travel: slipperiness of the block at (posX, minY - 1, posZ) */
export function slipperinessAt(world: World, p: Vec3): number {
  return SLIPPERY[nameAt(world, p.x, p.y - 1, p.z) ?? ''] ?? 0.6;
}
/** vanilla EntityLivingBase.isOnLadder: climbable block at the feet */
export function onLadder(world: World, p: Vec3): boolean {
  return !!world.getInfo(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))?.climbable;
}
const TOUCH_WEB = 1;
const TOUCH_SOUL_SAND = 2;

/** Bitmask of touch effects (cobweb / soul_sand) intersecting box shrunk by 0.001 (vanilla Entity.doBlockCollisions). */
function touchingEffects(world: World, b: AABB): number {
  let mask = 0;
  const e = 0.001;
  const x0 = Math.floor(b.x0 + e), x1 = Math.floor(b.x1 - e);
  const y0 = Math.floor(b.y0 + e), y1 = Math.floor(b.y1 - e);
  const z0 = Math.floor(b.z0 + e), z1 = Math.floor(b.z1 - e);
  for (let x = x0; x <= x1; x++)
    for (let y = y0; y <= y1; y++)
      for (let z = z0; z <= z1; z++) {
        const n = world.getInfo(x, y, z)?.name;
        if (n === 'web' || n === 'cobweb') mask |= TOUCH_WEB;
        else if (n === 'soul_sand') mask |= TOUCH_SOUL_SAND;
      }
  return mask;
}

export interface TickResult {
  moved: boolean;
  blocked: MoveBlockReason;
  detail?: string;
}

function playerBox(p: Vec3): AABB {
  return { x0: p.x - WIDTH / 2, y0: p.y, z0: p.z - WIDTH / 2, x1: p.x + WIDTH / 2, y1: p.y + HEIGHT, z1: p.z + WIDTH / 2 };
}

class Blocked extends Error {
  constructor(public reason: MoveBlockReason, public detail: string) { super(detail); }
}

/** Collect collision boxes in region; throws Blocked when unknown terrain/collision is involved. */
function collectBoxes(world: World, r: AABB): AABB[] {
  const out: AABB[] = [];
  const x0 = Math.floor(r.x0 - EPS), x1 = Math.floor(r.x1 + EPS);
  const y0 = Math.floor(r.y0 - EPS) - 1, y1 = Math.floor(r.y1 + EPS); // -1 for fences (1.5 tall)
  const z0 = Math.floor(r.z0 - EPS), z1 = Math.floor(r.z1 + EPS);
  for (let x = x0; x <= x1; x++)
    for (let z = z0; z <= z1; z++)
      for (let y = y0; y <= y1; y++) {
        const info = world.getInfo(x, y, z);
        if (!info) throw new Blocked('chunk_not_loaded', `(${x},${y},${z}) 所在区块未加载`);
        if (info.collision === 'none') continue;
        if (info.collision === 'unknown') {
          // Don't guess air, don't guess solid. Only a problem if it's really in our way.
          const cell: AABB = { x0: x, y0: y, z0: z, x1: x + 1, y1: y + 1, z1: z + 1 };
          if (intersects(cell, r)) throw new Blocked('unknown_collision', `${info.displayName} @(${x},${y},${z}) 碰撞未知`);
          continue;
        }
        for (const b of effectiveBlockBoxes(world, x, y, z, info)) out.push({ x0: x + b[0]!, y0: y + b[1]!, z0: z + b[2]!, x1: x + b[3]!, y1: y + b[4]!, z1: z + b[5]! });
      }
  return out;
}

function intersects(a: AABB, b: AABB) {
  return a.x0 < b.x1 - EPS && a.x1 > b.x0 + EPS && a.y0 < b.y1 - EPS && a.y1 > b.y0 + EPS && a.z0 < b.z1 - EPS && a.z1 > b.z0 + EPS;
}

function clipY(boxes: AABB[], p: AABB, dy: number) {
  for (const b of boxes) {
    if (p.x1 <= b.x0 + EPS || p.x0 >= b.x1 - EPS || p.z1 <= b.z0 + EPS || p.z0 >= b.z1 - EPS) continue;
    if (dy > 0 && p.y1 <= b.y0 + EPS) dy = Math.min(dy, b.y0 - p.y1);
    else if (dy < 0 && p.y0 >= b.y1 - EPS) dy = Math.max(dy, b.y1 - p.y0);
  }
  return dy;
}
function clipX(boxes: AABB[], p: AABB, dx: number) {
  for (const b of boxes) {
    if (p.y1 <= b.y0 + EPS || p.y0 >= b.y1 - EPS || p.z1 <= b.z0 + EPS || p.z0 >= b.z1 - EPS) continue;
    if (dx > 0 && p.x1 <= b.x0 + EPS) dx = Math.min(dx, b.x0 - p.x1);
    else if (dx < 0 && p.x0 >= b.x1 - EPS) dx = Math.max(dx, b.x1 - p.x0);
  }
  return dx;
}
function clipZ(boxes: AABB[], p: AABB, dz: number) {
  for (const b of boxes) {
    if (p.y1 <= b.y0 + EPS || p.y0 >= b.y1 - EPS || p.x1 <= b.x0 + EPS || p.x0 >= b.x1 - EPS) continue;
    if (dz > 0 && p.z1 <= b.z0 + EPS) dz = Math.min(dz, b.z0 - p.z1);
    else if (dz < 0 && p.z0 >= b.z1 - EPS) dz = Math.max(dz, b.z1 - p.z0);
  }
  return dz;
}
function offset(a: AABB, dx: number, dy: number, dz: number): AABB {
  return { x0: a.x0 + dx, y0: a.y0 + dy, z0: a.z0 + dz, x1: a.x1 + dx, y1: a.y1 + dy, z1: a.z1 + dz };
}

/** Move with collisions (vanilla order Y, X, Z + step-up). Returns actual displacement. */
function moveCollide(world: World, st: PhysState, dx: number, dy: number, dz: number, sneakEdge: boolean) {
  const webbed = !!st.inWeb;
  if (webbed) {
    // vanilla Entity.move: displacement scaled once, motion zeroed
    st.inWeb = false;
    dx *= 0.25; dy *= 0.05; dz *= 0.25;
    st.vel.x = 0; st.vel.y = 0; st.vel.z = 0;
  }
  const box = playerBox(st.pos);
  const region: AABB = {
    x0: Math.min(box.x0, box.x0 + dx), y0: Math.min(box.y0, box.y0 + dy), z0: Math.min(box.z0, box.z0 + dz),
    x1: Math.max(box.x1, box.x1 + dx), y1: Math.max(box.y1, box.y1 + dy) + STEP, z1: Math.max(box.z1, box.z1 + dz),
  };
  const boxes = collectBoxes(world, region);

  // Sneak edge protection (vanilla): don't walk off edges while sneaking on ground.
  // Pre-scan the floor slab region once per tick while keeping exact per-probe unloaded/unknown_collision semantics.
  if (sneakEdge && st.onGround && (dx !== 0 || dz !== 0)) {
    const sx0 = Math.floor(Math.min(box.x0, box.x0 + dx) - EPS);
    const sx1 = Math.floor(Math.max(box.x1, box.x1 + dx) + EPS);
    const sy0 = Math.floor(box.y0 - 1.0 - EPS) - 1;
    const sy1 = Math.floor(box.y0 + EPS);
    const sz0 = Math.floor(Math.min(box.z0, box.z0 + dz) - EPS);
    const sz1 = Math.floor(Math.max(box.z1, box.z1 + dz) + EPS);
    const floorBoxes: AABB[] = [];
    let unloadedCells: { x: number; y: number; z: number }[] | null = null;
    let unknownCells: { x: number; y: number; z: number; displayName: string }[] | null = null;
    for (let x = sx0; x <= sx1; x++)
      for (let z = sz0; z <= sz1; z++)
        for (let y = sy0; y <= sy1; y++) {
          const info = world.getInfo(x, y, z);
          if (!info) {
            (unloadedCells ??= []).push({ x, y, z });
            continue;
          }
          if (info.collision === 'none') continue;
          if (info.collision === 'unknown') {
            (unknownCells ??= []).push({ x, y, z, displayName: info.displayName });
            continue;
          }
          for (const b of effectiveBlockBoxes(world, x, y, z, info)) {
            floorBoxes.push({ x0: x + b[0]!, y0: y + b[1]!, z0: z + b[2]!, x1: x + b[3]!, y1: y + b[4]!, z1: z + b[5]! });
          }
        }
    const probeRegion: AABB = { x0: 0, y0: box.y0 - 1.0, z0: 0, x1: 0, y1: box.y0, z1: 0 };
    const probeFloor: AABB = { x0: 0, y0: box.y0 - 1.0, z0: 0, x1: 0, y1: box.y0 - 0.01, z1: 0 };
    const hasFloor = (ox: number, oz: number) => {
      probeRegion.x0 = box.x0 + ox; probeRegion.x1 = box.x1 + ox;
      probeRegion.z0 = box.z0 + oz; probeRegion.z1 = box.z1 + oz;
      if (unloadedCells) {
        const px0 = Math.floor(probeRegion.x0 - EPS), px1 = Math.floor(probeRegion.x1 + EPS);
        const pz0 = Math.floor(probeRegion.z0 - EPS), pz1 = Math.floor(probeRegion.z1 + EPS);
        for (const u of unloadedCells) {
          if (u.x >= px0 && u.x <= px1 && u.z >= pz0 && u.z <= pz1) {
            throw new Blocked('chunk_not_loaded', `(${u.x},${u.y},${u.z}) 所在区块未加载`);
          }
        }
      }
      if (unknownCells) {
        for (const u of unknownCells) {
          if (
            u.x < probeRegion.x1 - EPS && u.x + 1 > probeRegion.x0 + EPS &&
            u.y < probeRegion.y1 - EPS && u.y + 1 > probeRegion.y0 + EPS &&
            u.z < probeRegion.z1 - EPS && u.z + 1 > probeRegion.z0 + EPS
          ) {
            throw new Blocked('unknown_collision', `${u.displayName} @(${u.x},${u.y},${u.z}) 碰撞未知`);
          }
        }
      }
      probeFloor.x0 = probeRegion.x0; probeFloor.x1 = probeRegion.x1;
      probeFloor.z0 = probeRegion.z0; probeFloor.z1 = probeRegion.z1;
      for (let i = 0; i < floorBoxes.length; i++) {
        if (intersects(floorBoxes[i]!, probeFloor)) return true;
      }
      return false;
    };
    const shrink = (d: number) => Math.abs(d) <= 0.05 ? 0 : d - Math.sign(d) * 0.05;
    while (dx !== 0 && !hasFloor(dx, 0)) dx = shrink(dx);
    while (dz !== 0 && !hasFloor(0, dz)) dz = shrink(dz);
    while (dx !== 0 && dz !== 0 && !hasFloor(dx, dz)) {
      dx = shrink(dx);
      dz = shrink(dz);
    }
  }

  const odx = dx, ody = dy, odz = dz;
  let b = box;
  dy = clipY(boxes, b, dy); b = offset(b, 0, dy, 0);
  dx = clipX(boxes, b, dx); b = offset(b, dx, 0, 0);
  dz = clipZ(boxes, b, dz); b = offset(b, 0, 0, dz);
  const onGroundAfter = ody !== dy && ody < 0;

  // Step up (only when grounded and horizontally blocked)
  if ((st.onGround || onGroundAfter) && (odx !== dx || odz !== dz)) {
    let sb = box;
    let sy = clipY(boxes, sb, STEP); sb = offset(sb, 0, sy, 0);
    const sx = clipX(boxes, sb, odx); sb = offset(sb, sx, 0, 0);
    const sz = clipZ(boxes, sb, odz); sb = offset(sb, 0, 0, sz);
    const down = clipY(boxes, sb, -sy + (ody < 0 ? ody : 0));
    sb = offset(sb, 0, down, 0);
    sy += down;
    if (sx * sx + sz * sz > dx * dx + dz * dz + EPS) {
      dx = sx; dz = sz; dy = sy; b = sb;
    }
  }
  return { dx, dy, dz, hitX: odx !== dx, hitY: ody !== dy, hitZ: odz !== dz, groundHit: ody !== dy && ody < 0, webbed };
}

/**
 * One 50ms tick of player physics. Pure function of world + state + input so it can be unit tested.
 * When terrain around the player is unknown the tick is refused (no movement at all, no packets),
 * exactly like the vanilla client which doesn't tick a player in an unloaded chunk.
 */
export function physicsTick(world: World, st: PhysState, input: MoveInput): TickResult {
  if (!world.isLoadedAt(st.pos.x, st.pos.z)) {
    return { moved: false, blocked: 'chunk_not_loaded', detail: '角色所在区块未加载，等待地形' };
  }
  const feet = world.getInfo(st.pos.x, st.pos.y + 0.4, st.pos.z);
  st.inWater = !!feet && feet.fluid === 'water';
  const inLava = !!feet && feet.fluid === 'lava';

  if (st.flying) {
    const flySpeed = st.flyingSpeed && st.flyingSpeed > 0 ? st.flyingSpeed : 0.05;
    let fwd = input.forward, str = input.strafe;
    const sprinting = input.sprint && fwd > 0;
    let mag = Math.sqrt(fwd * fwd + str * str);
    if (mag >= 0.01) {
      mag = Math.max(mag, 1);
      const accel = (flySpeed * (sprinting ? 2 : 1)) / mag;
      fwd *= accel; str *= accel;
      const yawRad = (st.yaw * Math.PI) / 180;
      const sin = Math.sin(yawRad), cos = Math.cos(yawRad);
      st.vel.x += str * cos - fwd * sin;
      st.vel.z += fwd * cos + str * sin;
    }
    if (input.jump) st.vel.y += flySpeed * 3.0;
    if (input.sneak) st.vel.y -= flySpeed * 3.0;

    let res;
    try {
      res = moveCollide(world, st, st.vel.x, st.vel.y, st.vel.z, false);
    } catch (e) {
      if (e instanceof Blocked) {
        st.vel.x = 0; st.vel.z = 0;
        if (e.reason === 'chunk_not_loaded' || e.reason === 'unknown_collision') st.vel.y = 0;
        return { moved: false, blocked: e.reason, detail: e.detail };
      }
      throw e;
    }
    st.pos.x += res.dx; st.pos.y += res.dy; st.pos.z += res.dz;
    st.onGround = res.groundHit;
    st.collidedH = res.hitX || res.hitZ;
    if (res.hitX) st.vel.x = 0;
    if (res.hitZ) st.vel.z = 0;
    if (res.groundHit) {
      st.flying = false;
      st.vel.y = 0;
    } else {
      if (res.hitY) st.vel.y = 0;
      st.vel.y *= 0.6;
      st.vel.x *= 0.91;
      st.vel.z *= 0.91;
    }
    if (Math.abs(st.vel.x) < 0.003) st.vel.x = 0;
    if (Math.abs(st.vel.y) < 0.003) st.vel.y = 0;
    if (Math.abs(st.vel.z) < 0.003) st.vel.z = 0;
    return { moved: res.dx !== 0 || res.dy !== 0 || res.dz !== 0, blocked: 'none' };
  }

  // Input acceleration (vanilla moveRelative / friction model)
  let fwd = input.forward, str = input.strafe;
  if (input.sneak) { fwd *= 0.3; str *= 0.3; }
  const sprinting = input.sprint && fwd > 0 && !input.sneak;
  let mag = Math.sqrt(fwd * fwd + str * str);
  const slip = st.onGround ? slipperinessAt(world, st.pos) * 0.91 : 0.91;
  const ladder = !st.inWater && !inLava && onLadder(world, st.pos);
  let accel: number;
  if (st.inWater || inLava) accel = 0.02;
  else if (st.onGround) accel = 0.1 * (sprinting ? 1.3 : 1) * (0.16277136 / (slip * slip * slip));
  else accel = sprinting ? 0.026 : 0.02;
  if (mag >= 0.01) {
    mag = Math.max(mag, 1);
    const f = accel / mag;
    fwd *= f; str *= f;
    const yawRad = (st.yaw * Math.PI) / 180;
    const sin = Math.sin(yawRad), cos = Math.cos(yawRad);
    st.vel.x += str * cos - fwd * sin;
    st.vel.z += fwd * cos + str * sin;
  }
  if (input.jump) {
    if (st.inWater || inLava) st.vel.y += 0.04;
    else if (st.onGround) {
      st.vel.y = 0.42;
      if (sprinting) {
        const yawRad = (st.yaw * Math.PI) / 180;
        st.vel.x -= Math.sin(yawRad) * 0.2;
        st.vel.z += Math.cos(yawRad) * 0.2;
      }
    }
  }

  if (ladder) {
    // vanilla: horizontal speed clamped, fall speed limited, sneaking holds position on the ladder
    st.vel.x = Math.max(-0.15, Math.min(0.15, st.vel.x));
    st.vel.z = Math.max(-0.15, Math.min(0.15, st.vel.z));
    if (st.vel.y < -0.15) st.vel.y = -0.15;
    if (input.sneak && st.vel.y < 0) st.vel.y = 0;
  }
  const vy0 = st.vel.y;
  let res;
  try {
    res = moveCollide(world, st, st.vel.x, st.vel.y, st.vel.z, input.sneak);
  } catch (e) {
    if (e instanceof Blocked) {
      // Refuse the movement; horizontal velocity is dropped. Vertical velocity is NOT faked into ground.
      st.vel.x = 0; st.vel.z = 0;
      if (e.reason === 'chunk_not_loaded' || e.reason === 'unknown_collision') st.vel.y = 0;
      return { moved: false, blocked: e.reason, detail: e.detail };
    }
    throw e;
  }
  st.pos.x += res.dx; st.pos.y += res.dy; st.pos.z += res.dz;
  st.onGround = res.groundHit;
  st.collidedH = res.hitX || res.hitZ;
  if (res.hitX) st.vel.x = 0;
  if (res.hitZ) st.vel.z = 0;
  if (res.hitY) {
    // Block.onLanded of the block under the feet (pos y - 0.2): slime and (1.12) beds bounce unless sneaking
    const land = res.groundHit && !input.sneak ? nameAt(world, st.pos.x, st.pos.y - 0.2, st.pos.z) : undefined;
    const v = res.webbed ? 0 : vy0; // motion was zeroed by a cobweb
    if (land === 'slime' || land === 'slime_block') { if (v < 0) st.vel.y = -v; else st.vel.y = 0; }
    else if ((land === 'bed' || land?.endsWith('_bed')) && v < 0) st.vel.y = -v * 0.66;
    else st.vel.y = 0;
  }
  // Entity.doBlockCollisions after the move: cobweb (next move slowed) and soul sand (x/z * 0.4)
  const touched = touchingEffects(world, playerBox(st.pos));
  if (touched & TOUCH_WEB) st.inWeb = true;
  if (touched & TOUCH_SOUL_SAND) { st.vel.x *= 0.4; st.vel.z *= 0.4; }
  if (ladder && st.collidedH) st.vel.y = 0.2; // climbing: pushing into the ladder/vine
  if ((st.inWater || inLava) && st.collidedH && fluidExitFree(world, st, res.dy)) st.vel.y = 0.3; // jump out onto a ledge

  if (st.inWater || inLava) {
    const k = st.inWater ? 0.8 : 0.5;
    st.vel.x *= k; st.vel.z *= k; st.vel.y = st.vel.y * k - 0.02;
  } else {
    st.vel.y = (st.vel.y - GRAVITY) * DRAG_Y;
    st.vel.x *= slip; st.vel.z *= slip;
  }
  if (Math.abs(st.vel.x) < 0.003) st.vel.x = 0;
  if (Math.abs(st.vel.z) < 0.003) st.vel.z = 0;
  return { moved: res.dx !== 0 || res.dy !== 0 || res.dz !== 0, blocked: 'none' };
}

/** vanilla isOffsetPositionInLiquid(motionX, motionY + 0.6 - dyMoved, motionZ): the raised box is free and dry */
function fluidExitFree(world: World, st: PhysState, dyMoved: number): boolean {
  const b = offset(playerBox(st.pos), st.vel.x, st.vel.y + 0.6 - dyMoved, st.vel.z);
  try {
    if (collectBoxes(world, b).some((c) => intersects(c, b))) return false;
  } catch { return false; }
  for (let x = Math.floor(b.x0); x <= Math.floor(b.x1 - EPS); x++)
    for (let y = Math.floor(b.y0); y <= Math.floor(b.y1 - EPS); y++)
      for (let z = Math.floor(b.z0); z <= Math.floor(b.z1 - EPS); z++)
        if (world.getInfo(x, y, z)?.fluid) return false;
  return true;
}

export function eyePos(p: Vec3): Vec3 {
  return { x: p.x, y: p.y + 1.62, z: p.z };
}
