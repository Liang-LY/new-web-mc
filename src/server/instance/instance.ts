import { abortReasonError, ActionError, sleep } from './actions.js';
import { angle, timeOfDay } from './protocol-values.js';
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import zlib from 'node:zlib';
import type { ChatLine, ConnState, EntityView, InstanceConfig, ItemStack, InstanceSummary, MinecraftVersion, MoveBlockReason, PlayerView, Vec3 } from '../../shared/types.js';
import { DEFAULT_MC_VERSION, versionSpecOf } from '../../shared/versions.js';
import { BlockRegistry, ItemRegistry, mobName, objectName } from '../world/blocks.js';
import { mobLook } from '../world/mobMeta.js';
import { World, ChunkParseError } from '../world/world.js';
import { physicsTick, NO_INPUT, type MoveInput, type PhysState } from '../physics/physics.js';
import { bodyDist, findAirPath, findPath } from '../physics/pathfind.js';
import { followFineTick, followTick } from '../physics/follow.js';
import { Inventory } from '../inventory/inventory.js';
import { armorSlotFor, armorTexture } from '../../shared/armor.js';
import { fromWire, itemDurability, nbtHash, type InvSlot } from '../inventory/slots.js';
import { decodeAe2Packet, encodeAe2InventoryAction, encodeAe2TargetItem, type Ae2MeAction } from '../mods/adapters/ae2.js';
import { describeFmlMessage, FmlClientHandshake, parseFmlRuntimeMessage, type ModEntry } from '../forge/fml.js';
import { scanClientModDirectory } from '../forge/client-mods.js';
import { adoptEnabled, applyAdoptedVersions, ModVersionOverrideStore, parseVersionRequirements } from '../forge/mod-version-adopt.js';
import { Fml1710Handshake } from '../forge/fml1710.js';
import { Fml3Handshake, FML3_HOST_SUFFIX, hasFml3PingMarker, parseFml3PingMods } from '../forge/fml3.js';
import { legacyCustomPackets, legacyInbound, legacyOutbound, legacyPayload } from './proto1710.js';
import {
  decodeBrandPayload,
  decodeMultiBlockChange1201,
  dimensionNumberOf,
  modernInbound,
  modernOutbound,
  Proto1201State,
  resolveBlockEntityType1201,
} from './proto1201.js';
import { enableSlotCodec } from './item-slot-codecs.js';
import { logger } from '../diag/log.js';
import { chatSegments, chatText, segText, type LangLookup } from './chat.js';
import { dashedUuid, type Session } from '../auth/accounts.js';
import type { SkinCache } from '../auth/skins.js';
import { decodeTextures } from '../auth/yggdrasil.js';
import { MOJANG_SKIN_DOMAINS } from '../auth/net.js';
import { NeedLogin } from '../auth/microsoft.js';
import { BEACON_CONFIRM, isSystemChannel } from '../inventory/machines.js';
import { parseTradeList } from '../inventory/trades.js';
import { eyesInWater, PlayerStatsTracker } from './stats.js';
import type { ButtonRequest, TxResult } from '../inventory/inventory.js';
import { chatTextForDisplay } from '../../shared/chat-privacy.js';
import { computeModListHash } from '../mcp/knowledge.js';
import { modAdapters, ModStateTracker, type ModBlockResolver } from '../mods/index.js';
import type { BlockInfo } from '../world/blocks.js';

const EMPTY_MOD_ENTRIES: readonly ModEntry[] = Object.freeze([]);
const EMPTY_MOD_ID_SET: ReadonlySet<string> = new Set<string>();

const VANILLA_INTERACTIVE_BLOCKS = new Set([
  'minecraft:chest', 'minecraft:trapped_chest', 'minecraft:ender_chest',
  'minecraft:furnace', 'minecraft:lit_furnace', 'minecraft:crafting_table',
  'minecraft:anvil', 'minecraft:enchanting_table', 'minecraft:brewing_stand',
  'minecraft:hopper', 'minecraft:dispenser', 'minecraft:dropper', 'minecraft:beacon',
  'minecraft:lever', 'minecraft:stone_button', 'minecraft:wooden_button',
  'minecraft:trapdoor', 'minecraft:wooden_door', 'minecraft:spruce_door', 'minecraft:birch_door',
  'minecraft:jungle_door', 'minecraft:acacia_door', 'minecraft:dark_oak_door',
  'minecraft:fence_gate', 'minecraft:spruce_fence_gate', 'minecraft:birch_fence_gate',
  'minecraft:jungle_fence_gate', 'minecraft:acacia_fence_gate', 'minecraft:dark_oak_fence_gate',
  'minecraft:unpowered_repeater', 'minecraft:powered_repeater',
  'minecraft:unpowered_comparator', 'minecraft:powered_comparator',
  'minecraft:bed', 'minecraft:jukebox', 'minecraft:noteblock', 'minecraft:daylight_detector',
  'minecraft:daylight_detector_inverted', 'minecraft:white_shulker_box', 'minecraft:orange_shulker_box',
  'minecraft:magenta_shulker_box', 'minecraft:light_blue_shulker_box', 'minecraft:yellow_shulker_box',
  'minecraft:lime_shulker_box', 'minecraft:pink_shulker_box', 'minecraft:gray_shulker_box',
  'minecraft:silver_shulker_box', 'minecraft:cyan_shulker_box', 'minecraft:purple_shulker_box',
  'minecraft:blue_shulker_box', 'minecraft:brown_shulker_box', 'minecraft:green_shulker_box',
  'minecraft:red_shulker_box', 'minecraft:black_shulker_box',
]);

// Retain the existing public imports used by tasks and integrations.
export { ActionError, sleep } from './actions.js';
export { timeOfDay } from './protocol-values.js';

const require = createRequire(import.meta.url);
const mc = require('minecraft-protocol');
const nbtParser = require('prismarine-nbt');

export const REACH = 4.5;

/** 按服务器要求改写版本后最多重连重试几次（防止无限循环） */
const MAX_ADOPT_ROUNDS = 3;

/** MC_LOG_SLOT_RAW=1 时打印前若干条原始 slot 报文，用于排查物品 ID 异常 */
let rawSlotLogs = 0;

export interface ManualInputState { forward: boolean; back: boolean; left: boolean; right: boolean; jump: boolean; sneak: boolean; sprint: boolean }

interface EntityRec extends EntityView { lastHitAt?: number }

export class Instance extends EventEmitter {
  conn: ConnState = 'disconnected';
  connDetail = '';
  loadingStage = '';
  client: any = null;
  blocks: BlockRegistry;
  items: ItemRegistry;
  world: World;
  entities = new Map<number, EntityRec>();
  inv: Inventory;
  phys: PhysState = { pos: { x: 0, y: 0, z: 0 }, vel: { x: 0, y: 0, z: 0 }, yaw: 0, pitch: 0, onGround: false, collidedH: false, inWater: false };
  health = 20;
  food = 20;
  /** false until the first update_health of a connection (no damage is derived from the first value) */
  private healthKnown = false;
  /** experience level from the server (null = not received) */
  xpLevel: number | null = null;
  /** world time of day 0..23999 from update_time (null = not received) */
  dayTime: number | null = null;
  /** recent damage taken (drop of health between two update_health packets), newest last, bounded */
  damageLog: { t: number; amount: number }[] = [];
  /** time of the last death (labels the following respawn) */
  private diedAt = 0;
  /** recent chat/system messages, newest last, bounded (kind 'sent' = typed in this program; never an event trigger) */
  chatLog: ChatLine[] = [];
  private chatSeq = 0;
  /** mirror of the vanilla server's chatSpamThresholdCount (+20 per message, -1 per tick, kick above 200) */
  private chatSpam = { v: 0, at: 0 };
  /** latest action-bar text (chat position 2): shown above the hotbar, not part of the chat log */
  actionBar: { t: number; text: string; segs: ChatLine['segs'] } | null = null;
  /** translations from this instance's imported language files (set by the gateway with the resource list) */
  langLookup: LangLookup = null;
  private tabWaiters: ((m: string[], aborted?: boolean) => void)[] = [];
  registeredChannels = new Set<string>();
  seenModChannels = new Set<string>();
  private unregisteredChannels = new Set<string>();
  private channelRegistrationSeen = false;
  private unregisteredChannelsOverflow = false;
  private ae2ClickPending = false;

  private isChannelRevoked(channel: string): boolean {
    return !this.registeredChannels.has(channel) && (this.unregisteredChannels.has(channel) || this.unregisteredChannelsOverflow);
  }

  maySendPluginChannel(channel: string): boolean {
    if (this.registeredChannels.has(channel)) return true;
    if (this.isChannelRevoked(channel)) return false;
    return this.seenModChannels.has(channel) || (!this.channelRegistrationSeen && !this.registeredChannels.size);
  }
  recentModMessages: Array<{ t: number; channel: string; bytes: number; hex: string }> = [];
  /** server position packets received (see PlayerView.lookSeq) */
  lookSeq = 0;
  /** monotonic physics simulation tick counter (each increment = 50ms sim step) */
  physTick = 0;
  gameMode = 0;
  allowFlying = false;
  flyingSpeed = 0.05;
  walkingSpeed = 0.1;
  private abilityFlags = 0;
  /** values behind the vanilla HUD (hearts, food, air, armor, experience) */
  stats = new PlayerStatsTracker();
  private lastEyesInWater = false;
  entityId = -1;
  spawned = false;
  moveBlocked: MoveBlockReason = 'not_spawned';
  moveBlockedDetail = '';
  controlOwner: string | null = null;
  private controlSession: { connId: string; controller: AbortController } | null = null;
  manualInput: ManualInputState = { forward: false, back: false, left: false, right: false, jump: false, sneak: false, sprint: false };
  autoInput: MoveInput | null = null;
  private tickTimer: NodeJS.Timeout | null = null;
  private lastSent = { x: NaN, y: NaN, z: NaN, yaw: NaN, pitch: NaN, ticks: 0 };
  /** Sneak/sprint are server-side player actions, not encoded in position packets. Reset on login/respawn. */
  private sentActions = { sneak: false, sprint: false };
  private manualDisconnect = false;
  private reconnectAttempts = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  /** 服务器按版本拒绝后“按服务器要求改写上报版本”的表；MC_ADOPT_MOD_VERSIONS=off 时关闭 */
  private modVersionStore: ModVersionOverrideStore | null = adoptEnabled() ? new ModVersionOverrideStore() : null;
  /** 本轮被服务器按版本拒绝且已改写版本：重连时不等指数退避 */
  private adoptRetryPending = false;
  private adoptRounds = 0;
  private fml: FmlClientHandshake | Fml1710Handshake | Fml3Handshake | null = null;
  private proto1201 = new Proto1201State();
  forgeInfo: { mods: number; registries: number } | null = null;
  serverBrand = '';
  seenItems = new Map<string, { id: number; damage: number }>();
  targetAirBaseline = new Map<string, number>();
  observedHostileTypes = new Set<string>();
  observedSuspectBlocks = new Set<string>();
  private sneakOverride: boolean | null = null;
  private lastMoveAt = 0;
  private lastMovedTarget: Vec3 | null = null;
  private respawnTimer: NodeJS.Timeout | null = null;
  private openOriginTimer: NodeJS.Timeout | null = null;
  diag = { packetsIn: 0, packetErrors: 0, chunkErrors: 0, lastError: '' };
  /** 最近收到的包名（环形，MC_LOG_PACKETS=1 时在断开时打印，用于排查掉线） */
  private recentPackets: string[] = [];
  /** 是否收到过玩家背包（window 0）的整包同步；以及上次打印“等待背包同步”的时间 */
  private sawPlayerWindowItems = false;
  private lastInvWaitLog = 0;
  /** 出生时刻、玩家背包增量槽位条数、是否已提示过“背包只有增量数据” */
  private spawnedAt = 0;
  private playerSlotUpdates = 0;
  private invPartialWarned = false;
  /** 每个包名收到的次数（MC_LOG_PACKETS=1 时在断开时打印，用于确认某类包到底有没有来） */
  private packetCounts = new Map<string, number>();
  onTakeover: ((reason: string) => void) | null = null;
  /** login with a saved account (set by the manager): credentials per connect, skins, account label */
  sessionProvider: ((accountId: string) => Promise<Session>) | null = null;
  skins: SkinCache | null = null;
  labelFor: ((accountId: string) => string | null) | null = null;
  session: Session | null = null;
  /** server player list (player_info): uuid (no dashes) -> name + skin */
  playerList = new Map<string, { name: string; skinUrl?: string; skin?: string; slim: boolean }>();
  selfUuid = '';
  /** the server refused the login (online-mode verification failed): no automatic reconnect */
  private loginRefused = false;
  selfSkin: { id: string; slim: boolean } | null = null;
  readonly modState = new ModStateTracker(modAdapters);
  private connGen = 0;
  private connectingNow = false;
  private cachedModSource: readonly ModEntry[] | null = null;
  private cachedModLen = -1;
  private cachedModIdSet: ReadonlySet<string> | null = null;
  private cachedModHash: string | null = null;

  constructor(public config: InstanceConfig) {
    super();
    this.blocks = new BlockRegistry(this.mcVersion);
    this.items = new ItemRegistry(this.mcVersion);
    this.blocks.setOverrides(config.collisionOverrides ?? {});
    this.world = new World(0, this.blocks);
    this.inv = new Inventory(
      (name, data) => this.send(name, data),
      (id, dmg) => this.items.info(id, dmg).stackSize,
      (id, dmg) => this.items.info(id, dmg).displayName,
      this.mcVersion,
    );
    this.inv.allowResyncClick = config.allowResyncClick !== false;
    this.inv.on('changed', () => this.emit('inventory'));
    this.inv.iconOf = (id, dmg) => this.items.icon(id, dmg);
    this.inv.guessOf = (id, dmg) => !!this.items.info(id, dmg).guess;
    this.inv.durabilityOf = (s) => itemDurability(s, this.items.info(s.id), this.mcVersion);
    this.inv.armorSlotOf = (id) => armorSlotFor(this.items.info(id).name, this.mcVersion);
    this.inv.armorLookOf = (id) => armorTexture(this.items.info(id).name);
    this.inv.isBlockOf = (id) => this.items.isBlock(this.items.info(id).name);
    this.inv.machineEnv = {
      itemReg: (id) => this.items.info(id).name,
      blockReg: (o) => {
        if (!o) return null;
        const st = this.world.getState(o.x, o.y, o.z);
        return st === undefined ? null : this.blocks.info(st).name;
      },
      xpLevel: () => this.xpLevel,
      creative: () => this.gameMode === 1,
    };
    this.bindWorld();
  }

  get mcVersion(): MinecraftVersion { return this.config.mcVersion ?? DEFAULT_MC_VERSION; }
  get serverId() { return `${this.config.host}:${this.config.port}`; }
  fmlMods(): readonly ModEntry[] { return this.fml?.serverMods ?? EMPTY_MOD_ENTRIES; }
  loadedModIdSet(): ReadonlySet<string> {
    const mods = this.fmlMods();
    if (this.cachedModIdSet && this.cachedModSource === mods && this.cachedModLen === mods.length) {
      return this.cachedModIdSet;
    }
    this.cachedModSource = mods;
    this.cachedModLen = mods.length;
    this.cachedModHash = null;
    this.cachedModIdSet = mods.length ? new Set(mods.map((m) => m.modid.toLowerCase())) : EMPTY_MOD_ID_SET;
    return this.cachedModIdSet;
  }
  modListHash(): string {
    return computeModListHash(this.fmlMods());
  }
  modBlockResolver(): ModBlockResolver { return { getBlockInfo: (pos) => this.world.getInfo(pos.x, pos.y, pos.z) }; }
  eyeHeight(sneaking = false): number {
    if (!sneaking) return 1.62;
    return versionSpecOf(this.mcVersion).isFlattened ? 1.27 : 1.54;
  }
  private isLikelyInteractiveBlock(pos: Vec3, info?: BlockInfo | null): boolean {
    if (this.world.hasBlockEntity(pos.x, pos.y, pos.z) || this.world.isKnownTeBlock(pos.x, pos.y, pos.z)) return true;
    const raw = info?.name ?? '';
    const reg = raw.includes(':') ? raw : `minecraft:${raw}`;
    if (!reg.startsWith('minecraft:')) return true;
    return VANILLA_INTERACTIVE_BLOCKS.has(reg);
  }
  isSneaking(): boolean {
    if (this.sneakOverride !== null) return this.sneakOverride;
    return this.controlOwner ? this.manualInput.sneak : !!this.autoInput?.sneak;
  }

  /** A saved instance can switch versions ONLY while disconnected. Rebuild all version-bound data. */
  reconfigure(next: InstanceConfig) {
    if (this.client) throw new Error('请先断开连接再修改配置');
    const prev = this.mcVersion;
    this.config = next;
    this.inv.allowResyncClick = next.allowResyncClick !== false;
    if (prev !== this.mcVersion) {
      this.refreshRegistries();
      this.inv.mcVersion = this.mcVersion;
      this.inv.reset('游戏版本已切换');
      this.emit('world.reset', 0, '游戏版本已切换');
    } else this.blocks.setOverrides(next.collisionOverrides ?? {});
  }

