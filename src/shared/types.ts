// Shared domain types. The backend is the single authority for all of this state;
// the browser only renders it and sends typed intents.

import type { MinecraftVersion } from './versions.js';
export type { MinecraftVersion, AdapterKind, VersionSpec } from './versions.js';
export { SUPPORTED_MC_VERSIONS, DEFAULT_MC_VERSION, VERSION_SPECS, VERSION_LIST, normalizeMcVersion, versionSpecOf } from './versions.js';

export const PROTOCOL_VERSION = 1;

export type ConnState =
  | 'disconnected' // 未连接
  | 'connecting' // 连接中
  | 'handshaking' // 握手中 (login / FML)
  | 'loading' // 加载世界
  | 'ready' // 可操作
  | 'lost' // 断开 (unexpected)
  | 'error'; // 错误

export type OpStatus = 'requested' | 'pending' | 'done' | 'rejected' | 'unknown';

export type TaskStatus =
  | 'idle' // 待运行
  | 'running' // 运行
  | 'waiting' // 等待条件
  | 'paused' // 人工暂停
  | 'event' // 事件处理中
  | 'failed' // 失败暂停
  | 'completed' // 完成
  | 'cancelled'; // 取消

export interface ItemStack {
  id: number;
  count: number;
  damage: number;
  /** Stable hash of NBT (null = no NBT). Raw NBT is kept backend-side only. */
  nbtHash: string | null;
  /** Short human-readable NBT summary (display name / enchant count), never raw blobs. */
  nbtSummary?: string;
  /** display name resolved by backend registry; unknown mod items say so explicitly */
  name?: string;
  /** inventory icon key (ResourcesView.icons); absent = no texture known, the page draws a placeholder */
  icon?: string;
  /** name/icon of a mod item guessed by automatic matching (metadata variant by lang-file order): shown as a guess */
  guess?: boolean;
  /** Remaining and maximum uses when the item format supplies both. */
  durability?: { remaining: number; max: number };
  /** worn armor (player armor slots, other players' equipment): vanilla armor texture (GUI texture key) for the 3D model */
  armor?: { tex: string; layer: 1 | 2; tint?: number };
  /** whether registry considers this item a block item (avoids legacy id < 256 heuristic in UI fallback) */
  isBlock?: boolean;
}

export type Slot = ItemStack | null;

export interface ItemSpec {
  id: number;
  /** metadata/damage to match; null = any */
  damage: number | null;
  /** NBT hash to match; undefined = ignore NBT, null = must have no NBT */
  nbtHash?: string | null;
  label?: string;
}

export interface MeGridItemView {
  key: string;
  id: number;
  reg: string;
  damage: number;
  count: number;
  craftable?: boolean;
  name?: string;
  icon?: string;
  isBlock?: boolean;
  nbtHash: string | null;
  nbtSummary?: string;
}

export interface WindowView {
  windowId: number;
  /** increments every time a window is (re)opened; guards against numeric ID reuse */
  gen: number;
  type: string; // minecraft:chest, minecraft:furnace, fml:modid:guiId, unknown ...
  title: string;
  /** number of container slots (excluding the player inventory part) */
  containerSlots: number;
  /** start wire index of the 36-slot player inventory inside `slots` (-1 if none) */
  playerStart?: number;
  slots: Slot[];
  /** false until the first complete window_items arrived: do NOT render as empty */
  synced: boolean;
  /** set when server rejected / result unknown and we are waiting for a full resync */
  needsResync: boolean;
  /** where this window was opened (for target validation) */
  origin?: { x: number; y: number; z: number } | null;
  /** machine/GUI details (layout, progress/energy gauges, buttons, raw window data); container windows only */
  machine?: MachineView | null;
  /** live AE2 ME Storage Grid items synced over the `AE2` plugin channel (present on AE2 terminal windows) */
  meGrid?: MeGridItemView[];
}

