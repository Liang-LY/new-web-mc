// Versioned WebSocket message contract. Client->server messages are validated with zod on the
// backend; anything invalid is rejected with a readable error and never partially applied.
import { z } from 'zod';
import { taskSchema, itemSpecSchema } from './task.js';
import type {
  EntityView,
  InstanceSummary,
  InventoryView,
  McpServerInfo,
  McpStateView,
  PlayerView,
  Target,
  TaskStatus,
  Vec3,
} from './types.js';
import { PROTOCOL_VERSION } from './types.js';
import { DEFAULT_MC_VERSION, SUPPORTED_MC_VERSIONS, versionSpecOf } from './versions.js';
import { isNamespacedRegistryName } from './registry-name.js';

const vec3 = z.object({ x: z.number().finite(), y: z.number().finite(), z: z.number().finite() });
const id = z.string().min(1).max(64);
/** manual looks: block registry name, metadata (null = all), texture keys of the resource library per face */
const lookBlock = z.string().max(128).refine(isNamespacedRegistryName, '注册名需包含命名空间和名称，且不能含控制字符');
const lookMeta = z.number().int().min(0).max(15).nullable();
const texKey = z.string().min(3).max(160).regex(/^[a-z0-9_.-]+:[a-z0-9_./-]+$/);
const lookFaces = z.object({ top: texKey.optional(), bottom: texKey.optional(), side: texKey.optional(), front: texKey.optional() })
  .refine((f) => Object.values(f).some(Boolean), { message: '至少指定一个面的贴图' });
/** a mod block registry name (vanilla blocks have collision data and cannot be re-marked) */
const modBlock = z.string().max(120).refine(
  (name) => isNamespacedRegistryName(name) && !name.startsWith('minecraft:'),
  '仅支持有效的模组方块注册名',
);

export const instanceConfigInput = z.object({
  mcVersion: z.enum(SUPPORTED_MC_VERSIONS).default(DEFAULT_MC_VERSION),
  name: z.string().min(1).max(40),
  host: z.string().min(1).max(253),
  port: z.number().int().min(1).max(65535),
  username: z.string().max(16),
  auth: z.enum(['offline', 'account']),
  accountId: z.string().regex(/^acc_[0-9a-f]{10}$/).optional(),
  adapter: z.enum(['vanilla', 'forge']),
  forgeModsPath: z.string().max(1024).optional(),
  autoReconnect: z.boolean(),
  reconnectMaxAttempts: z.number().int().min(0).max(20),
  reconnectBaseDelaySec: z.number().int().min(2).max(600),
  viewDistance: z.number().int().min(2).max(12),
  simulator: z.boolean(),
  allowResyncClick: z.boolean().optional(),
}).superRefine((c, ctx) => {
  // offline: the name is the identity; account: the account's name is used (skin sites may allow other names)
  if (c.auth === 'offline' && !/^[A-Za-z0-9_]{3,16}$/.test(c.username)) ctx.addIssue({ code: 'custom', path: ['username'], message: '用户名需为3-16位字母数字下划线' });
  if (c.auth === 'account' && !c.accountId) ctx.addIssue({ code: 'custom', path: ['accountId'], message: '请选择登录账号' });
  const spec = versionSpecOf(c.mcVersion);
  if (!spec.adapters.includes(c.adapter)) ctx.addIssue({ code: 'custom', path: ['adapter'], message: `${spec.label} 目前仅支持 ${spec.adapters.map((a) => (a === 'forge' ? 'Forge' : '原版')).join(' / ')} 适配层` });
});

export const targetInput = z.object({
  id: id.optional(),
  name: z.string().min(1).max(60),
  group: z.string().max(60),
  kind: z.enum(['container', 'machine', 'position', 'route', 'area']),
  pos: vec3.optional(),
  points: z.array(vec3).max(256).optional(),
  min: vec3.optional(),
  max: vec3.optional(),
  note: z.string().max(400).optional(),
  slotNotes: z.record(z.string().max(120)).optional(),
  protected: z.boolean().optional(),
});

export const scheduleInput = z.object({
  id: id.optional(),
  taskId: id,
  kind: z.enum(['once', 'daily']),
  /** once: ISO local datetime "2026-09-26T08:00"; daily: "HH:MM" — both in configured timezone */
  at: z.string().max(40),
  enabled: z.boolean(),
});