  /** Forge ID maps belong to a single server connection; never reuse them after a reconnect. */
  private refreshRegistries() {
    // the display names AND the inventory icons of the resource list carry over (round 28: only the names did, so
    // after a reconnect items had no icons until the next resource change)
    const { names, icons } = this.items;
    const prevInferred = this.blocks.getInferredCollisions();
    this.blocks = new BlockRegistry(this.mcVersion);
    this.blocks.setOverrides(this.config.collisionOverrides ?? {});
    if (prevInferred !== undefined) this.blocks.setInferredCollisions(prevInferred);
    this.items = new ItemRegistry(this.mcVersion);
    this.items.names = names;
    this.items.icons = icons;
    this.world = new World(0, this.blocks);
    this.bindWorld();
    this.fml = null;
    this.cachedModSource = null;
    this.cachedModLen = -1;
    this.cachedModIdSet = null;
    this.cachedModHash = null;
    this.proto1201 = new Proto1201State();
    this.forgeInfo = null;
    this.seenItems.clear();
    this.registeredChannels.clear();
    this.unregisteredChannels.clear();
    this.channelRegistrationSeen = false;
    this.unregisteredChannelsOverflow = false;
    this.seenModChannels.clear();
    this.recentModMessages = [];
    this.allowFlying = false;
    this.flyingSpeed = 0.05;
    this.walkingSpeed = 0.1;
    this.abilityFlags = 0;
    this.phys.flying = false;
    this.phys.flyingSpeed = 0.05;
    this.physTick = 0;
    this.emit('blockinfo.reset');
  }

  private bindWorld() {
    this.world.on('chunk', (x: number, z: number, _col?: unknown, full?: boolean) => {
      if (full) this.modState.deleteChunk(this.world.dimension, x, z);
      this.emit('chunk', x, z);
    });
    this.world.on('unload', (x: number, z: number) => {
      this.modState.deleteChunk(this.world.dimension, x, z);
      this.emit('unload', x, z);
    });
    this.world.on('blocks', (c: [number, number, number, number][]) => this.emit('blocks', c));
    this.world.on('blockentity', (x: number, y: number, z: number, rec: unknown) => this.emit('blockentity', x, y, z, rec));
  }

  private setConn(s: ConnState, detail = '') {
    this.conn = s;
    this.connDetail = detail;
    logger.info('conn', `${s}${detail ? ' - ' + detail : ''}`, this.config.id);
    this.emit('summary');
  }

  summary(taskInfo: InstanceSummary['task']): InstanceSummary {
    return {
      id: this.config.id, config: this.config, conn: this.conn, connDetail: this.connDetail, loadingStage: this.loadingStage,
      player: this.spawned ? this.playerView() : null, task: taskInfo, controlOwner: this.controlOwner,
      serverBrand: this.serverBrand, forge: this.forgeInfo,
      login: this.config.auth === 'account' ? (this.session?.label ?? (this.config.accountId ? this.labelFor?.(this.config.accountId) : null) ?? '账号（已删除）') : null,
    };
  }

  /** an item worn/held by another player: name, icon and the vanilla armor texture (3D model) */
  private equipView(it: InvSlot): ItemStack | null {
    if (!it) return null;
    const icon = this.items.icon(it.id, it.damage);
    const armor = armorTexture(this.items.info(it.id).name);
    return { id: it.id, count: it.count, damage: it.damage, nbtHash: it.nbtHash, name: this.items.info(it.id, it.damage).displayName, ...(icon ? { icon } : {}), ...(armor ? { armor } : {}) };
  }

  playerView(): PlayerView {
    return {
      pos: { ...this.phys.pos }, yaw: this.phys.yaw, pitch: this.phys.pitch, onGround: this.phys.onGround,
      health: this.health, food: this.food, dimension: this.world.dimension, gameMode: this.gameMode,
      allowFlying: this.allowFlying, flying: !!this.phys.flying, flyingSpeed: this.flyingSpeed,
      physTick: this.physTick,
      moveBlocked: this.moveBlocked, moveBlockedDetail: this.moveBlockedDetail, lookSeq: this.lookSeq,
      stats: this.stats.view(this.spawned && eyesInWater(this.world, this.phys.pos, this.isSneaking(), this.eyeHeight(this.isSneaking()))),
      ...(this.selfSkin ? { skin: this.selfSkin.id, slim: this.selfSkin.slim } : {}),
    };
  }

  private applyGameModeFlightDefaults(gm: number) {
    if (gm === 1 || gm === 3) {
      this.allowFlying = true;
      this.abilityFlags |= 0x04;
      if (gm === 3) {
        this.phys.flying = true;
        this.abilityFlags |= 0x02;
      }
    } else {
      this.allowFlying = false;
      this.phys.flying = false;
      this.abilityFlags &= ~(0x04 | 0x02);
    }
  }

  setFlying(want: boolean): boolean {
    if (want && !this.allowFlying) return false;
    const next = want && this.allowFlying;
    if (next === !!this.phys.flying) return next;
    this.phys.flying = next;
    if (next) {
      this.phys.onGround = false;
      if (this.phys.vel.y < 0) this.phys.vel.y = 0;
    }
    this.abilityFlags = (this.abilityFlags & ~0x02) | (next ? 0x02 : 0);
    this.send('abilities', { flags: this.abilityFlags, flyingSpeed: this.flyingSpeed, walkingSpeed: this.walkingSpeed });
    this.emit('player');
    return next;
  }

  send(name: string, data: Record<string, unknown>) {
    if (!this.client || this.conn === 'disconnected' || this.conn === 'lost' || this.conn === 'error') return false;
    try {
      const spec = versionSpecOf(this.mcVersion);
      const wire = spec.forgeHandshake === 'fml1710'
        ? legacyOutbound(name, data, this.entityId, this.inv.player[36 + this.inv.heldSlot] ?? null, this.isSneaking())
        : spec.isFlattened
          ? modernOutbound(name, data, { state: this.proto1201, sneaking: this.isSneaking(), hasSequence: spec.hasBlockActionSequence })
          : { name, data };
      if (!wire) return true;
      this.client.write(wire.name, wire.data);
      return true;
    } catch (e) {
      logger.error('proto', `发送 ${name} 失败: ${(e as Error).message}`, this.config.id);
      return false;
    }
  }

  // ------------------------------------------------------------------ lifecycle
  async connect() {
    if (this.client || this.connectingNow) return;
    this.connectingNow = true;
    try { await this.connectNow(); } finally { this.connectingNow = false; }
  }

  private async connectNow() {
    this.manualDisconnect = false;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    this.connGen++;
    this.session = null;
    if (this.config.auth === 'account') {
      this.setConn('connecting', '获取登录凭据');
      try {
        if (!this.sessionProvider || !this.config.accountId) throw new Error('没有可用的登录账号');
        this.session = await this.sessionProvider(this.config.accountId);
      } catch (e) {
        const msg = (e as Error).message;
        this.setConn('error', `登录失败：${msg}`);
        // expired/invalid login: reconnecting cannot help until the user signs in again
        if (!(e instanceof NeedLogin) && !/重新(输入密码)?登录|已被删除|没有可用/.test(msg)) this.scheduleReconnect();
        return;
      }
      if (this.manualDisconnect) return;
    }
    this.setConn('connecting', `${this.config.host}:${this.config.port}`);
    let mods: ModEntry[] = [];
    const spec = versionSpecOf(this.mcVersion);
    if (this.config.adapter === 'forge') {
      const localModPath = spec.supportsLocalForgeMods ? this.config.forgeModsPath?.trim() : '';
      if (localModPath) {
        try {
          const scan = await scanClientModDirectory(localModPath, this.mcVersion);
          mods = scan.mods;
          if (scan.fromCache) logger.info('forge', `客户端 Mods 目录未变化，复用上次扫描结果（跳过 ${scan.jarsScanned} 个 JAR 的解包）`, this.config.id);
          logger.info('forge', `从${scan.source === 'runtime-log' ? '客户端最新运行时日志' : '本地客户端 Mod 元数据'}加载 ${mods.length} 个 ModID；扫描 ${scan.jarsScanned} 个 JAR，缺少元数据 ${scan.jarsWithoutMetadata}，无效 ${scan.invalidJars}，占位/空版本 ${scan.placeholderVersions}`, this.config.id);
          if (scan.source !== 'runtime-log' && (scan.jarsWithoutMetadata || scan.invalidJars || scan.placeholderVersions)) {
            logger.warn('forge', '客户端 JAR 元数据不完整；FML 运行时 ModList 可能还包含缺失项或真实版本与 JAR 元数据不同。', this.config.id);
          }
        } catch (e) {
          this.setConn('error', `读取客户端 Mods 失败：${(e as Error).message}`);
          return;
        }
      }
      let res: any = null;
      try {
        res = await mc.ping({ host: this.config.host, port: this.config.port, version: this.mcVersion });
      } catch (e) {
        if (this.manualDisconnect) return;
        if (!mods.length) {
          this.setConn('error', `Forge 探测失败: ${(e as Error).message}`);
          this.scheduleReconnect();
          return;
        }
        logger.warn('forge', `状态 ping 失败，继续用本地客户端 ModList；实际协议/登录仍由后续握手确认。${(e as Error).message}`, this.config.id);
      }
      if (this.manualDisconnect) return;
      // Reject a known mismatch BEFORE login (a ping advertising FML alone is not compatibility).
      const protocol: unknown = res?.version?.protocol;
      const expected = spec.protocol;
      if (typeof protocol === 'number' && Number.isInteger(protocol) && protocol >= 0 && protocol !== expected) {
        const name = String(res?.version?.name ?? '未知版本').slice(0, 60);
        this.setConn('error', `版本不兼容：服务器 ${name}（协议 ${protocol}），此实例选择 ${this.mcVersion}（协议 ${expected}）；未尝试登录，请在实例设置中选择正确版本。`);
        return;
      }
      if (!mods.length) {
        mods = spec.forgeHandshake === 'fml3'
          ? parseFml3PingMods(res)
          : (Array.isArray(res?.modinfo?.modList) ? res.modinfo.modList : []);
      }
      const hasFml3Ping = spec.forgeHandshake === 'fml3' && hasFml3PingMarker(res);
      if (!hasFml3Ping && (!Array.isArray(mods) || mods.length === 0)) {
        this.setConn('error', 'Forge 探测失败：服务器状态 ping 没有 FML modList / forgeData。请在实例设置中指定可进入该服的客户端 Mods 目录。');
        this.scheduleReconnect();
        return;
      }
    }
    if (this.manualDisconnect) return;
    if (mods.length && this.modVersionStore) {
      const { mods: patched, applied } = applyAdoptedVersions(mods, this.modVersionStore.get(this.config.id));
      mods = patched;
      for (const a of applied) logger.warn('forge', `按服务器要求改写上报版本：${a.modid} ${a.from} → ${a.to}（只改握手报文，不改 jar）`, this.config.id);
    }
    this.refreshRegistries();
    this.inv.reset('重新连接');
    const s = this.session;
    const forgeSuffix = spec.forgeHandshake === 'fml3' ? FML3_HOST_SUFFIX : FmlClientHandshake.hostSuffix;
    const client = mc.createClient({
      host: this.config.host, port: this.config.port, username: s ? s.name : this.config.username, version: this.mcVersion,
      // account: our own credentials (token obtained above); the server's encryption request is answered with a
      // session "join" at the account's session server (Mojang for Microsoft accounts, the skin site otherwise)
      auth: s ? (c: any, o: any) => {
        c.username = s.name;
        c.uuid = dashedUuid(s.uuid);
        c.session = { accessToken: s.accessToken, selectedProfile: { id: s.uuid, name: s.name } };
        o.accessToken = s.accessToken;
        o.haveCredentials = true;
        o.connect(c);
      } : 'offline',
      ...(s?.sessionServer ? { sessionServer: s.sessionServer } : {}),
      fakeHost: this.config.adapter === 'forge' ? `${this.config.host}${forgeSuffix}` : undefined,
      ...(spec.forgeHandshake === 'fml1710' ? { customPackets: legacyCustomPackets } : {}),
      hideErrors: true, keepAlive: true, closeTimeout: 30000,
      // 大型 mod 包在进服后会推大量 custom_payload（mod 私有同步），这段时间里 keep_alive
      // 可能几十秒才被处理一次；默认 30 秒看门狗会误判掉线，这里放宽到 120 秒。
      checkTimeoutInterval: 120000,
    });
    this.selfUuid = s ? s.uuid : String(client.uuid ?? '').replace(/-/g, '').toLowerCase();
    this.client = client;
    this.fml = this.config.adapter === 'forge'
      ? (spec.forgeHandshake === 'fml3' ? new Fml3Handshake(mods) : spec.forgeHandshake === 'fml1710' ? new Fml1710Handshake(mods) : new FmlClientHandshake(mods))
      : null;
    if (this.fml instanceof Fml3Handshake) {
      const fml3 = this.fml;
      client.removeAllListeners('login_plugin_request');
      client.on('login_plugin_request', (req: any) => {
        try {
          const r = fml3.handleLoginPluginRequest(req.channel, Buffer.isBuffer(req.data) ? req.data : Buffer.from(req.data ?? []));
          for (const ev of r.events) {
            if (ev.kind === 'registry') {
              if (ev.name === 'minecraft:blocks') { this.blocks.setForgeBlocks(ev.ids); this.items.setForgeBlockNames(ev.ids.values()); }
              if (ev.name === 'minecraft:items') this.items.setForgeItems(ev.ids);
            } else if (ev.kind === 'error') {
              logger.warn('forge', ev.message, this.config.id);
            }
          }
          client.write('login_plugin_response', {
            messageId: req.messageId,
            ...(r.handled && r.response ? { data: r.response } : {}),
          });
        } catch (e) {
          logger.warn('forge', `FML3 login_plugin_request 处理出错: ${(e as Error).message}`, this.config.id);
          try { client.write('login_plugin_response', { messageId: req.messageId }); } catch { /* ignore */ }
        }
      });
    }
    client.on('connect', () => this.setConn('handshaking', this.fml ? '登录 + FML握手' : '登录'));
    const logPackets = process.env.MC_LOG_PACKETS === '1';
    // 心跳日志：每 15 秒报告一次收到的包总数与最后几个包名，掉线时便于判断是谁先停的
    if (logPackets) {
      let lastCount = 0;
      const beat = setInterval(() => {
        const delta = this.diag.packetsIn - lastCount;
        lastCount = this.diag.packetsIn;
        if (!this.client) { clearInterval(beat); return; }
        const c = (n: string) => this.packetCounts.get(n) ?? 0;
        logger.info('proto', `心跳: 15s 内收到 ${delta} 个包，累计 ${this.diag.packetsIn}；window_items=${c('window_items')} set_slot=${c('set_slot')} map_chunk=${c('map_chunk') + c('map_chunk_bulk')} keep_alive=${c('keep_alive')} respawn=${c('respawn')}；最近: ${this.recentPackets.slice(-3).join(',')}`, this.config.id);
      }, 15000);
      beat.unref?.();
      client.on('end', () => clearInterval(beat));
      client.on('close', () => clearInterval(beat));
    }
    client.on('error', (e: any) => this.onProtoError(e));
    client.on('end', (reason: string) => this.onEnd(reason));
    client.on('kick_disconnect', (p: any) => this.onKick(p.reason));
    client.on('disconnect', (p: any) => this.onKick(p.reason));
    client.on('packet', (data: any, meta: any) => {
      this.diag.packetsIn++;
      if (logPackets) {
        this.packetCounts.set(meta.name, (this.packetCounts.get(meta.name) ?? 0) + 1);
        this.recentPackets.push(meta.name);
        if (this.recentPackets.length > 24) this.recentPackets.shift();
      }
      try { this.onPacket(meta.name, data); } catch (e) {
        this.diag.packetErrors++;
        this.diag.lastError = `${meta.name}: ${(e as Error).message}`;
        logger.warn('proto', `处理 ${meta.name} 出错: ${(e as Error).message}`, this.config.id);
      }
    });
  }

  disconnect(manual = true) {
    this.manualDisconnect = manual;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    this.adoptRounds = 0;
    const c = this.client;
    // like the vanilla client leaving with the inventory open: the 2x2 crafting grid goes back into the inventory
    // first (a server drops grid items of a player who logs out with them still in the grid)
    if (c && this.spawned) { try { this.inv.closeBackpack(false); } catch { /* ignore */ } }
    if (c) { try { c.end('disconnect'); } catch { /* ignore */ } }
    this.teardown(manual ? 'disconnected' : 'lost', manual ? '用户断开' : '');
  }

  private teardown(state: ConnState, detail: string) {
    if (process.env.MC_LOG_PACKETS === '1' && this.packetCounts.size) {
      const top = [...this.packetCounts].sort((a, b) => b[1] - a[1]).map(([n, c]) => `${n}=${c}`).join(', ');
      logger.warn('proto', `本次连接收到的包统计: ${top}`, this.config.id);
    }
    this.packetCounts.clear();
    if (this.tickTimer) { clearInterval(this.tickTimer); this.tickTimer = null; }
    if (this.respawnTimer) { clearTimeout(this.respawnTimer); this.respawnTimer = null; }
    if (this.openOriginTimer) { clearTimeout(this.openOriginTimer); this.openOriginTimer = null; }
    this.pendingOpenOrigin = null;
    for (const rejectWaiter of this.tabWaiters.splice(0)) rejectWaiter([], true);
    if (this.client) { this.client.removeAllListeners(); try { this.client.on('error', () => {}); } catch { /* */ } }
    this.client = null;
    this.spawned = false;
    this.spawnedAt = 0;
    this.playerSlotUpdates = 0;
    this.invPartialWarned = false;
    this.sawPlayerWindowItems = false;
    this.moveBlocked = 'not_spawned';
    this.sentActions = { sneak: false, sprint: false };
    this.inv.reset(detail || state);
    this.world.clear();
    this.modState.clear();
    this.entities.clear();
    this.playerList.clear();
    this.selfSkin = null;
    this.forceReleaseControl();
    this.autoInput = null;
    this.emit('world.reset', this.world.dimension, detail || state);
    this.setConn(state, detail);
    this.emit('lost', state, detail);
  }

  private onProtoError(e: any) {
    const msg = String(e?.message ?? e);
    this.diag.packetErrors++;
    // nmp puts the failing field path in e.field, e.g. "play.toClient.packet_window_items.items"
    const where = e?.field ? ` [${e.field}]` : '';
    this.diag.lastError = msg + where;
    logger.error('proto', `协议错误${where}: ${msg}`, this.config.id);
    if (/window_items|set_slot/.test(where)) {
      this.inv.playerNeedsResync = true;
      if (this.inv.open) this.inv.open.needsResync = true;
      this.emit('inventory');
    }
  }

