// Container part of a VANILLA window (chest, furnace, crafting table, ...) drawn from a checked layout
// (server: machines.ts): real GUI background when the vanilla client jar was imported, slot positions of the
// real GUI, progress gauges from server data, and GUI buttons. Without a texture the same layout is drawn in a
// plain bevel style. The player's backpack is a separate panel next to it (Inventory.tsx). Nothing is predicted
// here: every value comes from the server's window view.
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { useStore } from '../state/store';
import type { ItemStack, MachineGaugeDef, MachineSprite, MachineView, WindowView } from '../../shared/types';
import { SlotView } from './Inventory';

const S = 2; // CSS px per GUI px
const PAD = 5; // GUI px below the checked part (the vanilla GUI continues there with the player inventory)

/** loads a texture url; returns it only once it really loaded (no half-drawn GUI on 404) */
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
  return ok === url ? url : null;
}

export interface MachineSlotProps {
  win: WindowView;
  click: (slot: number, b: 0 | 1, shift?: boolean) => void;
  pending: Set<number>;
  picking: (slot: number) => boolean;
  picked: number[];
}

/** GUI text field (anvil name): sent after a short pause; shows what the server side last got */
function MachineText({ box, st, onText }: { box: { x: number; y: number; w: number; h: number }; st: NonNullable<MachineView['input']>; onText?: (v: string) => void }) {
  const [v, setV] = useState(st.value);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // the value changes from outside when another item is put in (vanilla: the field shows the item's own name)
  useEffect(() => { setV(st.value); }, [st.value]);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  const change = (x: string) => {
    setV(x);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => onText?.(x), 300);
  };
  return (
    <input className="mtext" data-testid="machine-text" value={v} maxLength={st.max} placeholder={st.placeholder} disabled={!st.enabled || !onText}
      style={{ left: box.x * S, top: box.y * S, width: box.w * S, height: box.h * S }} onChange={(e) => change(e.target.value)} />
  );
}