const inputState = z.object({
  forward: z.boolean(),
  back: z.boolean(),
  left: z.boolean(),
  right: z.boolean(),
  jump: z.boolean(),
  sneak: z.boolean(),
  sprint: z.boolean(),
  yaw: z.number().finite(),
  pitch: z.number().min(-90).max(90),
});

export const clientMessage = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('hello'), clientId: z.string().min(8).max(64),
    caps: z.object({ binaryChunks: z.boolean().optional() }).optional(),
  }),
  z.object({ type: z.literal('subscribe'), instanceId: id.nullable() }),
  z.object({ type: z.literal('instance.create'), config: instanceConfigInput }),
  z.object({ type: z.literal('instance.update'), instanceId: id, config: instanceConfigInput }),
  z.object({ type: z.literal('instance.delete'), instanceId: id }),
  /** mark a mod block type solid / passable for movement and path finding ('auto' = remove the mark: full cube) */
  z.object({ type: z.literal('blocks.collision'), instanceId: id, reg: modBlock, mode: z.enum(['full', 'none', 'auto']) }),
  z.object({ type: z.literal('instance.connect'), instanceId: id }),
  z.object({ type: z.literal('instance.disconnect'), instanceId: id }),
  z.object({ type: z.literal('control.claim'), instanceId: id }),
  z.object({ type: z.literal('control.release'), instanceId: id }),
  /** lookSeq: the PlayerView.lookSeq the page had applied; looks older than the last server teleport are ignored */
  z.object({ type: z.literal('input.state'), instanceId: id, state: inputState, lookSeq: z.number().int().min(0).optional() }),
  z.object({ type: z.literal('input.look'), instanceId: id, yaw: z.number().finite(), pitch: z.number().min(-90).max(90), lookSeq: z.number().int().min(0).optional() }),
  z.object({
    type: z.literal('input.action'),
    instanceId: id,
    action: z.enum(['dig_start', 'dig_stop', 'tap_block', 'place', 'use_block', 'attack', 'use_entity', 'use_item', 'hotbar', 'swing', 'toggle_flight']),
    block: vec3.optional(),
    face: z.number().int().min(0).max(5).optional(),
    /** use_block: hit point on the face, 0..1 per axis (sent to the server like the vanilla client) */
    cursor: z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1), z: z.number().min(0).max(1) }).optional(),
    entityId: z.number().int().optional(),
    slot: z.number().int().min(0).max(8).optional(),
  }),
  /** creative mode: set a player slot (5..8 armor: only the matching piece, checked by the inventory; 9..45) to an item,
   *  or clear it (item null) */
  z.object({
    type: z.literal('inv.creative'),
    instanceId: id,
    slot: z.number().int().min(5).max(45),
    item: z.object({ id: z.number().int().min(1).max(32767), damage: z.number().int().min(0).max(32767), count: z.number().int().min(1).max(64) }).nullable(),
  }),
  z.object({
    type: z.literal('inv.click'),
    instanceId: id,
    windowId: z.number().int().min(0).max(255),
    gen: z.number().int().min(0),
    slot: z.number().int().min(-999).max(200),
    button: z.number().int().min(0).max(1),
    /** 0 = pickup (left/right), 1 = shift-click quick move */
    mode: z.union([z.literal(0), z.literal(1)]).default(0),
  }),
  z.object({
    type: z.literal('inv.meClick'),
    instanceId: id,
    windowId: z.number().int().min(1).max(255),
    gen: z.number().int().min(0),
    key: z.string().max(120).nullable(),
    action: z.enum(['pickup', 'split', 'shift', 'single']),
  }),
  z.object({ type: z.literal('inv.close'), instanceId: id }),
  /** the backpack UI was closed (no container open): return the 2x2 crafting grid to the inventory */
  z.object({ type: z.literal('inv.closeBackpack'), instanceId: id }),
  z.object({ type: z.literal('chat.send'), instanceId: id, text: z.string().min(1).max(256) }),
  z.object({ type: z.literal('chat.complete'), instanceId: id, text: z.string().max(256) }),
  z.object({ type: z.literal('inv.open'), instanceId: id, block: vec3 }),
  z.object({ type: z.literal('inv.resync'), instanceId: id }),
  z.object({
    type: z.literal('inv.button'),
    instanceId: id,
    windowId: z.number().int().min(1).max(127),
    gen: z.number().int().min(0),
    button: z.number().int().min(0).max(63),
  }),
  /** anvil name field (sent as MC|ItemName like the vanilla client; "" = no custom name) */
  z.object({
    type: z.literal('inv.rename'),
    instanceId: id,
    windowId: z.number().int().min(1).max(127),
    gen: z.number().int().min(0),
    name: z.string().max(64),
  }),
  z.object({ type: z.literal('target.upsert'), instanceId: id, target: targetInput }),
  z.object({ type: z.literal('target.delete'), instanceId: id, targetId: id }),
  z.object({ type: z.literal('task.save'), task: taskSchema }),
  z.object({ type: z.literal('task.delete'), taskId: id }),
  z.object({
    type: z.literal('task.copy'),
    taskId: id,
    toInstance: id,
    mapping: z.record(z.string(), z.string()),
  }),
  z.object({ type: z.literal('task.start'), taskId: id, confirmAuth: z.literal(true) }),
  z.object({ type: z.literal('task.pause'), instanceId: id }),
  z.object({ type: z.literal('task.resume'), instanceId: id, ack: z.enum(['normal', 'confirm_unknown']).default('normal') }),
  z.object({ type: z.literal('task.step'), instanceId: id }),
  z.object({ type: z.literal('task.cancel'), instanceId: id }),
  z.object({ type: z.literal('task.breakpoints'), instanceId: id, stepIds: z.array(id).max(200) }),
  z.object({ type: z.literal('estop') }),
  z.object({ type: z.literal('queue.set'), instanceId: id, taskIds: z.array(id).max(50) }),
  z.object({ type: z.literal('queue.start'), instanceId: id }),
  z.object({ type: z.literal('schedule.upsert'), instanceId: id, schedule: scheduleInput }),
  z.object({ type: z.literal('schedule.delete'), instanceId: id, scheduleId: id }),
  z.object({ type: z.literal('items.search'), instanceId: id.nullable(), query: z.string().max(60) }),
  /** vanilla creative inventory tabs of the instance (its version, ids, names and icons), search tab with mod items */
  z.object({ type: z.literal('items.creative'), instanceId: id }),
  // resources: instanceId null = the shared list; otherwise the list the instance uses (shared or its own)
  z.object({ type: z.literal('resources.import'), rootIndex: z.number().int().min(0).max(32), relPath: z.string().max(400), instanceId: id.nullable().default(null) }),
  z.object({ type: z.literal('resources.mode'), instanceId: id, mode: z.enum(['shared', 'isolated']) }),
  z.object({ type: z.literal('resources.reset'), instanceId: id, from: z.enum(['empty', 'shared']) }),
  z.object({ type: z.literal('resources.remove'), instanceId: id.nullable(), packId: z.string().regex(/^[0-9a-f]{64}$/) }),
  z.object({ type: z.literal('resources.move'), instanceId: id.nullable(), packId: z.string().regex(/^[0-9a-f]{64}$/), dir: z.union([z.literal(1), z.literal(-1)]) }),
  /** manual looks for mod blocks without model files: texture groups (suggestions) + previews + saved assignments;
   *  blocks = mod block states the page has seen: their automatic matches (modMatch.ts) are returned too */
  z.object({ type: z.literal('resources.looks'), instanceId: id.nullable(), blocks: z.array(z.tuple([lookBlock, z.number().int().min(0).max(15)])).max(600).optional() }),
  z.object({ type: z.literal('resources.looks.set'), block: lookBlock, meta: lookMeta, faces: lookFaces }),
  z.object({ type: z.literal('resources.looks.delete'), block: lookBlock, meta: lookMeta }),
  /** automatic name/texture matching of mod entries: on/off for all, or off/on for one block + metadata (null = all) */
  z.object({ type: z.literal('resources.auto.enabled'), enabled: z.boolean() }),
  /** manual inventory icons for mod items: saved assignments, the library's textures (item textures first), previews of
   *  the assigned ones + `preview`, and suggestions for `item` */
  z.object({ type: z.literal('resources.itemLooks'), instanceId: id.nullable(), item: z.object({ reg: lookBlock, name: z.string().max(160) }).optional(), preview: z.array(texKey).max(40).optional() }),
  z.object({ type: z.literal('resources.itemLooks.set'), item: lookBlock, meta: z.number().int().min(0).max(32767).nullable(), tex: texKey }),
  z.object({ type: z.literal('resources.itemLooks.delete'), item: lookBlock, meta: z.number().int().min(0).max(32767).nullable() }),
  z.object({ type: z.literal('resources.auto.off'), block: lookBlock, meta: lookMeta, off: z.boolean() }),
  z.object({ type: z.literal('resources.i18n.sync'), instanceId: id.nullable().default(null), version: z.enum(['auto', '1.7.10', '1.12.2', '1.20.1']).default('auto'), forceRefresh: z.boolean().default(false) }),
  z.object({ type: z.literal('resources.i18n.config'), excludeMods: z.array(z.string().max(64)).max(200).optional(), customMirror: z.string().max(300).nullable().optional() }),
  z.object({ type: z.literal('resources.i18n.clearCache') }),
  z.object({ type: z.literal('account.msa.start') }),
  z.object({ type: z.literal('account.job.cancel'), jobId: z.string().regex(/^job_[0-9a-f]{10}$/) }),
  z.object({ type: z.literal('account.site.resolve'), url: z.string().min(1).max(500) }),
  z.object({ type: z.literal('account.site.login'), root: z.string().min(1).max(500), login: z.string().min(1).max(120), password: z.string().min(1).max(200) }),
  z.object({ type: z.literal('account.site.select'), jobId: z.string().regex(/^job_[0-9a-f]{10}$/), profileId: z.string().regex(/^[0-9a-f]{32}$/) }),
  z.object({ type: z.literal('account.remove'), accountId: z.string().regex(/^acc_[0-9a-f]{10}$/) }),
  z.object({ type: z.literal('settings.set'), renderMode: z.enum(['fluid', 'locked']), viewDistance: z.number().int().min(2).max(12), worldView: z.boolean().optional() }),
  z.object({ type: z.literal('mcp.unlock'), instanceId: id }),
  z.object({ type: z.literal('mcp.lock'), instanceId: id, detail: z.string().max(120).optional() }),
  z.object({ type: z.literal('mcp.activity.clear'), instanceId: id }),
  z.object({ type: z.literal('mcp.sessions.close') }),
  z.object({ type: z.literal('mcp.resync.set'), instanceId: id, allowResyncClick: z.boolean() }),
  z.object({ type: z.literal('mcp.help.respond'), instanceId: id, helpId: id, decision: z.enum(['approve', 'deny', 'done']), note: z.string().max(200).optional() }),
  z.object({
    type: z.literal('mcp.knowledge.set'),
    instanceId: id,
    key: z.string().min(1).max(300),
    reg: z.string().min(1).max(128),
    meta: z.number().int().min(0).max(15).nullable().optional(),
    note: z.string().max(400).optional(),
    noDig: z.boolean().optional(),
    wrenchOnly: z.boolean().optional(),
    slotRoles: z.record(z.string().max(120)).optional(),
  }),
]);

