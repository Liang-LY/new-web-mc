export interface InterpVec3 {
  x: number;
  y: number;
  z: number;
}

export interface SnapshotInterpolatorOptions {
  /** Nominal simulation step duration in milliseconds (Minecraft = 50ms / 20Hz). */
  tickMs?: number;
  /** Target render playhead delay behind the newest snapshot in milliseconds. */
  delayMs?: number;
  /** World-space jump threshold above which interpolation snaps immediately (teleport). */
  snapDist?: number;
  /** Maximum retained snapshots in the ring/queue. */
  maxQueue?: number;
}

interface SnapshotEntry {
  simMs: number;
  pos: InterpVec3;
}

function dist3(a: InterpVec3, b: InterpVec3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

/**
 * Strictly monotonic, zero-extrapolation snapshot interpolation buffer.
 * Keeps the render playhead slightly behind the newest server snapshot (~80ms)
 * so Windows timer jitter and minor packet timing variance never cause pauses or
 * overshoot/backward snaps.
 */
export class SnapshotInterpolator {
  private readonly tickMs: number;
  private readonly delayMs: number;
  private readonly snapDist: number;
  private readonly maxQueue: number;
  private queue: SnapshotEntry[] = [];
  private renderSimMs: number | null = null;

  constructor(opts: SnapshotInterpolatorOptions = {}) {
    this.tickMs = Math.max(10, opts.tickMs ?? 50);
    this.delayMs = Math.max(0, opts.delayMs ?? 80);
    this.snapDist = Math.max(0.5, opts.snapDist ?? 4);
    this.maxQueue = Math.max(4, opts.maxQueue ?? 16);
  }

  reset(): void {
    this.queue.length = 0;
    this.renderSimMs = null;
  }

  get bufferMs(): number {
    if (this.queue.length === 0 || this.renderSimMs === null) return 0;
    return this.queue[this.queue.length - 1].simMs - this.renderSimMs;
  }

  push(simMs: number, pos: InterpVec3): void {
    const p: InterpVec3 = { x: pos.x, y: pos.y, z: pos.z };
    if (this.queue.length === 0 || this.renderSimMs === null) {
      this.queue = [{ simMs, pos: p }];
      this.renderSimMs = simMs;
      return;
    }

    const last = this.queue[this.queue.length - 1];
    if (simMs <= last.simMs) {
      // A large backward simMs jump signals a reset without explicit reset(); otherwise update in place
      // for same-tick non-position updates (health, abilities, look) without regressing the clock.
      if (last.simMs - simMs > this.tickMs * 4 || dist3(last.pos, p) > this.snapDist) {
        this.queue = [{ simMs, pos: p }];
        this.renderSimMs = simMs;
        return;
      }
      last.pos = p;
      return;
    }

    if (dist3(last.pos, p) > this.snapDist) {
      this.queue = [{ simMs, pos: p }];
      this.renderSimMs = simMs;
      return;
    }

    const gap = simMs - last.simMs;
    if (gap > this.tickMs) {
      // When the server skipped intermediate emits because the player stood still, anchor the resting
      // position right before the new step so resuming movement plays at true 1-tick speed.
      const anchorSimMs = simMs - this.tickMs;
      if (this.renderSimMs >= last.simMs || gap > 300) {
        this.queue = [
          { simMs: anchorSimMs, pos: { ...last.pos } },
          { simMs, pos: p },
        ];
        this.renderSimMs = anchorSimMs;
      } else {
        this.queue.push(
          { simMs: anchorSimMs, pos: { ...last.pos } },
          { simMs, pos: p },
        );
      }
    } else {
      this.queue.push({ simMs, pos: p });
    }

    if (this.queue.length > this.maxQueue) {
      this.queue.splice(0, this.queue.length - this.maxQueue);
      if (this.renderSimMs < this.queue[0].simMs) {
        this.renderSimMs = this.queue[0].simMs;
      }
    }
  }

  sample(dtMs: number): InterpVec3 | null {
    if (this.queue.length === 0 || this.renderSimMs === null) return null;
    const dt = Math.max(0, Math.min(100, dtMs));
    const latest = this.queue[this.queue.length - 1];
    const targetSimMs = latest.simMs - this.delayMs;
    const err = targetSimMs - this.renderSimMs;

    if (err > 150) {
      // Strictly forward catch-up after browser tab throttling / stall; never moves backward.
      this.renderSimMs = targetSimMs;
    } else {
      const rate = Math.max(0.85, Math.min(1.15, 1 + err / 250));
      // Zero extrapolation: renderSimMs never advances past latest.simMs.
      this.renderSimMs = Math.min(latest.simMs, this.renderSimMs + dt * rate);
    }

    while (this.queue.length >= 2 && this.queue[1].simMs <= this.renderSimMs) {
      this.queue.shift();
    }

    const a = this.queue[0];
    if (this.queue.length === 1 || this.renderSimMs <= a.simMs) {
      return { x: a.pos.x, y: a.pos.y, z: a.pos.z };
    }
    const b = this.queue[1];
    const span = b.simMs - a.simMs;
    const t = span > 0 ? Math.max(0, Math.min(1, (this.renderSimMs - a.simMs) / span)) : 1;
    return {
      x: a.pos.x + (b.pos.x - a.pos.x) * t,
      y: a.pos.y + (b.pos.y - a.pos.y) * t,
      z: a.pos.z + (b.pos.z - a.pos.z) * t,
    };
  }
}
