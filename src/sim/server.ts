// ============================================================================================
// PROTOCOL SIMULATOR — NOT a Minecraft server. A minimal 1.12.2 protocol peer used for automated
// end-to-end tests of this project. Evidence produced with it is labelled "simulator" everywhere.
// Binds 127.0.0.1 only. Implements vanilla-equivalent click/transaction semantics for the slot
// rules it models (chest, furnace-like machine, FML mod machine).
// ============================================================================================
import http from 'node:http';
import { createRequire } from 'node:module';
import { Reader, Writer } from '../server/forge/fml.js';
const require = createRequire(import.meta.url);
const mc = require('minecraft-protocol');
const vanillaItems = require('minecraft-data')('1.12.2').itemsArray as { id: number; name: string }[];
const PChunk = require('prismarine-chunk')('1.12.2');
const Vec3 = require('vec3');

type Item = { id: number; count: number; damage: number; nbt?: unknown } | null;
interface P { x: number; y: number; z: number }

export const IDS = {
  air: 0, stone: 1, grass: 2, dirt: 3, cobble: 4, bedrock: 7, water: 9, ironOre: 15, chest: 54, furnace: 61, tallgrass: 31,
  modBlock: 300, modMachine: 301, ironIngot: 265, ironHelmet: 306, ironChestplate: 307, rottenFlesh: 367, modDust: 4100, enchantTable: 116, dye: 351, log: 17, planks: 5, craftingTable: 58,
};
const STACK: Record<number, number> = { 306: 1, 307: 1 };
/** armor slot (5 head .. 8 feet) of the armor items the simulator knows (vanilla Slot.isItemValid of ContainerPlayer) */
const ARMOR_SLOT: Record<number, number> = { 306: 5, 307: 6 };
const stackOf = (id: number) => STACK[id] ?? 64;

export interface SimOptions {
  port: number; controlPort: number; forge: boolean; windowIdCycle: number; smeltMs: number;
  /** online mode: verify logins at this session server (e.g. the fake skin site's <root>/sessionserver) */
  sessionServer?: string;
}

// online mode: minecraft-protocol's server always asks Mojang's session server (it passes no host). Test-only:
// point that default at the configured session server. Clients always pass their host explicitly (unaffected).
let SIM_SESSION_HOST = '';
let yggPatched = false;
function patchSessionHost(host: string) {
  SIM_SESSION_HOST = host;
  if (yggPatched) return;
  const ygg = createRequire(import.meta.url)('yggdrasil');
  const orig = ygg.server;
  ygg.server = (o: any) => orig({ ...o, host: o?.host ?? (SIM_SESSION_HOST || undefined) });
  yggPatched = true;
}

interface Container {
  kind: 'chest' | 'furnace' | 'modmachine' | 'enchant' | 'crafting';
  pos: P;
  slots: Item[];
  progress: number;
}

interface PlayerState {
  client: any;
  username: string;
  entityId: number;
  pos: P;
  /** profile uuid (online: from the session server, offline: derived from the name) + signed properties (skin) */
  uuid: string;
  properties: { name: string; value: string; signature?: string }[];
  /** facing (degrees), relayed to the other players like a server does */
  yaw?: number;
  pitch?: number;
  inv: Item[]; // 46 slots (player window layout)
  cursor: Item;
  held: number;
  window: { id: number; c: Container } | null;
  pendingTeleport: number | null;
  dimension: number;
  fmlDone: boolean;
  lastConfirm: number;
  /** window slots changed by machines since this player's last container sync (see `realism`) */
  deferred?: Set<number>;
  /** in play state and visible to other players */
  joined?: boolean;
  /** experience level (set via the control API) */
  xpLevel?: number;
  /** player health & food level */
  health?: number;
  food?: number;
  /** 0 survival, 1 creative (set via the control API /stats gameMode) */
  gameMode?: number;
  /** vanilla chatSpamThresholdCount: +20 per chat packet, -1 per tick (time-based here), kick above 200 */
  spam?: { v: number; at: number };
}

/** simulator's own enchanting model (deterministic): option costs, clue enchantments and their levels */
const SIM_ENCHANT = { costs: [1, 2, 3], clues: [16, 34, 32], levels: [1, 1, 2] };

/** the simulator's own 2x2 recipes (player inventory grid): one log -> 4 planks, 2x2 planks -> crafting table */
function craft2x2(grid: Item[]): Item {
  const filled = grid.filter(Boolean) as NonNullable<Item>[];
  if (filled.length === 1 && filled[0]!.id === IDS.log) return { id: IDS.planks, count: 4, damage: filled[0]!.damage & 3 };
  if (filled.length === 4 && filled.every((i) => i.id === IDS.planks)) return { id: IDS.craftingTable, count: 1, damage: 0 };
  return null;
}

/** the simulator's 3x3 workbench recipes */
function craft3x3(grid: Item[]): Item {
  const filled = grid.filter(Boolean) as NonNullable<Item>[];
  if (filled.length === 1 && filled[0]!.id === IDS.log) return { id: IDS.planks, count: 4, damage: filled[0]!.damage & 3 };
  if (filled.length === 4) {
    for (const [a, b, c, d] of [[0, 1, 3, 4], [1, 2, 4, 5], [3, 4, 6, 7], [4, 5, 7, 8]]) {
      if (grid[a!]?.id === IDS.planks && grid[b!]?.id === IDS.planks && grid[c!]?.id === IDS.planks && grid[d!]?.id === IDS.planks) {
        return { id: IDS.craftingTable, count: 1, damage: 0 };
      }
    }
  }
  // 8 cobblestone ring -> furnace (slot 5 center empty -> index 4)
  if (filled.length === 8 && !grid[4] && [0, 1, 2, 3, 5, 6, 7, 8].every((idx) => grid[idx]?.id === IDS.cobble)) {
    return { id: IDS.furnace, count: 1, damage: 0 };
  }
  // 5 iron ingots top arch -> iron helmet (indices 0,1,2,3,5)
  if (filled.length === 5 && [0, 1, 2, 3, 5].every((idx) => grid[idx]?.id === IDS.ironIngot)) {
    return { id: IDS.ironHelmet, count: 1, damage: 0 };
  }
  return null;
}

function sameItem(a: Item, b: Item) {
  return !!a && !!b && a.id === b.id && a.damage === b.damage && JSON.stringify(a.nbt ?? null) === JSON.stringify(b.nbt ?? null);
}
function eqStack(a: Item, b: Item) {
  if (!a && !b) return true;
  return !!a && !!b && sameItem(a, b) && a.count === b.count;
}
const wire = (i: Item) => (i ? { blockId: i.id, itemCount: i.count, itemDamage: i.damage, ...(i.nbt ? { nbtData: i.nbt } : {}) } : { blockId: -1 });
const fromWire = (w: any): Item => (!w || w.blockId === -1 ? null : { id: w.blockId, count: w.itemCount, damage: w.itemDamage ?? 0, nbt: w.nbtData ?? undefined });
const withCount = (i: NonNullable<Item>, n: number): Item => (n <= 0 ? null : { ...i, count: n });

/** degrees -> protocol angle byte (signed, 1/256 turn) */
function angleByte(deg: number): number { const b = Math.round((deg * 256) / 360) & 0xff; return b > 127 ? b - 256 : b; }