export const clientEnvelope = z.object({
  v: z.literal(PROTOCOL_VERSION),
  rid: z.string().max(40).optional(),
  msg: clientMessage,
});
export type ClientMessage = z.infer<typeof clientMessage>;
export type ClientEnvelope = z.infer<typeof clientEnvelope>;

export { itemSpecSchema };

// ---------------- server -> client ----------------
export interface ChunkSectionWire {
  y: number;
  /** Base64 of 4096 state keys, index = (y*16+z)*16+x. */
  data: string;
  /** Omitted for Uint16Array. Wide sections carry Uint32Array keys. */
  bits?: 32;
}

export interface StepRuntime {
  status: 'pending' | 'running' | 'waiting' | 'done' | 'failed' | 'skipped';
  target?: number;
  confirmed?: number;
  detail?: string;
  wait?: string;
  deadline?: number;
}

export interface TaskRuntimeView {
  instanceId: string;
  taskId: string | null;
  taskName: string | null;
  status: TaskStatus;
  currentStepId: string | null;
  message: string | null;
  needsUserAck: boolean;
  stepStates: Record<string, StepRuntime>;
  vars: Record<string, number | string>;
  breakpoints: string[];
  eventActive: string | null;
  itemDelta: { label: string; delta: number }[];
  startedAt: number | null;
  queue: { taskIds: string[]; position: number };
  schedules: { id: string; taskId: string; kind: 'once' | 'daily'; at: string; enabled: boolean; nextRun: string | null; lastNote: string | null }[];
}