/** a region of a GUI texture (texture key "ns:path below textures/gui", 256x256 space) */
export interface MachineSprite { tex: string; u: number; v: number }
export interface MachineGaugeDef {
  id: string;
  label: string;
  /** full gauge rectangle in GUI pixels */
  x: number; y: number; w: number; h: number;
  /** grows upwards (fill from the bottom), downwards (from the top) or to the right */
  dir: 'up' | 'down' | 'right';
  /** sprite of the completely filled gauge (w x h at u,v); absent = plain colour */
  fill?: MachineSprite;
  /** colour when there is no texture */
  color: string;
}
/**
 * Checked layout of the container part of a vanilla window (the player's backpack is shown as its own panel
 * next to it, so the layout only covers the upper part of the real GUI: w x h from the top-left corner).
 */
export interface MachineLayoutWire {
  id: string;
  /** where the numbers come from (vanilla source), shown in the UI */
  source: string;
  w: number; h: number;
  /** background texture key, drawn from (0,0) of a 256x256 texture and cropped to w x h */
  tex: string | null;
  titleY: number | null;
  slots: { i: number; x: number; y: number; role: 'input' | 'fuel' | 'output' | 'lapis' | 'item' | 'grid' | 'result' | 'bottle' | 'ingredient' | 'storage' | 'payment'; label: string }[];
  gauges: MachineGaugeDef[];
  buttons: { id: number; x: number; y: number; w: number; h: number }[];
  /** text field of the GUI (anvil name), GUI pixels */
  input?: { x: number; y: number; w: number; h: number };
}
export interface MachineView {
  /** null = window type without a checked layout: generic slots + raw data */
  layout: MachineLayoutWire | null;
  gauges: { id: string; visible: boolean; px: number; text: string; color?: string }[];
  buttons: { id: number; enabled: boolean; text: string; reason?: string; selected?: boolean }[];
  /** state of the layout's text field: value as last sent, max. length, placeholder */
  input?: { value: string; max: number; enabled: boolean; placeholder: string };
  /** raw window properties (vanilla "window property" packets) */
  props: [number, number][];
  /** mod-private sync messages seen while this window is open: counted only, never interpreted */
  modData: { channel: string; at: number; count: number } | null;
  notes: string[];
}

export interface InvTxView {
  txId: string;
  windowId: number;
  gen: number;
  slot: number;
  button: number;
  mode: number;
  status: OpStatus;
  source: 'manual' | 'task';
  reason?: string;
  at: number;
  /** time from request to server confirm/reject/unknown (ms) */
  ackMs?: number;
  /** 'button' = a GUI button (enchant_item packet); `slot` is then -1 and `button` the button id.
   *  'creative' = creative inventory action (set a player slot to an item / clear it) */
  kind?: 'click' | 'button' | 'creative';
}

export interface InventoryView {
  player: WindowView;
  open: WindowView | null;
  cursor: Slot;
  cursorKnown: boolean;
  heldSlot: number; // 0-8
  lastTx: InvTxView[];
}

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export type MoveBlockReason =
  | 'none'
  | 'chunk_not_loaded' // player column not received
  | 'unknown_collision' // unknown (mod) block collision around player
  | 'awaiting_teleport_confirm'
  | 'not_spawned';

export interface PlayerView {
  pos: Vec3;
  yaw: number;
  pitch: number;
  onGround: boolean;
  health: number;
  food: number;
  dimension: number;
  gameMode: number;
  moveBlocked: MoveBlockReason;
  moveBlockedDetail?: string;
  /** increments on every server position/teleport packet: the view must then take yaw/pitch from the server
   *  (the server sets the look on teleports, even while the user is steering with the mouse) */
  lookSeq?: number;
  /** status bars (vanilla HUD): everything as the server sent it; null = not received yet */
  stats?: PlayerStats;
  /** own skin for the model (from the server's player list, else the account's profile); absent = default skin */
  skin?: string;
  slim?: boolean;
  /** flight capability and current state from server abilities / gamemode */
  allowFlying?: boolean;
  flying?: boolean;
  flyingSpeed?: number;
  /** monotonic physics simulation tick counter (each increment = 50ms sim step) */
  physTick?: number;
}

