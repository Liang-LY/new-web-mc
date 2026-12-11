import { memo, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useShallow } from 'zustand/react/shallow';
import { useStore } from '../state/store';
import { ws } from '../state/ws';
import type { InventoryView, ItemStack, MeGridItemView, WindowView } from '../../shared/types';
import type { MouseEvent as ReactMouseEvent } from 'react';
import type { CreativeItemView, CreativeTabView } from '../../shared/messages';
import { world } from '../state/world';
import { OP_LABEL } from './labels';
import { itemAbbr } from './format';
import { MachinePanel, MachineRaw } from './MachinePanel';
import { armorSlotFor } from '../../shared/armor';
import { versionSpecOf } from '../../shared/versions';

function hashColor(id: number, dmg: number) {
  const h = (id * 2654435761 + dmg * 97) >>> 0;
  return `hsl(${h % 360} 45% ${38 + ((h >> 9) % 18)}%)`;
}
// Representative colours for common vanilla item ids (substitute look; no Minecraft textures bundled)
const PALETTE: Record<number, string> = {
  1: '#7d7d7d', 2: '#5d9b3a', 3: '#86603f', 4: '#6b6b6b', 5: '#a3844f', 12: '#dbd3a0', 13: '#857f7c', 14: '#c9b25a',
  15: '#b08d74', 16: '#4a4a4a', 17: '#6b5433', 18: '#3f7a2a', 20: '#bfe3f2', 24: '#d8cc98', 35: '#e8e8e8', 45: '#96503c',
  49: '#2a2140', 54: '#a0712c', 56: '#7ccfd0', 58: '#8a6236', 61: '#595959', 98: '#7a7a7a',
  260: '#d8302c', 263: '#2b2b2b', 264: '#4fe3e3', 265: '#dcdcdc', 266: '#f2d24a', 280: '#8a6a3c', 331: '#c01818',
  351: '#3b4fb8', 388: '#2fcf6a', 406: '#eee8e0',
};
const itemColor = (it: ItemStack) => PALETTE[it.id] ?? hashColor(it.id, it.damage);
function shade(hex: string, k: number) {
  if (!hex.startsWith('#')) return hex;
  const v = parseInt(hex.slice(1), 16);
  const c = [(v >> 16) & 255, (v >> 8) & 255, v & 255].map((x) => Math.max(0, Math.min(255, Math.round(x * k))));
  return `rgb(${c.join(',')})`;
}
function BlockGlyph({ c }: { c: string }) {
  // small isometric cube: lit top, mid left, dark right
  return (
    <svg viewBox="0 0 24 24" className="glyph" aria-hidden>
      <path d="M12 2 22 7 12 12 2 7Z" fill={shade(c, 1.18)} />
      <path d="M2 7 12 12 12 23 2 18Z" fill={shade(c, 0.92)} />
      <path d="M22 7 12 12 12 23 22 18Z" fill={shade(c, 0.68)} />
      <path d="M12 2 22 7 22 18 12 23 2 18 2 7Z" fill="none" stroke="rgba(0,0,0,.55)" strokeWidth="0.8" />
    </svg>
  );
}
function ItemGlyph({ c }: { c: string }) {
  // generic "item" shape (gem/ingot-like), deliberately different from the block cube
  return (
    <svg viewBox="0 0 24 24" className="glyph" aria-hidden>
      <path d="M12 3 20 10 12 21 4 10Z" fill={shade(c, 0.95)} stroke="rgba(0,0,0,.6)" strokeWidth="0.9" />
      <path d="M12 3 16 10 12 21 8 10Z" fill={shade(c, 1.15)} />
      <path d="M4 10H20" stroke="rgba(0,0,0,.35)" strokeWidth="0.7" />
    </svg>
  );
}

function durabilityLabel(it: ItemStack) {
  const d = it.durability;
  return d ? `耐久 ${d.remaining} / ${d.max}` : undefined;
}

function formatStackCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 10_000) return `${Math.floor(n / 1_000)}K`;
  return String(n);
}

export const ItemIcon = memo(function ItemIcon({ it }: { it: ItemStack }) {
  // real icon from the resources (built-in vanilla + imported packs); placeholder glyph when none is known or it fails
  const base = useStore((s) => s.resources?.icons?.base);
  const src = base && it.icon ? `${base}&k=${encodeURIComponent(it.icon)}` : null;
  const [bad, setBad] = useState<string | null>(null);
  const c = itemColor(it);
  const d = it.durability;
  const fraction = d ? d.remaining / d.max : 0;
  return (
    <div className="item" title={it.count > 1 ? `${it.name} ×${it.count}` : it.name}>
      {src && bad !== src
        ? <img className="tex" src={src} alt="" draggable={false} decoding="async" onError={() => setBad(src)} data-testid="item-tex" />
        : <>{(it.isBlock ?? it.id < 256) ? <BlockGlyph c={c} /> : <ItemGlyph c={c} />}<span className="lbl">{itemAbbr(it.name, it.id)}</span></>}
      {it.nbtHash && <span className="nbt">✦</span>}
      {it.count > 1 && <span className="cnt">{formatStackCount(it.count)}</span>}
      {d && (
        <span className="item-durability" role="meter" aria-label="耐久" aria-valuemin={0} aria-valuemax={d.max} aria-valuenow={d.remaining}>
          <span style={{ width: `${fraction * 100}%`, backgroundColor: `hsl(${fraction * 120} 85% 52%)` }} />
        </span>
      )}
    </div>
  );
});

const lastPointer = { x: 0, y: 0 };
const lastHoverPos = { x: 0, y: 0 };
let hoverOwner: symbol | null = null;
let hoverSet: ((v: { it: ItemStack; x: number; y: number } | null) => void) | null = null;

export function bindHoverSink(sink: ((v: { it: ItemStack; x: number; y: number } | null) => void) | null) {
  hoverSet = sink;
  if (!sink) hoverOwner = null;
}

export function clearHoverFor(owner?: symbol) {
  if (owner !== undefined && hoverOwner !== owner) return;
  hoverOwner = null;
  hoverSet?.(null);
}