export interface LogEntry {
  t: number;
  level: 'info' | 'warn' | 'error';
  instanceId: string | null;
  area: string;
  msg: string;
}

export interface ItemSearchResult {
  id: number;
  damage: number | null;
  name: string;
  registry: string;
  source: 'vanilla' | 'server-seen' | 'forge-registry' | 'resource';
  availability: 'known-on-server' | 'unknown';
  /** inventory icon key (ResourcesView.icons) */
  icon?: string;
}

/** one entry of a creative inventory tab (items.creative) */
export interface CreativeItemView {
  id: number;
  damage: number;
  name: string;
  registry: string;
  /** maximum stack size */
  stack: number;
  icon?: string;
  /** mod variant named by a guess (automatic matching) */
  guess?: boolean;
}
export interface CreativeTabView {
  /** buildingBlocks, decorations, redstone, transportation, misc, food, tools, combat, brewing, materials, search, inventory */
  id: string;
  name: string;
  icon?: string;
  items: CreativeItemView[];
}

export type ServerMessage =
  | { type: 'hello.ok'; protocol: number; serverVersion: string; mode: string; clientId: string; timezone: string; resourceRoots: string[]; mcp?: McpServerInfo }
  | { type: 'ack'; rid: string; ok: boolean; error?: string; data?: unknown }
  | { type: 'instances'; list: InstanceSummary[] }
  | { type: 'instance'; summary: InstanceSummary }
  | { type: 'world.reset'; instanceId: string; dimension: number; reason: string; minY?: number; worldHeight?: number; isFlattened?: boolean }
  | { type: 'chunk'; instanceId: string; x: number; z: number; sections: ChunkSectionWire[]; full: boolean }
  | { type: 'chunk.unload'; instanceId: string; x: number; z: number }
  | { type: 'blocks'; instanceId: string; changes: [number, number, number, number][] }
  | { type: 'player'; instanceId: string; p: PlayerView }
  | { type: 'entities'; instanceId: string; upsert: EntityView[]; remove: number[] }
  | { type: 'inventory'; instanceId: string; inv: InventoryView | null }
  | { type: 'targets'; instanceId: string; list: Target[] }
  | { type: 'tasks'; list: import('./task.js').Task[] }
  | { type: 'task.runtime'; rt: TaskRuntimeView }
  | { type: 'log'; entries: LogEntry[] }
  | { type: 'diag'; instanceId: string | null; data: Record<string, number | string> }
  | { type: 'blockinfo'; instanceId?: string; states: Record<number, BlockInfoWire> }
  | { type: 'resources'; view: ResourcesView }
  /** chat lines of one instance: reset = full history (subscribe), otherwise appended */
  | { type: 'chat'; instanceId: string; lines: import('./types.js').ChatLine[]; reset?: boolean }
  | { type: 'actionbar'; instanceId: string; text: string; segs: import('./types.js').ChatSeg[] }
  /** saved login accounts + running sign-ins (no tokens) */
  | { type: 'accounts'; list: import('./types.js').AccountView[]; jobs: import('./types.js').AccountJobView[] }
  /** MCP control lock & human-help queue state for an instance */
  | { type: 'mcp.state'; state: McpStateView }
  /** Active Streamable HTTP MCP session count across the backend */
  | { type: 'mcp.sessions'; count: number };