  private onKick(reason: unknown) {
    const text = chatText(reason) || String(reason);
    this.loginRefused = /unverified_username|Failed to verify username|invalid session/i.test(text);
    const hint = !this.loginRefused ? ''
      : this.config.auth === 'offline'
        ? '（服务器开启了正版验证 online-mode，离线登录会被拒绝：请在「设置 → 账号」添加账号，并在实例里选择用账号登录）'
        : '（服务器没能验证这个账号：正版服务器需要微软账号，装了 authlib-injector 的服务器需要同一个皮肤站的账号；也可能是登录已失效）';
    const adoptNote = this.adoptServerVersionRequirements(text);
    this.connDetail = `被服务器断开: ${text}${hint}${adoptNote}`.slice(0, 400);
    logger.warn('conn', this.connDetail, this.config.id);
  }

  /**
   * 服务器按 mod 版本拒绝时（例：Requires version 1.5.5 but client has 1.2），
   * 把上报版本改成服务器要求的值、落盘，并安排一次自动重连重试。
   * 返回给界面看的说明；没有可改的就是空串。
   */
  private adoptServerVersionRequirements(text: string): string {
    if (!this.modVersionStore || !adoptEnabled()) return '';
    const reqs = parseVersionRequirements(text);
    if (!reqs.length) return '';
    const store = this.modVersionStore;
    const changed = reqs.filter((r) => store.set(this.config.id, r.modid, r.required));
    if (!changed.length) return '';
    store.save();
    this.adoptRetryPending = true;
    const list = changed.map((r) => `${r.modid} ${r.actual} → ${r.required}`).join('，');
    logger.warn('forge', `按服务器要求改写上报版本：${list}（只改握手报文，不改 jar 元数据）；将自动重连重试`, this.config.id);
    return `；已按服务器要求把 ${list}，自动重连重试`;
  }

  private onEnd(reason: string) {
    if (!this.client) return;
    if (process.env.MC_LOG_PACKETS === '1') logger.warn('proto', `断开前最后收到的包: ${this.recentPackets.join(', ')}`, this.config.id);
    const detail = this.connDetail.startsWith('被服务器断开') ? this.connDetail : `连接结束: ${reason}`;
    this.teardown(this.manualDisconnect ? 'disconnected' : 'lost', detail);
    // 服务器按版本拒绝：版本已改写，立刻重连重试（不必等指数退避）
    if (this.adoptRetryPending && !this.manualDisconnect) {
      this.adoptRetryPending = false;
      this.loginRefused = false;
      this.scheduleAdoptRetry();
      return;
    }
    // login refused by the server: reconnecting with the same login cannot succeed
    if (!this.manualDisconnect && !this.loginRefused) this.scheduleReconnect();
    this.loginRefused = false;
  }

  /** 改写版本后的快速重连；次数上限 MAX_ADOPT_ROUNDS，超过就停止自动重试。 */
  private scheduleAdoptRetry() {
    if (this.adoptRounds >= MAX_ADOPT_ROUNDS) {
      logger.warn('forge', `按服务器要求改写版本后已重试 ${MAX_ADOPT_ROUNDS} 次仍未通过，停止自动重试`, this.config.id);
      return;
    }
    this.adoptRounds++;
    const delay = 2;
    logger.info('conn', `版本已按服务器要求更新，${delay}s 后第 ${this.adoptRounds}/${MAX_ADOPT_ROUNDS} 次重连重试`, this.config.id);
    this.reconnectTimer = setTimeout(() => { this.reconnectTimer = null; if (!this.manualDisconnect) void this.connect(); }, delay * 1000);
    this.reconnectTimer.unref?.();
  }

  private scheduleReconnect() {
    if (this.manualDisconnect || !this.config.autoReconnect) return;
    if (this.reconnectAttempts >= this.config.reconnectMaxAttempts) {
      logger.warn('conn', `自动重连已达上限 ${this.config.reconnectMaxAttempts} 次，停止重连`, this.config.id);
      return;
    }
    const delay = Math.min(600, this.config.reconnectBaseDelaySec * 2 ** this.reconnectAttempts);
    this.reconnectAttempts++;
    logger.info('conn', `${delay}s 后第 ${this.reconnectAttempts}/${this.config.reconnectMaxAttempts} 次自动重连`, this.config.id);
    this.reconnectTimer = setTimeout(() => { this.reconnectTimer = null; if (!this.manualDisconnect) void this.connect(); }, delay * 1000);
    this.reconnectTimer.unref?.();
  }

  // ------------------------------------------------------------------ packets
  private onPacket(name: string, p: any) {
    const spec = versionSpecOf(this.mcVersion);
    if (spec.forgeHandshake === 'fml1710') {
      const extended = this.fml instanceof Fml1710Handshake && this.fml.extendedBlocks;
      if (name === 'map_chunk' || name === 'map_chunk_bulk') {
        try {
          if (name === 'map_chunk') this.world.applyLegacyChunk(p, this.world.dimension === 0, extended);
          else this.world.applyLegacyBulk(p, extended);
        } catch (e) { this.diag.chunkErrors++; logger.warn('world', (e as Error).message, this.config.id); }
        this.checkReady();
        return;
      }
      if (name === 'custom_payload') p = { ...p, data: legacyPayload(p.data) };
      const normalized = legacyInbound(name, p, extended);
      name = normalized.name;
      p = normalized.data;
    } else if (spec.isFlattened) {
      if (name === 'bundle_delimiter' || name === 'acknowledge_player_digging') return;
      if (name === 'player_remove') {
        for (const raw of Array.isArray(p.players) ? p.players : []) {
          this.playerList.delete(String(raw).replace(/-/g, '').toLowerCase());
        }
        return;
      }
      if (name === 'trade_list') {
        const trades = Array.isArray(p.trades) ? p.trades.map((t: any) => ({
          in1: fromWire(t.inputItem1, 'flattened'),
          in2: t.inputItem2 ? fromWire(t.inputItem2, 'flattened') : null,
          out: fromWire(t.outputItem, 'flattened'),
          disabled: !!t.tradeDisabled,
          uses: typeof t.nbTradeUses === 'number' ? t.nbTradeUses : null,
          maxUses: typeof t.maximumNbTradeUses === 'number' ? t.maximumNbTradeUses : null,
        })) : [];
        if (!this.inv.onTradeList(p.windowId, trades)) {
          logger.warn('inventory', `收到村民交易列表（窗口 ${p.windowId}），但当前没有对应的交易窗口`, this.config.id);
        }
        return;
      }
      if (name === 'map_chunk') {
        try {
          this.world.applyFlattenedChunk(p);
          if (spec.teInChunk && Array.isArray(p.blockEntities)) {
            this.world.setBlockEntitiesForChunk(p.x, p.z, p.blockEntities, true, resolveBlockEntityType1201);
          }
        } catch (e) {
          this.diag.chunkErrors++;
          if (e instanceof ChunkParseError) logger.warn('world', e.message, this.config.id); else throw e;
        }
        this.checkReady();
        return;
      }
      if (name === 'multi_block_change') {
        const ch = decodeMultiBlockChange1201(p);
        this.applyServerBlockChanges(ch);
        return;
      }
      const normalized = modernInbound(name, p);
      name = normalized.name;
      p = normalized.data;
    }
    switch (name) {
      case 'custom_payload': return this.onPluginMessage(p.channel, p.data);
      case 'login': {
        this.healthKnown = false;
        this.xpLevel = null;
        this.dayTime = null;
        this.entityId = p.entityId;
        if (this.session?.skin && !this.selfSkin) this.loadSkin(this.selfUuid, this.session.skin.url, this.session.skin.slim);
        this.gameMode = p.gameMode & 7;
        this.applyGameModeFlightDefaults(this.gameMode);
        this.stats.onLogin(p.gameMode, p.isHardcore);
        let dim = p.dimension;
        if (spec.isFlattened) {
          if (p.dimensionCodec) this.proto1201.updateDimensionCodec(p.dimensionCodec);
          const bounds = this.proto1201.boundsFor(p.worldType ?? p.worldName);
          this.world.setDimensionBounds(bounds.minY, bounds.height);
          dim = dimensionNumberOf(p.worldName ?? p.worldType);
        }
        this.resetWorld(dim, '登录');
        if (this.fml instanceof Fml3Handshake) {
          this.fml.markComplete();
          this.forgeInfo = { mods: this.fml.serverMods.length, registries: this.fml.registries.size };
          logger.info('forge', `FML3 握手完成: ${this.forgeInfo.mods} 个mod, ${this.forgeInfo.registries} 个注册表`, this.config.id);
          this.emit('blockinfo.reset');
        }
        this.setConn('loading', '');
        this.loadingStage = '等待出生位置';
        this.send('settings', { locale: 'zh_cn', viewDistance: this.config.viewDistance, chatFlags: 0, chatColors: true, skinParts: 127, mainHand: 1 });
        // 品牌要如实上报：走 Forge 握手却自称 vanilla，服务端/代理可能因此按原版客户端对待。
        {
          const brandName = this.config.adapter === 'forge' ? (spec.isFlattened ? 'forge' : 'fml,forge') : 'vanilla';
          const brand = Buffer.from(brandName, 'utf8');
          this.send('custom_payload', { channel: spec.brandChannel, data: Buffer.concat([Buffer.from([brand.length]), brand]) });
        }
        return;
      }
      case 'respawn':
        // new world: all chunks/entities dropped (dimension change or server switch)
        this.gameMode = p.gamemode & 7;
        this.applyGameModeFlightDefaults(this.gameMode);
        this.stats.onRespawn();
        {
          let nextDim = p.dimension;
          if (spec.isFlattened) {
            const bounds = this.proto1201.boundsFor(p.dimension ?? p.worldName);
            this.world.setDimensionBounds(bounds.minY, bounds.height);
            nextDim = dimensionNumberOf(p.worldName ?? p.dimension);
          }
          const why = this.diedAt && Date.now() - this.diedAt < 60_000 ? '死亡后重生' : nextDim !== this.world.dimension ? '维度变化' : '世界重置（同维度重生/切服）';
          this.diedAt = 0;
          this.resetWorld(nextDim, why);
          this.spawned = false;
          this.moveBlocked = 'not_spawned';
          this.loadingStage = '等待出生位置';
          if (this.conn === 'ready') this.setConn('loading', why);
        }
        return;
      case 'position': return this.onServerPosition(p);
      case 'map_chunk':
        try {
          this.world.applyMapChunk(p, this.world.dimension === 0);
          if (versionSpecOf(this.mcVersion).teInChunk && Array.isArray(p.blockEntities)) {
            this.world.setBlockEntitiesForChunk(p.x, p.z, p.blockEntities, !!p.groundUp);
          }
        } catch (e) {
          this.diag.chunkErrors++;
          if (e instanceof ChunkParseError) logger.warn('world', e.message, this.config.id); else throw e;
        }
        this.checkReady();
        return;
      case 'tile_entity_data': {
        const loc = p.location;
        if (!loc || typeof loc.x !== 'number') return;
        let tag = p.nbtData;
        if (Buffer.isBuffer(tag)) {
          try {
            let raw = tag;
            if (raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b) raw = zlib.gunzipSync(raw, { maxOutputLength: 16 * 1024 * 1024 });
            tag = nbtParser.parseUncompressed(raw, 'big');
          } catch {
            tag = null;
          }
        }
        if (tag) this.world.setBlockEntity(loc.x, loc.y, loc.z, tag);
        return;
      }
      case 'unload_chunk': this.world.applyUnload(p.chunkX, p.chunkZ); return;
      case 'block_change': {
        const l = p.location;
        if (!this.applyServerBlockChanges([[l.x, l.y, l.z, p.type]])) {
          logger.warn('world', `未加载区块内的方块更新已忽略 (${l.x},${l.y},${l.z})`, this.config.id);
        }
        return;
      }
      case 'multi_block_change': {
        const ch: [number, number, number, number][] = p.records.map((r: any) => [p.chunkX * 16 + (r.horizontalPos >> 4), r.y, p.chunkZ * 16 + (r.horizontalPos & 15), r.blockId]);
        this.applyServerBlockChanges(ch);
        return;
      }
      case 'update_health':
        // damage = a drop of health; increases (regeneration, respawn) and the first value are not damage
        if (this.healthKnown && p.health < this.health) {
          const drop = this.health - Math.max(0, p.health);
          this.damageLog.push({ t: Date.now(), amount: Math.round(drop * 100) / 100 });
          if (this.damageLog.length > 50) this.damageLog.splice(0, this.damageLog.length - 50);
          // Generic hostility + hazard attribution (zero hardcoded modIds)
          let closest: { type: string; dist: number } | null = null;
          for (const ent of this.entities.values()) {
            if (ent.kind !== 'mob' && ent.kind !== 'object') continue;
            const d = Math.hypot(ent.pos.x - this.phys.pos.x, ent.pos.y - this.phys.pos.y, ent.pos.z - this.phys.pos.z);
            if (d <= 6 && (!closest || d < closest.dist)) closest = { type: ent.type, dist: d };
          }
          if (closest) {
            this.observedHostileTypes.add(closest.type);
          } else {
            const bx = Math.floor(this.phys.pos.x), by = Math.floor(this.phys.pos.y), bz = Math.floor(this.phys.pos.z);
            for (const dy of [0, -1]) {
              const info = this.world.getInfo(bx, by + dy, bz);
              if (info && info.collisionSource === 'assumed' && this.observedSuspectBlocks.size < 200) {
                this.observedSuspectBlocks.add(info.name);
              }
            }
          }
          this.emit('damage', this.health - p.health);
        }
        this.healthKnown = true;
        this.health = p.health; this.food = p.food;
        this.stats.onHealth(p.health, p.food, p.foodSaturation);
        this.emit('player');
        if (this.health <= 0) {
          const dp = this.phys.pos, dim = this.world.dimension;
          const where = dim === -1 ? '下界' : dim === 1 ? '末地' : dim === 0 ? '主世界' : `维度 ${dim}`;
          logger.warn('player', `角色死亡（${where} ${Math.floor(dp.x)}, ${Math.floor(dp.y)}, ${Math.floor(dp.z)}），0.5 秒后自动重生`, this.config.id);
          this.diedAt = Date.now();
          this.emit('death');
          if (this.respawnTimer) clearTimeout(this.respawnTimer);
          this.respawnTimer = setTimeout(() => {
            this.respawnTimer = null;
            if (this.client && this.conn === 'ready') this.send('client_command', { actionId: 0 });
          }, 500);
          this.respawnTimer.unref?.();
        }
        this.emit('summary');
        return;
      case 'window_items':
        if (p.windowId === 0 || p.windowId === -2) {
          this.sawPlayerWindowItems = true;
          if (process.env.MC_LOG_INV === '1') logger.info('inv', `window_items(${p.windowId}) 收到 ${p.items?.length ?? 0} 个槽位`, this.config.id);
        }
        {
          const parsed = this.inv.onWindowItems(p.windowId, p.items, p.stateId, p.carriedItem);
          for (let i = 0; i < parsed.length; i++) this.noteParsedSlot(parsed[i] ?? null);
          if (p.carriedItem !== undefined) this.noteParsedSlot(this.inv.cursor);
        }
        this.checkReady();
        return;
      case 'set_slot':
        if (process.env.MC_LOG_SLOT_RAW === '1' && rawSlotLogs < 30) {
          rawSlotLogs++;
          logger.warn('proto', `原始 slot(${p.windowId},${p.slot}): ${JSON.stringify(p.item).slice(0, 260)}`, this.config.id);
        }
        if (p.windowId === 0 || p.windowId === -2) { this.playerSlotUpdates++; this.checkReady(); }
        this.noteParsedSlot(this.inv.onSetSlot(p.windowId, p.slot, p.item, p.stateId));
        return;
      case 'open_window': {
        const currentWindow = this.inv.open;
        const earlier = currentWindow && currentWindow.windowId === p.windowId && currentWindow.type.startsWith('fml:') ? currentWindow : null;
        const title = this.mcVersion === '1.7.10' && p.useProvidedTitle === false
          ? this.chatText(JSON.stringify({ translate: p.windowTitle }))
          : this.chatText(p.windowTitle);
        const resolvedOrigin = earlier?.origin ?? this.pendingOpenOrigin;
        this.inv.onOpenWindow(p.windowId, earlier?.type ?? p.inventoryType, earlier?.title ?? title, p.slotCount, resolvedOrigin);
        if (resolvedOrigin) this.world.recordKnownTeBlock(resolvedOrigin.x, resolvedOrigin.y, resolvedOrigin.z);
        return;
      }
      case 'close_window': this.inv.onCloseWindow(p.windowId); return;
      case 'craft_progress_bar': this.inv.onWindowProperty(p.windowId, p.property, p.value); return;
      case 'experience': {
        const lvl = Number(p.level);
        if (Number.isFinite(lvl) && lvl !== this.xpLevel) { this.xpLevel = lvl; if (this.inv.open) this.emit('inventory'); }
        this.stats.onExperience(Number(p.experienceBar), lvl, Number(p.totalExperience));
        this.emit('player');
        return;
      }
      case 'update_time': { const t = timeOfDay(p.time); if (t !== null) this.dayTime = t; return; }
      case 'transaction': this.inv.onTransaction(p.windowId, p.action, p.accepted); return;
      case 'held_item_slot': this.inv.heldSlot = p.slot; this.emit('inventory'); return;
      // minecraft-data maps the reason byte to a name ('change_game_mode'); older data versions give the number 3
      case 'game_state_change': if (p.reason === 'change_game_mode' || p.reason === 3) { this.gameMode = Math.floor(p.gameMode); this.applyGameModeFlightDefaults(this.gameMode); this.emit('player'); } return;
      case 'abilities': {
        const flags = Number(p.flags ?? 0);
        this.abilityFlags = flags;
        this.allowFlying = (flags & 0x04) !== 0;
        this.phys.flying = this.allowFlying && (flags & 0x02) !== 0;
        if (typeof p.flyingSpeed === 'number' && p.flyingSpeed > 0) {
          this.flyingSpeed = p.flyingSpeed;
          this.phys.flyingSpeed = p.flyingSpeed;
        }
        if (typeof p.walkingSpeed === 'number' && p.walkingSpeed > 0) {
          this.walkingSpeed = p.walkingSpeed;
        }
        this.emit('player');
        return;
      }
      case 'entity_velocity': {
        if (p.entityId === this.entityId && this.spawned) {
          const vx = typeof p.velocity?.x === 'number' ? p.velocity.x : Number(p.velocityX ?? 0);
          const vy = typeof p.velocity?.y === 'number' ? p.velocity.y : Number(p.velocityY ?? 0);
          const vz = typeof p.velocity?.z === 'number' ? p.velocity.z : Number(p.velocityZ ?? 0);
          if (Number.isFinite(vx) && Number.isFinite(vy) && Number.isFinite(vz)) {
            this.phys.vel.x = vx / 8000;
            this.phys.vel.y = vy / 8000;
            this.phys.vel.z = vz / 8000;
            if (this.phys.vel.y > 0) this.phys.onGround = false;
          }
        }
        return;
      }
      case 'spawn_entity_living': {
        const type = mobName(p.type, this.mcVersion);
        const mob = Array.isArray(p.metadata) ? mobLook(this.mcVersion, type, p.metadata) : {};
        return this.upsertEntity({
          id: p.entityId, kind: 'mob', type, pos: { x: p.x, y: p.y, z: p.z }, yaw: angle(p.yaw), pitch: angle(p.pitch), headYaw: angle(p.headPitch ?? p.yaw),
          ...(Object.keys(mob).length ? { mob } : {}),
        });
      }
      case 'named_entity_spawn': {
        const uuid = String(p.playerUUID ?? '').replace(/-/g, '').toLowerCase();
        if (this.mcVersion === '1.7.10' && /^[0-9a-f]{32}$/.test(uuid) && this.playerList.size < 2000) {
          const tex = Array.isArray(p.data) ? p.data.find((x: any) => x?.name === 'textures' && typeof x.value === 'string') : null;
          const t = tex ? decodeTextures(tex.value) : null;
          this.playerList.set(uuid, { name: String(p.playerName ?? '').slice(0, 40), skinUrl: t?.skinUrl, slim: t?.slim ?? false });
          if (t) this.loadSkin(uuid, t.skinUrl, t.slim);
        }
        const info = this.playerList.get(uuid);
        return this.upsertEntity({
          id: p.entityId, kind: 'player', type: 'player', pos: { x: p.x, y: p.y, z: p.z }, yaw: angle(p.yaw), pitch: angle(p.pitch), headYaw: angle(p.yaw),
          uuid, ...(info ? { name: info.name } : {}), ...(info?.skin ? { skin: info.skin, slim: info.slim } : {}),
          // 1.7.10 sends the held item id with the spawn (no damage value; equipment packets follow for changes)
          ...(this.mcVersion === '1.7.10' && Number(p.currentItem) > 0 ? { equipment: [this.equipView({ id: Number(p.currentItem), count: 1, damage: 0, nbt: null, nbtHash: null }), null, null, null, null, null] } : {}),
        });
      }
      case 'player_info': return this.onPlayerInfo(p);
      // what other players hold / wear (for their 3D models). Slots as in 1.12.2: 0 main hand, 1 off hand, 2 feet,
      // 3 legs, 4 chest, 5 head (1.7.10 numbers are mapped in legacyInbound)
      case 'entity_equipment': {
        const e = this.entities.get(p.entityId);
        if (!e || e.kind !== 'player') return;
        const eq = e.equipment ? [...e.equipment] : [null, null, null, null, null, null];
        const items: { slot: number; item: any }[] = Array.isArray(p.equipments) ? p.equipments : [{ slot: p.slot, item: p.item }];
        let touched = false;
        for (const entry of items) {
          const slot = Number(entry?.slot);
          if (!Number.isInteger(slot) || slot < 0 || slot > 5) continue;
          try {
            const it = fromWire(entry.item, versionSpecOf(this.mcVersion).slotWireFormat);
            eq[slot] = this.equipView(it);
            touched = true;
          } catch { /* ignore invalid equipment slot */ }
        }
        if (touched) {
          e.equipment = eq;
          this.emit('entities', [e], []);
        }
        return;
      }
      case 'spawn_entity_item_1201':
        return this.upsertEntity({ id: p.entityId, kind: 'item', type: 'item', pos: { x: p.x, y: p.y, z: p.z }, item: null });
      case 'spawn_entity': return this.upsertEntity({ id: p.entityId, kind: p.type === 2 ? 'item' : 'object', type: p.type === 2 ? 'item' : objectName(p.type, this.mcVersion), pos: { x: p.x, y: p.y, z: p.z }, item: null });
      case 'entity_update_attributes':
        if (p.entityId === this.entityId && Array.isArray(p.properties) && this.stats.onSelfAttributes(p.properties)) this.emit('player');
        return;
      case 'entity_effect': if (p.entityId === this.entityId && this.stats.onEffect(p.effectId, true)) this.emit('player'); return;
      case 'remove_entity_effect': if (p.entityId === this.entityId && this.stats.onEffect(p.effectId, false)) this.emit('player'); return;
      case 'entity_metadata': {
        const specMeta = versionSpecOf(this.mcVersion);
        if (p.entityId === this.entityId) {
          if (Array.isArray(p.metadata) && this.stats.onSelfMetadata(p.metadata, specMeta.playerAbsorptionMetaKey)) this.emit('player');
          return;
        }
        const e = this.entities.get(p.entityId);
        if (e && e.kind === 'player' && Array.isArray(p.metadata)) {
          const f = (p.metadata as any[]).find((x) => x.key === 0 && typeof x.value === 'number'); // entity flags byte
          if (f && e.sneaking !== !!(f.value & 0x02)) { e.sneaking = !!(f.value & 0x02); this.emit('entities', [e], []); }
          return;
        }
        if (e && (e.kind === 'item' || e.type.includes(':')) && Array.isArray(p.metadata)) {
          const itemMetadataKey = specMeta.itemEntityMetaKey;
          const m = (p.metadata as any[]).find((x) => x.key === itemMetadataKey && x.value && typeof x.value === 'object');
          if (m) {
            try {
              const s = fromWire(m.value, specMeta.slotWireFormat);
              if (s) {
                e.kind = 'item';
                const icon = this.items.icon(s.id, s.damage);
                e.item = { id: s.id, count: s.count, damage: s.damage, nbtHash: s.nbtHash, name: this.items.info(s.id, s.damage).displayName, ...(icon ? { icon } : {}) };
                this.emit('entities', [e], []);
                return;
              }
            } catch { /* keep existing entity */ }
          }
        }
        if (e && e.kind === 'mob' && Array.isArray(p.metadata)) {
          const look = mobLook(this.mcVersion, e.type, p.metadata, e.mob);
          if (JSON.stringify(look) !== JSON.stringify(e.mob ?? {})) { e.mob = look; this.emit('entities', [e], []); }
        }
        return;
      }
      case 'rel_entity_move': case 'entity_move_look': {
        const e = this.entities.get(p.entityId);
        if (e) {
          e.pos.x += p.dX / 4096; e.pos.y += p.dY / 4096; e.pos.z += p.dZ / 4096;
          if (p.yaw !== undefined && (e.kind === 'player' || e.kind === 'mob')) { e.yaw = angle(p.yaw); e.pitch = angle(p.pitch); }
          this.emit('entities', [e], []);
        }
        return;
      }
      case 'entity_look': {
        const e = this.entities.get(p.entityId);
        if (e && (e.kind === 'player' || e.kind === 'mob')) { e.yaw = angle(p.yaw); e.pitch = angle(p.pitch); this.emit('entities', [e], []); }
        return;
      }
      case 'entity_head_rotation': {
        const e = this.entities.get(p.entityId);
        if (e && (e.kind === 'player' || e.kind === 'mob')) { e.headYaw = angle(p.headYaw); this.emit('entities', [e], []); }
        return;
      }
      case 'entity_teleport': {
        const e = this.entities.get(p.entityId);
        if (e) { e.pos = { x: p.x, y: p.y, z: p.z }; if (e.kind === 'player' || e.kind === 'mob') { e.yaw = angle(p.yaw); e.pitch = angle(p.pitch); } this.emit('entities', [e], []); }
        return;
      }
      case 'entity_destroy': {
        const ids: number[] = p.entityIds;
        for (const id of ids) { const e = this.entities.get(id); if (e) this.emit('entity.destroyed', e); this.entities.delete(id); }
        this.emit('entities', [], ids);
        return;
      }
      case 'collect': this.emit('collect', p.collectedEntityId, p.collectorEntityId, p.pickupItemCount); return;
      case 'chat': {
        const segs = chatSegments(p.message, this.langLookup);
        const text = segText(segs).slice(0, 300);
        if (p.position === 2) { this.actionBar = { t: Date.now(), text, segs }; this.emit('actionbar', this.actionBar); return; }
        logger.info('chat', text, this.config.id);
        this.pushChat({ kind: p.position === 1 ? 'system' : 'chat', text, segs });
        this.emit('chat', text);
        return;
      }
      case 'tab_complete': {
        const w = this.tabWaiters.shift();
        w?.(Array.isArray(p.matches) ? p.matches.slice(0, 200).map((x: unknown) => String(x).slice(0, 256)) : []);
        return;
      }
    }
  }

