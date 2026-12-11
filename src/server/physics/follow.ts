import type { World } from '../world/world.js';
import type { Vec3 } from '../../shared/types.js';
import { NO_INPUT, type MoveInput, type PhysState } from './physics.js';

export interface FollowTick {
  /** the node counts as reached: go on with the next node (no movement this tick) */
  reached: boolean;
  yaw: number;
  input: MoveInput;
  /** horizontal distance to the node centre (progress / stuck detection) */
  dist: number;
}

/** swimming rules apply: the body (feet + 0.4, vanilla isInWater) or the feet cell is in water */
export function swimming(world: World, st: PhysState): boolean {
  return st.inWater || world.getInfo(Math.floor(st.pos.x), Math.floor(st.pos.y), Math.floor(st.pos.z))?.fluid === 'water';
}

/**
 * One tick of path following toward the block-feet node `n`: a pure decision from the world and the physics state,
 * applied by Instance.followPath (and by the unit tests together with physicsTick).
 * On land it jumps only from the ground (node higher, or pushing into an obstacle). In water it holds jump like a
 * player: that floats it up, and vanilla lifts a swimmer out onto a ledge (motionY 0.3) only near the surface —
 * it lets go only to sink toward a node below, or to settle on the final node at its own level.
 */
export function followTick(world: World, st: PhysState, n: Vec3, last: boolean): FollowTick {
  const dx = n.x + 0.5 - st.pos.x, dz = n.z + 0.5 - st.pos.z;
  const dist = Math.sqrt(dx * dx + dz * dz);
  const yaw = (-Math.atan2(dx, dz) * 180) / Math.PI;
  const wet = swimming(world, st);
  const yOk = Math.abs(st.pos.y - n.y) < 0.6 || (st.pos.y > n.y && !st.onGround);
  if ((dist < 0.25 && yOk && (st.onGround || wet)) || (dist < 0.35 && !last && yOk)) return { reached: true, yaw, input: NO_INPUT, dist };
  const cell = Math.floor(st.pos.y + 0.01);
  const jump = wet ? n.y > cell || (n.y === cell && !last) : st.onGround && (n.y > cell || st.collidedH);
  return { reached: false, yaw, input: { forward: dist > 0.15 ? 1 : 0, strafe: 0, jump, sneak: false, sprint: false }, dist };
}

/**
 * Fine-grained horizontal positioning tick for strict `range < 0.5` goals after A* reaches the block cell.
 * Uses sneaking at close range (`< 0.75`) for smooth slow steps with built-in edge protection and velocity coast-braking.
 */
export function followFineTick(
  world: World,
  st: PhysState,
  goalX: number,
  goalZ: number,
  goalY: number,
  tol: number,
): FollowTick {
  const dx = goalX - st.pos.x, dz = goalZ - st.pos.z;
  const dist = Math.hypot(dx, dz);
  const yaw = dist > 1e-6 ? (-Math.atan2(dx, dz) * 180) / Math.PI : st.yaw;
  const wet = swimming(world, st);
  const effTol = Math.max(tol, 0.04);
  const yOk = Math.abs(st.pos.y - goalY) < 0.85 || (st.pos.y > goalY && !st.onGround);
  if (dist <= effTol && yOk && (st.onGround || wet)) {
    return { reached: true, yaw, input: NO_INPUT, dist };
  }
  const vAlong = dist > 1e-6 ? (st.vel.x * dx + st.vel.z * dz) / dist : 0;
  const needPush = vAlong <= 0 || dist > Math.max(effTol * 0.6, vAlong * 1.65);
  const sneak = !wet && dist < 0.75;
  return {
    reached: false,
    yaw,
    input: { forward: needPush ? 1 : 0, strafe: 0, jump: false, sneak, sprint: false },
    dist,
  };
}