/** values behind the vanilla HUD (GuiIngame): hearts, food, air bubbles, armor, experience */
export interface PlayerStats {
  /** false until the first update_health of this connection (bars are not drawn from defaults) */
  healthKnown: boolean;
  health: number;
  /** generic.maxHealth attribute (default 20) */
  maxHealth: number;
  /** absorption (golden hearts), player metadata index 11 */
  absorption: number;
  food: number;
  saturation: number;
  /** air ticks 0..300 (entity metadata index 1); null = not received (full) */
  air: number | null;
  /** eyes inside water (vanilla shows the bubbles only then) */
  eyesInWater: boolean;
  /** generic.armor attribute value 0..30; null = not received */
  armor: number | null;
  /** experience bar 0..1, level, total (experience packet); null = not received */
  xpBar: number | null;
  xpLevel: number | null;
  xpTotal: number | null;
  /** active effects on the player that change the icons: poison / wither hearts, hunger food */
  poison: boolean;
  wither: boolean;
  hunger: boolean;
  /** hardcore world (login game mode bit 3): hardcore hearts */
  hardcore: boolean;
}

/** mob appearance fields from the entity metadata (server/world/mobMeta.ts) */
export interface MobLook {
  baby?: boolean;
  /** sheep: wool colour 0..15 (white .. black) and sheared */
  color?: number;
  sheared?: boolean;
  /** villager profession (0 farmer, 1 librarian, 2 priest, 3 smith, 4 butcher, 5 nitwit) */
  profession?: number;
  /** slime / magma cube size (1, 2, 4) */
  size?: number;
  /** 1.7.10: wither skeleton / zombie villager (one entity type there) */
  wither?: boolean;
  villager?: boolean;
}

export interface EntityView {
  id: number;
  kind: 'mob' | 'player' | 'item' | 'object';
  type: string;
  name?: string;
  pos: Vec3;
  item?: ItemStack | null;
  /** players: facing (Minecraft degrees: yaw 0 = +Z, pitch > 0 = down), head yaw and sneaking, for the model */
  yaw?: number;
  pitch?: number;
  headYaw?: number;
  sneaking?: boolean;
  /** mobs: appearance from the entity metadata (the 3D model: baby size, sheep colour, villager profession, slime size) */
  mob?: MobLook;
  /** players: profile uuid (from the spawn packet) and skin (id served at api/skins/<id>.png; absent = default skin) */
  uuid?: string;
  skin?: string;
  slim?: boolean;
  /** players: held/worn items, 1.12.2 slot numbers: 0 main hand, 1 off hand, 2 feet, 3 legs, 4 chest, 5 head */
  equipment?: (ItemStack | null)[];
}

export type TargetKind = 'container' | 'machine' | 'position' | 'route' | 'area';

export type McpLockReason = 'none' | 'manual_takeover' | 'estop' | 'user_lock';
export type McpHelpKind = 'private_gui' | 'confirm_action' | 'blocked' | 'question';

export interface McpActivityEntry {
  id: string;
  t: number;
  instanceId: string;
  tool: string;
  category: 'read' | 'write' | 'task' | 'collab';
  argsSummary: string;
  status: 'running' | 'ok' | 'error';
  durationMs?: number;
  resultSummary?: string;
}

export interface McpServerInfo {
  requiresToken: boolean;
  endpointPath: string;
  stdioScript: string;
  logDir: string;
  activeSessions: number;
}

export interface McpHelpView {
  id: string;
  instanceId: string;
  kind: McpHelpKind;
  title: string;
  detail: string;
  createdAt: number;
  status: 'pending' | 'approved' | 'denied' | 'done';
  note?: string;
}

export interface McpStateView {
  instanceId: string;
  locked: boolean;
  lockReason: McpLockReason;
  lockDetail?: string;
  activeTool: string | null;
  pendingHelp: McpHelpView[];
  recentActions?: McpActivityEntry[];
  activeSessions?: number;
}