  private pushChat(l: Omit<ChatLine, 'id' | 't'>) {
    const safe = l.kind === 'sent' ? chatTextForDisplay(l.text) : l.text;
    const line: ChatLine = {
      id: ++this.chatSeq, t: Date.now(), ...l,
      ...(l.kind === 'sent' ? { text: safe, segs: [{ t: safe }] } : {}),
    };
    this.chatLog.push(line);
    if (this.chatLog.length > 100) this.chatLog.splice(0, this.chatLog.length - 100);
    this.emit('chatline', line);
  }

  /**
   * Send a chat message or command (text starting with "/") as this player. Checked like the vanilla server would,
   * so a message never gets the player kicked: at most 256 characters, no control characters or "§"
   * (multiplayer.disconnect.illegal_characters), and a rate limit that mirrors the server's spam counter
   * (disconnect.spam). The server does not confirm chat packets: the result is "sent"; replies arrive as chat.
   */
  sendChat(raw: string): { status: 'sent' } {
    if (!this.canUseChat()) throw new Error(`未连接到可聊天状态（${this.conn}），不能发送`);
    const text = raw.replace(/\s+/g, ' ').trim(); // the server normalises whitespace the same way
    if (!text) throw new Error('消息为空');
    if (text.length > 256) throw new Error(`消息过长（${text.length}/256 字符）`);
    for (const ch of text) { const c = ch.codePointAt(0)!; if (c < 32 || c === 127 || c === 0xa7) throw new Error('消息含有服务器不允许的字符（控制字符或 §），发送会被踢出'); }
    const now = Date.now();
    const cur = Math.max(0, this.chatSpam.v - ((now - this.chatSpam.at) / 1000) * 20);
    if (cur + 20 > 180) throw new Error(`发送过快：服务器会以刷屏为由踢出，请 ${Math.ceil((cur + 20 - 180) / 20)} 秒后再发`);
    if (versionSpecOf(this.mcVersion).isFlattened && typeof this.client?.chat === 'function') {
      try {
        this.client.chat(text);
      } catch (e) {
        throw new Error(`发送失败：${(e as Error).message}`);
      }
    } else if (!this.send('chat', { message: text })) {
      throw new Error('发送失败：连接不可用');
    }
    this.chatSpam = { v: cur + 20, at: now };
    logger.info('chat', `发送：${text.startsWith('/') ? text.split(' ')[0] + ' …' : '(聊天)'}`, this.config.id);
    this.pushChat({ kind: 'sent', text, segs: [{ t: text }] });
    return { status: 'sent' };
  }

  /** server-side completion (vanilla tab_complete): commands, player names, arguments */
  tabComplete(text: string): Promise<string[]> {
    if (!this.canUseChat()) return Promise.reject(new Error('未连接'));
    if (this.tabWaiters.length >= 4) return Promise.reject(new Error('补全请求过多'));
    return new Promise((resolve, reject) => {
      const done = (m: string[], aborted = false) => {
        clearTimeout(timer);
        if (aborted) reject(new Error('连接已断开'));
        else resolve(m);
      };
      const timer = setTimeout(() => { const i = this.tabWaiters.indexOf(done); if (i >= 0) this.tabWaiters.splice(i, 1); reject(new Error('服务器没有回复补全')); }, 3000);
      timer.unref?.();
      this.tabWaiters.push(done);
      if (!this.send('tab_complete', { text: text.slice(0, 256), assumeCommand: false })) { this.tabWaiters.splice(this.tabWaiters.indexOf(done), 1); clearTimeout(timer); reject(new Error('发送失败')); }
    });
  }

  /** Chat is available as soon as the server has spawned the player, even while inventory sync is pending. */
  private canUseChat() {
    return this.spawned && (this.conn === 'loading' || this.conn === 'ready');
  }

  private chatText(s: string): string {
    // window titles: mod machines often send only a translate key ("tile.x.name"); use the imported lang files
    return this.langLookup ? segText(chatSegments(s, this.langLookup)) || chatText(s) : chatText(s);
  }

  private noteParsedSlot(s: InvSlot | null | undefined) {
    if (!s) return;
    const k = `${s.id}:${s.damage}`;
    if (!this.seenItems.has(k)) this.seenItems.set(k, { id: s.id, damage: s.damage });
  }

  private onPluginMessage(channel: string, rawData: Buffer) {
    const data = Buffer.isBuffer(rawData) ? rawData : Buffer.from(rawData ?? []);
    if (channel === 'REGISTER' || channel === 'minecraft:register') {
      this.channelRegistrationSeen = true;
      for (const part of data.toString('utf8').split('\0')) {
        const ch = part.trim();
        if (ch && ch.length <= 128 && this.registeredChannels.size < 256) {
          this.registeredChannels.add(ch);
          this.unregisteredChannels.delete(ch);
        }
      }
      return;
    }
    if (channel === 'UNREGISTER' || channel === 'minecraft:unregister') {
      this.channelRegistrationSeen = true;
      for (const part of data.toString('utf8').split('\0')) {
        const ch = part.trim();
        if (!ch || ch.length > 128) continue;
        this.registeredChannels.delete(ch);
        if (this.unregisteredChannels.size < 256) this.unregisteredChannels.add(ch);
        else if (!this.unregisteredChannels.has(ch)) this.unregisteredChannelsOverflow = true;
      }
      return;
    }
    if (channel === 'MC|Brand' || channel === 'minecraft:brand') { this.serverBrand = decodeBrandPayload(data); return; }
    if ((this.fml instanceof FmlClientHandshake || this.fml instanceof Fml1710Handshake) && channel === 'FML|HS') {
      if (process.env.MC_LOG_FML === '1') logger.info('forge', `FML|HS 收到: ${describeFmlMessage(data)}（阶段 ${this.fml.phase}）`, this.config.id);
      const events = this.fml.handle(channel, data);
      // Switch before acknowledging the ModList, before any inventory packets can arrive.
      if (this.client && data[0] === 2) {
        if (this.fml instanceof FmlClientHandshake && this.fml.serverMods.some(m => m.modid === 'jeid')) {
          enableSlotCodec(this.client, 'jeid');
          logger.info('forge', '检测到 JEID/REID，启用 VarInt 物品 ID', this.config.id);
        } else if (this.fml instanceof Fml1710Handshake && this.fml.serverMods.some(m => m.modid === 'modularui' && m.version.startsWith('1.2.'))) {
          enableSlotCodec(this.client, 'modularui');
          logger.info('forge', '检测到 ModularUI，启用扩展物品数量字段', this.config.id);
        }
      }
      for (const ev of events) {
        if (ev.kind === 'send') {
          if (process.env.MC_LOG_FML === '1' && ev.channel === 'FML|HS') logger.info('forge', `FML|HS 发送: ${describeFmlMessage(ev.data)}`, this.config.id);
          this.send('custom_payload', { channel: ev.channel, data: ev.data });
        }
        else if (ev.kind === 'registry') {
          if (ev.name === 'minecraft:blocks') { this.blocks.setForgeBlocks(ev.ids); this.items.setForgeBlockNames(ev.ids.values()); }
          if (ev.name === 'minecraft:items') this.items.setForgeItems(ev.ids);
        } else if (ev.kind === 'done') {
          this.forgeInfo = { mods: this.fml.serverMods.length, registries: this.fml.registries.size };
          logger.info('forge', `FML握手完成: ${this.forgeInfo.mods} 个mod, ${this.forgeInfo.registries} 个注册表`, this.config.id);
          const itemReg = this.fml.registries.get('minecraft:items');
          if (itemReg && itemReg.size) {
            let max = 0;
            for (const id of itemReg.keys()) if (id > max) max = id;
            logger.info('forge', `服务端 item 注册表 ${itemReg.size} 项，最大 ID ${max}`, this.config.id);
          }
          if (process.env.MC_LOG_REGISTRY === '1') {
            for (const [name, ids] of this.fml.registries) {
              let max = 0;
              for (const id of ids.keys()) if (id > max) max = id;
              logger.info('forge', `注册表 ${name}: ${ids.size} 项, 最大 ID ${max}`, this.config.id);
            }
          }
          this.inv.resourceEpoch++;
          this.emit('blockinfo.reset', true);
          this.emit('inventory');
          this.checkReady();
        } else if (ev.kind === 'error') {
          logger.error('forge', ev.message, this.config.id);
          if (this.mcVersion === '1.7.10') {
            this.manualDisconnect = true;
            try { this.client?.end('Forge handshake error'); } catch { /* ignored */ }
            this.teardown('error', `FML 1.7.10 握手失败: ${ev.message}`);
          }
        }
      }
      return;
    }
    if (channel === 'FML') {
      const msg = parseFmlRuntimeMessage(data, versionSpecOf(this.mcVersion));
      if (!msg) return;
      if (msg.kind === 'open_gui') {
        this.inv.onOpenWindow(msg.windowId, `fml:${msg.modId}:${msg.guiId}`, `${msg.modId} GUI #${msg.guiId}`, 0, { x: msg.x, y: msg.y, z: msg.z });
        this.world.recordKnownTeBlock(msg.x, msg.y, msg.z);
      } else if (msg.kind === 'entity_spawn') {
        const regName = `${msg.modId}:entity_${msg.modEntityTypeId}`;
        this.upsertEntity({
          id: msg.entityId,
          kind: 'mob',
          type: regName,
          name: regName,
          pos: { x: msg.x, y: msg.y, z: msg.z },
          yaw: msg.yaw,
          pitch: msg.pitch,
          headYaw: msg.headYaw,
          ...(msg.uuid ? { uuid: msg.uuid } : {}),
        });
      } else if (msg.kind === 'entity_adjust') {
        const e = this.entities.get(msg.entityId);
        if (e) {
          e.pos = { x: msg.x, y: msg.y, z: msg.z };
          this.emit('entities', [e], []);
        }
      }
      return;
    }
    if (channel === 'MC|TrList') { this.onTradeList(data); return; }
    if (!isSystemChannel(channel)) this.onModChannel(channel, data);
  }

