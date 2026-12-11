// Pure UI rules: panel layout clamp, item labels, 24h time format, procedural substitute textures.
import { describe, expect, it } from 'vitest';
import { sideWidthFor, MIN_STAGE, MIN_SIDE } from '../../src/web/layout';
import { itemAbbr, fmtTime } from '../../src/web/components/format';
import { buildAtlasPixels, pickTile, tileUV, TILE, ATLAS_W, ATLAS_H } from '../../src/web/three/detailAtlas';
import {
  GAME_KEYS, HotbarWheelTracker, SprintTracker, WHEEL_IDLE_RESET_MS, WHEEL_STEP_PX,
  moveState, freeCamSpeed, shouldGuardUnload, DOUBLE_TAP_MS, keyCodeOf, stepHotbarSlot,
} from '../../src/web/three/controls';

describe('side panel width', () => {
  it('keeps the 3D view at least 720px wide on a 1080p screen, even when "expanded"', () => {
    expect(sideWidthFor(900, 1920)).toBe(900);
    expect(1920 - 6 - sideWidthFor(5000, 1920)).toBe(MIN_STAGE);
  });
  it('on small windows the 3D view keeps half the width; the panel never collapses below its minimum', () => {
    expect(sideWidthFor(900, 1366)).toBe(1366 - 6 - 683);
    expect(sideWidthFor(10, 1920)).toBe(MIN_SIDE);
    expect(sideWidthFor(440, 600)).toBe(MIN_SIDE);
  });
});

describe('item labels', () => {
  it('are at most 2 characters and distinguish similar items', () => {
    expect(itemAbbr('Cobblestone', 4)).toBe('Co');
    expect(itemAbbr('Iron Ingot', 265)).toBe('II');
    expect(itemAbbr('Iron Ore', 15)).toBe('IO');
    expect(itemAbbr('铁锭', 265)).toBe('铁锭');
    expect(itemAbbr('未知物品 mymod:gear', 4100)).toBe('?');
    expect(itemAbbr(undefined, 42)).toBe('42');
  });
});

describe('time format', () => {
  it('uses a 24h clock without AM/PM', () => {
    const t = new Date(2026, 8, 25, 15, 4, 9).getTime();
    expect(fmtTime(t)).toBe('15:04:09');
    expect(fmtTime(t)).not.toMatch(/AM|PM|上午|下午/);
  });
});

describe('procedural substitute textures', () => {
  it('pick recognisable patterns by registry name; mod blocks get plain noise', () => {
    expect(pickTile('cobblestone')).toBe(TILE.cobble);
    expect(pickTile('minecraft:furnace')).toBe(TILE.cobble);
    expect(pickTile('planks')).toBe(TILE.planks);
    expect(pickTile('chest')).toBe(TILE.planks);
    expect(pickTile('iron_ore')).toBe(TILE.ore);
    expect(pickTile('log2')).toBe(TILE.log);
    expect(pickTile('leaves')).toBe(TILE.leaves);
    expect(pickTile('stone')).toBe(TILE.noise);
    expect(pickTile('mymod:machine')).toBe(TILE.noise);
  });
  it('atlas is deterministic, greyscale, and tiles do not bleed (UVs inset inside their tile)', () => {
    const a = buildAtlasPixels(), b = buildAtlasPixels();
    expect(a.length).toBe(ATLAS_W * ATLAS_H * 4);
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
    for (let i = 0; i < a.length; i += 4) { expect(a[i]).toBe(a[i + 1]); expect(a[i + 3]).toBe(255); }
    for (const t of Object.values(TILE)) {
      const [u0, v0, u1, v1] = tileUV(t);
      const cx = t % 4, cy = Math.floor(t / 4);
      expect(u0 * ATLAS_W).toBeGreaterThan(cx * 16); expect(u1 * ATLAS_W).toBeLessThan(cx * 16 + 16);
      expect(v0 * ATLAS_H).toBeGreaterThan(cy * 16); expect(v1 * ATLAS_H).toBeLessThan(cy * 16 + 16);
    }
    // flat tile is pure white (fluids/plants keep their colour exactly)
    const [u0, v0] = tileUV(TILE.flat);
    const o = (Math.floor(v0 * ATLAS_H) * ATLAS_W + Math.floor(u0 * ATLAS_W)) * 4;
    expect(a[o]).toBe(255);
  });
});