export class SimServer {
  server: any;
  control: http.Server | null = null;
  blocks = new Map<string, number>(); // "x,y,z" -> state overrides on top of generated terrain
  containers = new Map<string, Container>();
  players = new Map<string, PlayerState>();
  /** saved data of disconnected players (vanilla playerdata equivalent) */
  offline = new Map<string, { inv: Item[]; pos: P; dimension: number }>();
  mobs = new Map<number, { id: number; type: number; pos: P; hp: number }>();
  items = new Map<number, { id: number; pos: P; item: NonNullable<Item> }>();
  tileEntities = new Map<string, { x: number; y: number; z: number; id: string; data: Record<string, unknown> }>();
  catalysts = new Map<string, { inputId: number; outputId: number; teId: string }>();
  nextEntity = 1000;
  windowCounter = 0;
  faults = { rejectNext: 0, dropConfirmNext: 0, delayConfirmMs: 0, badSlotNext: 0, holdInitialInventoryNext: 0, forbidResyncClick: false };
  /** Vanilla 1.12.2 behaviours observed on a real Forge server (docs/mcp-real-server-verification.md):
   *  - clickSwallow: tile entities tick after players, so a machine's slot change is only sent on the NEXT
   *    player tick; an accepted click in between runs detectAndSendChanges with isChangingQuantityOnly=true,
   *    which marks those changes as sent WITHOUT sending them to the clicker (they silently go stale).
   *  - litFurnace: a burning furnace is a different block id (62 lit_furnace) than an idle one (61). */
  realism = { clickSwallow: true, litFurnace: true };
  /** clicks/accepted/rejected: real (state-changing) clicks only; resyncRequests: the client's no-op
   *  "end drag at -999" sync requests (always rejected by design -> full window contents) */
  stats = { clicks: 0, accepted: 0, rejected: 0, resyncs: 0, resyncRequests: 0, digs: 0, places: 0, kills: 0, playerAttacks: 0 };
  private timers: NodeJS.Timeout[] = [];

  constructor(public opt: SimOptions) {
    this.resetWorld();
  }

  // ------------------------------------------------------------------ world
  static k(x: number, y: number, z: number) { return `${x},${y},${z}`; }
  resetWorld() {
    this.blocks.clear();
    this.containers.clear();
    this.mobs.clear();
    this.items.clear();
    const set = (x: number, y: number, z: number, id: number, meta = 0) => this.blocks.set(SimServer.k(x, y, z), (id << 4) | meta);
    // base: chest (原料箱), furnace (一号机器), output chest (成品箱), mod machine
    set(3, 6, 0, IDS.chest, 2);
    set(3, 6, 3, IDS.furnace, 2);
    set(3, 6, -3, IDS.chest, 2);
    set(3, 6, 6, IDS.modMachine);
    set(3, 6, 9, IDS.enchantTable);
    set(3, 6, -6, IDS.craftingTable);
    const raw: Item[] = new Array(27).fill(null);
    raw[0] = { id: IDS.ironOre, count: 64, damage: 0 };
    raw[1] = { id: IDS.ironOre, count: 64, damage: 0 };
    raw[2] = { id: IDS.cobble, count: 32, damage: 0 };
    raw[5] = { id: IDS.stone, count: 10, damage: 0 };
    this.containers.set(SimServer.k(3, 6, 0), { kind: 'chest', pos: { x: 3, y: 6, z: 0 }, slots: raw, progress: 0 });
    this.containers.set(SimServer.k(3, 6, -3), { kind: 'chest', pos: { x: 3, y: 6, z: -3 }, slots: new Array(27).fill(null), progress: 0 });
    this.containers.set(SimServer.k(3, 6, 3), { kind: 'furnace', pos: { x: 3, y: 6, z: 3 }, slots: [null, null, null], progress: 0 });
    this.containers.set(SimServer.k(3, 6, 6), { kind: 'modmachine', pos: { x: 3, y: 6, z: 6 }, slots: [null, null], progress: 0 });
    this.containers.set(SimServer.k(3, 6, 9), { kind: 'enchant', pos: { x: 3, y: 6, z: 9 }, slots: [null, null], progress: 0 });
    this.containers.set(SimServer.k(3, 6, -6), { kind: 'crafting', pos: { x: 3, y: 6, z: -6 }, slots: new Array(10).fill(null), progress: 0 });
    // unknown-collision mod block pillar
    set(-2, 6, 6, IDS.modBlock); set(-2, 7, 6, IDS.modBlock);
    // plants (no collision), water pool, a pit (cliff) to walk off
    for (let x = -1; x <= 1; x++) set(x, 6, -6, IDS.tallgrass, 1);
    for (let x = 6; x <= 8; x++) for (let z = -2; z <= 0; z++) set(x, 5, z, IDS.water);
    for (let x = -8; x <= -7; x++) for (let z = -8; z <= -7; z++) for (let y = 2; y <= 5; y++) set(x, y, z, IDS.air);
    // mining area: stones on the surface
    for (let x = -6; x <= -4; x++) for (let z = -2; z <= 0; z++) set(x, 6, z, IDS.stone);
    // a wall to path around
    for (let z = -4; z <= 4; z++) set(0, 6, z, z === 2 ? IDS.air : IDS.cobble), set(0, 7, z, z === 2 ? IDS.air : IDS.cobble);
    set(0, 8, 2, IDS.cobble);
  }

