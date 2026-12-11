import { create } from 'zustand';
import { shallow } from 'zustand/vanilla/shallow';
import type { ChatLine, ChatSeg, InstanceSummary, InventoryView, Target, AccountView, AccountJobView, McpServerInfo, McpStateView, Slot, WindowView } from '../../shared/types';
import type { LogEntry, ResourcesView, ServerMessage, TaskRuntimeView } from '../../shared/messages';
import type { Task } from '../../shared/task';
import { ws } from './ws';
import { decodeBinaryChunkFrame, world } from './world';
import type { ThemeId } from '../theme';

export type Panel = 'overview' | 'tasks' | 'targets' | 'mcp' | 'debug' | 'settings' | 'diag';
/** first person, third person from behind / in front (F5 like vanilla), free observation camera (V) */
export type CamMode = 'first' | 'third' | 'front' | 'free';
export type PickMode =
  | null
  | { kind: 'block'; purpose: string; cb: (p: { x: number; y: number; z: number }) => void }
  | { kind: 'slot'; purpose: string; cb: (slot: number) => void };

interface Toast { id: number; level: 'info' | 'warn' | 'error'; text: string }

interface State {
  wsStatus: 'connecting' | 'open' | 'closed';
  server: { version: string; mode: string; timezone: string; resourceRoots: string[] } | null;
  instances: Record<string, InstanceSummary>;
  order: string[];
  selected: string | null;
  tasks: Task[];
  targets: Record<string, Target[]>;
  runtime: Record<string, TaskRuntimeView>;
  mcpInfo: McpServerInfo | null;
  mcpState: Record<string, McpStateView>;
  inventory: InventoryView | null;
  logs: LogEntry[];
  diag: Record<string, number | string>;
  resources: ResourcesView | null;
  /** saved login accounts + running sign-ins (backend view: never tokens) */
  accounts: { list: AccountView[]; jobs: AccountJobView[] } | null;
  panel: Panel;
  editorExpanded: boolean;
  invOpen: boolean;
  /** chat of the selected instance (bounded), action bar text, chat input open (T or /) */
  chat: ChatLine[];
  actionBar: { text: string; segs: ChatSeg[]; at: number } | null;
  chatOpen: { prefill: string } | null;
  camMode: CamMode;
  worldView: boolean;
  pick: PickMode;
  toasts: Toast[];
  settings: { viewDistance: number; renderMode: 'fluid' | 'locked'; hudCollapsed: boolean; /** side panel width (px), user-dragged */ sideWidth?: number; /** UI theme (appearance only, this browser) */ theme?: ThemeId };
  select(id: string | null): void;
  setWorldView(open: boolean): void;
  toast(level: Toast['level'], text: string): void;
  set: (p: Partial<State>) => void;
}

const storage = typeof localStorage !== 'undefined' ? localStorage : null;
const toastTimers = new Map<number, ReturnType<typeof setTimeout>>();
const savedSettings = (() => { try { return JSON.parse(storage?.getItem('mc.settings') ?? 'null'); } catch { return null; } })();

export const useStore = create<State>((set, get) => ({
  wsStatus: 'closed',
  server: null,
  instances: {},
  order: [],
  selected: storage?.getItem('mc.selected') ?? null,
  tasks: [],
  targets: {},
  runtime: {},
  mcpInfo: null,
  mcpState: {},
  inventory: null,
  logs: [],
  diag: {},
  resources: null,
  accounts: null,
  panel: 'overview',
  editorExpanded: false,
  invOpen: false,
  chat: [],
  actionBar: null,
  chatOpen: null,
  camMode: 'first',
  worldView: false,
  pick: null,
  toasts: [],
  settings: savedSettings ?? { viewDistance: 6, renderMode: 'fluid', hudCollapsed: false },
  select(id) {
    const prev = get().selected;
    if (prev && prev !== id) ws.send({ type: 'control.release', instanceId: prev });
    storage?.setItem('mc.selected', id ?? '');
    world.reset(id, 0);
    set({ selected: id, inventory: null, invOpen: false, diag: {}, chat: [], actionBar: null, chatOpen: null, pick: null });
    ws.send({ type: 'subscribe', instanceId: id });
  },
  setWorldView(open) {
    const { worldView, pick, settings } = get();
    if (open === worldView) return;
    set(open ? { worldView: true, camMode: 'first' } : {
      worldView: false, camMode: 'first', pick: pick?.kind === 'block' ? null : pick,
    });
    if (!open) world.clearRenderData();
    ws.send({ type: 'settings.set', renderMode: settings.renderMode, viewDistance: settings.viewDistance, worldView: open });
  },
  toast(level, text) {
    const id = Date.now() + Math.random();
    set({ toasts: [...get().toasts, { id, level, text }].slice(-5) });
    const timer = setTimeout(() => {
      toastTimers.delete(id);
      set({ toasts: get().toasts.filter((t) => t.id !== id) });
    }, level === 'error' ? 8000 : 4000);
    timer.unref?.();
    toastTimers.set(id, timer);
  },
  set: (p) => set(p),
}));

useStore.subscribe((s, prev) => { if (s.settings !== prev.settings) storage?.setItem('mc.settings', JSON.stringify(s.settings)); });

if (typeof window !== 'undefined') window.addEventListener('pagehide', () => {
  for (const timer of toastTimers.values()) clearTimeout(timer);
  toastTimers.clear();
  useStore.setState({ toasts: [] });
});

function sameSlot(a: Slot, b: Slot): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const keys = Object.keys(a) as (keyof typeof a)[];
  // All wire fields are scalars or records of scalars (armor and durability).
  return keys.length === Object.keys(b).length && keys.every(k => Object.hasOwn(b, k) && shallow(a[k], b[k]));
}