export interface Target {
  id: string;
  instanceId: string;
  name: string;
  group: string;
  kind: TargetKind;
  /** server identity (host:port) — targets never cross servers silently */
  server: string;
  dimension: number;
  pos?: Vec3; // container / machine / position
  /** route waypoints */
  points?: Vec3[];
  /** area corners (inclusive) */
  min?: Vec3;
  max?: Vec3;
  /** validation: block state id recorded at creation (containers / machines) */
  expectBlockState?: number;
  expectBlockName?: string;
  /** optional TileEntity id recorded at creation for continuity checks across active/idle states */
  expectTeId?: string | null;
  /** optional human/AI annotation & safety flags */
  note?: string;
  slotNotes?: Record<number, string>;
  protected?: boolean;
  createdAt: number;
}

export interface InstanceConfig {
  id: string;
  /** Missing in older saved instances; always interpreted as 1.12.2. */
  mcVersion?: MinecraftVersion;
  name: string;
  host: string;
  port: number;
  username: string;
  /** offline = offline-mode servers only (no login); account = a saved Microsoft / skin-site account (accountId) */
  auth: 'offline' | 'account';
  accountId?: string;
  /** vanilla | forge (FML|HS handshake) */
  adapter: 'vanilla' | 'forge';
  /** Local client pack root or mods directory; used to build the 1.12.2 Forge client ModList. */
  forgeModsPath?: string;
  autoReconnect: boolean;
  /** conservative defaults */
  reconnectMaxAttempts: number;
  reconnectBaseDelaySec: number;
  viewDistance: number;
  /** marks simulator/demo instances: visually labelled, never mixed with normal ones */
  simulator: boolean;
  /** allow forged (-999) click resync on mod servers whose containers reject mode=5 resync */
  allowResyncClick?: boolean;
  /** user collision marks for mod blocks: registry name -> solid ('full') / passable ('none'); unmarked = full cube */
  collisionOverrides?: Record<string, 'full' | 'none'>;
}

export interface InstanceSummary {
  id: string;
  config: InstanceConfig;
  conn: ConnState;
  connDetail?: string;
  loadingStage?: string;
  player: PlayerView | null;
  task: { taskId: string | null; name: string | null; status: TaskStatus; stepId: string | null; message?: string };
  controlOwner: string | null;
  serverBrand?: string;
  forge?: { mods: number; registries: number } | null;
  /** how this instance logs in: null = offline; e.g. "正版：Name" / "LittleSkin：Name" */
  login?: string | null;
}

/** one styled piece of a chat line (vanilla colours as CSS; flags: bold/italic/underlined/strikethrough/obfuscated) */
export interface ChatSeg { t: string; c?: string; b?: 1; i?: 1; u?: 1; s?: 1; o?: 1 }
/** a chat line of one instance: received chat/system text, or a message/command this program sent (kind 'sent') */
export interface ChatLine { id: number; t: number; kind: 'chat' | 'system' | 'sent'; text: string; segs: ChatSeg[] }

/** a saved login account as the page sees it (never tokens) */
export interface AccountView {
  id: string;
  type: 'microsoft' | 'yggdrasil';
  name: string;
  uuid: string;
  addedAt: number;
  /** relogin = tokens expired/invalid: sign in again (Microsoft: new code; skin site: password) */
  status: 'ok' | 'relogin';
  statusDetail?: string;
  site?: { name: string; root: string };
  /** skin site login name, masked */
  login?: string;
  hasSkin: boolean;
}

export interface AccountJobView {
  id: string;
  kind: 'microsoft' | 'site';
  state: 'starting' | 'code' | 'choose' | 'done' | 'error' | 'cancelled';
  /** Microsoft device code: open verificationUri (or directUri) and enter userCode */
  code?: { userCode: string; verificationUri: string; directUri: string; expiresAt: number };
  site?: { name: string; root: string };
  profiles?: { id: string; name: string }[];
  error?: string;
  accountId?: string;
  startedAt: number;
}