  baseState(x: number, y: number, z: number): number {
    if (y === 0) return IDS.bedrock << 4;
    if (y >= 1 && y <= 3) return IDS.stone << 4;
    if (y === 4) return IDS.dirt << 4;
    if (y === 5) return IDS.grass << 4;
    return 0;
  }
  stateAt(x: number, y: number, z: number) {
    return this.blocks.get(SimServer.k(x, y, z)) ?? this.baseState(x, y, z);
  }
  setState(x: number, y: number, z: number, st: number) {
    this.blocks.set(SimServer.k(x, y, z), st);
    for (const p of this.players.values()) p.client.write('block_change', { location: { x, y, z }, type: st });
  }
  chunkRadius = 4;
  buildChunk(cx: number, cz: number) {
    const c = new PChunk();
    const pos = new Vec3(0, 0, 0);
    for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) for (let y = 0; y < 16; y++) {
      const st = this.stateAt(cx * 16 + x, y, cz * 16 + z);
      if (st) { pos.x = x; pos.y = y; pos.z = z; c.setBlockStateId(pos, st); }
    }
    for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) for (let y = 0; y < 256; y++) { pos.x = x; pos.y = y; pos.z = z; c.setSkyLight(pos, 15); }
    return c;
  }
  sendChunks(p: PlayerState) {
    for (let cx = -this.chunkRadius; cx < this.chunkRadius; cx++)
      for (let cz = -this.chunkRadius; cz < this.chunkRadius; cz++) {
        const ch = this.buildChunk(cx, cz);
        const blockEntities = [...this.tileEntities.values()]
          .filter((te) => (te.x >> 4) === cx && (te.z >> 4) === cz)
          .map((te) => this.buildTeNbt(te));
        p.client.write('map_chunk', { x: cx, z: cz, groundUp: true, bitMap: ch.getMask(), chunkData: ch.dump(), blockEntities });
      }
  }

  private buildTeNbt(te: { x: number; y: number; z: number; id: string; data: Record<string, unknown> }) {
    const val: Record<string, unknown> = {
      id: { type: 'string', value: te.id },
      x: { type: 'int', value: te.x },
      y: { type: 'int', value: te.y },
      z: { type: 'int', value: te.z },
    };
    for (const [k, v] of Object.entries(te.data)) {
      if (typeof v === 'number') val[k] = { type: 'int', value: Math.floor(v) };
      else if (typeof v === 'string') val[k] = { type: 'string', value: v };
    }
    return { type: 'compound', name: '', value: val };
  }

  setTileEntity(x: number, y: number, z: number, id: string, data: Record<string, unknown> = {}) {
    const k = SimServer.k(x, y, z);
    const te = { x, y, z, id, data };
    this.tileEntities.set(k, te);
    const nbt = this.buildTeNbt(te);
    for (const p of this.players.values()) p.client.write('tile_entity_data', { location: { x, y, z }, action: 1, nbtData: nbt });
  }

  spawnModEntity(modId: string, modEntityTypeId: number, pos: P) {
    const eid = this.nextEntity++;
    const w = new Writer()
      .u8(2)
      .i32(eid)
      .str(modId)
      .i32(modEntityTypeId);
    const uuidBuf = Buffer.alloc(16);
    uuidBuf.writeUInt32BE(eid, 12);
    w.parts.push(uuidBuf);
    const doubles = Buffer.alloc(24);
    doubles.writeDoubleBE(pos.x, 0);
    doubles.writeDoubleBE(pos.y, 8);
    doubles.writeDoubleBE(pos.z, 16);
    w.parts.push(doubles);
    w.u8(0).u8(0).u8(0);
    w.parts.push(Buffer.from([0x7f, 0, 0, 0, 0])); // end-of-datawatcher + throwerId=0 + custom payload ignored
    const payload = w.buf();
    for (const p of this.players.values()) p.client.write('custom_payload', { channel: 'FML', data: payload });
    return eid;
  }

  // ------------------------------------------------------------------ lifecycle
  start(): Promise<void> {
    if (this.opt.sessionServer) patchSessionHost(this.opt.sessionServer);
    this.server = mc.createServer({
      'online-mode': !!this.opt.sessionServer, host: '127.0.0.1', port: this.opt.port, version: '1.12.2', maxPlayers: 5, motd: 'new-web-mc protocol simulator',
      beforePing: (resp: any) => {
        if (this.opt.forge) resp.modinfo = { type: 'FML', modList: [{ modid: 'minecraft', version: '1.12.2' }, { modid: 'forge', version: '14.23.5.2860' }, { modid: 'testmod', version: '1.0' }] };
        return resp;
      },
    });
    this.server.on('login', (client: any) => this.onLogin(client));
    this.timers.push(setInterval(() => this.tickMachines(), 100));
    this.timers.push(setInterval(() => this.tickMobs(), 250));
    this.startControl();
    return new Promise((res) => this.server.on('listening', () => res()));
  }

  stop() {
    for (const t of this.timers) clearInterval(t);
    for (const p of this.players.values()) try { p.client.end('sim stop'); } catch { /* */ }
    this.server?.close();
    this.control?.close();
  }

  private onLogin(client: any) {
    const p: PlayerState = {
      client, username: client.username, entityId: this.nextEntity++, pos: { x: 1.5, y: 6, z: 0.5 },
      uuid: String(client.uuid ?? ''), properties: Array.isArray(client.profile?.properties) ? client.profile.properties : [], inv: new Array(46).fill(null), cursor: null,
      held: 0, window: null, pendingTeleport: null, dimension: 0, fmlDone: !this.opt.forge, lastConfirm: 0,
    };
    const saved = this.offline.get(p.username);
    if (saved) {
      // like vanilla playerdata: inventory, position and dimension survive reconnects
      p.inv = saved.inv; p.pos = saved.pos; p.dimension = saved.dimension;
      this.offline.delete(p.username);
    } else {
      p.inv[36] = { id: IDS.cobble, count: 16, damage: 0 };
      p.inv[37] = { id: 276, count: 1, damage: 0, nbt: { type: 'compound', name: '', value: { display: { type: 'compound', value: { Name: { type: 'string', value: 'Test Sword' } } } } } };
    }
    this.players.set(p.username, p);
    client.on('end', () => {
      if (this.players.get(p.username) !== p) return;
      this.players.delete(p.username);
      if (p.joined) for (const q of this.visiblePeers(p)) {
        q.client.write('entity_destroy', { entityIds: [p.entityId] });
        q.client.write('player_info', { action: 'remove_player', data: [{ uuid: p.uuid }] });
      }
      p.joined = false;
      // vanilla: closing the container on logout drops the carried (cursor) stack into the world
      if (p.cursor) { this.dropItem({ ...p.pos }, p.cursor); p.cursor = null; }
      // ... and so are the items left in the 2x2 crafting grid (ContainerPlayer.onContainerClosed for a disconnected player)
      for (let i = 1; i <= 4; i++) { const g = p.inv[i]; if (g) this.dropItem({ ...p.pos }, g); p.inv[i] = null; }
      p.inv[0] = null;
      p.window = null;
      this.offline.set(p.username, { inv: p.inv, pos: { ...p.pos }, dimension: p.dimension });
    });
    // never swallow silently: a serializer error here breaks the outbound stream for this player
    client.on('error', (e: Error) => console.error(`[sim] ${p.username}: ${e.message}`));
    client.on('packet', (d: any, meta: any) => { try { this.onPacket(p, meta.name, d); } catch (e) { console.error('[sim] packet error', meta.name, e); } });
    if (this.opt.forge) {
      const hostOk = String(client.serverHost ?? '').includes('\0FML\0');
      if (!hostOk) { client.end('This server requires FML/Forge to be installed.'); return; }
      client.write('custom_payload', { channel: 'REGISTER', data: Buffer.from('FML|HS\0FML\0FML|MP\0FML\0FORGE') });
      client.write('custom_payload', { channel: 'FML|HS', data: new Writer().u8(0).u8(2).i32(0).buf() });
    } else this.join(p);
  }

  private join(p: PlayerState) {
    const c = p.client;
    c.write('login', { entityId: p.entityId, gameMode: 0, dimension: 0, difficulty: 1, maxPlayers: 5, levelType: 'flat', reducedDebugInfo: false });
    c.write('custom_payload', { channel: 'MC|Brand', data: Buffer.from([9, ...Buffer.from('simulator')]) });
    this.sendChunks(p);
    this.teleport(p, p.pos, 0);
    if (this.faults.holdInitialInventoryNext > 0) this.faults.holdInitialInventoryNext--;
    else {
      c.write('window_items', { windowId: 0, items: p.inv.map(wire) });
      c.write('set_slot', { windowId: -1, slot: -1, item: wire(null) });
    }
    c.write('update_health', { health: 20, food: 20, foodSaturation: 5 });
    c.write('experience', { experienceBar: 0, level: 0, totalExperience: 0 }); // real servers send it on join
    for (const m of this.mobs.values()) this.spawnMobFor(p, m);
    // player list like a real server: everyone (incl. yourself) with the signed skin property, before any spawn
    const peers = this.visiblePeers(p);
    c.write('player_info', { action: 'add_player', data: [p, ...peers].map((q) => this.infoEntry(q)) });
    for (const q of peers) q.client.write('player_info', { action: 'add_player', data: [this.infoEntry(p)] });
    // other players (same dimension) become visible to each other — lets tests prove players are never attacked
    for (const q of peers) { this.spawnPlayerFor(p, q); this.spawnPlayerFor(q, p); }
    p.joined = true;
  }

  private visiblePeers(p: PlayerState) {
    return [...this.players.values()].filter((q) => q !== p && q.joined && q.dimension === p.dimension);
  }

  private infoEntry(q: PlayerState) {
    return { uuid: q.uuid, name: q.username, properties: q.properties.map((x) => ({ name: x.name, value: x.value, ...(x.signature ? { signature: x.signature } : {}) })), gamemode: 0, ping: 0 };
  }

  private spawnPlayerFor(viewer: PlayerState, q: PlayerState) {
    viewer.client.write('named_entity_spawn', { entityId: q.entityId, playerUUID: q.uuid, x: q.pos.x, y: q.pos.y, z: q.pos.z, yaw: angleByte(q.yaw ?? 0), pitch: angleByte(q.pitch ?? 0), metadata: [] });
  }

  teleport(p: PlayerState, pos: P, flags: number, look: { yaw: number; pitch: number } = { yaw: 0, pitch: 0 }) {
    const id = Math.floor(Math.random() * 100000);
    p.pendingTeleport = id;
    if (!flags) p.pos = { ...pos };
    else p.pos = { x: p.pos.x + (flags & 1 ? pos.x : 0), y: p.pos.y + (flags & 2 ? pos.y : 0), z: p.pos.z + (flags & 4 ? pos.z : 0) };
    p.client.write('position', { x: pos.x, y: pos.y, z: pos.z, yaw: look.yaw, pitch: look.pitch, flags, teleportId: id });
  }

  private fmlHandle(p: PlayerState, data: Buffer) {
    const r = new Reader(data);
    const disc = r.i8();
    const send = (b: Buffer) => p.client.write('custom_payload', { channel: 'FML|HS', data: b });
    if (disc === 2) { // client ModList -> send ours
      const w = new Writer().u8(2).varint(3).str('minecraft').str('1.12.2').str('forge').str('14.23.5.2860').str('testmod').str('1.0');
      send(w.buf());
    } else if (disc === -1) {
      const phase = r.u8();
      if (phase === 2) {
        const reg = (hasMore: boolean, name: string, ids: [string, number][]) => {
          const w = new Writer().u8(3).bool(hasMore).str(name).varint(ids.length);
          for (const [k, v] of ids) w.str(k).varint(v);
          w.varint(0).varint(0);
          send(w.buf());
        };
        reg(true, 'minecraft:blocks', [['minecraft:stone', 1], ['minecraft:chest', 54], ['minecraft:furnace', 61], ['minecraft:lit_furnace', 62], ['minecraft:enchanting_table', 116], ['testmod:mystery_block', 300], ['testmod:grinder', 301]]);
        // Forge's item registry contains the vanilla items as well as mod items. Keep the simulator's
        // creative inventory useful by reporting the complete vanilla registry, not only the ingot used
        // by machine tests.
        reg(false, 'minecraft:items', [...vanillaItems.map((it) => [`minecraft:${it.name}`, it.id] as [string, number]), ['testmod:dust', 4100]]);
      } else if (phase === 3) send(new Writer().u8(0xff).u8(2).buf());
      else if (phase === 4) send(new Writer().u8(0xff).u8(3).buf());
      else if (phase === 5) { p.fmlDone = true; this.join(p); }
    }
  }

  // ------------------------------------------------------------------ packets
  private onPacket(p: PlayerState, name: string, d: any) {
    switch (name) {
      case 'custom_payload':
        if (d.channel === 'FML|HS') this.fmlHandle(p, d.data);
        return;
      case 'teleport_confirm': if (d.teleportId === p.pendingTeleport) p.pendingTeleport = null; return;
      case 'position': case 'position_look': case 'look':
        if (p.pendingTeleport !== null) return; // vanilla ignores movement until teleport confirmed
        if (name !== 'look') p.pos = { x: d.x, y: d.y, z: d.z };
        if (name !== 'position') { p.yaw = d.yaw; p.pitch = d.pitch; }
        if (p.joined) {
          const yaw = angleByte(p.yaw ?? 0), pitch = angleByte(p.pitch ?? 0);
          for (const q of this.visiblePeers(p)) {
            q.client.write('entity_teleport', { entityId: p.entityId, x: p.pos.x, y: p.pos.y, z: p.pos.z, yaw, pitch, onGround: true });
            if (name !== 'position') q.client.write('entity_head_rotation', { entityId: p.entityId, headYaw: yaw });
          }
        }
        if (name !== 'look') this.pickupNear(p);
        return;
      case 'held_item_slot': p.held = d.slotId; return;
      case 'chat': return this.onChat(p, String(d.message ?? ''));
      case 'tab_complete': return this.onTabComplete(p, String(d.text ?? ''));
      case 'set_creative_slot': return this.onCreative(p, d);
      case 'window_click': this.onClick(p, d); if (p.window?.c.kind === 'enchant') this.sendEnchantProps(p); return;
      case 'enchant_item': return this.onEnchant(p, d);
      case 'close_window':
        if (p.window && p.window.id === d.windowId) {
          if (p.window.c.kind === 'crafting') this.closeCraftingWindow(p, p.window.c);
          p.window = null;
        } else if (d.windowId === 0 && !p.window) this.closePlayerWindow(p);
        return;
      case 'block_place': return this.onPlace(p, d);
      case 'block_dig': return this.onDig(p, d);
      case 'use_item': return this.onUseItem(p, d);
      case 'use_entity': return this.onUseEntity(p, d);
      case 'client_command': if (d.actionId === 0) this.respawn(p, 0); return;
    }
  }

  private openWindow(p: PlayerState, c: Container) {
    this.windowCounter = (this.windowCounter % this.opt.windowIdCycle) + 1;
    const id = this.windowCounter;
    p.window = { id, c };
    if (c.kind === 'modmachine') {
      const w = new Writer().u8(1).i32(id).str('testmod').i32(7).i32(c.pos.x).i32(c.pos.y).i32(c.pos.z);
      p.client.write('custom_payload', { channel: 'FML', data: w.buf() });
    } else {
      const type = c.kind === 'chest' ? 'minecraft:chest' : c.kind === 'enchant' ? 'minecraft:enchanting_table' : c.kind === 'crafting' ? 'minecraft:crafting_table' : 'minecraft:furnace';
      const title = c.kind === 'chest' ? 'Chest' : c.kind === 'enchant' ? 'Enchant' : c.kind === 'crafting' ? 'Crafting' : 'Furnace';
      const wireSlotCount = c.kind === 'crafting' ? 0 : c.slots.length;
      p.client.write('open_window', { windowId: id, inventoryType: type, windowTitle: JSON.stringify({ text: title }), slotCount: wireSlotCount });
    }
    this.sendWindow(p);
    if (c.kind === 'enchant') this.sendEnchantProps(p);
    if (c.kind === 'furnace') this.sendFurnaceProps(p, c);
  }

  private sendWindow(p: PlayerState) {
    if (!p.window) { p.client.write('window_items', { windowId: 0, items: p.inv.map(wire) }); }
    else p.client.write('window_items', { windowId: p.window.id, items: [...p.window.c.slots, ...p.inv.slice(9, 45)].map(wire) });
    p.client.write('set_slot', { windowId: -1, slot: -1, item: wire(p.cursor) });
  }

  private onPlace(p: PlayerState, d: any) {
    const l = d.location;
    const c = this.containers.get(SimServer.k(l.x, l.y, l.z));
    const dist = Math.hypot(l.x + 0.5 - p.pos.x, l.y + 0.5 - (p.pos.y + 1.62), l.z + 0.5 - p.pos.z);
    if (dist > 6) return;
    if (c) return this.openWindow(p, c);
    const held = p.inv[36 + p.held];
    if (!held || held.id >= 256) return;
    const off = [[0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1], [-1, 0, 0], [1, 0, 0]][d.direction] ?? [0, 1, 0];
    const t = { x: l.x + off[0]!, y: l.y + off[1]!, z: l.z + off[2]! };
    if (this.stateAt(t.x, t.y, t.z) >> 4 !== 0 && this.stateAt(t.x, t.y, t.z) >> 4 !== IDS.tallgrass) return;
    this.setState(t.x, t.y, t.z, (held.id << 4) | ((held.damage ?? 0) & 15));
    p.inv[36 + p.held] = withCount(held, held.count - 1);
    p.client.write('set_slot', { windowId: 0, slot: 36 + p.held, item: wire(p.inv[36 + p.held]!) });
    this.stats.places++;
  }

  private onDig(p: PlayerState, d: any) {
    if (d.status === 3 || d.status === 4) {
      const idx = 36 + p.held;
      const held = p.inv[idx];
      if (!held) return;
      const dropCount = d.status === 3 ? held.count : 1;
      const dropped: NonNullable<Item> = { ...held, count: dropCount };
      p.inv[idx] = withCount(held, held.count - dropCount);
      this.slotUpdate(p, idx);
      const yaw = ((p.yaw ?? 0) * Math.PI) / 180;
      const pitch = ((p.pitch ?? 0) * Math.PI) / 180;
      let ix = p.pos.x, iy = p.pos.y + 1.32, iz = p.pos.z;
      let vx = -Math.sin(yaw) * Math.cos(pitch) * 0.3;
      let vy = -Math.sin(pitch) * 0.3 + 0.1;
      let vz = Math.cos(yaw) * Math.cos(pitch) * 0.3;
      const baseY = Math.floor(p.pos.y);
      let matchedHit: { hitX: number; cy: number; hitZ: number; cat: { inputId: number; outputId: number; teId: string } } | null = null;
      for (let t = 0; t < 40; t++) {
        vy -= 0.04;
        ix += vx; iy += vy; iz += vz;
        vy *= 0.98;
        vx *= 0.98;
        vz *= 0.98;
        const hitX = Math.floor(ix), hitZ = Math.floor(iz);
        if (!matchedHit && iy <= baseY + 1.05) {
          for (const cy of [Math.floor(iy), baseY]) {
            const cat = this.catalysts.get(SimServer.k(hitX, cy, hitZ));
            if (cat && dropped.id === cat.inputId) {
              matchedHit = { hitX, cy, hitZ, cat };
              break;
            }
          }
          if (matchedHit) break;
        }
        if (iy <= baseY + 0.15) break;
      }
      const dropPos = { x: ix, y: Math.max(1, iy), z: iz };
      const eid = this.dropItemRet(dropPos, dropped);
      if (matchedHit) {
        const { hitX, cy, hitZ, cat } = matchedHit;
        setTimeout(() => {
          if (!this.items.has(eid)) return;
          this.items.delete(eid);
          for (const q of this.players.values()) q.client.write('entity_destroy', { entityIds: [eid] });
          const te = this.tileEntities.get(SimServer.k(hitX, cy, hitZ));
          if (te) this.setTileEntity(hitX, cy, hitZ, te.id, { ...te.data, mana: Math.max(0, Number(te.data.mana ?? 1000) - 250 * dropCount) });
          this.dropItem({ x: hitX + 0.5, y: cy + 1.0, z: hitZ + 0.5 }, { id: cat.outputId, count: dropCount, damage: 0 });
        }, 120);
      }
      return;
    }
    if (d.status !== 2) return;
    const l = d.location;
    const st = this.stateAt(l.x, l.y, l.z);
    if (!st || st >> 4 === IDS.bedrock) return;
    const id = st >> 4;
    this.setState(l.x, l.y, l.z, 0);
    this.tileEntities.delete(SimServer.k(l.x, l.y, l.z));
    this.stats.digs++;
    const drop = id === IDS.stone ? IDS.cobble : id === IDS.grass ? IDS.dirt : id;
    if (!this.containers.has(SimServer.k(l.x, l.y, l.z))) this.dropItem({ x: l.x + 0.5, y: l.y + 0.2, z: l.z + 0.5 }, { id: drop, count: 1, damage: 0 });
  }

  private onUseItem(p: PlayerState, _d: any) {
    const idx = 36 + p.held;
    const held = p.inv[idx];
    if (!held) return;
    // Simulated food consumption (apple 260, bread 297, cooked beef 364, rotten flesh 367)
    if ([260, 297, 364, 367].includes(held.id)) {
      const startHeld = p.held;
      setTimeout(() => {
        if (this.players.get(p.username) !== p || p.held !== startHeld) return;
        const cur = p.inv[36 + startHeld];
        if (!cur || cur.id !== held.id) return;
        p.inv[36 + startHeld] = withCount(cur, cur.count - 1);
        this.slotUpdate(p, 36 + startHeld);
        p.food = Math.min(20, (p.food ?? 12) + 4);
        p.client.write('update_health', { health: p.health ?? 20, food: p.food, foodSaturation: 5 });
      }, 150);
    }
  }

  dropItemRet(pos: P, item: NonNullable<Item>): number {
    const eid = this.nextEntity++;
    this.items.set(eid, { id: eid, pos, item });
    for (const p of this.players.values()) {
      p.client.write('spawn_entity', { entityId: eid, objectUUID: '00000000-0000-0000-0000-' + String(eid).padStart(12, '0'), type: 2, x: pos.x, y: pos.y, z: pos.z, pitch: 0, yaw: 0, objectData: 1, velocity: { x: 0, y: 0, z: 0 } });
      p.client.write('entity_metadata', { entityId: eid, metadata: [{ key: 6, type: 5, value: wire(item) }] });
    }
    return eid;
  }

  dropItem(pos: P, item: NonNullable<Item>) {
    this.dropItemRet(pos, item);
  }

  private pickupNear(p: PlayerState) {
    for (const it of [...this.items.values()]) {
      if (Math.hypot(it.pos.x - p.pos.x, it.pos.y - p.pos.y, it.pos.z - p.pos.z) > 1.8) continue;
      if (!this.addToInv(p, it.item)) continue;
      this.items.delete(it.id);
      for (const q of this.players.values()) { q.client.write('collect', { collectedEntityId: it.id, collectorEntityId: p.entityId, pickupItemCount: it.item.count }); q.client.write('entity_destroy', { entityIds: [it.id] }); }
    }
  }

  addToInv(p: PlayerState, item: NonNullable<Item>): boolean {
    const order = [...Array(9).keys()].map((i) => 36 + i).concat([...Array(27).keys()].map((i) => 9 + i));
    let left = item.count;
    for (const i of order) { const s = p.inv[i]; if (s && sameItem(s, item) && s.count < stackOf(s.id)) { const n = Math.min(left, stackOf(s.id) - s.count); p.inv[i] = { ...s, count: s.count + n }; left -= n; this.slotUpdate(p, i); if (!left) return true; } }
    for (const i of order) { if (!p.inv[i]) { p.inv[i] = { ...item, count: left }; this.slotUpdate(p, i); return true; } }
    return false;
  }

  private slotUpdate(p: PlayerState, invIdx: number) {
    if (p.window && invIdx >= 9 && invIdx <= 44) p.client.write('set_slot', { windowId: p.window.id, slot: p.window.c.slots.length + invIdx - 9, item: wire(p.inv[invIdx]!) });
    else p.client.write('set_slot', { windowId: 0, slot: invIdx, item: wire(p.inv[invIdx]!) });
  }

  /** vanilla ContainerPlayer.onContainerClosed: the carried stack is dropped, the grid goes back into the inventory
   *  (placeItemBackInInventory: merge, then the first empty slot, hotbar first; dropped if full); changes are sent
   *  like the next detectAndSendChanges */
  private closePlayerWindow(p: PlayerState) {
    if (p.cursor) { this.dropItem({ ...p.pos }, p.cursor); p.cursor = null; }
    const order = [...Array(9).keys()].map((i) => 36 + i).concat([...Array(27).keys()].map((i) => 9 + i));
    for (let g = 1; g <= 4; g++) {
      const it = p.inv[g];
      if (!it) continue;
      p.inv[g] = null;
      let left = it.count;
      for (const i of order) { const s = p.inv[i]; if (left && s && sameItem(s, it) && s.count < stackOf(s.id)) { const n = Math.min(left, stackOf(s.id) - s.count); p.inv[i] = { ...s, count: s.count + n }; left -= n; this.slotUpdate(p, i); } }
      for (const i of order) { if (left && !p.inv[i]) { p.inv[i] = { ...it, count: left }; left = 0; this.slotUpdate(p, i); } }
      if (left) this.dropItem({ ...p.pos }, { ...it, count: left });
      this.slotUpdate(p, g);
    }
    if (p.inv[0]) { p.inv[0] = null; this.slotUpdate(p, 0); }
  }

  private closeCraftingWindow(p: PlayerState, c: Container) {
    if (p.cursor) { this.dropItem({ ...p.pos }, p.cursor); p.cursor = null; }
    for (let g = 1; g <= 9; g++) {
      const it = c.slots[g];
      c.slots[g] = null;
      if (!it) continue;
      if (!this.addToInv(p, it)) this.dropItem({ ...p.pos }, it);
    }
    c.slots[0] = null;
  }

  /** vanilla processCreativeInventoryAction: creative only, slot 1..45, count <= 64, damage >= 0; no confirmation —
   *  the change reaches the client with the next tick's detectAndSendChanges (only while no container is open) */
  /** chat like a vanilla 1.12 server: illegal characters and spam kick, "<name> text" to everyone, a few commands */
  chatLog: { username: string; message: string }[] = [];
  private onChat(p: PlayerState, msg: string) {
    this.chatLog.push({ username: p.username, message: msg });
    const now = Date.now();
    const sp = p.spam ?? { v: 0, at: now };
    sp.v = Math.max(0, sp.v - ((now - sp.at) / 1000) * 20) + 20;
    sp.at = now;
    p.spam = sp;
    for (const ch of msg) { const c = ch.codePointAt(0)!; if (c < 32 || c === 127 || c === 0xa7) { p.client.end(JSON.stringify({ translate: 'multiplayer.disconnect.illegal_characters' })); return; } }
    if (sp.v > 200) { p.client.end(JSON.stringify({ translate: 'disconnect.spam' })); return; }
    const sys = (m: unknown) => p.client.write('chat', { message: JSON.stringify(m), position: 1 });
    if (msg.startsWith('/')) {
      const [cmd, ...args] = msg.slice(1).split(' ');
      if (cmd === 'help') return sys({ text: '可用命令：/help /list /gamemode <0|1>', color: 'yellow' });
      if (cmd === 'list') return sys({ translate: 'commands.players.list', with: [String(this.players.size), '5'], extra: [{ text: '\n' + [...this.players.keys()].join(', ') }] });
      if (cmd === 'gamemode' && (args[0] === '0' || args[0] === '1')) {
        p.gameMode = Number(args[0]);
        p.client.write('game_state_change', { reason: 'change_game_mode', gameMode: p.gameMode });
        return sys({ text: `Your game mode has been updated`, color: 'gray', italic: true });
      }
      return sys({ translate: 'commands.generic.notFound', color: 'red' });
    }
    const line = JSON.stringify({ translate: 'chat.type.text', with: [{ text: p.username, color: 'aqua' }, msg] });
    for (const q of this.players.values()) q.client.write('chat', { message: line, position: 0 });
  }
  private onTabComplete(p: PlayerState, text: string) {
    const cmds = ['/gamemode', '/give', '/help', '/list', '/tp'];
    const last = text.slice(text.lastIndexOf(' ') + 1);
    const matches = text.startsWith('/') && !text.includes(' ')
      ? cmds.filter((c) => c.startsWith(text))
      : [...this.players.keys()].filter((n) => n.toLowerCase().startsWith(last.toLowerCase()));
    p.client.write('tab_complete', { matches });
  }

  private onCreative(p: PlayerState, d: any) {
    if (p.gameMode !== 1) return;
    const it = fromWire(d.item);
    if (!(d.slot >= 1 && d.slot <= 45) || (it && (it.count > 64 || it.count < 1 || it.damage < 0))) return;
    p.inv[d.slot] = it;
    const slot = d.slot;
    setTimeout(() => { if (!p.window && this.players.get(p.username) === p) p.client.write('set_slot', { windowId: 0, slot, item: wire(p.inv[slot]!) }); }, 50);
  }

  /** vanilla slotChangedCraftingGrid: the result is recomputed and always sent explicitly as set_slot */
  private updateCraftResult(p: PlayerState) {
    if (p.window?.c.kind === 'crafting') {
      const res = craft3x3(p.window.c.slots.slice(1, 10));
      p.window.c.slots[0] = res;
      p.client.write('set_slot', { windowId: p.window.id, slot: 0, item: wire(res) });
      return;
    }
    p.inv[0] = craft2x2(p.inv.slice(1, 5));
    p.client.write('set_slot', { windowId: 0, slot: 0, item: wire(p.inv[0]!) });
  }

  // vanilla-equivalent PICKUP click + transaction semantics
  private onClick(p: PlayerState, d: any) {
    const isResyncReq = d.mode === 5 && d.slot === -999;
    if (isResyncReq) this.stats.resyncRequests++;
    else this.stats.clicks++;
    const winId = d.windowId;
    const isPlayer = winId === 0;
    if (!isPlayer && (!p.window || p.window.id !== winId)) return; // vanilla ignores clicks on non-open windows (no confirmation)
    if (isPlayer && p.window) return;
    const c = p.window?.c;
    const clen = c ? c.slots.length : 0;
    const get = (i: number): Item => (isPlayer ? p.inv[i]! : i < clen ? c!.slots[i]! : p.inv[9 + i - clen]!) ?? null;
    const set = (i: number, v: Item) => { if (isPlayer) p.inv[i] = v; else if (i < clen) c!.slots[i] = v; else p.inv[9 + i - clen] = v; };
    const armor = (i: number) => isPlayer && i >= 5 && i <= 8;
    const accepts = (i: number, it: Item) => !(c && !isPlayer && ((c.kind === 'furnace' && i === 2) || (c.kind === 'modmachine' && i === 1) || (c.kind === 'crafting' && i === 0))) && !(isPlayer && i === 0)
      && (!armor(i) || (!!it && ARMOR_SLOT[it.id] === i));
    const slot = d.slot;
    let pre: Item = null;
    let gridChanged = false;
    const isCraftTable = !isPlayer && c?.kind === 'crafting';
    if (d.mode === 0 && (isPlayer || isCraftTable) && slot === 0) {
      // crafting result (SlotCrafting): take it when the cursor is empty or holds the same item with room; each grid
      // slot loses one item. The grid change is NOT sent to the clicker (isChangingQuantityOnly), the new result is.
      pre = get(0);
      const r = pre, cur = p.cursor;
      if (r && (!cur || (sameItem(cur, r) && cur.count + r.count <= stackOf(r.id)))) {
        p.cursor = cur ? { ...cur, count: cur.count + r.count } : { ...r };
        const maxG = isPlayer ? 4 : 9;
        for (let i = 1; i <= maxG; i++) { const g = get(i); if (g) set(i, withCount(g, g.count - 1)); }
        gridChanged = true;
      }
    } else if (d.mode === 0 && slot >= 0) {
      if ((isPlayer && slot >= 1 && slot <= 4) || (isCraftTable && slot >= 1 && slot <= 9)) gridChanged = true;
      pre = get(slot);
      const s = pre ? { ...pre } : null;
      let cur = p.cursor ? { ...p.cursor } : null;
      const lim = armor(slot) ? 1 : 64; // armor slots hold one item
      if (!s) { if (cur && accepts(slot, cur)) { const n = Math.min(d.mouseButton === 0 ? cur.count : 1, lim); set(slot, withCount(cur, n)); cur = withCount(cur, cur.count - n); } }
      else if (!cur) { const k = d.mouseButton === 0 ? s.count : Math.floor((s.count + 1) / 2); cur = withCount(s, k); set(slot, withCount(s, s.count - k)); }
      else if (accepts(slot, cur)) {
        if (sameItem(s, cur)) { const n = Math.max(0, Math.min(d.mouseButton === 0 ? cur.count : 1, lim - s.count)); if (n) { set(slot, withCount(s, s.count + n)); cur = withCount(cur, cur.count - n); } }
        else if (cur.count <= lim) { set(slot, cur); cur = s; }
      } else if (sameItem(s, cur) && s.count + cur.count <= lim) { cur = withCount(cur, cur.count + s.count); set(slot, null); }
      p.cursor = cur;
    } else if (d.mode === 1 && slot >= 0 && !isPlayer) {
      pre = get(slot);
      if (pre && slot < clen) {
        // container -> first available player slot (swallowed by isChangingQuantityOnly)
        for (let pi = clen; pi < clen + 36; pi++) {
          if (!get(pi)) { set(pi, { ...pre }); set(slot, null); break; }
        }
      } else if (pre && slot >= clen) {
        // player -> first accepting container slot
        for (let ci = 0; ci < clen; ci++) {
          if (!get(ci) && accepts(ci, pre)) { set(ci, { ...pre }); set(slot, null); break; }
        }
      }
    } else if (d.mode === 5) {
      pre = null; // no drag in progress: vanilla resets drag, nothing happens
    } else {
      pre = null; // other modes unsupported by the simulator: treated as no-op
    }
    if (gridChanged) this.updateCraftResult(p); // sent during the click, i.e. before the confirmation
    const clientItem = fromWire(d.item);
    if (isResyncReq && this.faults.forbidResyncClick) {
      p.client.end('forbidResyncClick: intentional resync click refused');
      return;
    }
    let accept = eqStack(pre, clientItem);
    if (!isResyncReq && this.faults.rejectNext > 0) { this.faults.rejectNext--; accept = false; }
    const respond = () => {
      if (!isResyncReq && this.faults.dropConfirmNext > 0) { this.faults.dropConfirmNext--; return; }
      p.client.write('transaction', { windowId: winId, action: d.action, accepted: accept });
      if (!accept) { if (!isResyncReq) this.stats.rejected++; this.stats.resyncs++; this.sendWindow(p); p.deferred?.clear(); }
      else { if (!isResyncReq) this.stats.accepted++; if (this.realism.clickSwallow) p.deferred?.clear(); } // isChangingQuantityOnly: swallowed
      if (this.faults.badSlotNext > 0) { this.faults.badSlotNext--; p.client.write('set_slot', { windowId: winId, slot: 0, item: { blockId: 1, itemCount: -5, itemDamage: 0 } }); }
    };
    if (this.faults.delayConfirmMs) setTimeout(respond, this.faults.delayConfirmMs); else respond();
  }

  // ------------------------------------------------------------------ window properties
  /** furnace: vanilla property ids (0 burn, 1 item burn time, 2 cook, 3 total); the simulator's own timing */
  private sendFurnaceProps(p: PlayerState, c: Container) {
    if (!p.window || p.window.c !== c) return;
    const total = 200, cook = Math.min(total, Math.floor((c.progress / this.opt.smeltMs) * total));
    const burning = c.progress > 0;
    const vals = [burning ? 1200 : 0, 1600, cook, total];
    vals.forEach((value, property) => p.client.write('craft_progress_bar', { windowId: p.window!.id, property, value }));
  }
  private sendEnchantProps(p: PlayerState) {
    const c = p.window?.c;
    if (!c || c.kind !== 'enchant') return;
    const has = !!c.slots[0] && !c.slots[0].nbt;
    const vals = [...SIM_ENCHANT.costs.map((x) => (has ? x : 0)), 0, ...SIM_ENCHANT.clues.map((x) => (has ? x : -1)), ...SIM_ENCHANT.levels.map((x) => (has ? x : -1))];
    vals.forEach((value, property) => p.client.write('craft_progress_bar', { windowId: p.window!.id, property, value }));
  }
  /** vanilla ContainerEnchantment.enchantItem rules; nothing is sent back when refused (like vanilla) */
  private onEnchant(p: PlayerState, d: any) {
    const c = p.window?.c;
    if (!c || c.kind !== 'enchant' || p.window!.id !== d.windowId) return;
    const i = d.enchantment as number;
    const cost = SIM_ENCHANT.costs[i];
    const item = c.slots[0], lapis = c.slots[1];
    if (cost === undefined || !item || item.nbt || !lapis || lapis.id !== IDS.dye || lapis.damage !== 4 || lapis.count < i + 1 || (p.xpLevel ?? 0) < cost) return;
    c.slots[1] = withCount(lapis, lapis.count - (i + 1));
    c.slots[0] = { ...item, nbt: { type: 'compound', name: '', value: { ench: { type: 'list', value: { type: 'compound', value: [{ id: { type: 'short', value: SIM_ENCHANT.clues[i]! }, lvl: { type: 'short', value: SIM_ENCHANT.levels[i]! } }] } } } } };
    p.xpLevel = (p.xpLevel ?? 0) - (i + 1);
    p.client.write('experience', { experienceBar: 0, level: p.xpLevel, totalExperience: 0 });
    p.client.write('set_slot', { windowId: p.window!.id, slot: 0, item: wire(c.slots[0]) });
    p.client.write('set_slot', { windowId: p.window!.id, slot: 1, item: wire(c.slots[1]) });
    this.sendEnchantProps(p);
  }

  // ------------------------------------------------------------------ machines
  private tickMachines() {
    // next "player tick": send machine changes deferred from the previous tick (unless a click swallowed them)
    for (const p of this.players.values()) {
      if (!p.deferred?.size) continue;
      if (p.window) for (const i of p.deferred) p.client.write('set_slot', { windowId: p.window.id, slot: i, item: wire(p.window.c.slots[i] ?? null) });
      p.deferred.clear();
    }
    for (const c of this.containers.values()) {
      if (c.kind === 'chest' || c.kind === 'enchant' || c.kind === 'crafting') continue;
      if (c.kind === 'furnace') for (const p of this.players.values()) if (p.window?.c === c) this.sendFurnaceProps(p, c);
      if (c.kind === 'furnace' && this.realism.litFurnace) {
        const i0 = c.slots[0], o0 = c.slots[2];
        const burning = !!i0 && i0.id === IDS.ironOre && !(o0 && (o0.id !== IDS.ironIngot || o0.count >= 64));
        const cur = this.stateAt(c.pos.x, c.pos.y, c.pos.z);
        const want = ((burning ? IDS.furnace + 1 : IDS.furnace) << 4) | (cur & 15);
        if (cur !== want) this.setState(c.pos.x, c.pos.y, c.pos.z, want);
      }
      const inp = c.slots[0];
      const outIdx = c.kind === 'furnace' ? 2 : 1;
      const want = c.kind === 'furnace' ? IDS.ironOre : IDS.cobble;
      const prod = c.kind === 'furnace' ? IDS.ironIngot : IDS.modDust;
      const out = c.slots[outIdx];
      if (!inp || inp.id !== want || (out && (out.id !== prod || out.count >= 64))) { c.progress = 0; continue; }
      c.progress += 100;
      if (c.progress < this.opt.smeltMs) continue;
      c.progress = 0;
      c.slots[0] = withCount(inp, inp.count - 1);
      c.slots[outIdx] = out ? { ...out, count: out.count + 1 } : { id: prod, count: 1, damage: 0 };
      for (const p of this.players.values()) if (p.window?.c === c) {
        if (this.realism.clickSwallow) { (p.deferred ??= new Set()).add(0); p.deferred.add(outIdx); continue; }
        p.client.write('set_slot', { windowId: p.window.id, slot: 0, item: wire(c.slots[0] ?? null) });
        p.client.write('set_slot', { windowId: p.window.id, slot: outIdx, item: wire(c.slots[outIdx]!) });
      }
    }
  }

  // ------------------------------------------------------------------ mobs
  spawnZombie(pos: P) {
    const m = { id: this.nextEntity++, type: 54, pos, hp: 3 };
    this.mobs.set(m.id, m);
    for (const p of this.players.values()) this.spawnMobFor(p, m);
    return m.id;
  }
  private spawnMobFor(p: PlayerState, m: { id: number; type: number; pos: P }) {
    p.client.write('spawn_entity_living', { entityId: m.id, entityUUID: '00000000-0000-0000-0000-' + String(m.id).padStart(12, '0'), type: m.type, x: m.pos.x, y: m.pos.y, z: m.pos.z, yaw: 0, pitch: 0, headPitch: 0, velocity: { x: 0, y: 0, z: 0 }, metadata: [] });
  }
  private tickMobs() { /* stationary mobs keep tests deterministic */ }
  private onUseEntity(p: PlayerState, d: any) {
    if (d.mouse !== 1) return;
    const m = this.mobs.get(d.target);
    if (!m) {
      if ([...this.players.values()].some((q) => q.entityId === d.target)) this.stats.playerAttacks++;
      return;
    }
    if (Math.hypot(m.pos.x - p.pos.x, m.pos.y - p.pos.y, m.pos.z - p.pos.z) > 6) return;
    m.hp--;
    if (m.hp <= 0) {
      this.mobs.delete(m.id);
      this.stats.kills++;
      for (const q of this.players.values()) q.client.write('entity_destroy', { entityIds: [m.id] });
      this.dropItem({ ...m.pos }, { id: IDS.rottenFlesh, count: 1, damage: 0 });
    }
  }

  respawn(p: PlayerState, dim: number) {
    p.window = null;
    p.health = 20;
    p.dimension = dim;
    p.client.write('respawn', { dimension: dim, difficulty: 1, gamemode: 0, levelType: 'flat' });
    this.sendChunks(p);
    this.teleport(p, { x: 1.5, y: 6, z: 0.5 }, 0);
    p.client.write('window_items', { windowId: 0, items: p.inv.map(wire) });
    p.client.write('update_health', { health: 20, food: 20, foodSaturation: 5 });
  }

  // ------------------------------------------------------------------ control API (tests only, loopback)
  private startControl() {
    this.control = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const j = body ? JSON.parse(body) : {};
        const url = req.url ?? '';
        const ok = (v: unknown = { ok: true }) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(v)); };
        const pl = j.username ? this.players.get(j.username) : undefined;
        if (url === '/state') return ok(this.snapshot());
        if (url === '/fault') { Object.assign(this.faults, j); return ok(this.faults); }
        if (url === '/sync-inventory' && pl) { this.sendWindow(pl); return ok(); }
        if (url === '/kick' && pl) { pl.client.end(j.reason ?? 'kicked by test'); return ok(); }
        if (url === '/teleport' && pl) { this.teleport(pl, j.pos, j.flags ?? 0, { yaw: j.yaw ?? 0, pitch: j.pitch ?? 0 }); return ok(); }
        if (url === '/respawn' && pl) { this.respawn(pl, j.dimension ?? 0); return ok(); }
        if (url === '/zombie') return ok({ id: this.spawnZombie(j.pos) });
        if (url === '/setblock') { this.setState(j.x, j.y, j.z, j.state); return ok(); }
        if (url === '/give' && pl) { this.addToInv(pl, j.item); return ok(); }
        if (url === '/container') { const c = this.containers.get(SimServer.k(j.x, j.y, j.z)); if (c && j.slots) { c.slots = j.slots; } return ok(c ?? null); }
        if (url === '/unload' && pl) { pl.client.write('unload_chunk', { chunkX: j.cx, chunkZ: j.cz }); return ok(); }
        if (url === '/reset') { this.resetWorld(); return ok(); }
        // player state / messages (event trigger tests)
        if (url === '/hurt' && pl) { pl.health = Math.max(0, (pl.health ?? 20) - (j.amount ?? 1)); pl.food = j.food ?? pl.food ?? 20; pl.client.write('update_health', { health: pl.health, food: pl.food, foodSaturation: 5 }); return ok({ health: pl.health }); }
        if (url === '/heal' && pl) { pl.health = j.health ?? 20; pl.client.write('update_health', { health: pl.health, food: j.food ?? 20, foodSaturation: 5 }); return ok({ health: pl.health }); }
        if (url === '/chat' && pl) { pl.client.write('chat', { message: JSON.stringify(j.json ?? { text: String(j.text ?? '') }), position: j.position ?? 0 }); return ok(); }
        if (url === '/chatlog') return ok(this.chatLog.slice(-50));
        if (url === '/time' && pl) { pl.client.write('update_time', { age: [0, 1000], time: [j.time < 0 ? -1 : 0, j.time | 0] }); return ok(); }
        if (url === '/xp' && pl) { pl.xpLevel = j.level ?? 0; pl.client.write('experience', { experienceBar: 0, level: pl.xpLevel, totalExperience: 0 }); return ok(); }
        if (url === '/stats' && pl) {
          // HUD values in the real 1.12.2 packet shapes: experience, own attributes, own metadata, effects, health
          if (j.xp) { pl.xpLevel = j.xp.level ?? 0; pl.client.write('experience', { experienceBar: j.xp.bar ?? 0, level: pl.xpLevel, totalExperience: j.xp.total ?? 0 }); }
          if (Array.isArray(j.attributes)) {
            pl.client.write('entity_update_attributes', {
              entityId: pl.entityId,
              properties: j.attributes.map((a: { key: string; value: number; modifiers?: { amount: number; operation: number }[] }, i: number) => ({
                key: a.key, value: a.value,
                modifiers: (a.modifiers ?? []).map((m, k) => ({ uuid: `00000000-0000-0000-0000-0000000${String(i).padStart(2, '0')}${String(k).padStart(3, '0')}`, amount: m.amount, operation: m.operation })),
              })),
            });
          }
          if (Array.isArray(j.metadata)) pl.client.write('entity_metadata', { entityId: pl.entityId, metadata: j.metadata });
          if (j.effect) {
            if (j.effect.remove) pl.client.write('remove_entity_effect', { entityId: pl.entityId, effectId: j.effect.id });
            else pl.client.write('entity_effect', { entityId: pl.entityId, effectId: j.effect.id, amplifier: 0, duration: 600, hideParticles: 0 });
          }
          if (typeof j.gameMode === 'number') { pl.gameMode = j.gameMode; pl.client.write('game_state_change', { reason: 'change_game_mode', gameMode: j.gameMode }); }
          if (j.health) { pl.health = j.health.health; pl.client.write('update_health', { health: j.health.health, food: j.health.food ?? 20, foodSaturation: j.health.saturation ?? 5 }); }
          return ok();
        }
        if (url === '/payload' && pl) { pl.client.write('custom_payload', { channel: String(j.channel), data: Buffer.from(String(j.hex ?? ''), 'hex') }); return ok(); }
        res.writeHead(404); res.end('{}');
      });
    });
    this.control.listen(this.opt.controlPort, '127.0.0.1');
  }

  snapshot() {
    const cs: Record<string, unknown> = {};
    for (const [k, c] of this.containers) cs[k] = { kind: c.kind, slots: c.slots };
    const ps: Record<string, unknown> = {};
    for (const [n, p] of this.players) ps[n] = { pos: p.pos, inv: p.inv, cursor: p.cursor, window: p.window?.id ?? null, dimension: p.dimension, gameMode: p.gameMode ?? 0 };
    for (const [n, o] of this.offline) ps[n] = { pos: o.pos, inv: o.inv, cursor: null, window: null, dimension: o.dimension, offline: true };
    return { containers: cs, players: ps, stats: this.stats, mobs: [...this.mobs.values()], items: [...this.items.values()] };
  }
}