export function MachinePanel({ win, m, slotProps, onButton, busyButton, onText }: { win: WindowView; m: MachineView; slotProps: MachineSlotProps; onButton: (id: number) => void; busyButton: number | null; onText?: (value: string) => void }) {
  const L = m.layout!;
  const res = useStore((s) => s.resources);
  const texUrl = (key: string | null) => (key && res?.gui?.textures.includes(key) ? `${res.gui.base}&t=${encodeURIComponent(key)}` : null);
  const bgUrl = useLoaded(texUrl(L.tex));
  const urlOf = (key: string) => (key === L.tex ? bgUrl : null);
  const textured = !!bgUrl;
  const sprite = (sp: MachineSprite, x: number, y: number, w: number, h: number, du = 0, dv = 0): CSSProperties | null => {
    const u = urlOf(sp.tex);
    if (!u) return null;
    return {
      position: 'absolute', left: x * S, top: y * S, width: w * S, height: h * S,
      backgroundImage: `url("${u}")`, backgroundSize: `${256 * S}px ${256 * S}px`, backgroundPosition: `${-(sp.u + du) * S}px ${-(sp.v + dv) * S}px`,
      imageRendering: 'pixelated', backgroundRepeat: 'no-repeat',
    };
  };
  const gaugeEl = (g: MachineGaugeDef) => {
    const st = m.gauges.find((x) => x.id === g.id);
    if (!st || !st.visible) return null;
    const p = Math.max(0, Math.min(g.dir === 'right' ? g.w : g.h, st.px));
    let fill: CSSProperties | null = null;
    if (p > 0) {
      const fx = g.x, fy = g.dir === 'up' ? g.y + g.h - p : g.y, fw = g.dir === 'right' ? p : g.w, fh = g.dir === 'right' ? g.h : p;
      fill = g.fill ? sprite(g.fill, fx, fy, fw, fh, 0, g.dir === 'up' ? g.h - p : 0) : null;
      if (!fill) fill = { position: 'absolute', left: fx * S, top: fy * S, width: fw * S, height: fh * S, background: st.color ?? g.color, opacity: 0.9 };
    }
    const plain = !g.fill || !urlOf(g.fill.tex);
    return (
      <div key={g.id} data-testid={`mgauge-${g.id}`} data-px={p} title={st.text}>
        {plain && <div className="mgauge-frame" style={{ left: g.x * S, top: g.y * S, width: g.w * S, height: g.h * S }} />}
        {fill && <div style={fill} />}
        <div style={{ position: 'absolute', left: g.x * S, top: g.y * S, width: g.w * S, height: g.h * S }} title={st.text} />
      </div>
    );
  };
  const slotAt = (i: number, x: number, y: number, label?: string) => {
    const it: ItemStack | null = win.slots[i] ?? null;
    return (
      <div key={i} className="mslot" style={{ left: (x - 1) * S, top: (y - 1) * S }} title={label && !it ? label : undefined}>
        <SlotView it={it} idx={i} onClick={(b, shift) => slotProps.click(i, b, shift)} pend={slotProps.pending.has(i)} picking={slotProps.picking(i)} picked={slotProps.picked.includes(i)}
          testid={i < win.containerSlots ? `cslot-${i}` : `pslot-${i}`} />
      </div>
    );
  };
  const cs = win.containerSlots;
  const missingTex = L.tex && !bgUrl;
  return (
    <div data-testid="machine-panel" data-layout={L.id}>
      {/* container part of the GUI + a small bottom margin; the texture is cropped to exactly the vanilla top part */}
      <div className={`machine ${textured ? 'textured' : 'plain'}`} style={{ width: L.w * S, height: (L.h + PAD) * S }}>
        {textured && <div className="mbg" style={{ width: L.w * S, height: L.h * S, backgroundImage: `url("${bgUrl}")`, backgroundSize: `${256 * S}px ${256 * S}px` }} />}
        {L.titleY !== null && <div className="mtitle" style={{ top: L.titleY * S - 2 }}>{win.title}</div>}
        {L.gauges.map(gaugeEl)}
        {L.slots.map((s) => (s.i < cs ? slotAt(s.i, s.x, s.y, s.label) : null))}
        {L.buttons.map((b) => {
          const st = m.buttons.find((x) => x.id === b.id);
          const enabled = !!st?.enabled && busyButton === null;
          return (
            <button key={b.id} className={`mbutton${st?.selected ? ' selected' : ''}${b.w < 40 ? ' compact' : ''}`} data-testid={`mbutton-${b.id}`}
              data-selected={st?.selected ? '1' : undefined} disabled={!enabled} title={st?.reason ?? st?.text}
              style={{ left: b.x * S, top: b.y * S, width: b.w * S, height: b.h * S }} onClick={() => onButton(b.id)}>
              {busyButton === b.id ? '等待服务器结果…' : st?.text ?? '—'}
              {st?.reason && <small>{st.reason}</small>}
            </button>
          );
        })}
        {L.input && m.input && <MachineText key={`${win.windowId}:${win.gen}`} box={L.input} st={m.input} onText={onText} />}
      </div>
      <div className="mgauges" data-testid="machine-gauges">
        {m.gauges.filter((g) => g.visible || !g.text.startsWith('未')).map((g) => <span key={g.id} data-testid={`mgauge-text-${g.id}`}>{g.text}</span>)}
      </div>
      {m.notes.map((n, i) => <div key={i} className="note">{n}</div>)}
      <div className="note" style={{ color: 'var(--inv-note)' }}>
        布局依据：{L.source}。{textured ? '背景为导入的界面贴图。' : ''}
        {missingTex && `未导入原版界面贴图 ${L.tex}，用简化外观显示（在“设置→资源”导入原版客户端 jar 后显示真实背景${res?.gui?.oldFormatPacks ? `；有 ${res.gui.oldFormatPacks} 个包是旧格式导入的，需重新导入一次` : ''}）。`}
      </div>
    </div>
  );
}

/** raw window data for windows without a checked layout (honestly labelled) */
export function MachineRaw({ m }: { m: MachineView }) {
  if (!m.notes.length && !m.props.length) return null;
  return (
    <div data-testid="machine-raw">
      {m.notes.map((n, i) => <div key={i} className="note">{n}</div>)}
      {m.props.length > 0 && <div className="note" data-testid="machine-props">窗口属性：{m.props.map(([k, v]) => `#${k}=${v}`).join('  ')}</div>}
    </div>
  );
}
