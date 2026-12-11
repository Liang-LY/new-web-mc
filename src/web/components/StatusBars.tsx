// Vanilla status bars around the hotbar (Minecraft 1.12.2 GuiIngame / GuiIngameForge): hearts, food, armor,
// air bubbles, experience bar and level. Positions and rules follow the vanilla code, in GUI pixels relative to the
// 182x22 hotbar (hotbar top = h-22):
//   hearts  left x = w/2-91 + i%10*8, top h-39, extra rows go up by max(10-(rows-2), 3)
//   armor   one row above the hearts (only when armor > 0)
//   food    right x = w/2+91 - i*8 - 9, top h-39
//   air     one row above the food (only while the eyes are in water)
//   xp bar  x = w/2-91, top h-29, 182x5; level number centred at h-35 in 0x80FF20 with a black outline
//   survival/adventure only (creative/spectator show none of it, like vanilla)
// Sprites: textures/gui/icons.png from the imported vanilla client jar ("minecraft:icons"); without it a simple own
// pixel-art stand-in is drawn (no Mojang art is shipped with this program).
import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { buildLayers, type Layer } from './statusLayout';
import { useStore } from '../state/store';
import { world } from '../state/world';
import type { PlayerView } from '../../shared/types';

/** hotbar outer width in CSS px (9 slots of var(--slot)=40px, 2px gaps, 3px padding, 2px border) = 182 GUI px */
const HOTBAR_W = 9 * 40 + 8 * 2 + 2 * 3 + 2 * 2;
const HOTBAR_TOP = 10 + 40 + 2 * 3 + 2 * 2; // .hotbar bottom 10px + its height
const G = HOTBAR_W / 182;

function statsSignature(p: PlayerView | null): string {
  const st = p?.stats;
  if (!p || !st || !st.healthKnown) return '';
  return `${p.gameMode}|${st.health}|${st.maxHealth}|${st.absorption}|${st.food}|${st.saturation}|${st.armor}|${st.air}|${st.eyesInWater ? 1 : 0}|${st.xpBar}|${st.xpLevel}|${st.xpTotal}|${st.poison ? 1 : 0}|${st.wither ? 1 : 0}|${st.hunger ? 1 : 0}|${st.hardcore ? 1 : 0}`;
}

function useJitterTick(enabled: boolean, ms: number) {
  const [n, set] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const t = setInterval(() => set((x) => x + 1), ms);
    return () => clearInterval(t);
  }, [enabled, ms]);
  return n;
}

function useLoaded(url: string | null) {
  const [ok, setOk] = useState<string | null>(null);
  useEffect(() => {
    if (!url) { setOk(null); return; }
    let live = true;
    const img = new Image();
    img.onload = () => { if (live) setOk(url); };
    img.onerror = () => { if (live) setOk(null); };
    img.src = url;
    return () => { live = false; };
  }, [url]);
  return ok;
}

// ---- own stand-in pixel art (9x9), used only when icons.png is not imported ----
type Pal = Record<string, string>;
const HEART = ['.OO...OO.', 'OAHO.OAAO', 'OHAAOAAAO', 'OAAAAAAAO', 'OAAAAAAAD', '.OAAAAAD.', '..OAAAD..', '...OAD...', '....O....'];
const SHANK = ['.....OOO.', '....OMMMO', '...OMHMMO', '...OMMMmO', '..OOMMmO.', '.OBOOOO..', 'OBBO.....', 'OBO......', '.O.......'];
const ARMOR = ['.OOO.OOO.', 'OAAAOAAAO', 'OHAAAAADO', '.OHAAADO.', '.OAAAADO.', '.OAAAADO.', '.OAAAADO.', '.OAAAADO.', '..OOOOO..'];
const BUBBLE = ['.........', '...OOO...', '..OWAAO..', '.OWAAAAO.', '.OAAAAAO.', '.OAAAAAO.', '..OAAAO..', '...OOO...', '.........'];
const POP = ['.........', '.O.....O.', '..A...A..', '.........', 'OA.....AO', '.........', '..A...A..', '.O.....O.', '.........'];
function svg(mask: string[], pal: Pal, cols?: [number, number]) {
  let r = '';
  mask.forEach((row, y) => [...row].forEach((ch, x) => {
    const c = pal[ch];
    if (!c || (cols && (x < cols[0] || x > cols[1]))) return;
    r += `<rect x="${x}" y="${y}" width="1" height="1" fill="${c}"/>`;
  }));
  return `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 9 9" shape-rendering="crispEdges">${r}</svg>`)}")`;
}
const BG = { O: '#000', A: '#3a2a2a', H: '#3a2a2a', D: '#000', M: '#3a2a2a', m: '#3a2a2a', B: '#3a2a2a', W: '#3a2a2a' };
const HEART_PAL: Record<string, Pal> = {
  red: { A: '#e21a1a', H: '#ffb4b4', D: '#8c0000' },
  poison: { A: '#7f9a1f', H: '#d4e58c', D: '#4a5e0e' },
  wither: { A: '#3b3b3b', H: '#9a9a9a', D: '#151515' },
  gold: { A: '#e3bf12', H: '#fff29a', D: '#9c7a00' },
};
const FALLBACK: Record<string, string> = {};
function fb(key: string) {
  if (FALLBACK[key]) return FALLBACK[key]!;
  const [kind, a, b] = key.split(':');
  let out = '';
  if (kind === 'heartbg') out = svg(HEART, BG);
  else if (kind === 'heart') out = svg(HEART, HEART_PAL[a!]!, b === 'half' ? [0, 4] : undefined);
  else if (kind === 'foodbg') out = svg(SHANK, a === 'hunger' ? { ...BG, A: '#2c3a1c', M: '#2c3a1c', m: '#2c3a1c', B: '#2c3a1c' } : BG);
  else if (kind === 'food') {
    const pal = a === 'hunger' ? { M: '#6f8f2a', H: '#a9c75a', m: '#46601a', B: '#d8e0c0' } : { M: '#b8662b', H: '#e3a060', m: '#7c3f14', B: '#f1ecd8' };
    out = svg(SHANK, pal, b === 'half' ? [4, 8] : undefined);
  } else if (kind === 'armor') {
    out = a === 'empty' ? svg(ARMOR, BG) : svg(ARMOR, { O: '#000', A: '#c6c6c6', H: '#ffffff', D: '#6f6f6f' }, a === 'half' ? [0, 4] : undefined);
    if (a === 'half') out = `${out}, ${svg(ARMOR, BG, [5, 8])}`;
  } else if (kind === 'bubble') out = svg(BUBBLE, { O: '#1d4f9c', A: '#5aa6ff', W: '#ffffff' });
  else if (kind === 'pop') out = svg(POP, { O: '#1d4f9c', A: '#5aa6ff' });
  return (FALLBACK[key] = out);
}


