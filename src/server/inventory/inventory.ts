import { EventEmitter } from 'node:events';
import type { InvTxView, InventoryView, ItemSpec, ItemStack, MeGridItemView, MinecraftVersion, OpStatus, WindowView } from '../../shared/types.js';
import { versionSpecOf } from '../../shared/versions.js';
import { BEACON_CONFIRM, BEACON_EFFECTS, BEACON_LEVEL2, beaconChoice, describeMachine, MERCHANT_NEXT, MERCHANT_PREV, type MachineCtx, type WindowMachineState } from './machines.js';
import type { Trade } from './trades.js';
import { clone, fromWire, matches, nbtHash, sameItem, SlotFormatError, toView, toWire, withCount, type InvItem, type InvSlot, type WireSlot } from './slots.js';
import { parseAe2WindowInfo } from '../mods/adapters/ae2.js';

export const PLAYER_SLOTS = 46; // 1.12: 0 craft out, 1-4 craft, 5-8 armor, 9-35 main, 36-44 hotbar, 45 offhand

const varint = (n: number) => {
  const out: number[] = [];
  do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; out.push(b); } while (n);
  return Buffer.from(out);
};
/** custom item name (NBT display.Name) or "" */
const customName = (s: NonNullable<InvSlot>): string => {
  const n = (s.nbt as { value?: { display?: { value?: { Name?: { value?: unknown } } } } } | null)?.value?.display?.value?.Name?.value;
  return typeof n === 'string' ? n : '';
};
/** what the vanilla server keeps of a name (ChatAllowedCharacters: no control characters / section sign), max length */
export const cleanItemName = (name: string, max: number) => {
  let s = name.replace(/[\u0000-\u001f\u007f\u00a7]/g, '').slice(0, max);
  if (/[\ud800-\udbff]$/.test(s)) s = s.slice(0, -1);
  return s;
};

export interface MeGridEntry {
  key: string;
  id: number;
  reg: string;
  damage: number;
  count: number;
  craftable: boolean;
  nbtHash: string | null;
  nbtSummary?: string;
  rawBytes: Buffer;
}

interface Win {
  windowId: number;
  gen: number;
  type: string;
  title: string;
  containerSlots: number;
  /** full wire-indexed slots [0 .. total-1] */
  rawSlots: InvSlot[];
  /** detected start index of the 36 contiguous player main+hotbar slots inside rawSlots (-1 if <36 total) */
  playerStart: number;
  /** true when playerStart was verified against pre-open player inventory or a trusted vanilla window */
  playerStartConfirmed: boolean;
  /** container slots only (non-player slots, in wire order) */
  slots: InvSlot[];
  synced: boolean;
  needsResync: boolean;
  origin: { x: number; y: number; z: number } | null;
  actionCounter: number;
  stateId: number;
  /** vanilla window types whose slot rules we model exactly */
  trustedPrediction: boolean;
  /** window properties + mod sync data (machine gauges); cleared with the window */
  machine: WindowMachineState;
  /** live AE2 ME Storage Grid items synced via AE2 plugin channel; null if not an AE2 grid window */
  meGrid: Map<string, MeGridEntry> | null;
  meGridSortedCache?: MeGridEntry[] | null;
  meGridViewCache?: MeGridItemView[] | null;
  meGridViewEpoch?: number;
}

/**
 * Locate the 36-slot player main+hotbar block inside a newly synced container WindowItems packet.
 * Vanilla & most mods place it at `total - 36`, while some mods (e.g. AE2) put upgrades first,
 * player inventory in the middle, and machine slots after. Matches against pre-open `player[9..44]`.
 */
function detectPlayerSlice(parsed: InvSlot[], knownPlayer: InvSlot[], defaultStart: number): { start: number; confirmed: boolean } {
  if (parsed.length < 36) return { start: -1, confirmed: false };
  const clampedDefault = Math.max(0, Math.min(defaultStart, parsed.length - 36));
  const known = knownPlayer.slice(9, 45);
  const nonEmptyCount = known.filter(Boolean).length;
  if (nonEmptyCount === 0) return { start: clampedDefault, confirmed: false };

  const scoreAt = (start: number) => {
    let score = 0;
    let matchedNonEmpty = 0;
    let mismatches = 0;
    for (let i = 0; i < 36; i++) {
      const w = parsed[start + i] ?? null;
      const p = known[i] ?? null;
      if (!w && !p) { score += 0.1; continue; }
      if (w && p && sameItem(w, p)) {
        score += w.count === p.count ? 4 : 2;
        matchedNonEmpty++;
      } else {
        score -= 3;
        mismatches++;
      }
    }
    return { score, matchedNonEmpty, mismatches };
  };

  const def = scoreAt(clampedDefault);
  let bestStart = clampedDefault;
  let best = def;
  const maxStart = parsed.length - 36;
  for (let s = 0; s <= maxStart; s++) {
    if (s === clampedDefault) continue;
    const cand = scoreAt(s);
    if (cand.score > best.score) { bestStart = s; best = cand; }
  }
  const minMatches = Math.max(1, Math.ceil(nonEmptyCount * 0.6));
  if (bestStart !== clampedDefault && best.score > def.score + 2 && best.matchedNonEmpty >= minMatches) {
    return { start: bestStart, confirmed: best.matchedNonEmpty === nonEmptyCount && best.mismatches === 0 };
  }
  return { start: clampedDefault, confirmed: def.matchedNonEmpty === nonEmptyCount && def.mismatches === 0 };
}

export interface ButtonRequest {
  windowId: number;
  gen: number;
  button: number;
  source: 'manual' | 'task';
}

/** lookups the machine view needs from the instance (registries, player state) */
export interface MachineEnv {
  itemReg: (id: number) => string;
  blockReg: (origin: { x: number; y: number; z: number } | null) => string | null;
  xpLevel: () => number | null;
  creative: () => boolean;
}

export interface ClickRequest {
  windowId: number;
  gen: number;
  slot: number;
  button: 0 | 1;
  mode: 0 | 1;
  source: 'manual' | 'task';
  craftingOutput?: boolean;
}

export interface TxResult {
  txId: string;
  status: OpStatus; // done | rejected | unknown
  reason?: string;
  needsReopenResync?: boolean;
  /** A local refusal before any packet was sent. */
  sent?: false;
  movedCount?: number;
}

type DispatchCheck = () => string | null;
type CompleteTx = (result: TxResult) => void;
interface ShiftBaseline {
  item: InvItem;
  source: number[];
  target: number[];
  sourceTotal: number;
  targetTotal: number;
  size: number;
}

interface PendingTx {
  view: InvTxView;
  action: number;
  predicted: { container: InvSlot[]; player: InvSlot[]; raw?: InvSlot[]; cursor: InvSlot };
  /** window slot index that was clicked (-999 for the internal resync click) */
  slot: number;
  resolve: (r: TxResult) => void;
  timer: NodeJS.Timeout;
  internalResync: boolean;
  skipPrediction: boolean;
  stateIdPending?: boolean;
  preSlot?: InvSlot;
  shift?: ShiftBaseline;
  awaitingResyncSnapshot?: boolean;
}

export type SendFn = (name: string, data: Record<string, unknown>) => void;
export type StackSizeFn = (id: number, damage: number) => number;

/**
 * Authoritative inventory/container state for ONE instance + click transaction manager.
 * Only one click may be in flight per instance (no pipelining: correctness over speed).
 */
export class Inventory extends EventEmitter {
  player: InvSlot[] = new Array(PLAYER_SLOTS).fill(null);
  playerSynced = false;
  playerNeedsResync = false;
  playerGen = 0;
  playerActions = 0;
  playerStateId = 0;
  open: Win | null = null;
  cursor: InvSlot = null;
  cursorKnown = true;
  private cursorUncertain = false;
  private playerEverSynced = false;
  heldSlot = 0;
  private genCounter = 1;
  private pending: PendingTx | null = null;
  private queue: { run: () => void; cancel: (reason: string) => void }[] = [];
  private working = false;
  private drainScheduled = false;
  private resetting: string | null = null;
  lastTx: InvTxView[] = [];
  txTimeoutMs = 5000;
  /** Settle resync delay after the last accepted click (0 disables). Real 1.12.2 servers silently drop, for
   *  the clicking player, slot changes made by tile entities / pickups since that player's last container
   *  sync (detectAndSendChanges with isChangingQuantityOnly=true on an accepted click). Those slots would stay
   *  stale forever, so after a burst of clicks one safe resync fetches the authoritative contents. */
  settleMs = 100;
  private settleTimer: NodeJS.Timeout | null = null;
  /** diagnostics */
  formatErrors = 0;
  machineEnv: MachineEnv | null = null;
  /** inventory icon key of an item (set by the instance from its resources); absent = the page draws a placeholder */
  iconOf: ((id: number, damage: number) => string | undefined) | undefined = undefined;
  /** whether an item's name/icon is a guess (automatic matching of mod variants, set by the instance) */
  guessOf: ((id: number, damage: number) => boolean) | undefined = undefined;
  durabilityOf?: (s: InvItem) => ItemStack['durability'];
  /** armor slot (5..8) an item fits, null = none, undefined = unknown (set by the instance from the registry name) */
  armorSlotOf: ((id: number, damage: number) => number | null | undefined) | undefined = undefined;
  /** vanilla armor texture of an item (the page draws worn armor on the own 3D model), set by the instance */
  armorLookOf: ((id: number) => { tex: string; layer: 1 | 2; tint?: number } | null) | undefined = undefined;
  private machineTimer: NodeJS.Timeout | null = null;
  private resyncWaiters = new Set<() => void>();
  /** inventory block-item indicator (from ItemRegistry.isBlock) */
  isBlockOf: ((id: number) => boolean | undefined) | undefined = undefined;
  /** machine window sync rate and resync capability guard */
  machineThrottleMs = 250;
  allowResyncClick = true;
  /** incremented when external name/icon resource resolvers change so cached meGrid views refresh */
  resourceEpoch = 0;

