// Keyboard mapping for manual control and the free camera. Pure logic (no DOM) so it can be unit-tested.
//
// No key binding uses Ctrl/Alt/Meta. Browsers reserve shortcuts such as Ctrl+W (close tab), Ctrl+T, Ctrl+N
// and Ctrl+Q, and pages cannot cancel them (preventDefault is ignored). With Ctrl as "sprint", Ctrl+W
// closed the tab mid-run, and the whole window when it was the only tab. Sprint is therefore R or a
// double-tapped W (the vanilla double-tap), and the free camera's fast mode is R.

export const SPRINT_KEY = 'KeyR';
export const DOUBLE_TAP_MS = 300;
/** keys whose browser default (scrolling, find-as-you-type ...) is suppressed while playing */
export const GAME_KEYS = ['Space', 'KeyW', 'KeyA', 'KeyS', 'KeyD', 'ShiftLeft', SPRINT_KEY, 'KeyQ', 'KeyZ'];

export interface MoveState { forward: boolean; back: boolean; left: boolean; right: boolean; jump: boolean; sneak: boolean; sprint: boolean }

/** Double-tap W detection: second W press within DOUBLE_TAP_MS of releasing the first latches sprint until W is released. */
export class SprintTracker {
  private lastWUp = -Infinity;
  latched = false;
  down(code: string, now: number, repeat: boolean) {
    if (code !== 'KeyW' || repeat) return;
    if (now - this.lastWUp <= DOUBLE_TAP_MS) this.latched = true;
  }
  up(code: string, now: number) {
    if (code !== 'KeyW') return;
    this.latched = false;
    this.lastWUp = now;
  }
  reset() { this.latched = false; this.lastWUp = -Infinity; }
}

/** Double-tap Space detection: second Space press within DOUBLE_TAP_MS of releasing the first requests a flight toggle. */
export class FlightTapTracker {
  private lastSpaceUp = -Infinity;
  down(code: string, now: number, repeat: boolean): boolean {
    if (code !== 'Space' || repeat) return false;
    if (now - this.lastSpaceUp <= DOUBLE_TAP_MS) {
      this.lastSpaceUp = -Infinity;
      return true;
    }
    return false;
  }
  up(code: string, now: number) {
    if (code === 'Space') this.lastSpaceUp = now;
  }
  reset() { this.lastSpaceUp = -Infinity; }
}

export const WHEEL_STEP_PX = 40;
export const WHEEL_IDLE_RESET_MS = 250;

/** Circularly step hotbar slot 0..8 matching vanilla Minecraft Java Edition (scroll down = +1, scroll up = -1). */
export function stepHotbarSlot(current: number, delta: number): number {
  const c = Number.isFinite(current) ? Math.trunc(current) : 0;
  const d = Number.isFinite(delta) ? Math.trunc(delta) : 0;
  return (((c + d) % 9) + 9) % 9;
}

/**
 * Normalizes mouse wheel detents and smooth touchpad micro-deltas into discrete -1 / 0 / +1 hotbar steps.
 * Standard notched mouse wheels fire >= WHEEL_STEP_PX per notch and advance 1 slot per event;
 * trackpads accumulate micro-deltas until crossing WHEEL_STEP_PX.
 */
export class HotbarWheelTracker {
  private acc = 0;
  private lastAt = -Infinity;

  step(deltaY: number, deltaMode = 0, now = 0): -1 | 0 | 1 {
    if (!Number.isFinite(deltaY) || deltaY === 0) return 0;
    const px = deltaMode === 1 ? deltaY * WHEEL_STEP_PX : deltaMode === 2 ? deltaY * 120 : deltaY;
    if (Math.abs(px) >= WHEEL_STEP_PX) {
      this.acc = 0;
      this.lastAt = now;
      return px > 0 ? 1 : -1;
    }
    if (now - this.lastAt > WHEEL_IDLE_RESET_MS || (this.acc !== 0 && Math.sign(px) !== Math.sign(this.acc))) {
      this.acc = 0;
    }
    this.lastAt = now;
    this.acc += px;
    if (Math.abs(this.acc) >= WHEEL_STEP_PX) {
      const dir = this.acc > 0 ? 1 : -1;
      this.acc -= dir * WHEEL_STEP_PX;
      return dir;
    }
    return 0;
  }

  reset() {
    this.acc = 0;
    this.lastAt = -Infinity;
  }
}

export function moveState(keys: ReadonlySet<string>, active: boolean, sprintLatched: boolean): MoveState {
  const k = (c: string) => active && keys.has(c);
  return {
    forward: k('KeyW'), back: k('KeyS'), left: k('KeyA'), right: k('KeyD'),
    jump: k('Space'), sneak: k('ShiftLeft'),
    sprint: active && (keys.has(SPRINT_KEY) || sprintLatched) && keys.has('KeyW'),
  };
}

/**
 * KeyboardEvent.code, or — when a browser/IME/virtual keyboard leaves it empty — the physical code derived from
 * `key` for the keys the game uses. Unknown keys give '' (ignored).
 */
export function keyCodeOf(e: { code: string; key: string; location?: number }): string {
  if (e.code) return e.code;
  const k = e.key ?? '';
  if (/^[a-zA-Z]$/.test(k)) return 'Key' + k.toUpperCase();
  if (/^[0-9]$/.test(k)) return 'Digit' + k;
  if (k === ' ' || k === 'Spacebar') return 'Space';
  if (k === 'Shift') return e.location === 2 ? 'ShiftRight' : 'ShiftLeft';
  if (k === 'Escape' || k === 'Esc') return 'Escape';
  if (/^F([1-9]|1[0-2])$/.test(k)) return k;
  return '';
}

/** free camera speed in blocks/second */
export function freeCamSpeed(keys: ReadonlySet<string>): number {
  return keys.has(SPRINT_KEY) ? 40 : 14;
}

/**
 * Ask before the page is closed/reloaded while the user is "playing" (hands on the keyboard):
 * holding manual control, or flying the free camera. The backend keeps running either way; the prompt
 * only protects against an accidental close shortcut.
 */
export function shouldGuardUnload(s: { owner: boolean; camMode: CamView }): boolean {
  return s.owner || s.camMode === 'free';
}

export type CamView = 'first' | 'third' | 'front' | 'free';
/** the views that follow (and steer) the own character; the free camera only observes */
export const playerView = (m: CamView): boolean => m !== 'free';
/** F5 like vanilla: first person -> third person behind -> third person in front -> first person (free camera -> first) */
export function nextF5(m: CamView): CamView {
  return m === 'first' ? 'third' : m === 'third' ? 'front' : 'first';
}
/** Keep the view off the vertical poles: lookAt's world-up vector is singular at exactly +/-90 degrees. */
export function clampViewPitch(pitch: number): number { return Math.max(-89, Math.min(89, pitch)); }
/** distance of the third-person camera from the eyes (vanilla 4 blocks), shortened in front of a block like the client */
export function thirdPersonDist(blockDist: number | null, max = 4): number {
  return blockDist === null ? max : Math.max(0.6, Math.min(max, blockDist - 0.3)); // never inside the head (0.3 half size)
}
export const CAM_LABEL: Record<CamView, string> = { first: '第一人称', third: '第三人称（背后）', front: '第三人称（正面）', free: '自由相机' };
