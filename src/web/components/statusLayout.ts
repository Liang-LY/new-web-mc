// Pure layout of the vanilla status icons (no React), shared by StatusBars and its unit tests.
import type { PlayerStats } from '../../shared/types';

/** one 9x9 icon layer: vanilla sprite (u,v) in icons.png (256x256 space), or the stand-in image key `alt` */
export interface Layer { x: number; y: number; u: number; v: number; alt: string }

/**
 * The icon layers in GUI px, y = top edge relative to the hotbar top (negative = above it).
 * Direct port of the 1.12.2 GuiIngameForge renderHealth / renderArmor / renderFood / renderAir rules.
 */
export function buildLayers(st: PlayerStats, tick: number, rnd: () => number): Layer[] {
  const out: Layer[] = [];
  const HOT = -22; // vanilla y of the hotbar top relative to the screen bottom
  const at = (screenTop: number) => -screenTop - HOT; // "h - screenTop" as offset from the hotbar top
  // ---- health ----
  const health = Math.ceil(st.health);
  const maxH = st.maxHealth;
  const absorb = Math.ceil(st.absorption);
  const rows = Math.ceil((maxH + absorb) / 2 / 10);
  const rowH = Math.max(10 - (rows - 2), 3);
  const TOP = st.hardcore ? 45 : 0;
  let MARGIN = 16;
  if (st.poison) MARGIN += 36; else if (st.wither) MARGIN += 72;
  const variant = st.poison ? 'poison' : st.wither ? 'wither' : 'red';
  let absorbLeft = absorb;
  for (let i = Math.ceil((maxH + absorb) / 2) - 1; i >= 0; i--) {
    const row = Math.ceil((i + 1) / 10) - 1;
    const x = (i % 10) * 8;
    let y = at(39) - row * rowH;
    if (health <= 4) y += Math.floor(rnd() * 2);
    out.push({ x, y, u: 16, v: TOP, alt: 'heartbg' });
    if (absorbLeft > 0) {
      if (absorbLeft === absorb && absorb % 2 === 1) { out.push({ x, y, u: MARGIN + 153, v: TOP, alt: 'heart:gold:half' }); absorbLeft -= 1; }
      else { out.push({ x, y, u: MARGIN + 144, v: TOP, alt: 'heart:gold:full' }); absorbLeft -= 2; }
    } else if (i * 2 + 1 < health) out.push({ x, y, u: MARGIN + 36, v: TOP, alt: `heart:${variant}:full` });
    else if (i * 2 + 1 === health) out.push({ x, y, u: MARGIN + 45, v: TOP, alt: `heart:${variant}:half` });
  }
  let leftHeight = 39 + rows * rowH + (rowH !== 10 ? 10 - rowH : 0);
  // ---- armor ----
  const armor = st.armor ?? 0;
  if (armor > 0) {
    const y = at(leftHeight);
    for (let i = 1, x = 0; i < 20; i += 2, x += 8) {
      if (i < armor) out.push({ x, y, u: 34, v: 9, alt: 'armor:full' });
      else if (i === armor) out.push({ x, y, u: 25, v: 9, alt: 'armor:half' });
      else out.push({ x, y, u: 16, v: 9, alt: 'armor:empty' });
    }
    leftHeight += 10;
  }
  // ---- food ----
  const food = st.food;
  let icon = 16, background = 0;
  if (st.hunger) { icon += 36; background = 13; }
  for (let i = 0; i < 10; i++) {
    const idx = i * 2 + 1;
    const x = 182 - i * 8 - 9;
    let y = at(39);
    if (st.saturation <= 0 && tick % (food * 3 + 1) === 0) y += Math.floor(rnd() * 3) - 1;
    out.push({ x, y, u: 16 + background * 9, v: 27, alt: st.hunger ? 'foodbg:hunger' : 'foodbg' });
    if (idx < food) out.push({ x, y, u: icon + 36, v: 27, alt: st.hunger ? 'food:hunger:full' : 'food:normal:full' });
    else if (idx === food) out.push({ x, y, u: icon + 45, v: 27, alt: st.hunger ? 'food:hunger:half' : 'food:normal:half' });
  }
  // ---- air (only while the eyes are in water) ----
  if (st.eyesInWater && st.air !== null) {
    const air = st.air;
    const full = Math.ceil(((air - 2) * 10) / 300);
    const partial = Math.ceil((air * 10) / 300) - full;
    const y = at(49);
    for (let i = 0; i < full + partial; i++) {
      out.push({ x: 182 - i * 8 - 9, y, u: i < full ? 16 : 25, v: 18, alt: i < full ? 'bubble' : 'pop' });
    }
  }
  return out;
}