export function setHoverFor(owner: symbol, it: ItemStack | null, x: number, y: number) {
  if (!it) {
    clearHoverFor(owner);
    return;
  }
  hoverOwner = owner;
  lastHoverPos.x = x;
  lastHoverPos.y = y;
  hoverSet?.({ it, x, y });
}

function clampTooltipPos(el: HTMLDivElement, it: ItemStack, x: number, y: number) {
  el.style.left = `${Math.max(0, Math.min(x, window.innerWidth - 290))}px`;
  el.style.top = `${Math.max(0, Math.min(y, window.innerHeight - (it.durability ? 100 : 80)))}px`;
}

function CursorItemPortal({ cursor, tool, slotPx }: { cursor: ItemStack | null; tool: CreativeTool; slotPx: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const creativeTool = !cursor && tool && tool !== 'delete' ? tool : null;
  const active = creativeTool !== null || cursor !== null;
  useEffect(() => {
    if (!active) return;
    const onMove = (e: MouseEvent) => {
      const el = ref.current;
      if (!el) return;
      el.style.left = `${e.clientX - slotPx / 2}px`;
      el.style.top = `${e.clientY - slotPx / 2}px`;
    };
    window.addEventListener('mousemove', onMove, { passive: true });
    return () => window.removeEventListener('mousemove', onMove);
  }, [active, slotPx]);

  if (creativeTool) {
    return createPortal(
      <div ref={ref} className="cursor-item" data-testid="creative-cursor" style={{ left: lastPointer.x - slotPx / 2, top: lastPointer.y - slotPx / 2, ['--slot' as string]: `${slotPx}px` }}>
        <div className="slot" style={{ background: 'transparent', border: 0 }}><ItemIcon it={{ id: creativeTool.id, damage: creativeTool.damage, count: creativeTool.count, name: creativeTool.name, nbtHash: null, ...(creativeTool.icon ? { icon: creativeTool.icon } : {}) }} /></div>
      </div>,
      document.body,
    );
  }
  if (cursor) {
    return createPortal(
      <div ref={ref} className="cursor-item" data-testid="cursor-item" style={{ left: lastPointer.x - slotPx / 2, top: lastPointer.y - slotPx / 2, ['--slot' as string]: `${slotPx}px` }}>
        <div className="slot" style={{ background: 'transparent', border: 0 }}><ItemIcon it={cursor} /></div>
      </div>,
      document.body,
    );
  }
  return null;
}

function HoverTooltipPortal({ suppressed }: { suppressed: boolean }) {
  const [it, setIt] = useState<ItemStack | null>(null);
  const posRef = useRef({ x: 0, y: 0 });
  const tipRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    bindHoverSink((v) => {
      if (!v) {
        setIt((prev) => (prev ? null : prev));
        return;
      }
      posRef.current.x = v.x;
      posRef.current.y = v.y;
      if (tipRef.current) clampTooltipPos(tipRef.current, v.it, v.x, v.y);
      setIt((prev) => (prev === v.it ? prev : v.it));
    });
    return () => { bindHoverSink(null); };
  }, []);

  if (!it || suppressed) return null;
  const left = Math.max(0, Math.min(posRef.current.x, window.innerWidth - 290));
  const top = Math.max(0, Math.min(posRef.current.y, window.innerHeight - (it.durability ? 100 : 80)));
  return createPortal(
    <div ref={tipRef} className="tooltip" data-testid="item-tooltip" style={{ left, top }}>
      <div><b>{it.name ?? '名称未知'}</b></div>
      <div>ID {it.id}:{it.damage} ×{it.count}</div>
      {it.durability && <div>{durabilityLabel(it)}</div>}
      {it.nbtHash && <div>NBT {it.nbtSummary ?? ''} #{it.nbtHash.slice(0, 6)}</div>}
      {!it.name || it.name.startsWith('未知') ? <div style={{ color: '#fa0' }}>无可靠名称/图标</div> : null}
      {it.guess && <div style={{ color: '#fc6' }} data-testid="item-guess">名称/图标是按语言文件顺序推测的，可能不对（设置 → mod 方块材质 可修改或关闭）</div>}
    </div>,
    document.body,
  );
}

export function SlotView({ it, sel, onClick, idx, pend, picking, picked, testid, locked, result, title }: { it: ItemStack | null; sel?: boolean; onClick?: (b: 0 | 1, shift?: boolean) => void; idx?: number; pend?: boolean; picking?: boolean; picked?: boolean; testid?: string; locked?: boolean; result?: boolean; title?: string }) {
  const ownerRef = useRef<symbol | null>(null);
  if (!ownerRef.current) ownerRef.current = Symbol();
  const owner = ownerRef.current;

  useEffect(() => {
    if (!it) clearHoverFor(owner);
    else if (hoverOwner === owner) hoverSet?.({ it, x: lastHoverPos.x, y: lastHoverPos.y });
  }, [it, owner]);

  useEffect(() => () => clearHoverFor(owner), [owner]);

  return (
    <div className={`slot ${sel ? 'sel' : ''} ${pend ? 'pend' : ''} ${picking ? 'picking' : ''} ${picked ? 'picked' : ''} ${locked ? 'locked' : ''} ${result ? 'result' : ''}`} data-testid={testid} title={title}
      onMouseDown={(e) => { lastPointer.x = e.clientX; lastPointer.y = e.clientY; e.preventDefault(); clearHoverFor(owner); onClick?.(e.button === 2 ? 1 : 0, e.shiftKey); }} onContextMenu={(e) => e.preventDefault()}
      onMouseEnter={(e) => setHoverFor(owner, it, e.clientX + 14, e.clientY + 14)}
      onMouseMove={(e) => setHoverFor(owner, it, e.clientX + 14, e.clientY + 14)} onMouseLeave={() => clearHoverFor(owner)}>
      {idx !== undefined && <span className="slot-idx">{idx}</span>}
      {it && <ItemIcon it={it} />}
    </div>
  );
}