export interface BlockInfoWire {
  name: string;
  /** registry name ("stone", "mod:machine") */
  reg: string;
  collision: 'full' | 'none' | 'partial' | 'unknown';
  /** mod blocks: 'assumed' = full cube by default, 'user' = marked by the user */
  csrc?: 'assumed' | 'user';
  color: string;
  /** real look from imported resources: resource-atlas tile per face (down, up, north, south, west, east), -1 = none */
  faces?: number[];
  /** how the real look was chosen: 'state' = meta decoded by a checked mapping, 'default' = mapping unknown, drawn in the
   *  default state (facing/burning may differ from the server), 'shape' = the model is not a full cube: its textures are
   *  approximated (geometry comes from `boxes` when present), 'auto' = textures found by automatic matching of names */
  look?: 'state' | 'default' | 'shape' | 'auto';
  /** name and/or look of a mod block from automatic matching: 'match' = by name, 'guess' = metadata variant by lang-file
   *  order (shown as a guess; the user can correct or switch it off) */
  auto?: 'match' | 'guess';
  /** the real look has partly transparent pixels (stained glass, ice, portal): drawn blended, never alpha-cut */
  translucent?: boolean;
  /** collision === 'partial': the state's collision boxes [x0,y0,z0,x1,y1,z1] (block space), drawn instead of a full cube */
  boxes?: number[][];
}