  /** villager trades for the open merchant window (vanilla MC|TrList, sent right after the window opens) */
  private onTradeList(data: Buffer) {
    try {
      const r = parseTradeList(data, this.mcVersion, this.client?.deserializer?.proto);
      if (!this.inv.onTradeList(r.windowId, r.trades)) logger.warn('inventory', `收到村民交易列表（窗口 ${r.windowId}），但当前没有对应的交易窗口`, this.config.id);
    } catch (e) {
      logger.warn('inventory', `村民交易列表无法解析：${(e as Error).message}`, this.config.id);
    }
  }

  /** mod-private messages: never interpreted (mods are not specially adapted); recorded generically for diagnostics/MCP */
  private onModChannel(channel: string, data: Buffer) {
    if (!this.seenModChannels.has(channel) && this.seenModChannels.size < 64) {
      this.seenModChannels.add(channel);
      logger.info('forge', `收到 mod 频道 ${channel}（${data.length} 字节），不解析`, this.config.id);
    }
    const loadedMods = this.loadedModIdSet();
    const posHit = modAdapters.extractPacketPos(channel, data, loadedMods, this.mcVersion);
    const entry = {
      t: Date.now(),
      channel,
      bytes: data.length,
      hex: data.subarray(0, 256).toString('hex'),
      ...(posHit ? { pos: posHit.pos, ...(posHit.dim !== undefined ? { dim: posHit.dim } : {}) } : {}),
    };
    this.recentModMessages.push(entry);
    if (this.recentModMessages.length > 24) {
      this.recentModMessages.splice(0, this.recentModMessages.length - 24);
    }
    this.modState.onChannel(channel, data, {
      dim: this.world.dimension,
      mcVersion: this.mcVersion,
      world: this.modBlockResolver(),
      loadedModIds: loadedMods,
    });
    if (!posHit || posHit.dim === undefined || posHit.dim === this.world.dimension) {
      this.inv.onModMessage(channel, posHit?.pos ?? null);
    }
    if (channel === 'AE2' && this.inv.open) {
      const ae = decodeAe2Packet(data);
      if (ae?.kind === 'me_inventory_update' && ae.ref === 0) {
        this.inv.onAe2InventoryUpdate(
          ae.items.map((it) => {
            const parsedTag = this.decodeAe2ItemTag(it.rawNbtBytes, it.tag);
            return {
              id: this.resolveRegItemId(it.reg),
              reg: it.reg,
              damage: it.damage,
              count: it.count,
              craftable: it.craftable,
              nbtHash: parsedTag?.nbtHash ?? null,
              ...(parsedTag?.nbtSummary ? { nbtSummary: parsedTag.nbtSummary } : {}),
              rawBytes: it.rawBytes,
            };
          }),
        );
      } else if (ae?.kind === 'update_hand') {
        if (ae.item && ae.item.count > 0) {
          const id = this.resolveRegItemId(ae.item.reg);
          const parsedTag = id > 0 ? this.decodeAe2ItemTag(ae.item.rawNbtBytes, ae.item.tag) : null;
          this.inv.onAe2UpdateHand(
            id > 0
              ? {
                  id,
                  damage: ae.item.damage,
                  count: ae.item.count,
                  nbt: parsedTag?.nbt ?? null,
                  nbtHash: parsedTag?.nbtHash ?? null,
                  ...(parsedTag?.nbtSummary ? { nbtSummary: parsedTag.nbtSummary } : {}),
                }
              : null,
          );
        } else {
          this.inv.onAe2UpdateHand(null);
        }
      }
    }
    this.emit('mod_channel', entry);
  }

  private decodeAe2ItemTag(
    rawNbtBytes?: Buffer | null,
    fallbackTag?: Record<string, unknown> | null,
  ): { nbt: unknown | null; nbtHash: string | null; nbtSummary?: string } | null {
    if (rawNbtBytes && rawNbtBytes.length > 0) {
      try {
        const root = nbtParser.parseUncompressed(rawNbtBytes, 'big') as {
          value?: { tag?: { type?: string; value?: unknown } };
        } | null;
        const tagNode = root?.value?.tag;
        if (tagNode && tagNode.type === 'compound' && tagNode.value && typeof tagNode.value === 'object') {
          const ast = { type: 'compound', name: '', value: tagNode.value };
          const slotMeta = fromWire({ blockId: 1, itemCount: 1, itemDamage: 0, nbtData: ast }, 'legacy');
          if (slotMeta) {
            return {
              nbt: ast,
              nbtHash: slotMeta.nbtHash,
              ...(slotMeta.nbtSummary ? { nbtSummary: slotMeta.nbtSummary } : {}),
            };
          }
        }
      } catch {
        // Fallback below without exposing unwrapped plain object as wire NBT
      }
    }
    if (fallbackTag && typeof fallbackTag === 'object') {
      const keys = Object.keys(fallbackTag);
      const summary = keys.length ? `NBT(${keys.slice(0, 2).join(',')}${keys.length > 2 ? ',…' : ''})` : undefined;
      return { nbt: null, nbtHash: nbtHash(fallbackTag), ...(summary ? { nbtSummary: summary } : {}) };
    }
    return null;
  }

  private resolveRegItemId(reg: string): number {
    return this.items.idByName(reg) ?? 0;
  }