function mergeWindow(previous: WindowView | null, next: WindowView): WindowView {
  if (!previous || previous.windowId !== next.windowId || previous.gen !== next.gen) return next;
  const slots = next.slots.map((slot, i) => {
    const old = previous.slots[i];
    return old !== undefined && sameSlot(old, slot) ? old : slot;
  });
  return { ...next, slots };
}

export function handleServerMessage(m: ServerMessage) {
  const st = useStore.getState();
  switch (m.type) {
    case 'hello.ok': {
      useStore.setState({ server: { version: m.serverVersion, mode: m.mode, timezone: m.timezone, resourceRoots: m.resourceRoots }, mcpInfo: m.mcp ?? null });
      ws.send({ type: 'settings.set', renderMode: st.settings.renderMode, viewDistance: st.settings.viewDistance, worldView: st.worldView });
      break;
    }
    case 'instances': {
      const inst: Record<string, InstanceSummary> = {};
      for (const i of m.list) inst[i.id] = i;
      useStore.setState({ instances: inst, order: m.list.map((i) => i.id) });
      const sel = st.selected && inst[st.selected] ? st.selected : m.list[0]?.id ?? null;
      st.select(sel);
      break;
    }
    case 'instance': {
      const order = st.order.includes(m.summary.id) ? st.order : [...st.order, m.summary.id];
      useStore.setState({ instances: { ...st.instances, [m.summary.id]: m.summary }, order });
      if (!st.selected) st.select(m.summary.id);
      break;
    }
    case 'tasks': useStore.setState({ tasks: m.list }); break;
    case 'targets': useStore.setState({ targets: { ...st.targets, [m.instanceId]: m.list } }); break;
    case 'task.runtime': useStore.setState({ runtime: { ...st.runtime, [m.rt.instanceId]: m.rt } }); break;
    case 'mcp.state': useStore.setState({ mcpState: { ...st.mcpState, [m.state.instanceId]: m.state } }); break;
    case 'mcp.sessions': useStore.setState((prev) => (prev.mcpInfo ? { mcpInfo: { ...prev.mcpInfo, activeSessions: m.count } } : prev)); break;
    case 'log': {
      const logs = st.logs.concat(m.entries);
      useStore.setState({ logs: logs.length > 600 ? logs.slice(-600) : logs });
      for (const e of m.entries) if (e.area === 'notify') st.toast('info', `通知：${e.msg}`);
      break;
    }
    case 'resources': useStore.setState({ resources: m.view }); break;
    case 'accounts': useStore.setState({ accounts: { list: m.list, jobs: m.jobs } }); break;
    // ---- selected-instance streams
    case 'inventory': {
      if (m.instanceId !== st.selected) break;
      // like the vanilla client: a window the server opens is shown at once (whatever block opened it), but only on
      // the page that has manual control (a task opening chests must not pop up windows on watching pages)
      const was = st.inventory?.open, now = m.inv?.open;
      const opened = !!now && (!was || was.windowId !== now.windowId || was.gen !== now.gen);
      const inventory = st.inventory && m.inv ? {
        ...m.inv,
        player: mergeWindow(st.inventory.player, m.inv.player),
        open: now ? mergeWindow(was ?? null, now) : null,
      } : m.inv;
      const owner = st.instances[m.instanceId]?.controlOwner === ws.clientId;
      if (opened && owner && !st.invOpen) {
        useStore.setState({ inventory, invOpen: true, chatOpen: null });
        document.exitPointerLock?.();
      } else useStore.setState({ inventory });
      break;
    }
    case 'chat': {
      if (m.instanceId !== st.selected) break;
      const chat = m.reset ? m.lines : st.chat.concat(m.lines);
      useStore.setState({ chat: chat.length > 100 ? chat.slice(-100) : chat });
      break;
    }
    case 'actionbar': if (m.instanceId === st.selected) useStore.setState({ actionBar: { text: m.text, segs: m.segs, at: Date.now() } }); break;
    case 'entities': {
      if (st.worldView && m.instanceId === st.selected) world.updateEntities(m.upsert, m.remove);
      break;
    }
    case 'diag': if (m.instanceId === st.selected) useStore.setState({ diag: m.data }); break;
    case 'player': if (m.instanceId === st.selected) world.setPlayer(m.p); break;
    case 'world.reset':
      if (m.instanceId === st.selected) {
        world.reset(m.instanceId, m.dimension, m.minY ?? 0, m.worldHeight ?? 256, m.isFlattened ?? false);
      }
      break;
    case 'chunk': if (st.worldView && m.instanceId === st.selected) world.addChunk(m.x, m.z, m.sections); break;
    case 'chunk.unload': if (st.worldView && m.instanceId === st.selected) world.removeChunk(m.x, m.z); break;
    case 'blocks': if (st.worldView && m.instanceId === st.selected) world.setBlocks(m.changes); break;
    // tagged with the instance: a late message for the previously viewed instance must not mix into this one
    case 'blockinfo': if (st.worldView && (!m.instanceId || m.instanceId === st.selected)) world.addBlockInfo(m.states); break;
  }
}

export function handleBinaryServerMessage(buf: ArrayBuffer) {
  const st = useStore.getState();
  if (!st.worldView || !st.selected) return;
  const frame = decodeBinaryChunkFrame(buf, st.selected);
  if (frame) world.addBinaryChunk(frame.x, frame.z, frame.sections);
}

ws.onBinary(handleBinaryServerMessage);

/** Stable empty array: zustand selectors must not return fresh objects (would loop re-renders). */
const EMPTY_TARGETS: Target[] = [];
export function useTargets(): Target[] {
  return useStore((s) => (s.selected ? s.targets[s.selected] ?? EMPTY_TARGETS : EMPTY_TARGETS));
}