  constructor(private send: SendFn, private stackSize: StackSizeFn, private nameOf?: (id: number, damage: number) => string, public mcVersion: MinecraftVersion = '1.12.2') {
    super();
    this.player = new Array(this.playerSlotCount).fill(null);
  }

  private get spec() { return versionSpecOf(this.mcVersion); }
  private get playerSlotCount() { return this.spec.playerSlots; }

  reset(reason: string) {
    const message = `连接/世界重置: ${reason}`;
    this.resetting = message;
    this.cancelSettle();
    if (this.machineTimer) { clearTimeout(this.machineTimer); this.machineTimer = null; }
    for (const q of this.queue.splice(0)) q.cancel(message);
    for (const cancel of this.resyncWaiters) cancel();
    if (this.pending) this.finish(this.pending, 'unknown', message);
    this.playerGen++;
    this.player = new Array(this.playerSlotCount).fill(null);
    this.playerSynced = false;
    this.playerEverSynced = false;
    this.playerStateId = 0;
    this.open = null;
    this.cursor = null;
    this.cursorKnown = false;
    this.cursorUncertain = true;
    this.resetting = null;
    this.changed();
  }

  // ------------------------------------------------------------------ server packets
  onOpenWindow(windowId: number, type: string, title: string, slotCount: number, origin: Win['origin']) {
    // The vanilla server sends a villager's window contents BEFORE open_window (EntityPlayerMP.displayGUIMerchant /
    // displayVillagerTradeGui add the listener first, 1.7.10 and 1.12.2 - seen on the real 1.7.10 server): that early
    // window_items created a generic placeholder with this id. Keep its synced contents, nothing else follows.
    const early = this.open && this.open.windowId === windowId && this.open.type === 'unknown' && this.open.synced && !this.open.needsResync
      && (slotCount === 0 || slotCount === this.open.containerSlots) ? this.open : null;
    this.invalidatePendingFor(this.open?.windowId ?? 0, '窗口被新窗口替换');
    this.playerGen++;
    this.cancelSettle(); // the new window arrives with full contents (incl. the player's main/hotbar)
    const ae2Win = parseAe2WindowInfo(type);
    const resolvedTitle = ae2Win && (!title || title === type || /^fml:appliedenergistics2:/i.test(title)) ? ae2Win.name : title;
    this.open = {
      windowId, gen: ++this.genCounter, type, title: resolvedTitle, containerSlots: slotCount,
      rawSlots: new Array(slotCount + 36).fill(null),
      playerStart: slotCount,
      playerStartConfirmed: ['minecraft:chest', 'minecraft:barrel', 'minecraft:furnace', 'minecraft:blast_furnace', 'minecraft:smoker', 'minecraft:hopper', 'minecraft:dispenser', 'minecraft:dropper', 'minecraft:shulker_box'].includes(type),
      slots: new Array(slotCount).fill(null),
      synced: false, needsResync: false, origin, actionCounter: 0, stateId: 0, machine: { props: new Map(), mod: null },
      trustedPrediction: ['minecraft:chest', 'minecraft:barrel', 'minecraft:furnace', 'minecraft:blast_furnace', 'minecraft:smoker', 'minecraft:hopper', 'minecraft:dispenser', 'minecraft:dropper', 'minecraft:shulker_box'].includes(type),
      meGrid: early?.meGrid ?? (ae2Win?.isItemTerminal ? new Map() : null),
      meGridSortedCache: early?.meGridSortedCache ?? null,
      meGridViewCache: early?.meGridViewCache ?? null,
      meGridViewEpoch: early?.meGridViewEpoch ?? -1,
    };
    if (early) {
      Object.assign(this.open, {
        containerSlots: early.containerSlots,
        rawSlots: early.rawSlots,
        playerStart: early.playerStart,
        playerStartConfirmed: early.playerStartConfirmed,
        slots: early.slots,
        synced: true,
        stateId: early.stateId,
      });
    }
    this.changed();
  }

  onCloseWindow(windowId: number) {
    if (this.open && this.open.windowId === windowId) {
      const closedWin = this.open;
      this.invalidatePendingFor(windowId, '服务器关闭了窗口');
      this.open = null;
      const hadCursor = this.cursor !== null || !this.cursorKnown;
      this.cursor = null;
      this.cursorKnown = true;
      this.cursorUncertain = false;
      const nonStd = !closedWin.trustedPrediction || !closedWin.playerStartConfirmed || closedWin.playerStart !== closedWin.rawSlots.length - 36;
      if ((this.settleTimer || ((hadCursor || nonStd) && this.allowResyncClick))) this.scheduleSettle();
      this.changed();
    }
  }

  /** items in the 2x2 crafting grid of the player window */
  craftGridItems(): number { return this.player.slice(1, 5).filter(Boolean).length; }

  /**
   * The backpack UI was closed with no container open: like the vanilla client, send close_window 0 so the server puts
   * the 2x2 grid back into the inventory. Only when the grid holds items and the cursor is KNOWN to be empty — closing
   * makes the server drop the carried stack on the ground. Not predicted: the server sends the moved slots, and a
   * resync follows.
   */
  closeBackpack(resync = true): { status: 'sent' | 'nothing' | 'container' | 'cursor' | 'busy'; reason?: string } {
    if (this.open) return { status: 'container' };
    if (!this.playerSynced || this.craftGridItems() === 0) return { status: 'nothing' };
    if (this.working || this.queue.length) return { status: 'busy', reason: '还有物品操作未确认' };
    if (!this.cursorKnown || this.cursor) return { status: 'cursor', reason: '光标上有物品（或未知）：关闭会让服务器把它扔在地上' };
    this.send('close_window', { windowId: 0 });
    if (resync && this.allowResyncClick) void this.requestResync();
    this.changed();
    return { status: 'sent' };
  }

  /** client-initiated close */
  closeWindow() {
    if (!this.open) return;
    const closedWin = this.open;
    const id = closedWin.windowId;
    this.invalidatePendingFor(id, '窗口已关闭');
    this.send('close_window', { windowId: id });
    this.open = null;
    const hadCursor = this.cursor !== null || !this.cursorKnown;
    this.cursor = null;
    this.cursorKnown = true;
    this.cursorUncertain = false;
    const nonStd = !closedWin.trustedPrediction || !closedWin.playerStartConfirmed || closedWin.playerStart !== closedWin.rawSlots.length - 36;
    if ((this.settleTimer || ((hadCursor || nonStd) && this.allowResyncClick))) this.scheduleSettle();
    this.changed();
  }

  /** window property (vanilla furnace burn/cook times, enchanting costs, ...) */
  onWindowProperty(windowId: number, property: number, value: number) {
    const o = this.open;
    if (!o || o.windowId !== windowId || !Number.isInteger(property) || property < 0 || property > 255) return;
    if (!o.machine.props.has(property) && o.machine.props.size >= 64) return;
    if (o.machine.props.get(property) === value) return;
    o.machine.props.set(property, value);
    this.machineChanged();
  }

  /** mod-private message while a mod window is open: counted only when origin matches or no packet pos */
  onModMessage(channel: string, pktPos?: { x: number; y: number; z: number } | null) {
    const o = this.open;
    if (!o || o.windowId === 0 || (o.type.startsWith('minecraft:') && o.trustedPrediction)) return false;
    if (pktPos && o.origin && (Math.floor(pktPos.x) !== Math.floor(o.origin.x) || Math.floor(pktPos.y) !== Math.floor(o.origin.y) || Math.floor(pktPos.z) !== Math.floor(o.origin.z))) {
      return false;
    }
    const prev = o.machine.mod;
    if (prev && prev.channel !== channel) return false; // the first mod channel seen for this window is shown
    o.machine.mod = { channel, at: Date.now(), count: (prev?.count ?? 0) + 1 };
    if (!prev) this.machineChanged();
    return true;
  }

  private machineChanged() {
    if (this.machineTimer) return;
    this.machineTimer = setTimeout(() => { this.machineTimer = null; this.changed(); }, this.machineThrottleMs);
    this.machineTimer.unref?.();
  }