  /** Perform a real AE2 ME Terminal storage grid click (`PacketTargetItemStack` + `PacketInventoryAction`). */
  async ae2GridClick(windowId: number, gen: number, key: string | null, action: Ae2MeAction, waitMs = 1500, signal?: AbortSignal) {
    this.requireReady();
    const o = this.inv.open;
    if (!o?.meGrid || o.windowId !== windowId || o.gen !== gen) {
      throw new ActionError('目标 AE2 终端窗口已关闭或代次不匹配', 'invalid');
    }
    const assertReady = () => {
      if (signal?.aborted) throw abortReasonError(signal);
      const ready = this.inv.isReady();
      if (!ready.ok) throw new ActionError(ready.reason ?? '库存未同步', 'blocked');
      if (this.inv.hasPending()) throw new ActionError('库存事务尚未完成', 'blocked');
    };
    assertReady();
    if (this.ae2ClickPending) throw new ActionError('已有 AE2 事务等待确认', 'blocked');
    const entry = key === null ? null : this.inv.getAe2GridEntry(key);
    if (key !== null && !entry) throw new ActionError('该物品已不在当前 ME 网络网格中', 'invalid');
    const item = entry ?? this.inv.cursor;
    const name = item ? this.items.info(item.id, item.damage).name : '';
    const reg = name.includes(':') ? name : `minecraft:${name}`;
    const gridKey = key ?? (item ? `${reg}|${item.damage}|${item.nbtHash ?? ''}` : null);
    const slotSignature = (s: InvSlot | undefined) => {
      if (!item || !s || s.id !== item.id || s.damage !== item.damage || s.nbtHash !== item.nbtHash) return '';
      return `${s.id}|${s.damage}|${s.nbtHash ?? ''}|${s.count}`;
    };
    type Outcome = { ok: boolean; outcome: 'confirmed' | 'unknown'; evidence?: 'grid' | 'cursor' | 'slots'; reason?: string };
    let settle!: (result: Outcome) => void;
    const receipt = new Promise<Outcome>(resolve => { settle = resolve; });
    const sameWindow = () => this.inv.open === o && o.gen === gen;
    const onWindow = () => {
      if (!sameWindow()) settle({ ok: false, outcome: 'unknown', reason: 'AE2 操作期间窗口已关闭或被替换' });
    };
    const onAbort = () => settle({ ok: false, outcome: 'unknown', reason: 'AE2 操作已中止，结果未知' });
    let gridBefore: number | undefined;
    let cursorBefore = '';
    let windowBefore: string[] = [];
    let playerBefore: string[] = [];
    let sentAction = false;
    const onServerInventory = (id: number, kind: 'grid' | 'cursor' | 'slots', slot?: number) => {
      if (!sentAction || !sameWindow() || !this.inv.isReady().ok) return;
      let changed = false;
      if (kind === 'grid' && id === windowId && gridKey) changed = gridBefore !== o.meGrid?.get(gridKey)?.count;
      if (kind === 'cursor') changed = cursorBefore !== slotSignature(this.inv.cursor);
      if (kind === 'slots' && (id === windowId || id === 0 || id === -2)) {
        const before = id === windowId ? windowBefore : playerBefore;
        const slots = id === windowId ? o.rawSlots : this.inv.player;
        const index = id === -2 && slot !== undefined && slot < 9 ? slot + 36 : slot;
        changed = index === undefined ? slots.some((s, i) => slotSignature(s) !== before[i])
          : index >= 0 && index < slots.length && slotSignature(slots[index]) !== before[index];
      }
      if (changed) settle({ ok: true, outcome: 'confirmed', evidence: kind });
    };
    this.ae2ClickPending = true;
    this.inv.on('changed', onWindow);
    this.inv.on('serverInventory', onServerInventory);
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => settle({ ok: false, outcome: 'unknown', reason: '等待 AE2 服务端状态变化超时' }), Math.min(3000, Math.max(0, waitMs)));
    timer.unref?.();
    try {
      this.sendPluginMessage('AE2', encodeAe2TargetItem(entry?.rawBytes ?? null));
      if (!sameWindow()) return await receipt;
      assertReady();
      gridBefore = gridKey ? o.meGrid.get(gridKey)?.count : undefined;
      cursorBefore = slotSignature(this.inv.cursor);
      windowBefore = o.rawSlots.map(slotSignature);
      playerBefore = this.inv.player.map(slotSignature);
      sentAction = true;
      this.sendPluginMessage('AE2', encodeAe2InventoryAction(action, -1));
      return await receipt;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      this.inv.off('changed', onWindow);
      this.inv.off('serverInventory', onServerInventory);
      this.ae2ClickPending = false;
    }
  }

  private applyServerBlockChanges(changes: [number, number, number, number][]): number {
    for (const [bx, by, bz, next] of changes) {
      const prev = this.world.getState(bx, by, bz);
      if (prev !== undefined && (this.blocks.isAirState(next) || !this.blocks.sameBlockFamily(prev, next))) {
        this.modState.delete(this.world.dimension, { x: bx, y: by, z: bz });
      }
    }
    const applied = this.world.applyBlockChanges(changes);
    for (const c of changes) this.emit('blockchange', c[0], c[1], c[2], c[3]);
    return applied;
  }

  /** Send a generic non-system Minecraft custom_payload (Plugin Message) packet. */
  sendPluginMessage(channel: string, data: Buffer, allowUnregistered = false): void {
    this.requireReady();
    const ch = channel.trim();
    if (!ch || ch.length > 64 || /[\x00-\x1f]/.test(ch)) {
      throw new ActionError('插件频道名无效（须为 1..64 个可见字符）', 'invalid');
    }
    if (isSystemChannel(ch)) {
      throw new ActionError(`禁止向系统内部频道「${ch}」直接发送自定义负载`, 'invalid');
    }
    if (!allowUnregistered && this.isChannelRevoked(ch)) {
      throw new ActionError(`频道「${ch}」已注销或尚待重新注册`, 'blocked');
    }
    if (versionSpecOf(this.mcVersion).isFlattened && !/^[a-z0-9_.-]+:[a-z0-9_./-]+$/.test(ch)) {
      throw new ActionError(`扁平化协议版本要求插件频道采用 namespace:path 格式，收到「${ch}」`, 'invalid');
    }
    if (data.length > 32767) {
      throw new ActionError(`插件负载超过上限 32767 字节（当前 ${data.length} 字节）`, 'invalid');
    }
    if (!this.send('custom_payload', { channel: ch, data })) {
      throw new ActionError('发送插件频道数据包失败', 'blocked');
    }
  }

  /** GUI button of the open window; only buttons of a checked layout that are currently available are sent */
  buttonClick(req: ButtonRequest, shouldSend?: () => string | null): Promise<TxResult> {
    const blocked = shouldSend?.();
    if (blocked) return Promise.resolve({ txId: '', status: 'rejected', reason: blocked });
    // villager trade choice (MC|TrSel) and beacon effect choice: GUI state like in the vanilla client, no slot transaction
    const local = this.inv.guiButton(req);
    if (local) return Promise.resolve(local);
    // beacon confirm: MC|Beacon instead of enchant_item; judged by the payment slot like the other buttons
    const beaconConfirm = this.inv.open?.type === 'minecraft:beacon' && req.button === BEACON_CONFIRM;
    return this.inv.buttonClick(req, () => {
      const reason = shouldSend?.();
      if (reason) return reason;
      const mv = this.inv.machineView();
      if (!mv?.layout?.buttons.some((b) => b.id === req.button)) return '这个窗口没有已核对的按钮，不发送';
      const st = mv.buttons.find((b) => b.id === req.button);
      if (st && !st.enabled) return st.reason ?? '按钮当前不可用';
      return null;
    }, beaconConfirm ? () => this.inv.sendBeaconConfirm() : undefined);
  }

  /** server player list: names + "textures" property (skin url, signed by the login system) */
  private onPlayerInfo(p: any) {
    const act = p.action;
    const isBitflag = act && typeof act === 'object';
    for (const d of Array.isArray(p.data) ? p.data : []) {
      const uuid = String(d?.uuid ?? d?.UUID ?? '').replace(/-/g, '').toLowerCase();
      if (!/^[0-9a-f]{32}$/.test(uuid)) continue;
      if (isBitflag) {
        if (act.add_player && d.player) {
          const props = Array.isArray(d.player.properties) ? d.player.properties : [];
          const tex = props.find((x: any) => x?.name === 'textures' && typeof x.value === 'string');
          const t = tex ? decodeTextures(tex.value) : null;
          if (this.playerList.size >= 2000 && !this.playerList.has(uuid)) continue;
          const nameStr = String(d.player.name ?? '').slice(0, 40);
          this.playerList.set(uuid, { name: nameStr, skinUrl: t?.skinUrl, slim: t?.slim ?? false });
          const named = [...this.entities.values()].filter((e) => e.uuid === uuid && e.name !== nameStr);
          for (const e of named) e.name = nameStr;
          if (named.length) this.emit('entities', named, []);
          if (t) this.loadSkin(uuid, t.skinUrl, t.slim);
        }
        continue;
      }
      if (act === 'add_player' || act === 0) {
        const tex = Array.isArray(d.properties) ? d.properties.find((x: any) => x?.name === 'textures' && typeof x.value === 'string') : null;
        const t = tex ? decodeTextures(tex.value) : null;
        if (this.playerList.size >= 2000 && !this.playerList.has(uuid)) continue;
        this.playerList.set(uuid, { name: String(d.name ?? '').slice(0, 40), skinUrl: t?.skinUrl, slim: t?.slim ?? false });
        const named = [...this.entities.values()].filter((e) => e.uuid === uuid && e.name !== d.name);
        for (const e of named) e.name = String(d.name ?? '').slice(0, 40);
        if (named.length) this.emit('entities', named, []);
        if (t) this.loadSkin(uuid, t.skinUrl, t.slim);
      } else if (act === 'remove_player' || act === 4) {
        this.playerList.delete(uuid);
      }
    }
  }

  /** fetch a player's skin through the backend cache (allowed skin domains of the login system in use) */
  private loadSkin(uuid: string, url: string, slim: boolean) {
    if (!this.skins || !uuid) return;
    const policy = this.session?.skinPolicy ?? { domains: MOJANG_SKIN_DOMAINS, allowLoopback: false };
    const gen = this.connGen;
    void this.skins.fetch(url, policy).then((id) => {
      if (!id || gen !== this.connGen) return;
      const info = this.playerList.get(uuid);
      if (info) { info.skin = id; info.slim = slim; }
      if (uuid === this.selfUuid) { this.selfSkin = { id, slim }; this.emit('player'); }
      const changed = [...this.entities.values()].filter((e) => e.uuid === uuid);
      for (const e of changed) { e.skin = id; e.slim = slim; }
      if (changed.length) this.emit('entities', changed, []);
    });
  }

  private resetWorld(dimension: number, reason: string) {
    this.sentActions = { sneak: false, sprint: false };
    this.world.clear();
    this.modState.clear();
    this.physTick = 0;
    this.targetAirBaseline.clear();
    this.lastMovedTarget = null;
    this.world.dimension = dimension;
    this.entities.clear();
    this.inv.onCloseWindow(this.inv.open?.windowId ?? -1);
    this.emit('world.reset', dimension, reason);
  }

  private onServerPosition(p: any) {
    this.lookSeq++;
    this.physTick++;
    const f = (p.flags ?? 0) as number;
    const st = this.phys;
    const prevPos = { ...st.pos };
    st.pos.x = f & 1 ? st.pos.x + p.x : p.x;
    st.pos.y = f & 2 ? st.pos.y + p.y : p.y;
    st.pos.z = f & 4 ? st.pos.z + p.z : p.z;
    if (this.spawned && f === 0 && Date.now() - this.lastMoveAt < 1000 && this.lastMovedTarget) {
      const pullDist = Math.hypot(st.pos.x - prevPos.x, st.pos.y - prevPos.y, st.pos.z - prevPos.z);
      if (pullDist > 0.35 && pullDist < 4) {
        for (const dy of [-1, 0]) {
          const info = this.world.getInfo(Math.floor(this.lastMovedTarget.x), Math.floor(this.lastMovedTarget.y) + dy, Math.floor(this.lastMovedTarget.z));
          if (info && info.collisionSource === 'assumed' && this.observedSuspectBlocks.size < 200) {
            this.observedSuspectBlocks.add(info.name);
          }
        }
      }
    }
    st.yaw = f & 8 ? st.yaw + p.yaw : p.yaw;
    st.pitch = f & 16 ? st.pitch + p.pitch : p.pitch;
    if (!(f & 1)) st.vel.x = 0;
    if (!(f & 2)) st.vel.y = 0;
    if (!(f & 4)) st.vel.z = 0;
    // the old ground contact no longer applies at the new position; the next physics tick re-derives it
    // from real collision (never report a stale onGround=true in mid-air after a teleport)
    st.onGround = false;
    // Protocol 5 confirms with position_look alone; 1.12.2 additionally requires teleport_confirm.
    if (versionSpecOf(this.mcVersion).supportsTeleportConfirm) {
      // 1.12.2+ 只需要 teleport_confirm 确认；再回一个 position_look 会被服务端当成“移动错误”，
      // 实测部分第三方服务端会因此每 0.13 秒重发一次位置电报，形成永久纠正循环
      this.send('teleport_confirm', { teleportId: p.teleportId });
    } else {
      // 协议 5 只能用 position_look 确认
      this.send('position_look', { x: st.pos.x, y: st.pos.y, z: st.pos.z, yaw: st.yaw, pitch: st.pitch, onGround: false });
    }
    this.lastSent = { x: st.pos.x, y: st.pos.y, z: st.pos.z, yaw: st.yaw, pitch: st.pitch, ticks: 0 };
    if (this.spawned) logger.info('player', `服务器位置纠正/传送 flags=${f} -> (${st.pos.x.toFixed(2)},${st.pos.y.toFixed(2)},${st.pos.z.toFixed(2)})`, this.config.id);
    if (!this.spawned) this.spawnedAt = Date.now();
    this.spawned = true;
    this.emit('teleport');
    if (!this.tickTimer) this.startTicking();
    this.checkReady();
    this.emit('player');
  }

  private checkReady() {
    if (this.conn !== 'loading') return;
    if (this.mcVersion === '1.7.10' && this.config.adapter === 'forge' && this.fml?.phase !== 'COMPLETE') {
      this.loadingStage = `等待 1.7.10 FML 握手 (${this.fml?.phase ?? 'START'})`;
      this.emit('summary');
      return;
    }
    if (!this.spawned) { this.loadingStage = '等待出生位置'; return; }
    const cx = Math.floor(this.phys.pos.x) >> 4, cz = Math.floor(this.phys.pos.z) >> 4;
    let have = 0;
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) if (this.world.columnStatus(cx + dx, cz + dz) === 'loaded') have++;
    if (have < 9) { this.loadingStage = `等待周围区块 ${have}/9`; this.emit('summary'); return; }
    if (!this.inv.playerSynced) {
      // 有的第三方服务端在整个会话里从不发 window_items(0)，
      // 只发一条条 set_slot。那样永远等不到“背包同步”，会把界面卡在加载世界。
      // 规则：出生后等 6 秒且收到过背包槽位增量时，采用下面的增量基线回退再进入可操作。
      // 回退会设置 playerSynced，物品操作不再被未同步守卫拦住；未收到的槽位仍按初始空值处理。
      const waited = this.spawnedAt ? Date.now() - this.spawnedAt : 0;
      if (!(waited > 6000 && this.playerSlotUpdates > 0)) {
        this.loadingStage = this.playerSlotUpdates > 0 ? `等待背包同步（已收到 ${this.playerSlotUpdates} 条槽位更新）` : '等待背包同步';
        if (process.env.MC_LOG_INV === '1' && Date.now() - this.lastInvWaitLog > 5000) {
          this.lastInvWaitLog = Date.now();
          logger.warn('inv', `仍在等待背包同步：区块=${have}/9 playerSynced=${this.inv.playerSynced} 槽位增量=${this.playerSlotUpdates} 收到过 window_items=${this.sawPlayerWindowItems}`, this.config.id);
        }
        this.emit('summary');
        return;
      }
      // 部分第三方服务端整场都不发 window_items(0)，只发一条条 set_slot。
      // 不能用“故意失败的重同步”去逼它重发：实测发出这种点击后 0.2 秒服务器可能直接 ECONNRESET 断开。
      // 直接在空背包上按 set_slot 增量重建基线：vanilla 客户端容器初始也是全空，服务器对每个
      // 非空槽位都会补发一次 set_slot，所以增量序列本身就是一份快照。
      if (!this.invPartialWarned) {
        this.invPartialWarned = true;
        logger.warn('inv', `服务器没有下发完整背包（window_items），只有 ${this.playerSlotUpdates} 条槽位增量：改用增量重建背包基线`, this.config.id);
      }
      if (this.inv.adoptPlayerBaseline('server never sends window_items')) {
        const filled = this.inv.player.filter(Boolean).length;
        logger.warn('inv', `背包基线已用 ${this.playerSlotUpdates} 条槽位增量重建（非空槽位 ${filled} 个），之后按 set_slot 增量同步`, this.config.id);
      }
    }
    if (!this.inv.playerSynced) { this.loadingStage = '等待背包同步'; this.emit('summary'); return; }
    this.loadingStage = '';
    this.reconnectAttempts = 0;
    this.setConn('ready', '');
    this.emit('ready');
  }

  // ------------------------------------------------------------------ physics loop (sole position authority)
  private startTicking() {
    let next = Date.now();
    this.tickTimer = setInterval(() => {
      // catch up at most 3 ticks if the event loop was blocked; never "teleport" to catch up
      let n = 0;
      while (Date.now() >= next && n < 3) { this.tick(); next += 50; n++; }
      if (Date.now() - next > 500) next = Date.now();
    }, 10);
    this.tickTimer.unref?.();
  }

  private currentInput(): MoveInput {
    const base = this.controlOwner
      ? { forward: (this.manualInput.forward ? 1 : 0) - (this.manualInput.back ? 1 : 0), strafe: (this.manualInput.left ? 1 : 0) - (this.manualInput.right ? 1 : 0), jump: this.manualInput.jump, sneak: this.manualInput.sneak, sprint: this.manualInput.sprint }
      : (this.autoInput ?? NO_INPUT);
    return this.sneakOverride !== null ? { ...base, sneak: this.sneakOverride } : base;
  }

  private syncEntityActions(input: MoveInput = this.currentInput()) {
    if (!this.spawned || !this.client) return;
    if (input.sneak !== this.sentActions.sneak && this.send('entity_action', {
      entityId: this.entityId, actionId: input.sneak ? 'start_sneaking' : 'stop_sneaking', jumpBoost: 0,
    })) this.sentActions.sneak = input.sneak;
    // Physics only applies sprint speed while moving forward and not sneaking; keep the server in the same state.
    const sprint = input.sprint && input.forward > 0 && !input.sneak;
    if (sprint !== this.sentActions.sprint && this.send('entity_action', {
      entityId: this.entityId, actionId: sprint ? 'start_sprinting' : 'stop_sprinting', jumpBoost: 0,
    })) this.sentActions.sprint = sprint;
  }

  private tick() {
    if (!this.spawned || !this.client) return;
    // 加载阶段的判定（尤其“等背包同步”的超时）不能只靠收包触发，这里每秒补判一次
    if (this.conn === 'loading') this.checkReady();
    const input = this.currentInput();
    this.syncEntityActions(input);
    const before = { ...this.phys.pos };
    const wasOnGround = this.phys.onGround;
    const wasFlying = !!this.phys.flying;
    const r = physicsTick(this.world, this.phys, input);
    if (wasFlying && !this.phys.flying) {
      this.abilityFlags &= ~0x02;
      this.send('abilities', { flags: this.abilityFlags, flyingSpeed: this.flyingSpeed, walkingSpeed: this.walkingSpeed });
    }
    if (input.forward !== 0 || input.strafe !== 0) {
      this.lastMoveAt = Date.now();
      this.lastMovedTarget = { ...this.phys.pos };
    }
    const prevBlocked = this.moveBlocked;
    this.moveBlocked = r.blocked;
    this.moveBlockedDetail = r.detail ?? '';
    if (r.blocked === 'chunk_not_loaded' && !this.world.isLoadedAt(this.phys.pos.x, this.phys.pos.z)) {
      // vanilla: player in unloaded chunk is not ticked and sends nothing
      if (prevBlocked !== r.blocked) this.emit('player');
      return;
    }
    this.physTick++;
    const st = this.phys, ls = this.lastSent;
    ls.ticks++;
    const moved = st.pos.x !== ls.x || st.pos.y !== ls.y || st.pos.z !== ls.z || ls.ticks >= 20;
    const rotated = st.yaw !== ls.yaw || st.pitch !== ls.pitch;
    if (moved && rotated) this.send('position_look', { x: st.pos.x, y: st.pos.y, z: st.pos.z, yaw: st.yaw, pitch: st.pitch, onGround: st.onGround });
    else if (moved) this.send('position', { x: st.pos.x, y: st.pos.y, z: st.pos.z, onGround: st.onGround });
    else if (rotated) this.send('look', { yaw: st.yaw, pitch: st.pitch, onGround: st.onGround });
    else this.send('flying', { onGround: st.onGround });
    if (moved) { ls.x = st.pos.x; ls.y = st.pos.y; ls.z = st.pos.z; ls.ticks = 0; }
    if (rotated) { ls.yaw = st.yaw; ls.pitch = st.pitch; }
    // eyes in/out of water also change without moving (water flowing in / a block placed): the air bubbles follow it
    const sneaking = this.isSneaking();
    const eyes = eyesInWater(this.world, st.pos, sneaking, this.eyeHeight(sneaking));
    const eyesChanged = eyes !== this.lastEyesInWater;
    this.lastEyesInWater = eyes;
    if (before.x !== st.pos.x || before.y !== st.pos.y || before.z !== st.pos.z || rotated || wasOnGround !== st.onGround || wasFlying !== !!st.flying || prevBlocked !== this.moveBlocked || eyesChanged) this.emit('player');
  }

  // ------------------------------------------------------------------ control ownership
  controlSignal(connId: string): AbortSignal | undefined {
    if (connId && this.controlSession?.connId === connId) return this.controlSession.controller.signal;
  }

  claimControl(connId: string, displayId = connId): { ok: boolean; reason?: string } {
    if (!connId || !displayId) return { ok: false, reason: '缺少控制会话标识' };
    if (this.controlSession && this.controlSession.connId !== connId) return { ok: false, reason: '另一个浏览器会话正在手动控制该实例' };
    this.controlSession ??= { connId, controller: new AbortController() };
    this.controlOwner = displayId;
    this.emit('summary');
    return { ok: true };
  }
  releaseControl(connId: string): boolean {
    if (!this.controlSignal(connId)) return false;
    this.forceReleaseControl();
    return true;
  }

  forceReleaseControl() {
    const session = this.controlSession;
    this.controlSession = null;
    this.controlOwner = null;
    this.manualInput = { forward: false, back: false, left: false, right: false, jump: false, sneak: false, sprint: false };
    session?.controller.abort(new ActionError('手动控制已释放', 'abort'));
    this.emit('summary');
  }
  /** called by manual input paths; notifies runner so the task pauses (takeover) */
  takeover(reason: string) { this.onTakeover?.(reason); }

  setLook(yaw: number, pitch: number) {
    this.phys.yaw = yaw;
    this.phys.pitch = Math.max(-90, Math.min(90, pitch));
  }

  // ------------------------------------------------------------------ primitives (bounded, server-confirmed)
  requireReady() {
    if (this.conn !== 'ready') throw new ActionError(`实例未就绪（${this.conn}）`, 'blocked');
  }

  distTo(b: Vec3) {
    const e = { x: this.phys.pos.x, y: this.phys.pos.y + this.eyeHeight(this.isSneaking()), z: this.phys.pos.z };
    const dx = b.x + 0.5 - e.x, dy = b.y + 0.5 - e.y, dz = b.z + 0.5 - e.z;
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
  }

  /** body-axis distance (see bodyDist) — for "arrived" checks, not for interaction reach */
  bodyDistTo(b: Vec3) { return bodyDist(this.phys.pos, b); }

  lookAt(t: Vec3, eyeY?: number) {
    const e = { x: this.phys.pos.x, y: this.phys.pos.y + (eyeY ?? this.eyeHeight(this.isSneaking())), z: this.phys.pos.z };
    const dx = t.x - e.x, dy = t.y - e.y, dz = t.z - e.z;
    const yaw = (-Math.atan2(dx, dz) * 180) / Math.PI;
    const pitch = (-Math.atan2(dy, Math.sqrt(dx * dx + dz * dz)) * 180) / Math.PI;
    this.setLook(yaw, pitch);
  }

  /** Walk along an A* path to within `range` of target (falls back to 3D flight when allowFlying & allowFlyFallback). */
  async goto(
    target: Vec3,
    range: number,
    signal: AbortSignal,
    onProgress?: (s: string) => void,
    opts?: { eyeReach?: boolean; allowFlyFallback?: boolean },
  ): Promise<void> {
    this.requireReady();
    const canFly = !!opts?.allowFlyFallback && this.allowFlying;
    // When already hovering in flight, stay airborne instead of trying to ground-walk mid-air!
    if (canFly && this.phys.flying) {
      await this.flyGoto(target, range, signal, { avoidTargetBlock: !!opts?.eyeReach });
      return;
    }
    const maxReplans = 4;
    let groundErr: unknown = null;
    for (let attempt = 0; attempt <= maxReplans; attempt++) {
      const pr = findPath(this.world, this.phys.pos, target, range, 20000, this.observedSuspectBlocks, !!opts?.eyeReach);
      if (!pr.ok) {
        groundErr = new ActionError(`寻路失败: ${pr.reason}`, 'blocked');
        break;
      }
      onProgress?.(`路径 ${pr.path.length} 节点${attempt ? `（第${attempt}次重规划）` : ''}`);
      const done = await this.followPath(pr.path, signal);
      if (done === 'arrived') {
        if (range < 0.5) await this.followFinePoint(target, range, signal);
        return;
      }
      if (done === 'blocked') {
        groundErr = new ActionError(`移动受阻: ${this.moveBlockedDetail || this.moveBlocked}`, 'blocked');
        break;
      }
    }
    if (!groundErr) {
      const p = this.phys.pos;
      groundErr = new ActionError(
        `多次重规划后仍无法到达（上限 ${maxReplans} 次，当前位于 ${p.x.toFixed(2)},${p.y.toFixed(2)},${p.z.toFixed(2)}, onGround=${this.phys.onGround}）`,
        'blocked',
      );
    }
    if (canFly) {
      await this.flyGoto(target, range, signal, { avoidTargetBlock: !!opts?.eyeReach });
      return;
    }
    throw groundErr;
  }

  /** Fly along a 3D air A* path when `allowFlying === true`, hovering cleanly at the destination. */
  async flyGoto(
    target: Vec3,
    range: number,
    signal: AbortSignal,
    opts?: { avoidTargetBlock?: boolean },
  ): Promise<void> {
    this.requireReady();
    if (!this.allowFlying) throw new ActionError('当前没有飞行权限', 'blocked');
    const maxReplans = 3;
    try {
      this.setFlying(true);
      if (this.phys.onGround) {
        const startY = this.phys.pos.y;
        this.autoInput = { ...NO_INPUT, jump: true };
        for (let k = 0; k < 6 && (this.phys.onGround || this.phys.pos.y < startY + 0.28); k++) {
          if (!this.phys.flying && this.allowFlying) this.setFlying(true);
          await sleep(50, signal);
        }
        this.autoInput = NO_INPUT;
      }
      for (let attempt = 0; attempt <= maxReplans; attempt++) {
        const pr = findAirPath(this.world, this.phys.pos, target, range, 25000, this.observedSuspectBlocks, !!opts?.avoidTargetBlock);
        if (!pr.ok) throw new ActionError(`飞行寻路失败: ${pr.reason}`, 'blocked');
        let stuck = false;
        for (let i = 1; i < pr.path.length; i++) {
          const n = pr.path[i]!;
          const isLast = i === pr.path.length - 1;
          const goalX = n.x + 0.5;
          const goalY = n.y + 0.28;
          const goalZ = n.z + 0.5;
          let best = Infinity;
          let lastProgress = Date.now();
          for (;;) {
            if (signal.aborted) throw abortReasonError(signal);
            if (this.conn !== 'ready') throw new ActionError(`连接不再可用（${this.conn}）`, 'blocked');
            if (this.controlOwner) throw new ActionError('用户手动接管', 'abort');
            if (this.moveBlocked === 'unknown_collision' || this.moveBlocked === 'chunk_not_loaded') {
              throw new ActionError(`飞行受阻: ${this.moveBlockedDetail || this.moveBlocked}`, 'blocked');
            }
            if (!this.phys.flying && this.allowFlying) this.setFlying(true);
            const dx = goalX - this.phys.pos.x;
            const dy = goalY - this.phys.pos.y;
            const dz = goalZ - this.phys.pos.z;
            const hDist = Math.hypot(dx, dz);
            const d3 = Math.hypot(dx, dy, dz);
            if (hDist <= (isLast ? 0.42 : 0.65) && Math.abs(dy) <= (isLast ? 0.45 : 0.75)) break;
            if (d3 < best - 0.04) { best = d3; lastProgress = Date.now(); }
            if (Date.now() - lastProgress > 3000) { stuck = true; break; }
            if (hDist > 0.05) {
              this.phys.yaw = (-Math.atan2(dx, dz) * 180) / Math.PI;
            }
            this.autoInput = {
              forward: hDist > 0.24 ? 1 : 0,
              strafe: 0,
              jump: dy > 0.2,
              sneak: dy < -0.22,
              sprint: hDist > 2.6,
            };
            await sleep(50, signal);
          }
          if (stuck) break;
        }
        if (!stuck) {
          this.autoInput = NO_INPUT;
          if (!this.phys.flying && this.allowFlying) this.setFlying(true);
          await sleep(100, signal);
          return;
        }
      }
      throw new ActionError('飞行多次重规划后仍无法到达目标', 'blocked');
    } finally {
      this.autoInput = null;
    }
  }

  async followPath(path: Vec3[], signal: AbortSignal): Promise<'arrived' | 'stuck' | 'blocked'> {
    try {
      for (let i = 1; i < path.length; i++) {
        const n = path[i]!;
        let lastProgress = Date.now();
        let best = Infinity;
        for (;;) {
          if (signal.aborted) throw abortReasonError(signal);
          if (this.conn !== 'ready') throw new ActionError(this.conn === 'loading' ? `世界已重置（${this.connDetail || '维度变化/切服'}），移动已中止，需重新规划` : `连接不再可用（${this.conn}）`, 'blocked');
          if (this.controlOwner) throw new ActionError('用户手动接管', 'abort');
          // per-tick decision (jumping, swimming up / out of water, node reached) — pure, unit tested with the physics
          const f = followTick(this.world, this.phys, n, i === path.length - 1);
          if (f.reached) break;
          if (f.dist < best - 0.05) { best = f.dist; lastProgress = Date.now(); }
          if (Date.now() - lastProgress > 3000) { this.autoInput = null; return 'stuck'; }
          if (this.moveBlocked === 'unknown_collision' || this.moveBlocked === 'chunk_not_loaded') { this.autoInput = null; return 'blocked'; }
          this.phys.yaw = f.yaw;
          this.autoInput = f.input;
          await sleep(50, signal);
        }
      }
      // settle
      this.autoInput = NO_INPUT;
      for (let k = 0; k < 20 && !this.phys.onGround; k++) await sleep(50, signal);
      return 'arrived';
    } finally {
      this.autoInput = null;
    }
  }

  private async followFinePoint(target: Vec3, range: number, signal: AbortSignal): Promise<void> {
    const goalX = Number.isInteger(target.x) ? target.x + 0.5 : target.x;
    const goalZ = Number.isInteger(target.z) ? target.z + 0.5 : target.z;
    const effTol = Math.max(range, 0.04);
    const startDist = Math.hypot(goalX - this.phys.pos.x, goalZ - this.phys.pos.z);
    if (startDist <= effTol || startDist > 1.25 || Math.abs(this.phys.pos.y - target.y) >= 0.85) return;
    try {
      let best = startDist;
      let lastProgress = Date.now();
      for (;;) {
        if (signal.aborted) throw abortReasonError(signal);
        if (this.conn !== 'ready') throw new ActionError(this.conn === 'loading' ? `世界已重置（${this.connDetail || '维度变化/切服'}），移动已中止，需重新规划` : `连接不再可用（${this.conn}）`, 'blocked');
        if (this.controlOwner) throw new ActionError('用户手动接管', 'abort');
        if (this.moveBlocked === 'unknown_collision' || this.moveBlocked === 'chunk_not_loaded') {
          throw new ActionError(`移动受阻: ${this.moveBlockedDetail || this.moveBlocked}`, 'blocked');
        }
        const f = followFineTick(this.world, this.phys, goalX, goalZ, target.y, range);
        if (f.reached) break;
        if (f.dist < best - 0.008) { best = f.dist; lastProgress = Date.now(); }
        if (Date.now() - lastProgress > 1200) break;
        this.phys.yaw = f.yaw;
        this.autoInput = f.input;
        await sleep(50, signal);
      }
      this.autoInput = NO_INPUT;
      for (let k = 0; k < 10 && !this.phys.onGround; k++) await sleep(50, signal);
    } finally {
      this.autoInput = null;
      this.syncEntityActions(NO_INPUT);
    }
  }

  private pendingOpenOrigin: { x: number; y: number; z: number } | null = null;

  /** creative inventory action (the server accepts it only in creative mode; checked here first) */
  async creativeSet(slot: number, item: { id: number; damage: number; count: number; nbt?: unknown | null } | null, source: 'manual' | 'task', shouldSend?: () => string | null) {
    if (!this.spawned) return { txId: '', status: 'rejected' as const, reason: '未进入世界' };
    if (this.gameMode !== 1) return { txId: '', status: 'rejected' as const, reason: '当前不是创造模式' };
    return this.inv.creativeSet(slot, item, source, shouldSend);
  }

  /** Right-click a container block and wait for the server to open a window + send contents. */
  async openContainer(pos: Vec3, signal: AbortSignal, timeoutMs = 5000): Promise<void> {
    this.requireReady();
    // A pending window-0 resync may be answered with the new container's snapshot
    // if we open it too early. Finish the previous inventory operation first.
    if (this.inv.hasPending() || (!this.inv.open && this.inv.playerNeedsResync)) {
      await this.waitInvReady(signal, timeoutMs);
      this.requireReady();
    }
    if (this.distTo(pos) > REACH) throw new ActionError(`容器距离 ${this.distTo(pos).toFixed(1)} 超出交互距离 ${REACH}`, 'blocked');
    if (this.inv.open) this.inv.closeWindow();
    const info = this.world.getInfo(pos.x, pos.y, pos.z);
    if (!info) throw new ActionError('容器所在区块未加载', 'blocked');
    // air / fluid can never open a window: answer at once instead of waiting for the timeout
    const st = this.world.getState(pos.x, pos.y, pos.z);
    if (st === undefined || this.blocks.isAirState(st) || info.fluid) throw new ActionError(`(${pos.x},${pos.y},${pos.z}) 是${info.fluid ? '液体' : '空气'}，不是容器`, 'invalid');
    this.lookAt({ x: pos.x + 0.5, y: pos.y + 0.5, z: pos.z + 0.5 });
    this.pendingOpenOrigin = { x: pos.x, y: pos.y, z: pos.z };
    this.send('block_place', { location: pos, direction: 1, hand: 0, cursorX: 0.5, cursorY: 1, cursorZ: 0.5 });
    this.send('arm_animation', { hand: 0 });
    const t0 = Date.now();
    try {
      while (Date.now() - t0 < timeoutMs) {
        await sleep(50, signal);
        const w = this.inv.open;
        if (w && w.synced && !w.needsResync) {
          if (!w.origin) w.origin = { ...this.pendingOpenOrigin! };
          if (w.origin) {
            this.world.recordKnownTeBlock(w.origin.x, w.origin.y, w.origin.z);
            if (!this.world.hasBlockEntity(w.origin.x, w.origin.y, w.origin.z)) {
              this.world.ensurePlaceholderBlockEntity(w.origin.x, w.origin.y, w.origin.z, w.type);
            }
          }
          return;
        }
      }
    } finally {
      this.pendingOpenOrigin = null;
    }
    throw new ActionError(`打开容器超时（${timeoutMs}ms 内未收到窗口内容）`, 'timeout');
  }

  async waitInvReady(signal: AbortSignal, timeoutMs = 5000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (!this.inv.hasPending() && this.inv.isReady().ok) return;
      await sleep(40, signal);
    }
    throw new ActionError(`库存同步超时: ${this.inv.isReady().reason ?? '仍有未确认操作'}`, 'unknown');
  }

  holdHotbar(slot: number) {
    this.inv.heldSlot = slot;
    this.send('held_item_slot', { slotId: slot });
    this.emit('inventory');
  }

  heldItem(): InvSlot {
    return this.inv.player[36 + this.inv.heldSlot] ?? null;
  }

  breakTimeMsWithHeld(state: number, held: InvSlot): number {
    const info = this.blocks.info(state);
    const vb = this.blocks.mcData.blocksByName[info.name];
    if (this.gameMode === 1) return 60; // creative breaks every block at once, vanilla or mod
    if (!vb) return 5000; // hardness unknown (mod block): estimate; dig() then waits longer for the server
    const hardness = vb.hardness ?? 1;
    if (hardness < 0) return Infinity;
    const tools = vb.harvestTools ? Object.keys(vb.harvestTools).map(Number) : null;
    const canHarvest = !tools || (held && tools.includes(held.id));
    let speed = 1;
    if (held) {
      const nm = this.items.info(held.id).name;
      const mat = /netherite/.test(nm) ? 9 : /diamond/.test(nm) ? 8 : /iron/.test(nm) ? 6 : /stone/.test(nm) ? 4 : /golden/.test(nm) ? 12 : /wooden/.test(nm) ? 2 : 1;
      const toolRe = /pickaxe/.test(nm) ? /rock|pickaxe/ : /shovel/.test(nm) ? /dirt|shovel/ : /axe/.test(nm) ? /wood|axe/ : /hoe/.test(nm) ? /hoe/ : null;
      if (toolRe && toolRe.test(vb.material ?? '')) speed = mat;
      else if (/shears/.test(nm) && /^(web|leaves|leaves2|wool|vine|tallgrass|double_plant)$/.test(info.name.replace(/^minecraft:/, ''))) speed = 5;
    }
    const secs = (hardness * (canHarvest ? 1.5 : 5)) / speed;
    return Math.ceil(secs * 20 + 2) * 50;
  }

  breakTimeMs(state: number): number {
    return this.breakTimeMsWithHeld(state, this.heldItem());
  }

  /** Return hotbar slot (0..8) that breaks `state` faster than currently held item in non-creative modes, or null. */
  bestHotbarToolForState(state: number): number | null {
    if (this.gameMode === 1) return null;
    const info = this.blocks.info(state);
    const vb = this.blocks.mcData.blocksByName[info.name];
    if (vb) {
      const curMs = this.breakTimeMsWithHeld(state, this.heldItem());
      if (!Number.isFinite(curMs) || curMs <= 150) return null;
      let bestSlot: number | null = null;
      let bestMs = curMs;
      for (let h = 0; h < 9; h++) {
        const candidate = this.inv.player[36 + h] ?? null;
        if (!candidate) continue;
        const ms = this.breakTimeMsWithHeld(state, candidate);
        if (ms < bestMs) {
          bestMs = ms;
          bestSlot = h;
        }
      }
      return bestSlot;
    }
    const curHeld = this.heldItem();
    const curReg = curHeld ? this.items.info(curHeld.id).name : '';
    const isWoodLike = /(log|plank|wood|leaves|sapling|chest|drawer|barrel|bookshelf)/i.test(info.name);
    const matchesWantTool = (nm: string) =>
      isWoodLike
        ? !/pickaxe/i.test(nm) && /(paxel|chainsaw|axe)/i.test(nm)
        : /(paxel|drill|hammer|pickaxe)/i.test(nm);
    if (matchesWantTool(curReg)) return null;
    let bestSlot: number | null = null;
    let bestRank = 0;
    for (let h = 0; h < 9; h++) {
      const candidate = this.inv.player[36 + h] ?? null;
      if (!candidate) continue;
      const nm = this.items.info(candidate.id).name;
      if (!matchesWantTool(nm)) continue;
      const rank = /netherite|paxel|drill/.test(nm) ? 5 : /diamond/.test(nm) ? 4 : /iron/.test(nm) ? 3 : /golden|stone/.test(nm) ? 2 : 1;
      if (rank > bestRank) {
        bestRank = rank;
        bestSlot = h;
      }
    }
    return bestSlot;
  }

  /** Dig a block and wait for the server to confirm it became air. */
  async dig(pos: Vec3, signal: AbortSignal, opts?: { allowTileEntity?: boolean; face?: number; cursor?: { x: number; y: number; z: number }; beforeFinish?: () => void }): Promise<void> {
    this.requireReady();
    if (this.distTo(pos) > REACH) throw new ActionError(`方块距离超出 ${REACH}`, 'blocked');
    const st = this.world.getState(pos.x, pos.y, pos.z);
    if (st === undefined) throw new ActionError('方块所在区块未加载', 'blocked');
    if (this.blocks.isAirState(st)) return;
    if (!opts?.allowTileEntity && (this.world.hasBlockEntity(pos.x, pos.y, pos.z) || this.world.isKnownTeBlock(pos.x, pos.y, pos.z))) {
      const teId = this.world.getBlockEntityId(pos.x, pos.y, pos.z);
      throw new ActionError(`目标方块包含 TileEntity${teId ? ` (${teId})` : ''}，默认禁止破坏以防拆毁机器或容器`, 'blocked');
    }
    const ms = this.breakTimeMs(st);
    if (!Number.isFinite(ms)) throw new ActionError('不可破坏的方块', 'invalid');
    let face = opts?.face;
    let pickedNonFrontFace = false;
    if (face === undefined) {
      const bReg = this.blocks.info(st).name;
      if (bReg.startsWith('storagedrawers:') || bReg.startsWith('framedcompactdrawers:')) {
        const te = this.world.getBlockEntity(pos.x, pos.y, pos.z);
        const nbtVal = (te?.nbt as { value?: Record<string, { value?: unknown }> } | null)?.value;
        const rawDir = nbtVal?.Dir?.value ?? nbtVal?.Facing?.value ?? nbtVal?.facing?.value;
        const dirMap: Record<string, number> = { down: 0, up: 1, north: 2, south: 3, west: 4, east: 5 };
        const dirNum = typeof rawDir === 'number' ? rawDir : typeof rawDir === 'string' ? dirMap[rawDir.toLowerCase()] : undefined;
        if (dirNum !== undefined && dirNum >= 0 && dirNum <= 5) {
          const candidateOrder = [1, 2, 3, 4, 5, 0].filter((f) => f !== dirNum);
          const dirOffsets: Record<number, Vec3> = {
            0: { x: 0, y: -1, z: 0 }, 1: { x: 0, y: 1, z: 0 },
            2: { x: 0, y: 0, z: -1 }, 3: { x: 0, y: 0, z: 1 },
            4: { x: -1, y: 0, z: 0 }, 5: { x: 1, y: 0, z: 0 },
          };
          const eye = { x: this.phys.pos.x, y: this.phys.pos.y + this.eyeHeight(this.isSneaking()), z: this.phys.pos.z };
          const isFaceBlocked = (f: number) => {
            const o = dirOffsets[f]!;
            const adj = this.world.getInfo(pos.x + o.x, pos.y + o.y, pos.z + o.z);
            return !!adj && adj.collision === 'full';
          };
          const isFaceFirstHit = (f: number) => {
            const o = dirOffsets[f]!;
            const hx = pos.x + 0.5 + o.x * 0.5;
            const hy = pos.y + 0.5 + o.y * 0.5;
            const hz = pos.z + 0.5 + o.z * 0.5;
            if ((eye.x - hx) * o.x + (eye.y - hy) * o.y + (eye.z - hz) * o.z <= 0.01) return false;
            const ddx = hx - eye.x, ddy = hy - eye.y, ddz = hz - eye.z;
            const fp = dirOffsets[dirNum]!;
            const planeD = fp.x !== 0 ? (pos.x + (fp.x > 0 ? 1 : 0) - eye.x) / (ddx || 1e-9)
              : fp.y !== 0 ? (pos.y + (fp.y > 0 ? 1 : 0) - eye.y) / (ddy || 1e-9)
              : (pos.z + (fp.z > 0 ? 1 : 0) - eye.z) / (ddz || 1e-9);
            if (planeD > 0 && planeD < 0.999) {
              const px = eye.x + planeD * ddx - pos.x;
              const py = eye.y + planeD * ddy - pos.y;
              const pz = eye.z + planeD * ddz - pos.z;
              if (px >= -1e-4 && px <= 1 + 1e-4 && py >= -1e-4 && py <= 1 + 1e-4 && pz >= -1e-4 && pz <= 1 + 1e-4) {
                return false; // ray crosses drawer front face before reaching face f
              }
            }
            return true;
          };
          face = candidateOrder.find((f) => !isFaceBlocked(f) && isFaceFirstHit(f))
            ?? candidateOrder.find((f) => !isFaceBlocked(f))
            ?? candidateOrder[0];
          pickedNonFrontFace = true;
        }
      }
    }
    face = face ?? 1;
    const faceOffsets: Record<number, { x: number; y: number; z: number }> = {
      0: { x: 0.5, y: 0, z: 0.5 },
      1: { x: 0.5, y: 1, z: 0.5 },
      2: { x: 0.5, y: 0.5, z: 0 },
      3: { x: 0.5, y: 0.5, z: 1 },
      4: { x: 0, y: 0.5, z: 0.5 },
      5: { x: 1, y: 0.5, z: 0.5 },
    };
    const rel = opts?.cursor ?? ((opts?.face !== undefined || pickedNonFrontFace) ? faceOffsets[face] : undefined) ?? { x: 0.5, y: 0.5, z: 0.5 };
    this.lookAt({ x: pos.x + rel.x, y: pos.y + rel.y, z: pos.z + rel.z });
    this.send('look', { yaw: this.phys.yaw, pitch: this.phys.pitch, onGround: this.phys.onGround });
    opts?.beforeFinish?.();
    this.send('block_dig', { status: 0, location: pos, face });
    const t0 = Date.now();
    try {
      while (Date.now() - t0 < ms) { this.send('arm_animation', { hand: 0 }); await sleep(Math.min(250, ms), signal); }
      if (opts?.beforeFinish) {
        const state = this.world.getState(pos.x, pos.y, pos.z);
        if (state !== undefined && this.blocks.isAirState(state)) return;
        opts.beforeFinish();
      }
    } catch (e) {
      this.send('block_dig', { status: 1, location: pos, face });
      throw e;
    }
    this.send('block_dig', { status: 2, location: pos, face });
    // Unknown hardness (mod block, estimated): a vanilla server that gets "finished" too early keeps breaking the block
    // by itself (1.7.10/1.12.2 receivedFinishDiggingPacket) and sends the block change when it is done, so wait
    // longer for it (the page's dig request times out after 30 s)
    const known = this.gameMode === 1 || !!this.blocks.mcData.blocksByName[this.blocks.info(st).name];
    const t1 = Date.now();
    while (Date.now() - t1 < (known ? 3000 : 22000)) {
      await sleep(50, signal);
      const curSt = this.world.getState(pos.x, pos.y, pos.z);
      if (curSt !== undefined && this.blocks.isAirState(curSt)) return;
    }
    throw new ActionError('服务器未确认方块被破坏（可能挖掘速度不足或无权限）', 'unknown');
  }

  /** Brief left-click tap (START_DESTROY_BLOCK + ABORT_DESTROY_BLOCK) for non-GUI withdrawable containers without breaking them. */
  async tapBlock(pos: Vec3, face = 1, signal?: AbortSignal, opts?: { sneak?: boolean; cursor?: { x: number; y: number; z: number }; yaw?: number; pitch?: number }): Promise<void> {
    this.requireReady();
    if (this.distTo(pos) > REACH) throw new ActionError(`方块距离超出 ${REACH}`, 'blocked');
    const st = this.world.getState(pos.x, pos.y, pos.z);
    if (st === undefined) throw new ActionError('方块所在区块未加载', 'blocked');
    const info = this.world.getInfo(pos.x, pos.y, pos.z);
    if (this.blocks.isAirState(st) || info?.fluid) throw new ActionError(`(${pos.x},${pos.y},${pos.z}) 是${info?.fluid ? '液体' : '空气'}`, 'invalid');
    const faceOffsets: Record<number, { x: number; y: number; z: number }> = {
      0: { x: 0.5, y: 0, z: 0.5 },
      1: { x: 0.5, y: 1, z: 0.5 },
      2: { x: 0.5, y: 0.5, z: 0 },
      3: { x: 0.5, y: 0.5, z: 1 },
      4: { x: 0, y: 0.5, z: 0.5 },
      5: { x: 1, y: 0.5, z: 0.5 },
    };
    const rel = opts?.cursor ?? faceOffsets[face] ?? { x: 0.5, y: 0.5, z: 0.5 };
    const aim = { x: pos.x + rel.x, y: pos.y + rel.y, z: pos.z + rel.z };
    const prevSneak = this.sneakOverride;
    if (opts?.sneak !== undefined) this.sneakOverride = opts.sneak;
    try {
      const sig = signal ?? new AbortController().signal;
      this.syncEntityActions();
      if (opts?.yaw !== undefined) {
        this.setLook(opts.yaw, opts.pitch ?? this.phys.pitch);
      } else {
        this.lookAt(aim, this.eyeHeight(this.isSneaking()));
      }
      this.send('look', { yaw: this.phys.yaw, pitch: this.phys.pitch, onGround: this.phys.onGround });
      await sleep(50, sig);
      this.send('block_dig', { status: 0, location: pos, face });
      this.send('arm_animation', { hand: 0 });
      await sleep(40, sig);
      this.send('block_dig', { status: 1, location: pos, face });
    } finally {
      if (opts?.sneak !== undefined) {
        this.sneakOverride = prevSneak;
        this.syncEntityActions();
      }
    }
  }

  /**
   * Manual right-click on a block, exactly what the vanilla client sends: one block_place with the clicked block,
   * face and hit point. The SERVER decides: blocks with a GUI (vanilla or any mod) open a window, otherwise the held
   * item is used/placed (sneaking places instead of opening). The result arrives as open_window / FML OpenGui or as
   * block changes; nothing is assumed here (no guessing from block names).
   */
  useBlock(pos: Vec3, face: number, cursor?: { x: number; y: number; z: number }, opts?: { sneak?: boolean; hand?: 0 | 1; yaw?: number; pitch?: number }) {
    this.requireReady();
    const info = this.world.getInfo(pos.x, pos.y, pos.z);
    if (!info) throw new ActionError('方块所在区块未加载', 'blocked');
    const blockSt = this.world.getState(pos.x, pos.y, pos.z);
    if (blockSt === undefined || this.blocks.isAirState(blockSt) || info.fluid) throw new ActionError(`(${pos.x},${pos.y},${pos.z}) 是${info.fluid ? '液体' : '空气'}`, 'invalid');
    const hand = opts?.hand ?? 0;
    if (hand === 1 && !versionSpecOf(this.mcVersion).hasOffhand) throw new ActionError('当前版本不支持副手交互', 'invalid');
    const c = cursor ?? { x: 0.5, y: 0.5, z: 0.5 };
    // a window opened in answer gets this block as its origin (machine targets, container views)
    this.pendingOpenOrigin = { x: pos.x, y: pos.y, z: pos.z };
    const origin = this.pendingOpenOrigin;
    if (this.openOriginTimer) clearTimeout(this.openOriginTimer);
    this.openOriginTimer = setTimeout(() => {
      this.openOriginTimer = null;
      if (this.pendingOpenOrigin === origin) this.pendingOpenOrigin = null;
    }, 3000);
    this.openOriginTimer.unref?.();
    const prevSneak = this.sneakOverride;
    if (opts?.sneak !== undefined) this.sneakOverride = opts.sneak;
    try {
      this.syncEntityActions(); // a Shift+right-click may arrive before the next 50 ms movement tick
      if (opts?.yaw !== undefined) {
        this.setLook(opts.yaw, opts.pitch ?? this.phys.pitch);
      } else {
        this.lookAt({ x: pos.x + c.x, y: pos.y + c.y, z: pos.z + c.z }, this.eyeHeight(this.isSneaking()));
      }
      this.send('look', { yaw: this.phys.yaw, pitch: this.phys.pitch, onGround: this.phys.onGround });
      this.send('block_place', { location: pos, direction: face, hand, cursorX: c.x, cursorY: c.y, cursorZ: c.z });
      this.send('arm_animation', { hand });
    } finally {
      if (opts?.sneak !== undefined) {
        this.sneakOverride = prevSneak;
        this.syncEntityActions();
      }
    }
  }

  /** Place held block against `against` face; confirm by block change at the resulting position. */
  async place(
    target: Vec3,
    signal: AbortSignal,
    opts?: { face?: number; cursor?: { x: number; y: number; z: number }; yaw?: number; pitch?: number; sneak?: boolean },
  ): Promise<void> {
    this.requireReady();
    if (this.distTo(target) > REACH) throw new ActionError(`放置位置超出 ${REACH}`, 'blocked');
    const cur = this.world.getInfo(target.x, target.y, target.z);
    const curSt = this.world.getState(target.x, target.y, target.z);
    if (!cur || curSt === undefined) throw new ActionError('放置位置区块未加载', 'blocked');
    if (cur.collision !== 'none' || (!this.blocks.isAirState(curSt) && !cur.fluid)) throw new ActionError('放置位置已被占用', 'invalid');
    const faces: [Vec3, number][] = [[{ x: 0, y: -1, z: 0 }, 1], [{ x: 0, y: 1, z: 0 }, 0], [{ x: 0, y: 0, z: -1 }, 3], [{ x: 0, y: 0, z: 1 }, 2], [{ x: -1, y: 0, z: 0 }, 5], [{ x: 1, y: 0, z: 0 }, 4]];
    let against: Vec3 | null = null, face = 1;
    let againstInfo: BlockInfo | null = null;
    if (opts?.face !== undefined) {
      const match = faces.find(([, f]) => f === opts.face);
      if (match) {
        const [o, f] = match;
        const nx = target.x + o.x, ny = target.y + o.y, nz = target.z + o.z;
        const n = this.world.getInfo(nx, ny, nz);
        const ns = this.world.getState(nx, ny, nz);
        if (n && ns !== undefined && !this.blocks.isAirState(ns) && !n.fluid) {
          against = { x: nx, y: ny, z: nz };
          againstInfo = n;
          face = f;
        }
      }
      if (!against) throw new ActionError(`指定方向 face=${opts.face} 旁没有可依附方块`, 'invalid');
    } else {
      let fallback: { pos: Vec3; face: number; info: BlockInfo } | null = null;
      let partialClean: { pos: Vec3; face: number; info: BlockInfo } | null = null;
      let partialFallback: { pos: Vec3; face: number; info: BlockInfo } | null = null;
      for (const [o, f] of faces) {
        const adj = { x: target.x + o.x, y: target.y + o.y, z: target.z + o.z };
        const n = this.world.getInfo(adj.x, adj.y, adj.z);
        if (!n || n.fluid) continue;
        if (n.collision === 'full') {
          if (!this.isLikelyInteractiveBlock(adj, n)) {
            against = adj; againstInfo = n; face = f; break;
          }
          if (!fallback) fallback = { pos: adj, face: f, info: n };
        } else if (n.collision === 'partial') {
          const ns = this.world.getState(adj.x, adj.y, adj.z);
          if (ns !== undefined && !this.blocks.isAirState(ns)) {
            if (!this.isLikelyInteractiveBlock(adj, n)) {
              if (!partialClean) partialClean = { pos: adj, face: f, info: n };
            } else if (!partialFallback) {
              partialFallback = { pos: adj, face: f, info: n };
            }
          }
        }
      }
      const chosenFallback = fallback ?? partialClean ?? partialFallback;
      if (!against && chosenFallback) {
        against = chosenFallback.pos;
        againstInfo = chosenFallback.info;
        face = chosenFallback.face;
      }
      if (!against) throw new ActionError('没有可依附的完整方块面或支撑体', 'invalid');
    }
    // must not place inside own body
    const p = this.phys.pos;
    if (Math.abs(target.x + 0.5 - p.x) < 0.8 && Math.abs(target.z + 0.5 - p.z) < 0.8 && target.y >= Math.floor(p.y) - 0 && target.y <= Math.floor(p.y + 1.8)) throw new ActionError('放置位置与角色重叠', 'invalid');
    const autoSneak = opts?.sneak === undefined && this.isLikelyInteractiveBlock(against, againstInfo);
    const applySneak = opts?.sneak !== undefined ? opts.sneak : autoSneak ? true : undefined;
    const c = opts?.cursor ?? { x: 0.5, y: 0.5, z: 0.5 };
    const previousWindow = this.inv.open?.gen ?? null;
    const prevSneak = this.sneakOverride;
    if (applySneak !== undefined) this.sneakOverride = applySneak;
    try {
      if (opts?.yaw !== undefined) {
        this.setLook(opts.yaw, opts.pitch ?? this.phys.pitch);
        this.send('look', { yaw: this.phys.yaw, pitch: this.phys.pitch, onGround: this.phys.onGround });
      } else {
        this.lookAt({ x: target.x + 0.5, y: target.y + 0.5, z: target.z + 0.5 }, this.eyeHeight(this.isSneaking()));
        this.send('look', { yaw: this.phys.yaw, pitch: this.phys.pitch, onGround: this.phys.onGround });
      }
      this.syncEntityActions();
      this.send('block_place', { location: against, direction: face, hand: 0, cursorX: c.x, cursorY: c.y, cursorZ: c.z });
      this.send('arm_animation', { hand: 0 });
      const wasFluid = !!cur.fluid;
      const t0 = Date.now();
      while (Date.now() - t0 < 3000) {
        await sleep(50, signal);
        const s = this.world.getState(target.x, target.y, target.z);
        if (s !== undefined && !this.blocks.isAirState(s) && (!wasFluid || s !== curSt)) return;
        if (this.inv.open && this.inv.open.gen !== previousWindow)
          throw new ActionError('右键相邻方块打开了界面，没有放置方块；请换可放置的方块面，或先潜行再放置', 'blocked');
      }
      throw new ActionError('服务器未确认放置', 'unknown');
    } finally {
      if (applySneak !== undefined) {
        this.sneakOverride = prevSneak;
        this.syncEntityActions();
      }
    }
  }

  dropHeld(mode: 'one' | 'all', aimAt?: Vec3) {
    this.requireReady();
    if (aimAt) {
      this.lookAt(aimAt);
      this.send('look', { yaw: this.phys.yaw, pitch: this.phys.pitch, onGround: this.phys.onGround });
    }
    this.send('block_dig', { status: mode === 'all' ? 3 : 4, location: { x: 0, y: 0, z: 0 }, face: 0 });
  }

  async useItemHold(opts: { holdMs?: number; hand?: 0 | 1; sneak?: boolean; yaw?: number; pitch?: number }, signal: AbortSignal): Promise<void> {
    this.requireReady();
    const hand = opts.hand ?? 0;
    if (hand === 1 && !versionSpecOf(this.mcVersion).hasOffhand) {
      throw new ActionError('当前版本不支持副手使用物品', 'invalid');
    }
    const holdMs = Math.max(0, Math.min(opts.holdMs ?? 0, 5000));
    if (opts.yaw !== undefined || opts.pitch !== undefined) {
      this.setLook(opts.yaw ?? this.phys.yaw, opts.pitch ?? this.phys.pitch);
      this.send('look', { yaw: this.phys.yaw, pitch: this.phys.pitch, onGround: this.phys.onGround });
    }
    const prevSneak = this.sneakOverride;
    if (opts.sneak !== undefined) this.sneakOverride = opts.sneak;
    try {
      this.syncEntityActions();
      this.send('use_item', { hand });
      if (holdMs > 0) {
        try {
          await sleep(holdMs, signal);
        } finally {
          this.send('block_dig', { status: 5, location: { x: 0, y: 0, z: 0 }, face: 0 });
        }
      }
    } finally {
      if (opts.sneak !== undefined) {
        this.sneakOverride = prevSneak;
        this.syncEntityActions();
      }
    }
  }

  async eatHeld(signal: AbortSignal, timeoutMs = 2400): Promise<{ ate: boolean; food: number }> {
    this.requireReady();
    const startFood = this.food;
    const heldIdx = 36 + this.inv.heldSlot;
    const startCount = this.inv.player[heldIdx]?.count ?? 0;
    if (startCount <= 0) throw new ActionError('当前主手没有物品可食用', 'invalid');
    this.send('use_item', { hand: 0 });
    const t0 = Date.now();
    let finished = false;
    try {
      while (Date.now() - t0 < timeoutMs) {
        await sleep(50, signal);
        const nowCount = this.inv.player[heldIdx]?.count ?? 0;
        if (this.food > startFood || nowCount < startCount) {
          finished = true;
          return { ate: true, food: this.food };
        }
      }
      return { ate: false, food: this.food };
    } finally {
      if (!finished) {
        this.send('block_dig', { status: 5, location: { x: 0, y: 0, z: 0 }, face: 0 });
      }
    }
  }

  swapOffhand() {
    this.requireReady();
    if (!versionSpecOf(this.mcVersion).hasOffhand) {
      throw new ActionError('当前版本不支持副手切换', 'invalid');
    }
    this.send('block_dig', { status: 6, location: { x: 0, y: 0, z: 0 }, face: 0 });
  }

  attack(entityId: number) {
    this.requireReady();
    const e = this.entities.get(entityId);
    if (!e) throw new ActionError('目标实体不存在', 'invalid');
    if (e.kind === 'player') throw new ActionError('禁止攻击玩家', 'invalid');
    const d = Math.hypot(e.pos.x - this.phys.pos.x, e.pos.y - this.phys.pos.y, e.pos.z - this.phys.pos.z);
    if (d > 3.5) throw new ActionError('目标超出攻击距离', 'blocked');
    this.lookAt({ x: e.pos.x, y: e.pos.y + 1, z: e.pos.z });
    this.send('use_entity', { target: entityId, mouse: 1 });
    this.send('arm_animation', { hand: 0 });
    e.lastHitAt = Date.now();
  }

  /** right-click an entity like the vanilla client ("interact"): villager trading, riding, ... */
  useEntity(entityId: number, opts?: { sneak?: boolean; hand?: 0 | 1 }) {
    this.requireReady();
    const hand = opts?.hand ?? 0;
    if (hand === 1 && !versionSpecOf(this.mcVersion).hasOffhand) throw new ActionError('当前版本不支持副手实体交互', 'invalid');
    const e = this.entities.get(entityId);
    if (!e) throw new ActionError('目标实体不存在', 'invalid');
    const d = Math.hypot(e.pos.x - this.phys.pos.x, e.pos.y - this.phys.pos.y, e.pos.z - this.phys.pos.z);
    if (d > 3.5) throw new ActionError('目标超出交互距离', 'blocked');
    this.lookAt({ x: e.pos.x, y: e.pos.y + 1, z: e.pos.z });
    const prevSneak = this.sneakOverride;
    if (opts?.sneak !== undefined) this.sneakOverride = opts.sneak;
    try {
      this.syncEntityActions();
      // 1.12.2: interact (0) carries the hand; 1.7.10 has no hand field
      this.send('use_entity', this.mcVersion === '1.7.10' ? { target: entityId, mouse: 0 } : { target: entityId, mouse: 0, hand });
    } finally {
      if (opts?.sneak !== undefined) {
        this.sneakOverride = prevSneak;
        this.syncEntityActions();
      }
    }
  }

  private upsertEntity(e: EntityRec) {
    this.entities.set(e.id, e);
    this.emit('entities', [e], []);
  }
}

