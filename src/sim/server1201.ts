// ============================================================================================
// PROTOCOL 763 (Minecraft 1.20.1) SIMULATOR — NOT a Minecraft server.
// Binds 127.0.0.1 only. Supports vanilla 1.20.1 & Forge FML3 handshake, negative-Y terrain
// (minY = -64, worldHeight = 384), 1.20.1 stateId container transactions, sequence acks,
// chat_message/chat_command, blockEntities, and spawn_entity + entity_metadata (key 8).
// ============================================================================================
import http from 'node:http';
import { createRequire } from 'node:module';
import zlib from 'node:zlib';
import { Writer } from '../server/forge/fml.js';
import {
  encodeLoginWrapper,
  FML3_HANDSHAKE_CHANNEL,
  FML3_LOGIN_WRAPPER,
  FML3_S2C_CONFIG_DATA,
  FML3_S2C_MOD_LIST,
  FML3_S2C_REGISTRY,
  unwrapLoginWrapper,
} from '../server/forge/fml3.js';

const require = createRequire(import.meta.url);
const mc = require('minecraft-protocol');
const mcData = require('minecraft-data')('1.20.1');
const nbt = require('prismarine-nbt');
const PChunk = require('prismarine-chunk')('1.20.1');
const Vec3 = require('vec3');

export type Sim1201Item = { id: number; count: number; nbt?: unknown } | null;
interface P { x: number; y: number; z: number }

export const IDS_1201 = {
  air: 0,
  stoneState: mcData.blocksByName.stone.defaultState as number,
  bedrockState: mcData.blocksByName.bedrock.defaultState as number,
  deepslateState: mcData.blocksByName.deepslate.defaultState as number,
  deepslateIronOreState: mcData.blocksByName.deepslate_iron_ore.defaultState as number,
  chestState: mcData.blocksByName.chest.defaultState as number,
  furnaceState: mcData.blocksByName.furnace.defaultState as number,
  craftingTableState: mcData.blocksByName.crafting_table.defaultState as number,
  caveAirState: mcData.blocksByName.cave_air.defaultState as number,
  cobblestoneItem: mcData.itemsByName.cobblestone.id as number,
  rawIronItem: mcData.itemsByName.raw_iron.id as number,
  ironOreItem: mcData.itemsByName.iron_ore.id as number,
  ironIngotItem: mcData.itemsByName.iron_ingot.id as number,
  oakPlanksItem: mcData.itemsByName.oak_planks.id as number,
  craftingTableItem: mcData.itemsByName.crafting_table.id as number,
  deepslateIronOreItem: mcData.itemsByName.deepslate_iron_ore.id as number,
  diamondPickaxeItem: mcData.itemsByName.diamond_pickaxe.id as number,
  cobbleState: mcData.blocksByName.cobblestone.defaultState as number,
  oakPlanksState: mcData.blocksByName.oak_planks.defaultState as number,
};

export interface Sim1201Options {
  port: number;
  controlPort?: number;
  forge?: boolean;
  spawnY?: number;
}

interface Container1201 {
  kind: 'chest' | 'furnace' | 'crafting';
  pos: P;
  slots: Sim1201Item[];
  stateId: number;
}

interface Player1201 {
  client: any;
  username: string;
  entityId: number;
  pos: P;
  inv: Sim1201Item[]; // 46 slots
  playerStateId: number;
  cursor: Sim1201Item;
  held: number;
  window: { id: number; c: Container1201 } | null;
  pendingTeleport: number | null;
  joined: boolean;
}

const wire1201 = (it: Sim1201Item) =>
  it ? { present: true, itemId: it.id, itemCount: it.count, ...(it.nbt ? { nbtData: it.nbt } : {}) } : { present: false };

const fromWire1201 = (w: any): Sim1201Item =>
  !w || !w.present ? null : { id: Number(w.itemId), count: Number(w.itemCount), ...(w.nbtData ? { nbt: w.nbtData } : {}) };