  /** machine details of the open window (null when no container window / no env) */
  machineView(o: Win | null = this.open) {
    if (!o || !this.machineEnv) return null;
    const env = this.machineEnv;
    const ctx: Omit<MachineCtx, 'props'> = {
      slots: o.slots, itemReg: env.itemReg, blockReg: env.blockReg(o.origin), xpLevel: env.xpLevel(), creative: env.creative(),
      itemName: (s) => (this.nameOf ? this.nameOf(s.id, s.damage) : env.itemReg(s.id)),
    };
    return describeMachine(o.type, o.machine, ctx, this.mcVersion);
  }

  // ------------------------------------------------------------------ vanilla GUI plugin messages
  // Anvil name (MC|ItemName), villager trade choice (MC|TrSel) and beacon effects (MC|Beacon) are custom_payload
  // packets of the vanilla client; the choices themselves are GUI state, like in the vanilla client.

  /** MC|TrList (parsed by the instance) for the open villager window; false = no such window */
  onTradeList(windowId: number, trades: Trade[]) {
    const o = this.open;
    if (!o || o.windowId !== windowId || o.type !== 'minecraft:villager') return false;
    o.machine.trades = trades;
    o.machine.sel = Math.min(o.machine.sel ?? 0, Math.max(0, trades.length - 1));
    this.machineChanged();
    return true;
  }

  private sendItemName(name: string) {
    if (this.spec.usesNativeGuiPackets) {
      this.send('name_item', { name });
      return;
    }
    const bytes = Buffer.from(name, 'utf8');
    // 1.7.10: the payload is the raw UTF-8 text; 1.12.2: a protocol string (varint length + UTF-8)
    this.send('custom_payload', { channel: 'MC|ItemName', data: this.mcVersion === '1.7.10' ? bytes : Buffer.concat([varint(bytes.length), bytes]) });
  }

  /**
   * anvil: like the vanilla GuiRepair, whenever the item in slot 0 changes, the name field is reset to the item's
   * own custom name and sent - an empty name would make the server strip a custom name when repairing.
   */
  private anvilWatch(o: Win) {
    if (o.type !== 'minecraft:anvil') return;
    const it = o.slots[0] ?? null;
    const key = it ? `${it.id}:${it.damage}:${it.nbtHash ?? ''}` : '';
    if (key === (o.machine.anvilKey ?? '')) return;
    o.machine.anvilKey = key;
    o.machine.text = it ? customName(it) : '';
    if (it) this.sendItemName(o.machine.text);
  }

  /** anvil name field (MC|ItemName); "" = no custom name */
  renameItem(req: { windowId: number; gen: number; name: string }): TxResult {
    const txId = `gui${Date.now().toString(36)}`;
    const o = this.open;
    if (req.windowId === 0 || !o || o.windowId !== req.windowId || o.gen !== req.gen) return { txId, status: 'rejected', reason: '目标窗口已关闭' };
    if (o.type !== 'minecraft:anvil') return { txId, status: 'rejected', reason: '不是铁砧窗口' };
    if (!o.slots[0]) return { txId, status: 'rejected', reason: '先把物品放进铁砧左边的格子' };
    const name = cleanItemName(req.name, this.spec.anvilNameMaxLen);
    this.sendItemName(name);
    o.machine.text = name;
    this.machineChanged();
    return { txId, status: 'done', reason: name ? `已发送名字“${name}”` : '已清空名字（去掉自定义名字）' };
  }

  /**
   * villager previous/next trade (MC|TrSel / select_trade) and beacon effect choice: handled here without a slot transaction,
   * like the vanilla GUI. null = not such a button (the caller uses buttonClick; also for the beacon's confirm).
   */
  guiButton(req: ButtonRequest): TxResult | null {
    const o = this.open;
    if (req.windowId === 0 || !o || o.windowId !== req.windowId || o.gen !== req.gen) return null; // buttonClick reports it
    const txId = `gui${Date.now().toString(36)}`;
    if (o.type === 'minecraft:villager' && (req.button === MERCHANT_PREV || req.button === MERCHANT_NEXT)) {
      const n = o.machine.trades?.length ?? 0;
      const next = (o.machine.sel ?? 0) + (req.button === MERCHANT_NEXT ? 1 : -1);
      if (!n) return { txId, status: 'rejected', reason: '还没有交易列表' };
      if (next < 0 || next >= n) return { txId, status: 'rejected', reason: next < 0 ? '已是第一个交易' : '已是最后一个交易' };
      if (this.spec.usesNativeGuiPackets) {
        this.send('select_trade', { slot: next });
      } else {
        const b = Buffer.alloc(4);
        b.writeInt32BE(next);
        this.send('custom_payload', { channel: 'MC|TrSel', data: b });
      }
      o.machine.sel = next;
      this.machineChanged();
      return { txId, status: 'done', reason: `已切换到交易 ${next + 1}/${n}` };
    }
    if (o.type === 'minecraft:beacon' && req.button !== BEACON_CONFIRM) {
      const st = this.machineView(o)?.buttons.find((b) => b.id === req.button);
      if (!st) return { txId, status: 'rejected', reason: '这个窗口没有这个按钮' };
      if (!st.enabled) return { txId, status: 'rejected', reason: st.reason ?? '按钮当前不可用' };
      const cur = beaconChoice(o.machine);
      const e = BEACON_EFFECTS[req.button];
      if (req.button === BEACON_LEVEL2) o.machine.beacon = { ...cur, secondary: cur.primary };
      else if (e) o.machine.beacon = e.tier === 3 ? { ...cur, secondary: e.effect } : { ...cur, primary: e.effect };
      this.machineChanged();
      return { txId, status: 'done', reason: '已选择（点“确认”后才发送给服务器）' };
    }
    return null;
  }

  /** beacon confirm: native set_beacon_effect (1.13+) or MC|Beacon (1.7..1.12) */
  sendBeaconConfirm() {
    const o = this.open;
    if (!o) return;
    const cur = beaconChoice(o.machine);
    if (this.spec.usesNativeGuiPackets) {
      this.send('set_beacon_effect', {
        primary_effect: cur.primary > 0 ? cur.primary : undefined,
        secondary_effect: cur.secondary > 0 ? cur.secondary : undefined,
      });
      return;
    }
    const b = Buffer.alloc(8);
    b.writeInt32BE(cur.primary, 0);
    b.writeInt32BE(cur.secondary, 4);
    this.send('custom_payload', { channel: 'MC|Beacon', data: b });
  }

  /**
   * 服务器整个会话都不发 window_items(0) 时（部分第三方服务端实测），用收到的一条条 set_slot 在
   * 空背包上重建基线：vanilla 客户端容器初始就是全空，服务器对每个非空槽位都会补发一次
   * set_slot，所以增量序列本身就是一份快照；此后的行为与真客户端一致（逐条覆盖）。
   * 只在还没同步过时生效，拿到真实 window_items 时此标记会被那次同步覆盖。
   */
  adoptPlayerBaseline(reason: string): boolean {
    if (this.playerSynced) return false;
    this.playerSynced = true;
    this.playerEverSynced = true;
    this.playerNeedsResync = false;
    this.playerGen++;
    // 从没碰过光标（刚进服 / 从没点过）时，服务端的游标栈也是空的
    this.cursorUncertain = false;
    if (!this.cursor) this.cursorKnown = true;
    this.changed();
    this.emit('baseline', reason);
    return true;
  }

  private setServerPlayerSlot(index: number, item: InvSlot) {
    this.player[index] = item;
    const o = this.open;
    if (o?.playerStartConfirmed && index >= 9 && index <= 44) o.rawSlots[o.playerStart + index - 9] = clone(item);
  }