export function StatusBars() {
  const [, setRev] = useState(0);
  const sigRef = useRef(statsSignature(world.player));
  useEffect(() => world.onPlayer(() => {
    // Guardrail 8.2: shallow-compare only gameMode + stats so 20Hz position/look updates never re-render StatusBars
    const next = statsSignature(world.player);
    if (next !== sigRef.current) {
      sigRef.current = next;
      setRev((n) => n + 1);
    }
  }), []);
  const res = useStore((s) => s.resources);
  const iconsKey = 'minecraft:icons';
  const url = useLoaded(res?.gui?.textures.includes(iconsKey) ? `${res.gui.base}&t=${encodeURIComponent(iconsKey)}` : null);
  const p = world.player;
  const st = p?.stats;
  const needsJitter = Boolean(p && st && st.healthKnown && (p.gameMode === 0 || p.gameMode === 2) && (st.health <= 4 || st.saturation <= 0));
  const tick = useJitterTick(needsJitter, 100);
  // random jitter like vanilla (low health shake / empty saturation), re-rolled per tick
  const rnd = useMemo(() => { let s = (tick * 312871) >>> 0; return () => { s = (s * 1103515245 + 12345) >>> 0; return (s >>> 16) / 65536; }; }, [tick]);
  if (!p || !st || !st.healthKnown) return null;
  if (p.gameMode !== 0 && p.gameMode !== 2) return null; // creative / spectator: no bars (vanilla)
  const layers = buildLayers(st, tick, rnd);
  const sprite = (l: Layer): CSSProperties => ({
    left: l.x * G, bottom: (-l.y - 9) * G, width: 9 * G, height: 9 * G,
    backgroundImage: url ? `url("${url}")` : fb(l.alt),
    backgroundPosition: url ? `${-l.u * G}px ${-l.v * G}px` : '0 0',
    backgroundSize: url ? `${256 * G}px ${256 * G}px` : '100% 100%',
  });
  const xpFill = st.xpBar === null ? 0 : Math.floor(st.xpBar * 183);
  const showXp = st.xpBar !== null;
  const bar = (v: number, w: number): CSSProperties => (url
    ? { width: w * G, backgroundImage: `url("${url}")`, backgroundPosition: `0 ${-v * G}px`, backgroundSize: `${256 * G}px ${256 * G}px` }
    : { width: w * G });
  return (
    <div className="statusbars" data-testid="statusbars" data-icons={url ? 'vanilla' : 'fallback'}
      style={{ width: HOTBAR_W, bottom: HOTBAR_TOP }}
      aria-label={`生命 ${st.health.toFixed(1)}/${st.maxHealth}${st.absorption ? ` +${st.absorption}` : ''} · 饥饿 ${st.food}/20（饱和 ${st.saturation.toFixed(1)}）${st.armor !== null ? ` · 护甲 ${st.armor}` : ''}${st.xpLevel !== null ? ` · 等级 ${st.xpLevel}（${Math.round((st.xpBar ?? 0) * 100)}%，总经验 ${st.xpTotal}）` : ''}${st.air !== null && st.eyesInWater ? ` · 氧气 ${st.air}/300` : ''}`}>
      {layers.map((l, i) => <div key={i} className={`sb-icon sb-${l.alt.split(':')[0]}`} style={sprite(l)} />)}
      {showXp && (
        <div className={`sb-xp${url ? ' tex' : ''}`} data-testid="xp-bar" style={{ bottom: 2 * G, height: 5 * G, width: 182 * G }}>
          <div className="sb-xp-bg" style={bar(64, 182)} />
          <div className="sb-xp-fill" data-testid="xp-fill" style={bar(69, xpFill)} />
        </div>
      )}
      {showXp && (st.xpLevel ?? 0) > 0 && <div className="sb-level" data-testid="xp-level" style={{ bottom: 5 * G, fontSize: Math.round(8 * G) }}>{st.xpLevel}</div>}
    </div>
  );
}