const sameItem = (a: Sim1201Item, b: Sim1201Item) =>
  !!a && !!b && a.id === b.id && JSON.stringify(a.nbt ?? null) === JSON.stringify(b.nbt ?? null);

const withCount = (it: NonNullable<Sim1201Item>, n: number): Sim1201Item => (n <= 0 ? null : { ...it, count: n });

function craft3x3(grid: Sim1201Item[]): Sim1201Item {
  const filled = grid.filter(Boolean) as NonNullable<Sim1201Item>[];
  if (filled.length === 4 && [0, 1, 3, 4].every((i) => grid[i]?.id === IDS_1201.oakPlanksItem)) {
    return { id: IDS_1201.craftingTableItem, count: 1 };
  }
  return null;
}

export class SimServer1201 {
  server: any = null;
  control: http.Server | null = null;
  blocks = new Map<string, number>();
  containers = new Map<string, Container1201>();
  players = new Map<string, Player1201>();
  mobs = new Map<number, { id: number; type: number; pos: P }>();
  items = new Map<number, { id: number; pos: P; item: NonNullable<Sim1201Item> }>();
  nextEntity = 2000;
  windowCounter = 0;
  stats = {
    digs: 0,
    places: 0,
    clicks: 0,
    resyncRequests: 0,
    fmlHandshakes: 0,
    chats: [] as string[],
    commands: [] as string[],
    sequences: [] as number[],
  };
  private timers: NodeJS.Timeout[] = [];

  constructor(public opt: Sim1201Options) {
    this.resetWorld();
  }

  static k(x: number, y: number, z: number) { return `${x},${y},${z}`; }
  get spawnY() { return this.opt.spawnY ?? -59; }

  resetWorld() {
    this.blocks.clear();
    this.containers.clear();
    this.mobs.clear();
    this.items.clear();
    const sy = this.spawnY;
    this.blocks.set(SimServer1201.k(3, sy, 0), IDS_1201.chestState);
    this.blocks.set(SimServer1201.k(3, sy, -3), IDS_1201.chestState);
    this.blocks.set(SimServer1201.k(3, sy, 3), IDS_1201.furnaceState);
    this.blocks.set(SimServer1201.k(3, sy, -6), IDS_1201.craftingTableState);
    this.blocks.set(SimServer1201.k(-4, sy, -1), IDS_1201.deepslateIronOreState);

    const raw = new Array<Sim1201Item>(27).fill(null);
    raw[0] = { id: IDS_1201.ironOreItem, count: 16 };
    raw[1] = { id: IDS_1201.oakPlanksItem, count: 8 };
    this.containers.set(SimServer1201.k(3, sy, 0), { kind: 'chest', pos: { x: 3, y: sy, z: 0 }, slots: raw, stateId: 1 });
    this.containers.set(SimServer1201.k(3, sy, -3), { kind: 'chest', pos: { x: 3, y: sy, z: -3 }, slots: new Array(27).fill(null), stateId: 1 });
    this.containers.set(SimServer1201.k(3, sy, 3), { kind: 'furnace', pos: { x: 3, y: sy, z: 3 }, slots: new Array(3).fill(null), stateId: 1 });
    this.containers.set(SimServer1201.k(3, sy, -6), { kind: 'crafting', pos: { x: 3, y: sy, z: -6 }, slots: new Array(10).fill(null), stateId: 1 });
  }

  stateAt(x: number, y: number, z: number): number {
    if (y < -64 || y > 319) return 0;
    const o = this.blocks.get(SimServer1201.k(x, y, z));
    if (o !== undefined) return o;
    if (y === -64) return IDS_1201.bedrockState;
    if (y >= -63 && y <= -60) return IDS_1201.deepslateState;
    return 0;
  }

  setState(x: number, y: number, z: number, state: number) {
    this.blocks.set(SimServer1201.k(x, y, z), state);
    for (const p of this.players.values()) {
      p.client.write('block_change', { location: { x, y, z }, type: state });
    }
  }