  onWindowItems(windowId: number, items: WireSlot[], stateId?: number, carriedItem?: WireSlot) {
    let parsed: InvSlot[];
    const fmt = this.spec.slotWireFormat;
    let parsedCursor: InvSlot | undefined;
    try {
      parsed = items.map((w) => fromWire(w, fmt));
      if (this.spec.hasClickStateId && carriedItem !== undefined) parsedCursor = fromWire(carriedItem, fmt);
    } catch (e) {
      this.formatErrors++;
      // do NOT apply partial data; mark the window unsynced so UI shows "未同步", not empty
      if (windowId === 0) { this.playerSynced = false; this.playerNeedsResync = true; }
      else if (this.open?.windowId === windowId) { this.open.synced = false; this.open.needsResync = true; }
      this.changed();
      throw new SlotFormatError(`window_items(${windowId}) 含非法槽位: ${(e as Error).message}`);
    }
    if (windowId === 0) {
      if (parsed.length < Math.min(45, this.playerSlotCount - 1)) throw new SlotFormatError(`玩家背包长度异常 ${parsed.length}`);
      for (let i = 0; i < this.playerSlotCount; i++) this.setServerPlayerSlot(i, parsed[i] ?? null);
      if (this.spec.hasClickStateId && typeof stateId === 'number') this.playerStateId = stateId;
      if (!this.playerEverSynced) {
        this.playerEverSynced = true;
        this.cursorUncertain = false;
      }
      this.playerSynced = true;
      this.playerNeedsResync = false;
      if (!this.cursorUncertain && !this.cursor) this.cursorKnown = true;
    } else {
      let win = this.open;
      if (!win || win.windowId !== windowId) {
        const cs = parsed.length >= 36 ? parsed.length - 36 : parsed.length;
        this.onOpenWindow(windowId, 'unknown', `未知窗口 #${windowId}`, cs, null);
        win = this.open!;
      }
      if (parsed.length !== win.containerSlots + 36 && parsed.length !== win.containerSlots) {
        const cs = parsed.length >= 36 ? parsed.length - 36 : parsed.length;
        if (cs <= 0) throw new SlotFormatError(`窗口 ${windowId} 槽位数不一致: 期望 ${win.containerSlots + 36} 实际 ${parsed.length}`);
        win.containerSlots = cs;
        win.slots = new Array(cs).fill(null);
      }
      const needDetect = !win.synced || win.rawSlots.length !== parsed.length;
      if (needDetect) {
        if (parsed.length < 36) {
          win.playerStart = -1;
          win.playerStartConfirmed = false;
        } else if (win.trustedPrediction) {
          win.playerStart = parsed.length - 36;
          win.playerStartConfirmed = true;
        } else {
          const detected = detectPlayerSlice(parsed, this.player, parsed.length - 36);
          win.playerStart = detected.start;
          win.playerStartConfirmed = detected.confirmed;
        }
      }
      win.rawSlots = parsed.map(clone);
      win.containerSlots = win.playerStart >= 0 ? parsed.length - 36 : parsed.length;
      win.slots = [];
      for (let i = 0; i < parsed.length; i++) {
        if (win.playerStart >= 0 && i >= win.playerStart && i < win.playerStart + 36) continue;
        win.slots.push(clone(parsed[i] ?? null));
      }
      if (win.playerStart >= 0 && (win.trustedPrediction || win.playerStartConfirmed)) {
        for (let i = 0; i < 36; i++) this.player[9 + i] = clone(parsed[win.playerStart + i] ?? null);
      }
      if (this.spec.hasClickStateId && typeof stateId === 'number') win.stateId = stateId;
      win.synced = true;
      win.needsResync = false;
      this.anvilWatch(win);
    }
    if (parsedCursor !== undefined) {
      this.cursor = parsedCursor;
      this.cursorKnown = true;
      this.cursorUncertain = false;
    }
    this.emit('serverInventory', windowId, 'slots');
    if (parsedCursor !== undefined) this.emit('serverInventory', windowId, 'cursor');
    const p = this.pending;
    if (p?.stateIdPending && p.skipPrediction && (p.view.windowId === windowId || windowId === 0)) {
      if (!this.confirmShift(p)) this.changed();
      return parsed;
    }
    if (p?.stateIdPending && p.view.windowId === windowId) {
      if (!p.internalResync) {
        const curSlots = this.windowSlots(windowId);
        const expSlots = windowId === 0 ? p.predicted.player : (p.predicted.raw ?? [...p.predicted.container, ...p.predicted.player.slice(9, 45)]);
        const slotsOk = expSlots.length === curSlots.length && expSlots.every((e, idx) => {
          const cur = curSlots[idx] ?? null;
          return (!e && !cur) || (!!e && !!cur && sameItem(e, cur) && e.count === cur.count);
        });
        const cursorOk = (!p.predicted.cursor && !this.cursor) || (!!p.predicted.cursor && !!this.cursor && sameItem(p.predicted.cursor, this.cursor) && p.predicted.cursor.count === this.cursor.count);
        if (!slotsOk || !cursorOk) {
          this.finish(p, 'rejected', '服务器状态版本冲突，已回滚同步');
          return parsed;
        }
      }
      this.finish(p, 'done', p.internalResync ? '同步请求完成' : undefined);
      return parsed;
    }
    if (p?.awaitingResyncSnapshot && p.view.windowId === windowId) {
      const after = this.windowSlots(windowId)[p.slot] ?? null;
      const before = p.preSlot ?? null;
      const moved = (!after && !!before) || (!!after && !!before && (!sameItem(after, before) || after.count !== before.count));
      if (!this.cursor) {
        this.cursorKnown = true;
        this.cursorUncertain = false;
      }
      this.finish(p, moved ? 'done' : 'rejected',
        moved ? 'Shift 转移已由服务端全量同步确认' : '目标容器未接收该物品或拒绝转移（已同步最新窗口）');
      return parsed;
    }
    this.changed();
    return parsed;
  }

  onSetSlot(windowId: number, slot: number, item: WireSlot, stateId?: number): InvSlot {
    let s: InvSlot;
    try {
      s = fromWire(item, this.spec.slotWireFormat);
    } catch (e) {
      this.formatErrors++;
      if (windowId === -1) {
        this.cursorKnown = false;
        this.cursorUncertain = true;
      }
      else if (windowId === 0 || windowId === -2) this.playerNeedsResync = true;
      else if (this.open?.windowId === windowId) this.open.needsResync = true;
      this.changed();
      throw new SlotFormatError(`set_slot(${windowId},${slot}) 非法: ${(e as Error).message}`);
    }
    if (this.spec.hasClickStateId && typeof stateId === 'number') {
      if (windowId === 0) this.playerStateId = stateId;
      else if (this.open && this.open.windowId === windowId) this.open.stateId = stateId;
    }
    if (windowId === -1 && slot === -1) {
      this.cursor = s;
      this.cursorKnown = true;
      this.cursorUncertain = false;
    } else if (windowId === 0 || windowId === -2) {
      // -2: direct player inventory slot (1.12 uses inventory index); map main/hotbar
      const idx = windowId === -2 ? (slot < 9 ? 36 + slot : slot) : slot;
      if (slot < 0 || idx < 0 || idx >= this.playerSlotCount) return s;
      this.setServerPlayerSlot(idx, s);
    } else if (this.open && this.open.windowId === windowId) {
      const o = this.open;
      if (slot < 0 || slot >= o.rawSlots.length) return s;
      o.rawSlots[slot] = s;
      if (o.playerStart >= 0 && slot >= o.playerStart && slot < o.playerStart + 36) {
        if (o.trustedPrediction || o.playerStartConfirmed) this.player[9 + slot - o.playerStart] = s;
      } else if (slot >= 0 && slot < o.rawSlots.length) {
        const cIdx = o.playerStart >= 0 && slot >= o.playerStart + 36 ? slot - 36 : slot;
        if (cIdx >= 0 && cIdx < o.slots.length) {
          o.slots[cIdx] = s;
          if (cIdx === 0) this.anvilWatch(o);
        }
      }
    } else {
      return s; // stale window id: ignore (never apply to the current window)
    }
    if (windowId === -1 && slot === -1) this.emit('serverInventory', windowId, 'cursor');
    else this.emit('serverInventory', windowId, 'slots', slot);
    if (this.pending?.stateIdPending && this.pending.skipPrediction && (this.pending.view.windowId === windowId || windowId === -2 || windowId === 0)) {
      if (this.confirmShift(this.pending)) return s;
    }
    this.changed();
    return s;
  }

  onTransaction(windowId: number, action: number, accepted: boolean) {
    const p = this.pending;
    if (!p || p.view.windowId !== windowId || p.action !== action) {
      // unexpected/late confirmation. Vanilla client acks rejected ones to keep server in sync.
      if (!accepted) this.send('transaction', { windowId, action, accepted: true });
      return;
    }
    const winGen = windowId === 0 ? this.playerGen : this.open?.windowId === windowId ? this.open.gen : -1;
    if (winGen !== p.view.gen) {
      this.cursorKnown = false;
      if (!p.internalResync) this.cursorUncertain = true;
      this.finish(p, 'unknown', '确认到达时窗口已变化');
      return;
    }
    if (accepted) {
      // Server agreed with our pre-state; vanilla does not echo the change to the clicker, so we apply our
      // deterministic prediction — but ONLY to what a PICKUP click changes: the clicked slot and the cursor.
      // Every other slot keeps what the server reported meanwhile (set_slot that arrived while the click was
      // in flight: a furnace consuming/producing, an item pickup). Those updates describe the server state
      // before our click was processed and are still true afterwards; overwriting the whole window with the
      // snapshot taken at send time would silently revert them.
      if (p.internalResync) {
        this.finish(p, 'unknown', '同步请求意外被接受');
      } else if (p.skipPrediction) {
        // mode=1 (Shift-click): do NOT predict target slot movement locally; reconcile from server snapshot.
        if (this.allowResyncClick) {
          this.scheduleSettle();
          this.finish(p, 'done');
          void this.requestResync();
        } else {
          this.finish(p, 'done', undefined, { needsReopenResync: true });
        }
      } else {
        this.applyClickPrediction(windowId, p);
        const trusted = windowId === 0 || !!this.open?.trustedPrediction;
        if (trusted) this.scheduleSettle(); // before finish(): hasPending() must never be false in between
        if (trusted || this.allowResyncClick) {
          this.finish(p, 'done');
          if (!trusted) void this.requestResync(); // verify real result for container types we don't model
        } else {
          this.finish(p, 'done', undefined, { needsReopenResync: true });
        }
      }
    } else {
      this.send('transaction', { windowId, action, accepted: true });
      if (windowId === 0) this.playerNeedsResync = true;
      else if (this.open) this.open.needsResync = true;
      this.cursorKnown = false;
      if (!p.internalResync) this.cursorUncertain = true;
      if (!p.internalResync && p.skipPrediction && !p.awaitingResyncSnapshot) {
        // Real 1.12.2 Container.slotClick(QUICK_MOVE) can send accepted=false when pre-click item != post-transfer EMPTY,
        // immediately followed by the authoritative window_items snapshot reflecting the completed move.
        p.awaitingResyncSnapshot = true;
        return;
      }
      this.finish(p, p.internalResync ? 'done' : 'rejected', p.internalResync ? '同步请求完成' : '服务器拒绝该操作，等待完整同步');
    }
  }