export interface ResourcePackView {
  id: string;
  name: string;
  bytes: number;
  storedBytes: number;
  importedAt: number;
  source: string;
  textures: number;
  blocks: number;
  langEntries: number;
  errors: string[];
  /** how many lists use this pack (shared list + instance lists) */
  usedBy: number;
  /** true for lang-only packs (no textures/models/gui) */
  langOnly?: boolean;
  /** metadata if generated by CFPA community localization sync */
  i18nManaged?: { targetVersion: string; md5?: string; domains: number };
}

/** What the page shows about resources for the instance it is viewing (null = none selected -> shared list). */
export interface ResourcesView {
  instanceId: string | null;
  /** shared = uses the shared list; isolated = uses its own list */
  mode: 'shared' | 'isolated';
  /** effective list, HIGHEST priority first */
  packs: ResourcePackView[];
  /** size of the shared list (to explain what "copy from shared" copies) */
  sharedCount: number;
  stats: { textures: number; blocks: number; textured: number; stateMapped: number; langEntries: number; gui: number; vanillaZh?: boolean; itemTextures?: number; itemsOld?: number; autoMatch?: boolean; matchOld?: number; blockMatchHit?: number; blockMatchTotal?: number; itemMatchHit?: number; itemMatchTotal?: number };
  /** real textures: load `url` (relative, versioned) */
  atlas?: { version: number; tiles: number; limit?: number; cols: number; rows: number; url: string };
  /** machine window textures: url = base + '&t=' + encodeURIComponent(key); oldFormatPacks = packs imported before GUI textures were kept */
  gui?: { base: string; textures: string[]; oldFormatPacks: number };
  /** default player skin from an imported client jar (64x64), for the player model; absent = built-in colours */
  skin?: string;
  /** inventory icons: url = base + '&k=' + encodeURIComponent(ItemStack.icon) (32x32 PNG) */
  icons?: { base: string };
  /** built-in packs below the list (vanilla assets shipped with the project), e.g. ["vanilla-1.7.10", "vanilla-1.12.2"] */
  builtin?: string[];
  /** last import job (any list) */
  job: { status: 'idle' | 'running' | 'done' | 'error'; label: string | null; target: string | null; message: string | null; errors: string[]; at: number };
  /** problems with the saved library (damaged files...) */
  errors: string[];
  /** CFPA community localization settings & local cache summary */
  i18n?: {
    excludeMods: string[];
    customMirror: string | null;
    cacheFiles: number;
    cacheBytes: number;
    cachedVersions: { version: string; bytes: number; checkedAt: number; md5?: string }[];
  };
}

/** accumulator used while parsing one archive (server side) */
export interface ResourceReport {
  status: 'none' | 'running' | 'done' | 'error';
  source: string | null;
  textures: number;
  langEntries: number;
  skipped: number;
  errors: string[];
  /** block name -> average color (hex), used by the renderer as a texture substitute */
  colors: Record<string, string>;
  /** blocks whose colour was found through blockstate -> model -> texture (the rest keep fallback colours) */
  blocks?: number;
}

export type { Vec3 };