export function Hotbar() {
  const hb = useStore(useShallow((s) => {
    const inv = s.inventory;
    if (!inv) return null;
    const sl = inv.player.slots;
    return {
      heldSlot: inv.heldSlot,
      synced: inv.player.synced,
      s0: sl[36] ?? null, s1: sl[37] ?? null, s2: sl[38] ?? null,
      s3: sl[39] ?? null, s4: sl[40] ?? null, s5: sl[41] ?? null,
      s6: sl[42] ?? null, s7: sl[43] ?? null, s8: sl[44] ?? null,
    };
  }));
  const selected = useStore((s) => s.selected);
  const [gameMode, setGameMode] = useState(world.player?.gameMode ?? 0);
  useEffect(() => world.onPlayer(() => { const g = world.player?.gameMode ?? 0; setGameMode((o) => (o === g ? o : g)); }), []);
  const prevSlot = useRef<{ inst: string | null; slot: number } | null>(null);
  const [label, setLabel] = useState<{ text: string; at: number } | null>(null);
  const [, tick] = useState(0);

  const slots = hb ? [hb.s0, hb.s1, hb.s2, hb.s3, hb.s4, hb.s5, hb.s6, hb.s7, hb.s8] : null;

  useEffect(() => {
    if (!hb || !slots) {
      prevSlot.current = null;
      setLabel(null);
      return;
    }
    const cur = { inst: selected, slot: hb.heldSlot };
    const prev = prevSlot.current;
    prevSlot.current = cur;
    if (!prev || prev.inst !== cur.inst || prev.slot === cur.slot) return;
    const item = hb.synced ? slots[hb.heldSlot] : null;
    setLabel(item?.name ? { text: item.name, at: Date.now() } : null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hb?.heldSlot, selected, !!hb]);

  useEffect(() => {
    if (!label) return;
    let iv: ReturnType<typeof setInterval> | null = null;
    let stop: ReturnType<typeof setTimeout> | null = null;
    const startFade = setTimeout(() => {
      iv = setInterval(() => tick((n) => n + 1), 40);
      iv.unref?.();
      stop = setTimeout(() => { if (iv) clearInterval(iv); setLabel(null); }, 550);
      stop.unref?.();
    }, 1500);
    startFade.unref?.();
    return () => { clearTimeout(startFade); if (iv) clearInterval(iv); if (stop) clearTimeout(stop); };
  }, [label]);

  if (!hb || !slots) return null;
  const age = label ? Date.now() - label.at : 0;
  const opacity = label ? Math.max(0, Math.min(1, (2000 - age) / 500)) : 0;
  const creative = gameMode === 1 || gameMode === 3;
  return (
    <>
      {label && opacity > 0 && (
        <div className={creative ? 'held-label creative' : 'held-label'} data-testid="held-label" style={{ opacity }}>
          {label.text}
        </div>
      )}
      <div className="hotbar" data-testid="hotbar">
        {slots.map((it, i) => {
          const item = hb.synced ? it : null;
          return <SlotView key={i} it={item} sel={i === hb.heldSlot} title={item?.durability ? durabilityLabel(item) : undefined} />;
        })}
        {!hb.synced && <span style={{ color: '#fc9', alignSelf: 'center', padding: '0 6px' }}>背包未同步</span>}
      </div>
    </>
  );
}

const VIRTUAL_GRID_THRESHOLD = 108; // >12 rows of 9 slots -> window-virtualized
const VIRTUAL_WINDOW_ROWS = 11;
const GRID_GAP_PX = 3;

export function virtualGridRange(itemCount: number, scrollTop: number, rowPitch: number) {
  const virtualize = itemCount > VIRTUAL_GRID_THRESHOLD;
  if (!virtualize) return { virtualize: false, totalRows: 0, startRow: 0, endRow: 0 };
  const safePitch = rowPitch > 0 ? rowPitch : 40;
  const totalRows = Math.ceil(itemCount / 9);
  const maxStartRow = Math.max(0, totalRows - VIRTUAL_WINDOW_ROWS);
  const startRow = Math.min(maxStartRow, Math.max(0, Math.floor(scrollTop / safePitch) - 2));
  const endRow = Math.min(totalRows, startRow + VIRTUAL_WINDOW_ROWS);
  return { virtualize: true, totalRows, startRow, endRow };
}

function measureSlotPxIn(root: HTMLElement | null, fallbackPx: number): number {
  if (!root) return fallbackPx;
  const slotEl = root.querySelector('.slot:not(.result)') as HTMLElement | null;
  const h = slotEl ? slotEl.getBoundingClientRect().height : 0;
  return h > 0 ? h : fallbackPx;
}

function useMeasuredSlotPx(rootRef: { current: HTMLElement | null }, fallbackPx: number, layoutKey: string): number {
  const [px, setPx] = useState(fallbackPx);
  useEffect(() => {
    const el = rootRef.current;
    const update = () => {
      const next = measureSlotPxIn(rootRef.current, fallbackPx);
      setPx((prev) => (Math.abs(prev - next) < 0.05 ? prev : next));
    };
    update();
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [rootRef, fallbackPx, layoutKey]);
  return px;
}

function slotsReady(win: WindowView, inv: InventoryView) {
  return win.synced && !win.needsResync && inv.cursorKnown;
}

export function buildMeClick(inv: InventoryView, instanceId: string, pickingSlot: boolean, key: string | null, button: 0 | 1, shift = false) {
  const win = inv.open;
  if (!win || !slotsReady(win, inv) || pickingSlot || (key === null && !inv.cursor)) return null;
  return { type: 'inv.meClick', instanceId, windowId: win.windowId, gen: win.gen, key: inv.cursor ? null : key,
    action: shift ? 'shift' : button === 1 ? 'split' : 'pickup' } as const;
}

export function InventoryWindow() {
  const inv = useStore((s) => s.inventory);
  const selected = useStore((s) => s.selected)!;
  const inst = useStore((s) => s.instances[s.selected!]);
  const pick = useStore((s) => s.pick);
  const toast = useStore((s) => s.toast);
  const [picked, setPicked] = useState<number[]>([]);
  const [busyButton, setBusyButton] = useState<number | null>(null);
  const [meFilter, setMeFilter] = useState('');
  const [meScrollTop, setMeScrollTop] = useState(0);
  const invWinRef = useRef<HTMLDivElement>(null);
  const meScrollRef = useRef<HTMLDivElement>(null);
  const [meBusy, setMeBusy] = useState(false);
  const [gameMode, setGameMode] = useState(world.player?.gameMode ?? 0);
  const fallbackSlotPx = inv?.open ? 36 : 40;
  const slotPx = useMeasuredSlotPx(invWinRef, fallbackSlotPx, `${Boolean(inv?.open)}:${Boolean(inv && (inv.open ?? inv.player).synced)}:${gameMode}`);
  useEffect(() => world.onPlayer(() => { const g = world.player?.gameMode ?? 0; setGameMode((o) => (o === g ? o : g)); }), []);
  const [tool, setTool] = useState<CreativeTool>(null);
  const toolRef = useRef<CreativeTool>(null);
  const creativePending = useRef(false);
  const [creativeBusy, setCreativeBusy] = useState(false);
  const updateTool = (next: CreativeTool) => { toolRef.current = next; setTool(next); };
  useEffect(() => { if (gameMode !== 1) updateTool(null); }, [gameMode]);
  useEffect(() => {
    const f = (e: MouseEvent) => { lastPointer.x = e.clientX; lastPointer.y = e.clientY; };
    window.addEventListener('mousemove', f, { passive: true });
    return () => window.removeEventListener('mousemove', f);
  }, []);
  useEffect(() => { if (!pick) setPicked([]); }, [pick]);
  useEffect(() => {
    setMeScrollTop(0);
    if (meScrollRef.current) meScrollRef.current.scrollTop = 0;
  }, [meFilter]);
  // closing the backpack (×, E, switching views): like the vanilla client, the 2x2 crafting grid goes back into the
  // inventory. The backend only sends close_window 0 when the grid holds items and the cursor is empty.
  const closeInfo = useRef({ selected, owner: false });
  closeInfo.current = { selected, owner: inst?.controlOwner === ws.clientId };
  useEffect(() => () => {
    const { selected: id, owner: own } = closeInfo.current;
    const st = useStore.getState();
    if (!own || !id || st.inventory?.open || !st.inventory?.player.slots.slice(1, 5).some(Boolean)) return;
    ws.req({ type: 'inv.closeBackpack', instanceId: id })
      .then((r) => {
        const res = r as { status: string; reason?: string };
        if (res.status === 'cursor' || res.status === 'busy') st.toast('warn', `合成格里的物品没有放回背包：${res.reason ?? ''}。重新打开背包处理后再关闭。`);
      })
      .catch(() => { /* connection gone: the backend handles it on disconnect */ });
  }, []);
  if (!inv) return <div className="invwin">背包数据尚未到达</div>;
  const owner = inst?.controlOwner === ws.clientId;
  const verSpec = versionSpecOf(inst?.config.mcVersion);
  const win: WindowView = inv.open ?? inv.player;
  const pending = new Set(inv.lastTx.filter((t) => t.status === 'pending' || t.status === 'requested').filter((t) => t.windowId === win.windowId && t.gen === win.gen).map((t) => t.slot));
  const isContainer = !!inv.open;
  const cs = isContainer ? win.containerSlots : 0;
  const ps = isContainer && win.playerStart !== undefined && win.playerStart >= 0 && win.playerStart + 36 <= win.slots.length
    ? win.playerStart
    : cs;
  const isContainerSlot = (slot: number) => isContainer && (slot < ps || slot >= ps + 36);
  const pickingSlot = pick?.kind === 'slot';
  const meReady = slotsReady(win, inv) && !pickingSlot;
  const canDeposit = meReady && owner && !!inv.cursor;
  const click = (slot: number, button: 0 | 1, shift = false) => {
    if (creativePending.current) return;
    if (pick?.kind === 'slot') {
      if (!isContainerSlot(slot)) { toast('warn', '请点击容器（机器/箱子）自身的槽位'); return; }
      pick.cb(slot);
      setPicked((p) => (p.includes(slot) ? p : [...p, slot]));
      return;
    }
    if (!owner) { toast('warn', '需要先“接管”才能操作物品（将暂停当前任务）'); return; }
    if (tool && !inv.open && gameMode === 1) {
      const armorOk = slot >= 5 && slot <= 8 && tool !== 'delete' ? armorSlotFor(tool.registry, verSpec.id) === slot : slot >= 5 && slot <= 8;
      if ((slot < 9 && !armorOk) || slot > verSpec.playerSlots - 1) { toast('warn', slot >= 5 && slot <= 8 ? '这个装备槽放不了这个物品（头盔/南瓜/头颅放头，胸甲放胸，护腿放腿，靴子放脚）' : !verSpec.hasOffhand ? `${verSpec.label} 只能放到背包、快捷栏或装备槽（无副手）` : '创造模式物品栏只能放到背包、快捷栏、装备槽或副手'); return; }
      const cur = inv.player.slots[slot];
      // Limit the request to the target slot's remaining capacity.
      const requested = tool === 'delete' ? 0 : button === 1 || slot <= 8 ? 1 : tool.count; // armor slots hold one item
      if (tool !== 'delete' && cur && (cur.id !== tool.id || cur.damage !== tool.damage || cur.nbtHash)) { toast('warn', '这个格子里是别的物品：先用“销毁物品”清空，或换一个空格子'); return; }
      const maxStack = slot <= 8 ? 1 : tool === 'delete' ? 64 : tool.stack;
      const existingCount = cur?.count ?? 0;
      const put = Math.min(requested, Math.max(0, maxStack - existingCount));
      if (tool !== 'delete' && put <= 0) { toast('warn', '这个格子已经满了'); return; }
      const item = tool === 'delete' ? null : { id: tool.id, damage: tool.damage, count: existingCount + put };
      const sourceTool = tool;
      creativePending.current = true;
      setCreativeBusy(true);
      ws.req({ type: 'inv.creative', instanceId: selected, slot, item })
        .then((r) => {
          const res = r as { status: string; reason?: string };
          if (res.status === 'done' && sourceTool !== 'delete' && toolRef.current === sourceTool) {
            updateTool(sourceTool.count - put > 0 ? { ...sourceTool, count: sourceTool.count - put } : null);
          } else if (res.status !== 'done') toast(res.status === 'unknown' ? 'warn' : 'error', `创造模式：${OP_LABEL[res.status]}：${res.reason ?? ''}`);
        })
        .catch((e) => toast('error', e.message))
        .finally(() => { creativePending.current = false; setCreativeBusy(false); });
      return;
    }
    ws.req({ type: 'inv.click', instanceId: selected, windowId: win.windowId, gen: win.gen, slot, button, mode: shift ? 1 : 0 })
      .then((r) => { const res = r as { status: string; reason?: string }; if (res.status !== 'done') toast(res.status === 'unknown' ? 'warn' : 'error', `${OP_LABEL[res.status]}：${res.reason ?? ''}`); })
      .catch((e) => toast('error', e.message));
  };
  const meClick = (key: string | null, button: 0 | 1, shift = false) => {
    if (meBusy) return;
    const live = useStore.getState();
    const current = live.inventory;
    if (live.selected !== selected || !current?.open || current.open.windowId !== win.windowId || current.open.gen !== win.gen) return;
    const request = buildMeClick(current, selected, live.pick?.kind === 'slot', key, button, shift);
    if (!request) return;
    if (live.instances[selected]?.controlOwner !== ws.clientId) { toast('warn', '需要先“接管”才能操作 ME 网络物品（将暂停当前任务）'); return; }
    setMeBusy(true);
    ws.req(request)
      .catch((e) => toast('error', e.message))
      .finally(() => setMeBusy(false));
  };
  const gridIndices = (indices: number[], testPrefix: string) => (
    <div className="slotgrid">
      {indices.map((s) => (
        <SlotView key={s} idx={s} it={win.slots[s] ?? null} onClick={(b, shift) => click(s, b, shift)} pend={pending.has(s)} picking={pick?.kind === 'slot' && isContainerSlot(s)} picked={picked.includes(s)} testid={`${testPrefix}-${s}`} />
      ))}
    </div>
  );
  const grid = (from: number, to: number, testPrefix: string) => (
    <div className="slotgrid">
      {win.slots.slice(from, to).map((it, i) => {
        const s = from + i;
        return <SlotView key={s} idx={s} it={it} onClick={(b, shift) => click(s, b, shift)} pend={pending.has(s)} picking={pick?.kind === 'slot' && isContainerSlot(s)} picked={picked.includes(s)} testid={`${testPrefix}-${s}`} />;
      })}
    </div>
  );
  const containerIndices = isContainer
    ? Array.from({ length: win.slots.length }, (_, i) => i).filter((i) => i < ps || i >= ps + 36)
    : [];
  const meItems: MeGridItemView[] | null = isContainer && win.meGrid !== undefined ? win.meGrid : null;
  const meFiltered = meItems
    ? (meFilter.trim()
      ? meItems.filter((it) => {
          const q = meFilter.trim().toLowerCase();
          return (it.name ?? '').toLowerCase().includes(q) || it.reg.toLowerCase().includes(q);
        })
      : meItems)
    : null;
  const machine = isContainer ? win.machine ?? null : null;
  const pressButton = (id: number) => {
    if (!owner) { toast('warn', '需要先“接管”才能操作（将暂停当前任务）'); return; }
    setBusyButton(id);
    ws.req({ type: 'inv.button', instanceId: selected, windowId: win.windowId, gen: win.gen, button: id })
      .then((r) => {
        const res = r as { status: string; reason?: string };
        const label = machine?.buttons.find((b) => b.id === id)?.text || `按钮 ${id + 1}`;
        toast(res.status === 'done' ? 'info' : res.status === 'unknown' ? 'warn' : 'error', `${label}：${OP_LABEL[res.status]}${res.reason ? '：' + res.reason : ''}`);
      })
      .catch((e) => toast('error', e.message))
      .finally(() => setBusyButton(null));
  };
  // anvil name field: sent like the vanilla client (MC|ItemName); the server answers with the new result/cost
  const renameItem = (name: string) => {
    if (!owner) { toast('warn', '需要先“接管”才能操作（将暂停当前任务）'); return; }
    ws.req({ type: 'inv.rename', instanceId: selected, windowId: win.windowId, gen: win.gen, name })
      .then((r) => { const res = r as { status: string; reason?: string }; if (res.status !== 'done') toast('warn', `改名：${res.reason ?? res.status}`); })
      .catch((e) => toast('error', e.message));
  };
  const slotProps = { win, click, pending, picking: (s: number) => pick?.kind === 'slot' && isContainerSlot(s), picked };
  return (
    <div ref={invWinRef} className={`invwin ${isContainer ? 'withcontainer' : ''}`} data-testid="inv-window" onMouseLeave={() => clearHoverFor()}>
      <h4>
        <span className="row" style={{ gap: 8 }}>
          <span>{isContainer ? win.title : '玩家背包'}</span>
          {isContainer && <span className="badge">{win.type} · #{win.windowId} · 第{win.gen}代</span>}
        </span>
        <span className="row" style={{ gap: 6 }}>
          {isContainer && owner && <button className="small" onClick={() => ws.req({ type: 'inv.close', instanceId: selected })}>关闭容器</button>}
          <button className="small ghost" onClick={() => useStore.setState({ invOpen: false })}>×</button>
        </span>
      </h4>
      {!win.synced && <div className="unsynced" data-testid="inv-unsynced">窗口数据未同步：显示为空不代表真的为空，操作已禁用</div>}
      {win.needsResync && <div className="unsynced">等待服务器完整同步（上次操作被拒绝或结果未知）</div>}
      {!owner && !pick && <div className="note">只读查看（查看不会打断自动化）。要操作物品请先“接管”。</div>}
      {isContainer && win.type === 'unknown' && <div className="note">未知类型窗口：按通用槽位显示，每次点击后会自动向服务器请求真实结果。</div>}
      {win.synced && (isContainer ? (
        // container on the left, the player's backpack on the right (wraps below only when the view is too narrow):
        // both are always visible, so items move between them with normal clicks (pick up here, put down there)
        <div className="invcols">
          <div className="invcol" data-testid="container-part">
            {machine?.layout ? (
              <MachinePanel win={win} m={machine} slotProps={slotProps} onButton={pressButton} busyButton={busyButton} onText={renameItem} />
            ) : (
              <>
                {meFiltered !== null && (
                  <div className="me-panel" data-testid="ae2-me-grid" style={{ marginBottom: 10 }}>
                    <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', marginBottom: 6, gap: 6 }}>
                      <div className="coltitle" style={{ margin: 0 }}>
                        ME 网络存储（{meItems!.length} 种{meItems!.length > 0 ? ` / ${meItems!.reduce((a, b) => a + b.count, 0)} 个` : ''}）
                      </div>
                      <input
                        value={meFilter}
                        onChange={(e) => setMeFilter(e.target.value)}
                        placeholder="搜索 ME 物品…"
                        style={{ width: 135, padding: '2px 6px', fontSize: 12 }}
                      />
                    </div>
                    <div
                      ref={meScrollRef}
                      onScroll={(e) => setMeScrollTop(e.currentTarget.scrollTop)}
                      onMouseDown={(e) => {
                        if (!canDeposit) return;
                        if ((e.target as HTMLElement).closest('.slot')) return;
                        e.preventDefault();
                        meClick(null, e.button === 2 ? 1 : 0, false);
                      }}
                      onContextMenu={(e) => e.preventDefault()}
                      style={{
                        border: canDeposit ? '1px dashed #6ad4ff' : '1px solid rgba(255,255,255,0.12)',
                        borderRadius: 6,
                        padding: 6,
                        background: canDeposit ? 'rgba(60,150,220,0.12)' : 'rgba(0,0,0,0.18)',
                        maxHeight: 220,
                        overflowY: 'auto',
                        cursor: canDeposit ? 'pointer' : 'default',
                      }}
                    >
                      {canDeposit && inv.cursor && (
                        <div className="note" style={{ marginBottom: 6, color: '#8be0ff' }}>
                          点击此处将光标物品「{inv.cursor.name} ×{inv.cursor.count}」存入 ME 网络（左键整组 / 右键 1 个）
                        </div>
                      )}
                      {meFiltered.length > 0 ? (() => {
                        const meRowPitch = slotPx + GRID_GAP_PX;
                        const { virtualize, totalRows, startRow, endRow } = virtualGridRange(meFiltered.length, meScrollTop, meRowPitch);
                        const visibleMe = virtualize ? meFiltered.slice(startRow * 9, endRow * 9) : meFiltered;
                        return (
                          <div className="slotgrid" style={{ marginBottom: 0 }}>
                            {virtualize && startRow > 0 && <div style={{ gridColumn: '1 / -1', height: startRow * meRowPitch - GRID_GAP_PX }} aria-hidden />}
                            {visibleMe.map((it) => {
                              const dispName = it.name ?? it.reg;
                              const stack: ItemStack = {
                                id: it.id,
                                damage: it.damage,
                                count: it.count,
                                name: `${dispName}${it.craftable ? ' [可合成]' : ''}`,
                                icon: it.icon,
                                isBlock: it.isBlock,
                                nbtHash: it.nbtHash,
                                nbtSummary: it.nbtSummary,
                              };
                              return (
                                <SlotView
                                  key={it.key}
                                  it={stack}
                                  pend={meBusy}
                                  title={`${dispName} (${it.reg}${it.damage ? `@${it.damage}` : ''}) ×${it.count}\n左键取整组 | 右键取半组 | Shift+左键直接进背包`}
                                  locked={!meReady}
                                  onClick={(b, shift) => meClick(it.key, b, shift)}
                                  testid={`meslot-${it.reg}`}
                                />
                              );
                            })}
                            {virtualize && endRow < totalRows && <div style={{ gridColumn: '1 / -1', height: (totalRows - endRow) * meRowPitch - GRID_GAP_PX }} aria-hidden />}
                          </div>
                        );
                      })() : (
                        <div className="note" style={{ textAlign: 'center', padding: '14px 4px' }}>
                          {meItems!.length === 0 ? 'ME 网络当前为空（Shift+点击右侧背包物品，或拿起物品点此存入）' : '没有匹配的 ME 物品'}
                        </div>
                      )}
                    </div>
                  </div>
                )}
                {containerIndices.length > 0 && (
                  <>
                    <div className="coltitle">{win.title}{meFiltered !== null ? '（附属槽位）' : '（通用槽位）'}</div>
                    {gridIndices(containerIndices, 'cslot')}
                  </>
                )}
                {machine && meFiltered === null && <MachineRaw m={machine} />}
              </>
            )}
          </div>
          <div className="invcol" data-testid="backpack-panel">
            <div className="coltitle">背包</div>
            {grid(ps, ps + 27, 'pslot')}
            {grid(ps + 27, ps + 36, 'pslot')}
            <div className="note">左键拿起/放下，右键一半/一个，Shift+左键快速转移（在 AE2 终端里可直接存入 ME 网络）。</div>
          </div>
        </div>
      ) : (
        gameMode === 1 ? (
        <CreativeInventory win={win} click={click} pending={pending} owner={owner} tool={tool} setTool={updateTool} busy={creativeBusy} slotPx={slotPx} />
        ) : (
        <div className="invcol" data-testid="player-part">
          <div className="player-top" data-testid="player-top">
            <div className="armor-col" title="装备槽：拿起盔甲（或南瓜、头颅）点对应的格子穿上，点穿着的装备取下">
              {[5, 6, 7, 8].map((s) => <SlotView key={s} it={win.slots[s] ?? null} onClick={(b, shift) => click(s, b, shift)} pend={pending.has(s)} testid={`pslot-${s}`} />)}
            </div>
            {verSpec.hasOffhand && <div className="offhand-col">
              <div className="coltitle">副手</div>
              <SlotView it={win.slots[45] ?? null} onClick={(b, shift) => click(45, b, shift)} pend={pending.has(45)} testid="pslot-45" />
            </div>}
            <div className="craft2" data-testid="craft2">
              <div className="coltitle">合成</div>
              <div className="craft2-row">
                <div className="slotgrid craft2-grid">
                  {[1, 2, 3, 4].map((s) => <SlotView key={s} it={win.slots[s] ?? null} onClick={(b, shift) => click(s, b, shift)} pend={pending.has(s)} testid={`pslot-${s}`} />)}
                </div>
                <span className="craft-arrow">➜</span>
                <SlotView it={win.slots[0] ?? null} onClick={(b) => click(0, b)} pend={pending.has(0)} testid="pslot-0" result />
              </div>
            </div>
          </div>
          {grid(9, 36, 'pslot')}
          {grid(36, 45, 'pslot')}
          <div className="note">合成格：放入材料后右边显示服务器算出的结果，点击结果取出。关闭背包时合成格里的物品会放回背包（光标上有物品时不会关闭，以免服务器把它扔出去）。</div>
        </div>
        )
      ))}
      <div className="note">光标：{inv.cursorKnown ? (inv.cursor ? `${inv.cursor.name ?? inv.cursor.id} ×${inv.cursor.count}` : '空') : '未知（等待同步）'}</div>
      <div className="note" data-testid="tx-list">最近操作：{inv.lastTx.slice(-4).map((t) => (t.kind !== 'button' && t.kind !== 'creative' && t.slot === -999 ? `同步:${OP_LABEL[t.status]}` : `${t.source === 'task' ? '任务' : '手动'}${t.kind === 'button' ? `按钮${t.button + 1}` : t.kind === 'creative' ? `创造#${t.slot}` : `#${t.slot}`}:${OP_LABEL[t.status]}`)).join('  ') || '无'}</div>
      <CursorItemPortal cursor={inv.cursor} tool={tool} slotPx={slotPx} />
      <HoverTooltipPortal suppressed={Boolean(inv.cursor || (tool && tool !== 'delete'))} />
    </div>
  );
}

type CreativeTool = { id: number; damage: number; count: number; name: string; stack: number; icon?: string; registry?: string } | 'delete' | null;

const TOP_TABS = ['buildingBlocks', 'decorations', 'redstone', 'transportation', 'misc', 'search'];
const BOTTOM_TABS = ['food', 'tools', 'combat', 'brewing', 'materials', 'inventory'];
type SlotProps = { win: WindowView; click: (slot: number, button: 0 | 1, shift?: boolean) => void; pending: Set<number> };

/**
 * Creative inventory like the client (round 28): the vanilla tabs with every item and its subtypes (from the backend:
 * items.creative, names + icons of the instance's resources), search (mod items too), and the survival inventory tab
 * with the destroy slot. Left click takes 1 (again: +1), right / middle click a full stack, shift + left click puts a
 * full stack straight into the hotbar; the held stack follows the mouse and goes into the clicked hotbar/backpack slot.
 */
function CreativeInventory({ win, click, pending, owner, tool, setTool, busy, slotPx }: SlotProps & { owner: boolean; tool: CreativeTool; setTool: (t: CreativeTool) => void; busy: boolean; slotPx: number }) {
  const selected = useStore((s) => s.selected)!;
  const toast = useStore((s) => s.toast);
  const iconsBase = useStore((s) => s.resources?.icons?.base);
  const [tabs, setTabs] = useState<CreativeTabView[] | null>(null);
  const [tab, setTab] = useState('buildingBlocks');
  const [q, setQ] = useState('');
  const [scrollTop, setScrollTop] = useState(0);
  const gridRef = useRef<HTMLDivElement>(null);
  const paletteHoverRef = useRef<symbol | null>(null);
  if (!paletteHoverRef.current) paletteHoverRef.current = Symbol();
  const paletteHoverOwner = paletteHoverRef.current;
  useEffect(() => () => clearHoverFor(paletteHoverOwner), [paletteHoverOwner]);
  useEffect(() => {
    let live = true;
    ws.req<CreativeTabView[]>({ type: 'items.creative', instanceId: selected }).then((t) => { if (live) setTabs(t); }).catch(() => { if (live) setTabs([]); });
    return () => { live = false; };
  }, [selected, iconsBase]);
  const byId = new Map((tabs ?? []).map((t) => [t.id, t]));
  const cur = byId.get(tab);
  const ql = q.trim().toLowerCase();
  const items = tab === 'search' && ql ? (cur?.items ?? []).filter((it) => it.name.toLowerCase().includes(ql) || it.registry.toLowerCase().includes(ql) || String(it.id) === ql) : cur?.items ?? [];
  useEffect(() => {
    clearHoverFor(paletteHoverOwner);
    setScrollTop(0);
    if (gridRef.current) gridRef.current.scrollTop = 0;
  }, [tab, ql, paletteHoverOwner]);
  const held = tool && tool !== 'delete' ? tool : null;
  const take = (it: CreativeItemView, e: ReactMouseEvent) => {
    e.preventDefault();
    if (!owner) { toast('warn', '需要先“接管”才能拿物品（将暂停当前任务）'); return; }
    const full = e.button === 1 || e.button === 2;
    if (e.button === 0 && e.shiftKey) {
      // a full stack straight into the first empty hotbar slot (then the backpack), like the client
      const slots = win.slots;
      const free = [...Array.from({ length: 9 }, (_, i) => 36 + i), ...Array.from({ length: 27 }, (_, i) => 9 + i)].find((s) => !slots[s]);
      if (free === undefined) { toast('warn', '快捷栏和背包都满了'); return; }
      ws.req({ type: 'inv.creative', instanceId: selected, slot: free, item: { id: it.id, damage: it.damage, count: it.stack } })
        .then((r) => { const res = r as { status: string; reason?: string }; if (res.status !== 'done') toast('warn', `创造模式：${OP_LABEL[res.status]}：${res.reason ?? ''}`); })
        .catch((er) => toast('error', er.message));
      return;
    }
    const same = held && held.id === it.id && held.damage === it.damage;
    const count = full ? it.stack : same ? Math.min(it.stack, held.count + 1) : 1;
    setTool({ id: it.id, damage: it.damage, count, name: it.name, stack: it.stack, registry: it.registry, ...(it.icon ? { icon: it.icon } : {}) });
  };
  const destroy = () => {
    if (!owner) { toast('warn', '需要先“接管”才能操作（将暂停当前任务）'); return; }
    setTool(held ? null : tool === 'delete' ? null : 'delete'); // holding a stack: it is destroyed (dropped); else delete mode on/off
  };
  const slotView = (s: number, locked = false) => (
    <SlotView key={s} idx={s} it={win.slots[s] ?? null} onClick={locked ? undefined : (bt, shift) => click(s, bt, shift)} pend={pending.has(s)} testid={`pslot-${s}`} locked={locked} />
  );
  const tabButton = (id: string) => {
    const t = byId.get(id);
    const src = iconsBase && t?.icon ? `${iconsBase}&k=${encodeURIComponent(t.icon)}` : null;
    return (
      <button key={id} className={`ctab ${tab === id ? 'active' : ''}`} title={t?.name ?? id} onClick={() => setTab(id)} data-testid={`creative-tab-${id}`}>
        {src ? <img src={src} alt="" draggable={false} /> : <span>{(t?.name ?? id).slice(0, 2)}</span>}
      </button>
    );
  };
  return (
    <div className="invcol creative" data-testid="creative-palette" onContextMenu={(e) => e.preventDefault()}>
      <div className="ctabs">{TOP_TABS.map(tabButton)}</div>
      <div className="ctitle">
        <b data-testid="creative-tab-name">{cur?.name ?? '…'}</b>
        {tab === 'search' && (
          <>
            <input placeholder="搜索：名称 / 注册名 / 数字ID" value={q} onChange={(e) => setQ(e.target.value)} data-testid="creative-q" autoFocus />
            {q && <button className="small ghost" type="button" onClick={() => setQ('')}>清空</button>}
          </>
        )}
      </div>
      {tab === 'inventory' ? (
        <div className="csurvival" data-testid="creative-survival">
          <div className="armor-col" title="装备槽：拿着盔甲（或南瓜、头颅）点对应的格子穿上">{[5, 6, 7, 8].map((s) => slotView(s))}</div>
          <div>
            <div className="slotgrid">{Array.from({ length: 27 }, (_, i) => slotView(9 + i))}</div>
          </div>
        </div>
      ) : (
        <div ref={gridRef} className="slotgrid creative-grid" data-testid="creative-grid" onScroll={(e) => { clearHoverFor(paletteHoverOwner); setScrollTop(e.currentTarget.scrollTop); }}>
          {!tabs && <div className="note" style={{ gridColumn: '1 / -1' }}>加载物品列表…</div>}
          {(() => {
            const rowPitch = slotPx + GRID_GAP_PX;
            const { virtualize, totalRows, startRow, endRow } = virtualGridRange(items.length, scrollTop, rowPitch);
            const visible = virtualize ? items.slice(startRow * 9, endRow * 9) : items;
            const baseIdx = startRow * 9;
            return (
              <>
                {virtualize && startRow > 0 && <div style={{ gridColumn: '1 / -1', height: startRow * rowPitch - GRID_GAP_PX }} aria-hidden />}
                {visible.map((it, offset) => {
                  const i = baseIdx + offset;
                  const st: ItemStack = { id: it.id, damage: it.damage, count: 1, name: it.name, nbtHash: null, ...(it.icon ? { icon: it.icon } : {}), ...(it.guess ? { guess: true } : {}) };
                  const on = !!held && held.id === it.id && held.damage === it.damage;
                  return (
                    <div key={`${it.id}:${it.damage}:${i}`} className={`slot ${on ? 'sel' : ''}`} data-testid={`creative-item-${i}`} onMouseDown={(e) => { lastPointer.x = e.clientX; lastPointer.y = e.clientY; clearHoverFor(paletteHoverOwner); take(it, e); }}
                      onMouseEnter={(e) => setHoverFor(paletteHoverOwner, st, e.clientX + 14, e.clientY + 14)}
                      onMouseMove={(e) => setHoverFor(paletteHoverOwner, st, e.clientX + 14, e.clientY + 14)} onMouseLeave={() => clearHoverFor(paletteHoverOwner)}>
                      <ItemIcon it={st} />
                    </div>
                  );
                })}
                {virtualize && endRow < totalRows && <div style={{ gridColumn: '1 / -1', height: (totalRows - endRow) * rowPitch - GRID_GAP_PX }} aria-hidden />}
              </>
            );
          })()}
          {tabs && !items.length && <div className="note" style={{ gridColumn: '1 / -1' }}>{tab === 'search' ? '没有匹配的物品' : '这个分类没有可放入的物品'}</div>}
        </div>
      )}
      <div className="chotbar">
        <div className="slotgrid" style={{ marginBottom: 0 }}>{Array.from({ length: 9 }, (_, i) => slotView(36 + i))}</div>
        <div className={`slot destroy ${tool === 'delete' ? 'sel' : ''}`} title="销毁物品：拿着物品时点这里＝丢掉手上的；空手点这里进入删除模式，再点格子清空" onMouseDown={(e) => { e.preventDefault(); destroy(); }} data-testid="creative-delete">✕</div>
      </div>
      <div className="ctabs">{BOTTOM_TABS.map(tabButton)}</div>
      <div className="note" data-testid="creative-status">
        {busy ? '正在等待服务器确认…' : tool === 'delete' ? '删除模式：点击快捷栏或背包的格子清空它。' : held ? `手上：「${held.name}」×${held.count}：点击快捷栏/背包的空格子（或同一物品的格子）放入，右键只放 1 个；点“销毁物品”丢掉。` : '左键拿 1 个（再点加 1），右键或中键拿一组，Shift+左键直接放一组到快捷栏。'}
        {tool && <button className="small" onClick={() => setTool(null)} data-testid="creative-cancel" style={{ marginLeft: 6 }}>取消</button>}
      </div>
    </div>
  );
}