  // ------------------------------------------------------------------ views
  cursorView(): ItemStack | null {
    return toView(this.cursor, this.nameOf, this.iconOf, this.guessOf, this.durabilityOf, this.isBlockOf);
  }

  view(): InventoryView {
    const viewSlot = (s: InvSlot) => toView(s, this.nameOf, this.iconOf, this.guessOf, this.durabilityOf, this.isBlockOf);
    const pv: WindowView = {
      windowId: 0, gen: this.playerGen, type: 'player', title: '背包', containerSlots: this.playerSlotCount,
      slots: this.player.map((x, i) => {
        const v = viewSlot(x);
        const a = v && i >= 5 && i <= 8 ? this.armorLookOf?.(v.id) : null;
        return a && v ? { ...v, armor: a } : v;
      }), synced: this.playerSynced, needsResync: this.playerNeedsResync,
    };
    const o = this.open;
    let meGridView: MeGridItemView[] | undefined;
    if (o && o.meGrid !== null) {
      if (o.meGridViewCache && o.meGridViewEpoch === this.resourceEpoch) {
        meGridView = o.meGridViewCache;
      } else {
        meGridView = this.getAe2GridList().map((e) => {
          const name = e.id > 0 ? this.nameOf?.(e.id, e.damage) : undefined;
          const icon = e.id > 0 ? this.iconOf?.(e.id, e.damage) : undefined;
          const isBlock = e.id > 0 ? this.isBlockOf?.(e.id) : undefined;
          return {
            key: e.key,
            id: e.id,
            reg: e.reg,
            damage: e.damage,
            count: e.count,
            ...(e.craftable ? { craftable: true } : {}),
            name: name || e.reg.replace(/^[^:]+:/, ''),
            ...(icon ? { icon } : {}),
            ...(isBlock !== undefined ? { isBlock } : {}),
            nbtHash: e.nbtHash,
            ...(e.nbtSummary ? { nbtSummary: e.nbtSummary } : {}),
          };
        });
        o.meGridViewCache = meGridView;
        o.meGridViewEpoch = this.resourceEpoch;
      }
    }
    const ov: WindowView | null = o
      ? {
          windowId: o.windowId, gen: o.gen, type: o.type, title: o.title, containerSlots: o.containerSlots,
          playerStart: o.playerStart,
          slots: o.rawSlots.map(viewSlot), synced: o.synced, needsResync: o.needsResync, origin: o.origin,
          machine: this.machineView(o),
          ...(meGridView !== undefined ? { meGrid: meGridView } : {}),
        }
      : null;
    return { player: pv, open: ov, cursor: viewSlot(this.cursor), cursorKnown: this.cursorKnown, heldSlot: this.heldSlot, lastTx: this.lastTx.slice(-12) };
  }

  onAe2InventoryUpdate(items: Array<Omit<MeGridEntry, 'key'>>) {
    const o = this.open;
    if (!o) return;
    if (!o.meGrid) o.meGrid = new Map();
    for (const it of items) {
      const key = `${it.reg}|${it.damage}|${it.nbtHash ?? ''}`;
      if (it.count <= 0 && !it.craftable) o.meGrid.delete(key);
      else o.meGrid.set(key, { ...it, key });
    }
    o.meGridSortedCache = null;
    o.meGridViewCache = null;
    this.emit('serverInventory', o.windowId, 'grid');
    this.changed();
  }

  onAe2UpdateHand(slot: InvSlot) {
    this.cursor = slot;
    this.cursorKnown = true;
    this.cursorUncertain = false;
    this.emit('serverInventory', -1, 'cursor');
    this.changed();
  }

  getAe2GridEntry(key: string): MeGridEntry | undefined {
    return this.open?.meGrid?.get(key);
  }

  getAe2GridList(): MeGridEntry[] {
    const o = this.open;
    if (!o?.meGrid) return [];
    if (!o.meGridSortedCache) {
      o.meGridSortedCache = [...o.meGrid.values()].sort((a, b) => b.count - a.count || a.reg.localeCompare(b.reg) || a.damage - b.damage);
    }
    return o.meGridSortedCache;
  }

  /** true while any click is in flight/queued OR a settle resync is still due: decisions must wait */
  hasPending() { return this.working || this.queue.length > 0 || !!this.settleTimer; }

  private cancelSettle() {
    if (this.settleTimer) clearTimeout(this.settleTimer);
    this.settleTimer = null;
  }