  async start(): Promise<void> {
    this.server = mc.createServer({
      host: '127.0.0.1',
      port: this.opt.port,
      version: '1.20.1',
      'online-mode': false,
      maxPlayers: 10,
      beforePing: (resp: any) => {
        if (this.opt.forge) {
          resp.forgeData = {
            fmlNetworkVersion: 3,
            mods: [
              { modId: 'minecraft', modmarker: '1.20.1' },
              { modId: 'forge', modmarker: '47.2.0' },
              { modId: 'example1201', modmarker: '1.0.0' },
            ],
            channels: [],
            truncated: false,
          };
        }
        return resp;
      },
    });

    if (this.opt.forge) {
      this.server.on('connection', (client: any) => {
        const origListeners = client.listeners('login_start');
        client.removeAllListeners('login_start');
        let sawFml3Host = false;
        client.on('set_protocol', (sp: any) => {
          if (sp.nextState === 2) sawFml3Host = String(sp.serverHost ?? '').includes('\0FML3\0');
        });
        client.once('login_start', (loginPkt: any) => {
          if (!sawFml3Host) {
            client.end('Forge 1.20.1 FML3 marker required');
            return;
          }
          void this.runFml3Handshake(client).then((ok) => {
            if (!ok) return;
            this.stats.fmlHandshakes++;
            for (const fn of origListeners) fn.call(client, loginPkt);
          });
        });
      });
    }

    this.server.on('login', (client: any) => {
      const entityId = this.nextEntity++;
      const inv = new Array<Sim1201Item>(46).fill(null);
      inv[36] = { id: IDS_1201.cobblestoneItem, count: 16 };
      inv[37] = { id: IDS_1201.diamondPickaxeItem, count: 1 };
      inv[38] = { id: IDS_1201.oakPlanksItem, count: 8 };
      const p: Player1201 = {
        client,
        username: client.username,
        entityId,
        pos: { x: 0.5, y: this.spawnY, z: 0.5 },
        inv,
        playerStateId: 1,
        cursor: null,
        held: 0,
        window: null,
        pendingTeleport: null,
        joined: false,
      };
      this.players.set(client.username, p);
      client.on('end', () => this.players.delete(client.username));
      client.on('packet', (d: any, meta: any) => this.onPacket(p, meta.name, d));
      this.join(p);
    });

    await new Promise<void>((resolve, reject) => {
      this.server.once('listening', resolve);
      this.server.once('error', reject);
    });

    if (this.opt.controlPort) {
      this.control = http.createServer((req, res) => {
        if (req.url === '/state') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            stats: this.stats,
            players: Object.fromEntries([...this.players].map(([k, v]) => [k, { pos: v.pos, inv: v.inv, cursor: v.cursor }])),
            containers: Object.fromEntries([...this.containers].map(([k, v]) => [k, { kind: v.kind, slots: v.slots }])),
            items: [...this.items.values()],
          }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>((r) => this.control!.listen(this.opt.controlPort!, '127.0.0.1', r));
    }
  }

  private async runFml3Handshake(client: any): Promise<boolean> {
    let msgId = 1;
    const ask = (payload: Buffer) => new Promise<Buffer>((resolve, reject) => {
      const id = msgId++;
      const t = setTimeout(() => { client.off('login_plugin_response', onResp); reject(new Error('FML3 timeout')); }, 5000);
      t.unref?.();
      const onResp = (r: any) => {
        if (r.messageId !== id) return;
        clearTimeout(t);
        client.off('login_plugin_response', onResp);
        if (!r.data) return reject(new Error('FML3 rejected/empty response'));
        resolve(Buffer.isBuffer(r.data) ? r.data : Buffer.from(r.data));
      };
      client.on('login_plugin_response', onResp);
      client.write('login_plugin_request', {
        messageId: id,
        channel: FML3_LOGIN_WRAPPER,
        data: encodeLoginWrapper(FML3_HANDSHAKE_CHANNEL, payload),
      });
    });

    try {
      // 1. S2CModList
      const mList = new Writer()
        .varint(FML3_S2C_MOD_LIST)
        .varint(3).str('minecraft').str('forge').str('example1201')
        .varint(1).str('fml:handshake').str('32')
        .varint(2).str('minecraft:block').str('minecraft:item')
        .buf();
      const resp1 = unwrapLoginWrapper(await ask(mList));
      if (resp1.payload[0] !== 2) return false;

      // 2. S2CRegistry: minecraft:block & minecraft:item gzipped NBT snapshots
      const mkSnap = (entries: [string, number][]) => zlib.gzipSync(nbt.writeUncompressed({
        type: 'compound',
        name: '',
        value: {
          ids: {
            type: 'list',
            value: {
              type: 'compound',
              value: entries.map(([K, V]) => ({ K: { type: 'string', value: K }, V: { type: 'int', value: V } })),
            },
          },
        },
      }, 'big'));
      const blockRegPkt = Buffer.concat([
        new Writer().varint(FML3_S2C_REGISTRY).str('minecraft:block').bool(true).buf(),
        mkSnap([['minecraft:stone', 1], ['example1201:cobalt_ore', 2050]]),
      ]);
      const itemRegPkt = Buffer.concat([
        new Writer().varint(FML3_S2C_REGISTRY).str('minecraft:item').bool(true).buf(),
        mkSnap([['minecraft:iron_ingot', IDS_1201.ironIngotItem], ['example1201:cobalt_ingot', 4100]]),
      ]);
      await ask(blockRegPkt);
      await ask(itemRegPkt);

      // 3. S2CConfigData
      await ask(new Writer().varint(FML3_S2C_CONFIG_DATA).str('example1201-server.toml').buf());
      return true;
    } catch {
      try { client.end('FML3 handshake error'); } catch { /* ignore */ }
      return false;
    }
  }

  private join(p: Player1201) {
    const c = p.client;
    c.write('login', {
      ...mcData.loginPacket,
      entityId: p.entityId,
      isHardcore: false,
      gameMode: 0,
      previousGameMode: -1,
      worldNames: ['minecraft:overworld', 'minecraft:the_nether', 'minecraft:the_end'],
      worldType: 'minecraft:overworld',
      worldName: 'minecraft:overworld',
      viewDistance: 6,
      simulationDistance: 6,
    });
    const brand = Buffer.from(this.opt.forge ? 'forge' : 'vanilla', 'utf8');
    c.write('custom_payload', { channel: 'minecraft:brand', data: Buffer.concat([Buffer.from([brand.length]), brand]) });

    for (let cx = -2; cx <= 2; cx++) {
      for (let cz = -2; cz <= 2; cz++) this.sendChunk(p, cx, cz);
    }

    p.pendingTeleport = 1;
    c.write('position', { x: p.pos.x, y: p.pos.y, z: p.pos.z, yaw: 0, pitch: 0, flags: 0, teleportId: 1 });
    c.write('update_health', { health: 20, food: 20, foodSaturation: 5 });
    this.sendWindow(p);

    // Spawn 1 zombie and 1 item entity at negative Y
    const zId = this.nextEntity++;
    const zType = mcData.entitiesByName.zombie.id;
    this.mobs.set(zId, { id: zId, type: zType, pos: { x: -2.5, y: this.spawnY, z: 3.5 } });
    c.write('spawn_entity', {
      entityId: zId,
      objectUUID: `00000000-0000-0000-0000-${String(zId).padStart(12, '0')}`,
      type: zType,
      x: -2.5,
      y: this.spawnY,
      z: 3.5,
      pitch: 0,
      yaw: 0,
      headPitch: 0,
      objectData: 0,
      velocity: { x: 0, y: 0, z: 0 },
    });
    this.dropItemFor(p, { x: 1.5, y: this.spawnY, z: 1.5 }, { id: IDS_1201.ironIngotItem, count: 3 });

    p.joined = true;
  }

  private sendChunk(p: Player1201, cx: number, cz: number) {
    const chunk = new PChunk({ minY: -64, worldHeight: 384 });
    const pos = new Vec3(0, 0, 0);
    const blockEntities: any[] = [];
    for (let lx = 0; lx < 16; lx++) {
      for (let lz = 0; lz < 16; lz++) {
        const wx = cx * 16 + lx, wz = cz * 16 + lz;
        for (let wy = -64; wy <= this.spawnY + 6; wy++) {
          const st = this.stateAt(wx, wy, wz);
          if (st !== 0) {
            pos.x = lx; pos.y = wy; pos.z = lz;
            chunk.setBlockStateId(pos, st);
          }
          const cont = this.containers.get(SimServer1201.k(wx, wy, wz));
          if (cont) {
            const type = cont.kind === 'chest' ? 1 : cont.kind === 'furnace' ? 0 : -1;
            if (type >= 0) blockEntities.push({ x: lx, z: lz, y: wy, type, nbtData: { type: 'compound', name: '', value: {} } });
          }
        }
      }
    }
    p.client.write('map_chunk', {
      x: cx,
      z: cz,
      heightmaps: { type: 'compound', name: '', value: {} },
      chunkData: chunk.dump(),
      blockEntities,
      skyLightMask: [],
      blockLightMask: [],
      emptySkyLightMask: [],
      emptyBlockLightMask: [],
      skyLight: [],
      blockLight: [],
    });
  }

  triggerMultiBlockChange(cx: number, cy: number, cz: number, entries: [number, number, number, number][]) {
    const records = entries.map(([lx, ly, lz, st]) => (st * 4096) + ((lx & 15) * 256) + ((lz & 15) * 16) + (ly & 15));
    for (const [lx, ly, lz, st] of entries) {
      this.blocks.set(SimServer1201.k(cx * 16 + lx, cy * 16 + ly, cz * 16 + lz), st);
    }
    for (const p of this.players.values()) {
      p.client.write('multi_block_change', { chunkCoordinates: { x: cx, z: cz, y: cy }, records });
    }
  }

  private sendWindow(p: Player1201) {
    if (!p.window) {
      p.playerStateId++;
      p.client.write('window_items', {
        windowId: 0,
        stateId: p.playerStateId,
        items: p.inv.map(wire1201),
        carriedItem: wire1201(p.cursor),
      });
    } else {
      p.window.c.stateId++;
      p.client.write('window_items', {
        windowId: p.window.id,
        stateId: p.window.c.stateId,
        items: [...p.window.c.slots, ...p.inv.slice(9, 45)].map(wire1201),
        carriedItem: wire1201(p.cursor),
      });
    }
    p.client.write('set_slot', { windowId: -1, stateId: 0, slot: -1, item: wire1201(p.cursor) });
  }

  private onPacket(p: Player1201, name: string, d: any) {
    switch (name) {
      case 'teleport_confirm':
        if (d.teleportId === p.pendingTeleport) p.pendingTeleport = null;
        return;
      case 'position': case 'position_look': case 'look':
        if (p.pendingTeleport !== null) return;
        if (name !== 'look') p.pos = { x: d.x, y: d.y, z: d.z };
        return;
      case 'held_item_slot':
        p.held = d.slotId;
        return;
      case 'chat_message': {
        const msg = String(d.message ?? '');
        this.stats.chats.push(msg);
        for (const q of this.players.values()) {
          q.client.write('system_chat', { content: JSON.stringify({ text: `<${p.username}> ${msg}` }), isActionBar: false });
        }
        return;
      }
      case 'chat_command': {
        const cmd = String(d.command ?? '');
        this.stats.commands.push(cmd);
        const reply = cmd === 'ping' ? 'pong 1.20.1' : `ok: /${cmd}`;
        p.client.write('system_chat', { content: JSON.stringify({ text: reply }), isActionBar: false });
        return;
      }
      case 'block_dig':
        this.stats.sequences.push(Number(d.sequence ?? 0));
        if (d.status === 2) {
          const l = d.location;
          const st = this.stateAt(l.x, l.y, l.z);
          if (st !== 0 && st !== IDS_1201.bedrockState) {
            this.setState(l.x, l.y, l.z, 0);
            this.stats.digs++;
            const dropId = st === IDS_1201.deepslateIronOreState ? IDS_1201.rawIronItem : IDS_1201.cobblestoneItem;
            this.dropItem({ x: l.x + 0.5, y: l.y + 0.3, z: l.z + 0.5 }, { id: dropId, count: 1 });
          }
          p.client.write('acknowledge_player_digging', { sequenceId: Number(d.sequence ?? 0) });
        }
        return;
      case 'block_place': {
        this.stats.sequences.push(Number(d.sequence ?? 0));
        const l = d.location;
        const cont = this.containers.get(SimServer1201.k(l.x, l.y, l.z));
        if (cont) {
          this.openWindow(p, cont);
          return;
        }
        const held = p.inv[36 + p.held];
        if (held) {
          const off = [[0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1], [-1, 0, 0], [1, 0, 0]][d.direction] ?? [0, 1, 0];
          const tx = l.x + off[0]!, ty = l.y + off[1]!, tz = l.z + off[2]!;
          const itemDef = mcData.items[held.id];
          const blockDef = itemDef ? mcData.blocksByName[itemDef.name] : null;
          if (blockDef && this.stateAt(tx, ty, tz) === 0) {
            this.setState(tx, ty, tz, blockDef.defaultState);
            p.inv[36 + p.held] = withCount(held, held.count - 1);
            p.playerStateId++;
            p.client.write('set_slot', { windowId: 0, stateId: p.playerStateId, slot: 36 + p.held, item: wire1201(p.inv[36 + p.held]!) });
            this.stats.places++;
          }
        }
        p.client.write('acknowledge_player_digging', { sequenceId: Number(d.sequence ?? 0) });
        return;
      }
      case 'window_click':
        this.onClick(p, d);
        return;
      case 'close_window':
        if (p.window && p.window.id === d.windowId) {
          if (p.window.c.kind === 'crafting') {
            for (let g = 1; g <= 9; g++) {
              const rem = p.window.c.slots[g];
              if (rem) {
                for (let s = 9; s <= 44; s++) if (!p.inv[s]) { p.inv[s] = rem; break; }
                p.window.c.slots[g] = null;
              }
            }
            p.window.c.slots[0] = null;
          }
          p.window = null;
          this.sendWindow(p);
        }
        return;
    }
  }

  private openWindow(p: Player1201, c: Container1201) {
    this.windowCounter = (this.windowCounter % 10) + 1;
    const id = this.windowCounter;
    p.window = { id, c };
    const inventoryType = c.kind === 'chest' ? 2 : c.kind === 'furnace' ? 13 : 11;
    const title = c.kind === 'chest' ? 'Chest' : c.kind === 'furnace' ? 'Furnace' : 'Crafting';
    p.client.write('open_window', { windowId: id, inventoryType, windowTitle: JSON.stringify({ text: title }) });
    this.sendWindow(p);
  }

  private onClick(p: Player1201, d: any) {
    const win = p.window && p.window.id === d.windowId ? p.window.c : null;
    const expectedStateId = win ? win.stateId : p.playerStateId;
    if (d.stateId !== expectedStateId) {
      this.stats.resyncRequests++;
      this.sendWindow(p);
      return;
    }
    this.stats.clicks++;
    const cs = win ? win.slots.length : 0;
    const get = (i: number): Sim1201Item => (!win ? p.inv[i]! : i < cs ? win.slots[i]! : p.inv[9 + i - cs]!) ?? null;
    const set = (i: number, v: Sim1201Item) => {
      if (!win) p.inv[i] = v;
      else if (i < cs) win.slots[i] = v;
      else p.inv[9 + i - cs] = v;
    };

    if (d.mode === 1) {
      const s = get(d.slot);
      if (s) {
        const range = d.slot < cs
          ? [...Array(36).keys()].map((k) => cs + k)
          : [...Array(cs).keys()];
        for (const dst of range) {
          const cur = get(dst);
          if (!cur) { set(dst, s); set(d.slot, null); break; }
        }
      }
      this.sendWindow(p);
      return;
    }

    if (d.mode === 0) {
      const s = get(d.slot);
      if (win?.kind === 'crafting' && d.slot === 0 && s && !p.cursor) {
        p.cursor = s;
        for (let g = 1; g <= 9; g++) if (win.slots[g]) win.slots[g] = withCount(win.slots[g]!, win.slots[g]!.count - 1);
        win.slots[0] = craft3x3(win.slots.slice(1, 10));
        this.sendWindow(p);
        return;
      }
      if (!p.cursor && s) {
        const take = d.mouseButton === 0 ? s.count : Math.ceil(s.count / 2);
        p.cursor = withCount(s, take);
        set(d.slot, withCount(s, s.count - take));
      } else if (p.cursor && !s) {
        const put = d.mouseButton === 0 ? p.cursor.count : 1;
        set(d.slot, withCount(p.cursor, put));
        p.cursor = withCount(p.cursor, p.cursor.count - put);
      } else if (p.cursor && s) {
        if (sameItem(p.cursor, s)) {
          const add = Math.min(d.mouseButton === 0 ? p.cursor.count : 1, 64 - s.count);
          if (add > 0) {
            set(d.slot, withCount(s, s.count + add));
            p.cursor = withCount(p.cursor, p.cursor.count - add);
          }
        } else {
          const old = s;
          set(d.slot, p.cursor);
          p.cursor = old;
        }
      }
      if (win?.kind === 'crafting' && d.slot >= 1 && d.slot <= 9) {
        win.slots[0] = craft3x3(win.slots.slice(1, 10));
        win.stateId++;
        p.client.write('set_slot', { windowId: p.window!.id, stateId: win.stateId, slot: 0, item: wire1201(win.slots[0]) });
      }
    }
  }

  dropItem(pos: P, item: NonNullable<Sim1201Item>): number {
    const eid = this.nextEntity++;
    this.items.set(eid, { id: eid, pos, item });
    for (const p of this.players.values()) this.spawnItemPacket(p, eid, pos, item);
    return eid;
  }

  private dropItemFor(p: Player1201, pos: P, item: NonNullable<Sim1201Item>) {
    const eid = this.nextEntity++;
    this.items.set(eid, { id: eid, pos, item });
    this.spawnItemPacket(p, eid, pos, item);
  }

  private spawnItemPacket(p: Player1201, eid: number, pos: P, item: NonNullable<Sim1201Item>) {
    p.client.write('spawn_entity', {
      entityId: eid,
      objectUUID: `00000000-0000-0000-0000-${String(eid).padStart(12, '0')}`,
      type: mcData.entitiesByName.item.id,
      x: pos.x,
      y: pos.y,
      z: pos.z,
      pitch: 0,
      yaw: 0,
      headPitch: 0,
      objectData: 1,
      velocity: { x: 0, y: 0, z: 0 },
    });
    p.client.write('entity_metadata', {
      entityId: eid,
      metadata: [{ key: 8, type: 'item_stack', value: wire1201(item) }],
    });
  }

  stop() {
    for (const t of this.timers) clearTimeout(t);
    this.timers.length = 0;
    for (const p of this.players.values()) {
      try { p.client.end('shutdown'); } catch { /* ignore */ }
    }
    this.players.clear();
    try { this.control?.close(); } catch { /* ignore */ }
    try { this.server?.close(); } catch { /* ignore */ }
  }
}