describe('keyboard controls (no Ctrl: Ctrl+W closes the browser tab and cannot be cancelled)', () => {
  it('empty KeyboardEvent.code (IME / virtual keyboards) falls back to the key; unknown keys are ignored', () => {
    expect(keyCodeOf({ code: 'KeyW', key: 'ц' })).toBe('KeyW'); // physical code wins (non-latin layouts)
    expect(keyCodeOf({ code: '', key: 'w' })).toBe('KeyW');
    expect(keyCodeOf({ code: '', key: 'E' })).toBe('KeyE');
    expect(keyCodeOf({ code: '', key: '3' })).toBe('Digit3');
    expect(keyCodeOf({ code: '', key: ' ' })).toBe('Space');
    expect(keyCodeOf({ code: '', key: 'Shift', location: 1 })).toBe('ShiftLeft');
    expect(keyCodeOf({ code: '', key: 'Shift', location: 2 })).toBe('ShiftRight');
    expect(keyCodeOf({ code: '', key: 'Escape' })).toBe('Escape');
    expect(keyCodeOf({ code: '', key: 'F5' })).toBe('F5');
    expect(keyCodeOf({ code: '', key: 'Process' })).toBe('');
    expect(keyCodeOf({ code: '', key: '中' })).toBe('');
  });
  it('no game binding uses a modifier key', () => {
    for (const k of GAME_KEYS) expect(k).not.toMatch(/Control|Alt|Meta|OS/);
  });
  it('sprint: hold R while moving forward', () => {
    expect(moveState(new Set(['KeyW', 'KeyR']), true, false).sprint).toBe(true);
    expect(moveState(new Set(['KeyR']), true, false).sprint).toBe(false); // not moving forward
    expect(moveState(new Set(['KeyW', 'ControlLeft']), true, false).sprint).toBe(false); // Ctrl is no longer sprint
    expect(moveState(new Set(['KeyW', 'KeyR']), false, false)).toEqual({ forward: false, back: false, left: false, right: false, jump: false, sneak: false, sprint: false }); // UI open
  });
  it('sprint: double-tap W latches until W is released', () => {
    const t = new SprintTracker();
    t.down('KeyW', 0, false); t.up('KeyW', 100);
    t.down('KeyW', 100 + DOUBLE_TAP_MS - 1, false);
    expect(t.latched).toBe(true);
    t.down('KeyW', 500, true); // key repeat does not change anything
    expect(t.latched).toBe(true);
    t.up('KeyW', 600);
    expect(t.latched).toBe(false);
    t.down('KeyW', 600 + DOUBLE_TAP_MS + 50, false); // too slow
    expect(t.latched).toBe(false);
    t.up('KeyW', 2000); t.reset(); t.down('KeyW', 2010, false); // reset (blur/UI) forgets the first tap
    expect(t.latched).toBe(false);
  });
  it('free camera fast mode is R, not Ctrl', () => {
    expect(freeCamSpeed(new Set(['KeyR']))).toBeGreaterThan(freeCamSpeed(new Set())); 
    expect(freeCamSpeed(new Set(['ControlLeft']))).toBe(freeCamSpeed(new Set()));
  });
  it('close/reload is guarded only while playing (manual control or free camera)', () => {
    expect(shouldGuardUnload({ owner: true, camMode: 'first' })).toBe(true);
    expect(shouldGuardUnload({ owner: false, camMode: 'free' })).toBe(true);
    expect(shouldGuardUnload({ owner: false, camMode: 'first' })).toBe(false);
  });
  it('warn tile (imported look + unknown collision) has visible stripes', () => {
    const px = buildAtlasPixels();
    const [u0, v0] = tileUV(TILE.warn);
    const x0 = Math.floor(u0 * ATLAS_W), y0 = Math.floor(v0 * ATLAS_H);
    const vals = new Set<number>();
    for (let y = 1; y < 15; y++) for (let x = 1; x < 15; x++) vals.add(px[((y0 + y) * ATLAS_W + x0 + x) * 4]!);
    expect(Math.min(...vals)).toBeLessThan(120);
    expect(Math.max(...vals)).toBeGreaterThan(220);
  });
});

describe('hotbar mouse-wheel switching (vanilla circular 0..8)', () => {
  it('wraps around cleanly at both ends: down moves right (8 -> 0), up moves left (0 -> 8)', () => {
    expect(stepHotbarSlot(0, 1)).toBe(1);
    expect(stepHotbarSlot(8, 1)).toBe(0);
    expect(stepHotbarSlot(0, -1)).toBe(8);
    expect(stepHotbarSlot(5, -1)).toBe(4);
    expect(stepHotbarSlot(-1, 0)).toBe(8);
    expect(stepHotbarSlot(9, 0)).toBe(0);
  });

  it('handles discrete wheel notches, line/page deltaMode, touchpad accumulation, reversal, and idle reset', () => {
    const w = new HotbarWheelTracker();
    expect(w.step(0, 0, 10)).toBe(0);
    expect(w.step(Number.NaN, 0, 10)).toBe(0);

    // Discrete mouse wheel notches: 1 notch = 1 slot regardless of pixel amplitude (>= WHEEL_STEP_PX)
    expect(w.step(100, 0, 20)).toBe(1);
    expect(w.step(-100, 0, 30)).toBe(-1);
    expect(w.step(3, 1, 40)).toBe(1); // deltaMode 1 (lines) -> 120px -> +1
    expect(w.step(-1, 1, 50)).toBe(-1); // deltaMode 1 (-40px) -> -1

    // Smooth touchpad micro-deltas accumulate up to WHEEL_STEP_PX and preserve remainder
    expect(w.step(15, 0, 100)).toBe(0);
    expect(w.step(15, 0, 115)).toBe(0);
    expect(w.step(20, 0, 130)).toBe(1); // total 50 >= 40 -> +1, 10px remainder kept
    expect(w.step(25, 0, 145)).toBe(0); // 35 < 40
    expect(w.step(10, 0, 160)).toBe(1); // 45 >= 40 -> +1, 5px remainder

    // Direction reversal discards prior remainder
    expect(w.step(25, 0, 200)).toBe(0);
    expect(w.step(-25, 0, 210)).toBe(0); // reversal cleared +25, now at -25
    expect(w.step(-WHEEL_STEP_PX, 0, 220)).toBe(-1);

    // Idle gap > WHEEL_IDLE_RESET_MS clears small un-triggered residual
    expect(w.step(30, 0, 300)).toBe(0);
    expect(w.step(15, 0, 300 + WHEEL_IDLE_RESET_MS + 10)).toBe(0);
    w.reset();
    expect(w.step(30, 0, 800)).toBe(0);
  });
});