  private scheduleSettle() {
    if (this.settleMs <= 0 || !this.allowResyncClick) {
      this.cancelSettle();
      return;
    }
    this.cancelSettle();
    const winId = this.open ? this.open.windowId : 0;
    const gen = this.open ? this.open.gen : this.playerGen;
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null;
      // another click in flight/queued: its own confirmation schedules the next settle (or a rejection
      // brings full contents anyway)
      if (this.working || this.queue.length) return;
      const curId = this.open ? this.open.windowId : 0;
      const curGen = this.open ? this.open.gen : this.playerGen;
      if (curId !== winId || curGen !== gen) return; // window changed: the new window arrives with full contents
      void this.requestResync();
    }, this.settleMs);
    this.settleTimer.unref?.();
  }

  /** Wire indices belonging to the container/machine (excludes detected player 36-slot block). */
  containerSlotIndices(windowId: number): number[] {
    if (windowId === 0 || !this.open || this.open.windowId !== windowId) return [];
    const o = this.open;
    const out: number[] = [];
    for (let i = 0; i < o.rawSlots.length; i++) {
      if (o.playerStart >= 0 && i >= o.playerStart && i < o.playerStart + 36) continue;
      out.push(i);
    }
    return out;
  }

  /** Wire indices belonging to player inventory [9..44] in the given window. */
  playerSlotIndices(windowId: number): number[] {
    if (windowId === 0) return Array.from({ length: 36 }, (_, i) => 9 + i);
    if (!this.open || this.open.windowId !== windowId || this.open.playerStart < 0) return [];
    return Array.from({ length: 36 }, (_, i) => this.open!.playerStart + i);
  }

  /** All slots of the given window in wire order. */
  windowSlots(windowId: number): InvSlot[] {
    if (windowId === 0) return this.player;
    if (!this.open || this.open.windowId !== windowId) return [];
    return this.open.rawSlots;
  }

  isReady(): { ok: boolean; reason?: string } {
    if (!this.playerSynced) return { ok: false, reason: '背包尚未同步' };
    if (this.playerNeedsResync) return { ok: false, reason: '背包等待重新同步' };
    if (!this.cursorKnown) return { ok: false, reason: '光标物品未知' };
    if (this.open && (!this.open.synced || this.open.needsResync)) return { ok: false, reason: '容器窗口未同步' };
    return { ok: true };
  }

  /** count matching items in player main+hotbar (9..44) */
  countPlayer(spec: ItemSpec): number {
    let n = 0;
    for (let i = 9; i <= 44; i++) if (matches(this.player[i] ?? null, spec)) n += this.player[i]!.count;
    return n;
  }
  freePlayerSlots(): number {
    let n = 0;
    for (let i = 9; i <= 44; i++) if (!this.player[i]) n++;
    return n;
  }

  playerItemSpace(spec: ItemSpec): number {
    const emptyLimit = this.stackSize(spec.id, spec.damage ?? 0);
    let space = 0;
    for (let i = 9; i <= 44; i++) {
      const item = this.player[i];
      if (!item) space += emptyLimit;
      else if (matches(item, spec)) space += Math.max(0, this.stackSize(item.id, item.damage) - item.count);
    }
    return space;
  }

  // ------------------------------------------------------------------ clicks
  click(req: ClickRequest, shouldSend?: DispatchCheck): Promise<TxResult> {
    return this.enqueue((done) => this.doClick(req, false, done, shouldSend));
  }

  /** Reserve the consumer until the whole operation, including any verification, has settled. */
  private enqueue(dispatch: (done: CompleteTx) => void): Promise<TxResult> {
    return new Promise((resolve, reject) => {
      const cancel = (reason: string) => resolve({ txId: 'unsent', status: 'unknown', reason, sent: false });
      if (this.resetting) { cancel(this.resetting); return; }
      const run = () => {
        this.working = true;
        const release = () => {
          this.working = false;
          this.drainScheduled = true;
          queueMicrotask(() => { this.drainScheduled = false; this.drain(); });
        };
        try { dispatch((r) => { release(); resolve(r); }); }
        catch (e) { release(); reject(e); }
      };
      this.queue.push({ run, cancel });
      this.drain();
    });
  }

  private drain() {
    if (!this.working && !this.drainScheduled && !this.resetting) this.queue.shift()?.run();
  }

  /**
   * GUI button of the open container (vanilla CPacketEnchantItem: enchanting table options, ...). The server
   * sends no confirmation for buttons, so the result is established by a resync right after it (processed in
   * order by the server): container slots changed -> done; unchanged -> rejected (the server did not act);
   * resync failed -> unknown. `check` = extra guard evaluated right before sending (layout / availability).
   */
  buttonClick(req: ButtonRequest, check?: () => string | null, sendPacket?: () => void): Promise<TxResult> {
    return this.enqueue((done) => this.doButton(req, check, done, sendPacket));
  }

  private doButton(req: ButtonRequest, check: (() => string | null) | undefined, resolve: (r: TxResult) => void, sendPacket?: () => void) {
    const txId = `tx${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const view: InvTxView = { txId, windowId: req.windowId, gen: req.gen, slot: -1, button: req.button, mode: 0, status: 'requested', source: req.source, at: Date.now(), kind: 'button' };
    const fail = (reason: string) => {
      view.status = 'rejected';
      view.reason = reason;
      this.pushTx(view);
      resolve({ txId, status: 'rejected', reason });
    };
    const o = this.open;
    if (req.windowId === 0 || !o || o.windowId !== req.windowId) return fail('目标窗口已关闭');
    if (o.gen !== req.gen) return fail('窗口编号已被复用（代次不匹配），旧操作已丢弃');
    if (!Number.isInteger(req.button) || req.button < 0 || req.button > 255) return fail('按钮编号非法');
    const ready = this.isReady();
    if (!ready.ok) return fail(ready.reason!);
    const snap = (w: Win) => JSON.stringify(w.slots.map((x) => (x ? [x.id, x.count, x.damage, x.nbtHash] : null)));
    const before = snap(o);
    view.status = 'pending';
    const why = check?.();
    if (why) return fail(why);
    // enchanting table: enchant_item; beacon confirm: MC|Beacon (sendPacket)
    if (sendPacket) sendPacket();
    else this.send('enchant_item', { windowId: req.windowId, enchantment: req.button });
    this.pushTx(view);
    // the resync is started right away (nothing is pending here), so no other click can slip in between
    this.doClick({ windowId: req.windowId, gen: req.gen, slot: -999, button: 0, mode: 0, source: req.source }, true, (r) => {
      // The server rejects the sync click and only THEN sends the whole window, so judge when that has arrived: the
      // enchanting table sends its change at once, the beacon (MC|Beacon) only with that full window (real 1.7.10).
      const judge = (snapshot: boolean) => {
        view.ackMs = Date.now() - view.at;
        const cur = this.open;
        if (r.status !== 'done') { view.status = 'unknown'; view.reason = `按钮结果未知：随后的同步未完成（${r.reason ?? r.status}）`; }
        else if (!cur || cur.gen !== req.gen) { view.status = 'unknown'; view.reason = '按钮结果未知：窗口已关闭/被替换'; }
        else if (!snapshot || cur.needsResync) { view.status = 'unknown'; view.reason = this.resetting ?? '按钮结果未知：服务器没有发来完整窗口'; }
        else if (snap(cur) !== before) { view.status = 'done'; view.reason = '服务器已执行（容器槽位已变化）'; }
        else { view.status = 'rejected'; view.reason = '槽位无变化：服务器未执行（例如经验/青金石不足）'; }
        this.pushTx(view);
        resolve({ txId, status: view.status, reason: view.reason });
        this.changed();
      };
      if (r.status === 'done') this.whenResynced(req.windowId, req.gen, 3000, judge);
      else judge(false);
    });
  }

  private whenResynced(windowId: number, gen: number, timeoutMs: number, cb: (ok: boolean) => void) {
    const end = (ok: boolean) => {
      if (!this.resyncWaiters.delete(cancel)) return;
      clearTimeout(timer);
      this.off('changed', check);
      cb(ok);
    };
    const cancel = () => end(false);
    const check = () => {
      if (windowId === 0) {
        if (this.open || this.playerGen !== gen) cancel();
        else if (this.playerSynced && !this.playerNeedsResync) end(true);
      } else if (!this.open || this.open.gen !== gen) cancel();
      else if (this.open.synced && !this.open.needsResync) end(true);
    };
    const timer = setTimeout(cancel, timeoutMs);
    timer.unref?.();
    this.resyncWaiters.add(cancel);
    this.on('changed', check);
    check();
  }

  /**
   * Creative inventory action (only valid in creative mode, no container open): set player window slot 9..45 to an
   * item, or clear it (item null). Only onto an empty slot or a slot with the same item (the count is replaced), so
   * nothing is overwritten by accident. The server sends no confirmation; like buttons, a resync right after it
   * (processed in order) establishes the result: slot now holds exactly the item -> done, otherwise rejected;
   * resync failed -> unknown. The model is not predicted — it shows what the server reported.
   */
  creativeSet(slot: number, item: { id: number; damage: number; count: number; nbt?: unknown | null } | null, source: 'manual' | 'task', shouldSend?: DispatchCheck): Promise<TxResult> {
    const gen = this.playerGen;
    return this.enqueue((done) => this.doCreative(slot, item, source, gen, done, shouldSend));
  }

  private doCreative(slot: number, item: { id: number; damage: number; count: number; nbt?: unknown | null } | null, source: 'manual' | 'task', gen: number, resolve: CompleteTx, shouldSend?: DispatchCheck) {
    const txId = `tx${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const view: InvTxView = { txId, windowId: 0, gen: this.playerGen, slot, button: 0, mode: 0, status: 'requested', source, at: Date.now(), kind: 'creative' };
    const end = (status: OpStatus, reason: string) => {
      view.status = status;
      view.reason = reason;
      view.ackMs = Date.now() - view.at;
      this.pushTx(view);
      resolve({ txId, status, reason });
    };
    const fail = (reason: string) => end('rejected', reason);
    if (this.playerGen !== gen) return fail('玩家窗口代次不匹配');
    if (this.open) return fail('容器打开时不能使用创造模式物品栏');
    // armor slots (5..8) like the creative inventory tab of the client: only the matching piece, one item
    const armor = Number.isInteger(slot) && slot >= 5 && slot <= 8;
    if (armor && item && (this.armorSlotOf?.(item.id, item.damage) !== slot || item.count !== 1)) return fail('这个装备槽只能放对应的一件装备（头盔/南瓜/头颅、胸甲、护腿、靴子）');
    if (!Number.isInteger(slot) || (slot < 9 && !armor) || slot >= this.playerSlotCount) return fail(!this.spec.hasOffhand ? '当前版本没有副手，只能放到背包、快捷栏或装备槽' : '只能放到背包、快捷栏、装备槽或副手槽位');
    const maxCreativeItemId = this.spec.slotWireFormat === 'flattened' ? 0x7fffffff : 65534;
    if (item && (!Number.isInteger(item.id) || item.id <= 0 || item.id > maxCreativeItemId || !Number.isInteger(item.damage) || item.damage < 0 || item.damage > 32767
      || !Number.isInteger(item.count) || item.count < 1 || item.count > Math.min(64, this.stackSize(item.id, item.damage)))) return fail('物品编号/损伤值/数量不合法（数量不能超过最大堆叠）');
    const ready = this.isReady();
    if (!ready.ok) return fail(ready.reason!);
    const rawNbt = item?.nbt ?? null;
    const want: InvSlot = item ? { id: item.id, count: item.count, damage: item.damage, nbt: rawNbt, nbtHash: nbtHash(rawNbt) } : null;
    const cur = this.player[slot] ?? null;
    if (want && cur && !sameItem(cur, want)) return fail('目标槽位里是别的物品：先清空它或换一个空槽位');
    const same = (a: InvSlot, b: InvSlot) => (!a && !b) || (!!a && !!b && sameItem(a, b) && a.count === b.count);
    if (same(cur, want)) { end('done', '槽位已是该状态，未发送'); return; }
    view.status = 'pending';
    const block = shouldSend?.();
    if (block) return fail(block);
    this.send('set_creative_slot', { slot, item: toWire(want, this.spec.slotWireFormat) });
    this.pushTx(view);
    this.doClick({ windowId: 0, gen, slot: -999, button: 0, mode: 0, source }, true, (r) => {
      if (r.status !== 'done') { end('unknown', `结果未知：随后的同步未完成（${r.reason ?? r.status}）`); this.changed(); return; }
      // the rejection of the sync click comes BEFORE the full window contents (vanilla order): judge on the contents
      this.whenResynced(0, gen, this.txTimeoutMs, (ok) => {
        const now = this.player[slot] ?? null;
        if (!ok) end('unknown', this.resetting ?? '结果未知：没有收到完整的背包同步');
        else if (same(now, want)) end('done', '服务器已确认');
        else if (want && want.nbt !== null && now && now.id === want.id && now.damage === want.damage && now.count === want.count && now.nbt !== null) {
          end('done', '服务器已确认（NBT 已由服务端规范化）');
        }
        else end('rejected', '服务器没有接受（不是创造模式，或物品在服务器上无效）');
        this.changed();
      });
    });
  }

  /** Safe no-op resync: an "end drag" with no drag in progress does nothing server-side, and the
   *  deliberately mismatching item forces a reject + full window contents + cursor. */
  requestResync(shouldSend?: DispatchCheck): Promise<TxResult> {
    if (!this.allowResyncClick) {
      return Promise.resolve({ txId: 'resync-disabled', status: 'done', needsReopenResync: true });
    }
    const windowId = this.open?.windowId ?? 0;
    const gen = this.open?.gen ?? this.playerGen;
    return this.enqueue((done) => this.doClick({ windowId, gen, slot: -999, button: 0, mode: 0, source: 'task' }, true, done, shouldSend));
  }

  private shiftBaseline(windowId: number, slot: number, item: InvItem): ShiftBaseline | undefined {
    const slots = this.windowSlots(windowId);
    let source: number[], target: number[];
    const player = this.playerSlotIndices(windowId);
    if (windowId !== 0) {
      if (!this.open?.playerStartConfirmed) return undefined;
      const container = this.containerSlotIndices(windowId);
      [source, target] = player.includes(slot) ? [player, container] : [container, player];
    } else if (slot >= 9 && slot <= 44) {
      source = player.filter((i) => (i < 36) === (slot < 36));
      target = [...slots.keys()].filter((i) => i >= 5 && !source.includes(i));
    } else {
      source = [slot];
      target = player;
    }
    return { item, source, target, size: slots.length,
      sourceTotal: this.itemTotal(slots, source, item), targetTotal: this.itemTotal(slots, target, item) };
  }

  private itemTotal(slots: InvSlot[], indices: number[], item: InvItem) {
    let count = 0;
    for (const i of indices) {
      const stack = slots[i];
      if (stack && sameItem(stack, item)) count += stack.count;
    }
    return count;
  }

  private confirmShift(p: PendingTx) {
    const base = p.shift;
    const slots = this.windowSlots(p.view.windowId);
    if (!base || slots.length !== base.size || (this.open?.gen ?? this.playerGen) !== p.view.gen) return false;
    const after = slots[p.slot];
    const moved = base.item.count - (after && sameItem(after, base.item) ? after.count : 0);
    if (moved > 0 && moved === base.sourceTotal - this.itemTotal(slots, base.source, base.item)
        && moved === this.itemTotal(slots, base.target, base.item) - base.targetTotal) {
      this.finish(p, 'done', '服务端已确认 Shift 转移数量', { movedCount: moved });
      return true;
    }
    return false;
  }

  private sendClick(p: PendingTx, packet: Record<string, unknown>, shouldSend?: DispatchCheck) {
    const why = shouldSend?.();
    if (why) {
      clearTimeout(p.timer);
      p.view.status = 'rejected';
      p.view.reason = why;
      this.pushTx(p.view);
      p.resolve({ txId: p.view.txId, status: 'rejected', reason: why, sent: false });
      return;
    }
    this.pending = p;
    try { this.send('window_click', packet); }
    catch (e) { this.finish(p, 'unknown', `发送库存操作时连接异常：${(e as Error).message}`); return; }
    if (this.pending === p) this.pushTx(p.view);
  }

  private doClick(req: ClickRequest, internalResync: boolean, resolve: CompleteTx, shouldSend?: DispatchCheck) {
    const txId = `tx${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const view: InvTxView = { txId, windowId: req.windowId, gen: req.gen, slot: req.slot, button: req.button, mode: req.mode, status: 'requested', source: req.source, at: Date.now() };
    const fail = (reason: string) => {
      view.status = 'rejected';
      view.reason = reason;
      this.pushTx(view);
      resolve({ txId, status: 'rejected', reason, sent: false });
    };
    // Guards: window identity (id + generation), sync state, no stale clicks into re-used ids
    if (req.windowId === 0) {
      if (this.open) return fail('容器打开时不能点击玩家窗口0，请点击容器窗口内对应槽位');
      if (req.gen !== this.playerGen) return fail('窗口代次不匹配');
    } else {
      if (!this.open || this.open.windowId !== req.windowId) return fail('目标窗口已关闭');
      if (this.open.gen !== req.gen) return fail('窗口编号已被复用（代次不匹配），旧点击已丢弃');
    }
    let predicted: PendingTx['predicted'];
    let clickedItem: InvSlot;
    let skipPrediction = false;
    let wireMode = req.mode as number, wireButton = req.button as number, wireSlot = req.slot;
    if (internalResync) {
      predicted = { container: this.open ? this.open.slots.map(clone) : [], player: this.player.map(clone), cursor: clone(this.cursor) };
      clickedItem = { id: 1, count: 1, damage: 0, nbt: null, nbtHash: null }; // intentional mismatch
      wireMode = 5; wireButton = 2; wireSlot = -999;
    } else {
      const ready = this.isReady();
      if (!ready.ok) return fail(ready.reason!);
      if (req.mode === 1) {
        const isCraftingOut = (req.windowId === 0 && req.slot === 0) || (this.open?.type === 'minecraft:crafting_table' && req.slot === 0) || !!req.craftingOutput;
        if (isCraftingOut) return fail('禁止对合成输出槽执行 Shift 快速转移 (mode=1)');
        const curSlots = this.windowSlots(req.windowId);
        const total = req.windowId === 0 ? this.playerSlotCount : curSlots.length;
        if (req.slot < 0 || req.slot >= total) return fail(`槽位 ${req.slot} 超出窗口范围`);
        clickedItem = clone(curSlots[req.slot] ?? null);
        if (!clickedItem) return fail('Shift 点击目标槽位为空');
        predicted = {
          container: this.open ? this.open.slots.map(clone) : [],
          player: this.player.map(clone),
          raw: this.open ? this.open.rawSlots.map(clone) : undefined,
          cursor: clone(this.cursor),
        };
        skipPrediction = true;
      } else {
        const sim = this.simulate(req);
        if ('error' in sim) return fail(sim.error);
        predicted = sim.predicted;
        clickedItem = sim.clicked;
      }
    }
    const win = req.windowId === 0 ? null : this.open!;
    view.status = 'pending';
    if (this.spec.hasClickStateId) {
      const fmt = this.spec.slotWireFormat;
      const curStateId = win ? win.stateId : this.playerStateId;
      const changedSlots: { location: number; item: WireSlot }[] = [];
      let cursorOut: WireSlot;
      let sendStateId = curStateId;
      let waitMs = this.txTimeoutMs;
      if (internalResync) {
        sendStateId = curStateId === -1 ? -2 : -1; // guaranteed mismatch triggers server window_items without mutating any slot
        cursorOut = toWire(null, fmt);
      } else if (req.mode === 1) {
        cursorOut = toWire(this.cursor, fmt);
        waitMs = this.allowResyncClick ? Math.min(this.txTimeoutMs, 100) : this.txTimeoutMs;
      } else {
        const preSlots = this.windowSlots(req.windowId);
        const postSlots = req.windowId === 0 ? predicted.player : (predicted.raw ?? [...predicted.container, ...predicted.player.slice(9, 45)]);
        for (let idx = 0; idx < postSlots.length; idx++) {
          const pre = preSlots[idx] ?? null;
          const post = postSlots[idx] ?? null;
          const same = (!pre && !post) || (!!pre && !!post && sameItem(pre, post) && pre.count === post.count);
          if (!same) changedSlots.push({ location: idx, item: toWire(post, fmt) });
        }
        cursorOut = toWire(predicted.cursor, fmt);
        waitMs = Math.min(this.txTimeoutMs, 100);
      }
      const timer = setTimeout(() => {
        if (this.pending?.view.txId !== txId) return;
        const p = this.pending;
        if (internalResync) {
          if (req.windowId === 0) this.playerNeedsResync = true; else if (this.open) this.open.needsResync = true;
          this.cursorKnown = false;
          this.cursorUncertain = true;
          this.finish(p, 'unknown', `${this.txTimeoutMs}ms 内未收到服务器库存同步，结果未知`);
          return;
        }
        if (p.skipPrediction) {
          const unknown = () => {
            if (this.pending !== p) return;
            this.finish(p, 'unknown', '未收到可核对的 Shift 转移数量，请重新核对库存', { needsReopenResync: true });
          };
          const left = this.txTimeoutMs - (Date.now() - view.at);
          if (!this.allowResyncClick || left <= 0) { unknown(); return; }
          p.timer = setTimeout(unknown, left);
          p.timer.unref?.();
          // Keep ownership of the same transaction while asking for a full authoritative snapshot.
          const stateId = (win?.stateId ?? this.playerStateId) === -1 ? -2 : -1;
          try {
            this.send('window_click', { windowId: req.windowId, stateId, slot: -999, mouseButton: 2, mode: 5,
              changedSlots: [], cursorItem: toWire(null, fmt) });
          } catch { unknown(); }
          return;
        }
        this.applyClickPrediction(req.windowId, p);
        const trusted = req.windowId === 0 || !!this.open?.trustedPrediction;
        if (trusted) this.scheduleSettle();
        if (trusted || this.allowResyncClick) {
          this.finish(p, 'done');
          if (!trusted) void this.requestResync();
        } else {
          this.finish(p, 'done', undefined, { needsReopenResync: true });
        }
      }, waitMs);
      timer.unref?.();
      const shift = skipPrediction && clickedItem ? this.shiftBaseline(req.windowId, wireSlot, clickedItem) : undefined;
      const pending = { view, action: sendStateId, predicted, slot: wireSlot, resolve, timer, internalResync, skipPrediction, stateIdPending: true, shift };
      this.sendClick(pending, {
        windowId: req.windowId,
        stateId: sendStateId,
        slot: wireSlot,
        mouseButton: wireButton,
        mode: wireMode,
        changedSlots,
        cursorItem: cursorOut,
      }, shouldSend);
      return;
    }
    const action = win ? ++win.actionCounter : ++this.playerActions;
    const timer = setTimeout(() => {
      if (this.pending?.view.txId === txId) {
        if (req.windowId === 0) this.playerNeedsResync = true; else if (this.open) this.open.needsResync = true;
        this.cursorKnown = false;
        this.cursorUncertain = true;
        this.finish(this.pending, 'unknown', `${this.txTimeoutMs}ms 内未收到服务器确认，结果未知`);
      }
    }, this.txTimeoutMs);
    timer.unref?.();
    const pending: PendingTx = {
      view,
      action,
      predicted,
      slot: wireSlot,
      resolve,
      timer,
      internalResync,
      skipPrediction,
      preSlot: !internalResync && req.mode === 1 ? clone(clickedItem) : undefined,
    };
    this.sendClick(pending, { windowId: req.windowId, slot: wireSlot, mouseButton: wireButton, action, mode: wireMode, item: toWire(clickedItem) }, shouldSend);
  }

  private applyClickPrediction(windowId: number, p: PendingTx) {
    const i = p.slot;
    if (windowId === 0 && i === 0) {
      // crafting result: the server already sent the new result (set_slot 0 before the confirmation): keep it; the
      // grid consumption is ours to apply
      for (let g = 1; g <= 4; g++) this.player[g] = clone(p.predicted.player[g] ?? null);
    } else if (this.open && windowId === this.open.windowId && this.open.type === 'minecraft:crafting_table' && i === 0) {
      for (let g = 1; g <= 9; g++) this.open.slots[g] = clone(p.predicted.container[g] ?? null);
    } else if (windowId === 0) {
      if (i >= 0 && i < this.playerSlotCount) this.player[i] = clone(p.predicted.player[i] ?? null);
    } else if (this.open && windowId === this.open.windowId) {
      const o = this.open;
      if (p.predicted.raw && i >= 0 && i < o.rawSlots.length) {
        o.rawSlots[i] = clone(p.predicted.raw[i] ?? null);
        o.slots = this.containerSlotIndices(windowId).map((idx) => clone(o.rawSlots[idx] ?? null));
        if (o.playerStart >= 0 && i >= o.playerStart && i < o.playerStart + 36 && (o.trustedPrediction || o.playerStartConfirmed)) {
          this.player[9 + i - o.playerStart] = clone(o.rawSlots[i] ?? null);
        }
      } else {
        const cs = o.containerSlots;
        if (i >= 0 && i < cs) o.slots[i] = clone(p.predicted.container[i] ?? null);
        else if (i >= cs && i < cs + 36) this.player[9 + i - cs] = clone(p.predicted.player[9 + i - cs] ?? null);
      }
    }
    this.cursor = clone(p.predicted.cursor);
  }

  private finish(p: PendingTx, status: OpStatus, reason?: string, extra?: Pick<TxResult, 'needsReopenResync' | 'movedCount'>) {
    clearTimeout(p.timer);
    p.view.status = status;
    p.view.ackMs = Date.now() - p.view.at;
    if (reason) p.view.reason = reason;
    if (this.pending === p) this.pending = null;
    this.pushTx(p.view);
    p.resolve({ txId: p.view.txId, status, reason, ...extra });
    this.changed();
  }

  private invalidatePendingFor(windowId: number, reason: string) {
    if (this.pending && this.pending.view.windowId === windowId) {
      this.open && (this.open.needsResync = true);
      this.cursorKnown = false;
      this.cursorUncertain = true;
      this.finish(this.pending, 'unknown', reason);
    }
  }

  private pushTx(v: InvTxView) {
    const i = this.lastTx.findIndex((t) => t.txId === v.txId);
    if (i >= 0) this.lastTx[i] = { ...v };
    else this.lastTx.push({ ...v });
    if (this.lastTx.length > 50) this.lastTx.splice(0, this.lastTx.length - 50);
    this.emit('tx', { ...v });
  }

  private changed() {
    this.emit('changed');
  }

  /** Slot acceptance rules we know. Unknown (mod) windows: optimistic, verified by resync afterwards. */
  private slotAccepts(windowId: number, slot: number, item: InvSlot): boolean {
    if (windowId === 0) {
      if (slot === 0) return false; // crafting result
      // armor slots take only their piece (vanilla Slot.isItemValid); unknown (mod) items: not predicted, the settle
      // resync after the accepted click brings what the server did
      if (slot >= 5 && slot <= 8) return !!item && this.armorSlotOf?.(item.id, item.damage) === slot;
      return true;
    }
    const w = this.open!;
    if (((w.type === 'minecraft:furnace' || w.type === 'minecraft:blast_furnace' || w.type === 'minecraft:smoker') && slot === 2) || (w.type === 'minecraft:crafting_table' && slot === 0)) return false;
    if (w.playerStart >= 0 && slot >= w.playerStart && slot < w.playerStart + 36) return true;
    void item;
    return true;
  }

  private simulate(req: ClickRequest): { predicted: PendingTx['predicted']; clicked: InvSlot } | { error: string } {
    const container = this.open ? this.open.slots.map(clone) : [];
    const player = this.player.map(clone);
    const raw = this.open ? this.open.rawSlots.map(clone) : undefined;
    let cursor = clone(this.cursor);
    const isPlayerWin = req.windowId === 0;
    const total = isPlayerWin ? this.playerSlotCount : raw!.length;
    if (req.slot < 0 || req.slot >= total) return { error: `槽位 ${req.slot} 超出窗口范围` };
    const get = (i: number): InvSlot => (isPlayerWin ? player[i]! : raw![i]!) ?? null;
    const ps = this.open?.playerStart ?? -1;
    const canMirrorPlayer = !!this.open && (this.open.trustedPrediction || this.open.playerStartConfirmed);
    const set = (i: number, v: InvSlot) => {
      if (isPlayerWin) { player[i] = v; return; }
      raw![i] = v;
      if (ps >= 0 && i >= ps && i < ps + 36) {
        if (canMirrorPlayer) player[9 + i - ps] = v;
      } else {
        const cIdx = ps >= 0 && i >= ps + 36 ? i - 36 : i;
        if (cIdx >= 0 && cIdx < container.length) container[cIdx] = v;
      }
    };
    const s = get(req.slot);
    const clicked = clone(s);
    const armorSlot = isPlayerWin && req.slot >= 5 && req.slot <= 8;
    const limit = (it: InvSlot) => (armorSlot ? 1 : it ? Math.min(64, this.stackSize(it.id, it.damage)) : 64);
    const accepts = this.slotAccepts(req.windowId, req.slot, cursor);
    if (!s) {
      if (cursor && accepts) {
        const n = Math.min(req.button === 0 ? cursor.count : 1, limit(cursor));
        set(req.slot, withCount(cursor, n));
        cursor = withCount(cursor, cursor.count - n);
      }
    } else if (!cursor) {
      const isCraftResult = (isPlayerWin && req.slot === 0) || (this.open?.type === 'minecraft:crafting_table' && req.slot === 0) || !!req.craftingOutput;
      const take = req.button === 0 || isCraftResult ? s.count : Math.floor((s.count + 1) / 2);
      cursor = withCount(s, take);
      set(req.slot, withCount(s, s.count - take));
    } else if (accepts) {
      if (sameItem(s, cursor)) {
        const n = Math.max(0, Math.min(req.button === 0 ? cursor.count : 1, limit(s) - s.count));
        if (n > 0) {
          set(req.slot, withCount(s, s.count + n));
          cursor = withCount(cursor, cursor.count - n);
        }
      } else if (cursor.count <= limit(cursor)) {
        set(req.slot, cursor);
        cursor = s;
      }
    } else if (sameItem(s, cursor) && limit(cursor) > 1) {
      if (s.count + cursor.count <= limit(cursor)) {
        cursor = withCount(cursor, cursor.count + s.count);
        set(req.slot, null);
      }
    }
    if (isPlayerWin && req.slot === 0 && s && !player[0]) {
      for (let i = 1; i <= 4; i++) { const g = player[i]; if (g) player[i] = withCount(g, g.count - 1); }
    } else if (!isPlayerWin && this.open?.type === 'minecraft:crafting_table' && req.slot === 0 && s && !raw![0]) {
      for (let i = 1; i <= 9; i++) { const g = raw![i]; if (g) set(i, withCount(g, g.count - 1)); }
    }
    return { predicted: { container, player, ...(raw ? { raw } : {}), cursor }, clicked };
  }
}
