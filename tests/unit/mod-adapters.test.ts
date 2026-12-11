import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Manager } from '../../src/server/instance/manager';
import { mcpModControl } from '../../src/server/mcp/actions';
import { KnowledgeStore } from '../../src/server/mcp/knowledge';
import { resolveBlockDetail, searchCatalog, type McpDeps } from '../../src/server/mcp/views';
import {
  BufReader,
  BufWriter,
  modAdapters,
  modAdapterTemplate,
  ModStateTracker,
  pipeSubBoxes,
} from '../../src/server/mods/index';
import { ResourceLibrary } from '../../src/server/resources/library';

const dirs: string[] = [];
const disposers: Array<() => Promise<void> | void> = [];

function compound(fields: Record<string, { type: string; value: unknown }>) {
  return { type: 'compound', name: '', value: fields };
}

function makeTestEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mod-ad-'));
  dirs.push(dir);
  const mgr = new Manager(dir, 'Asia/Shanghai');
  const library = new ResourceLibrary(path.join(dir, 'resources'));
  const knowledge = new KnowledgeStore(dir);
  const cfg = mgr.create({
    mcVersion: '1.12.2',
    name: 'ModBot',
    host: '127.0.0.1',
    port: 25565,
    username: 'ModBot',
    auth: 'offline',
    adapter: 'forge',
    autoReconnect: false,
    reconnectMaxAttempts: 0,
    reconnectBaseDelaySec: 2,
    viewDistance: 4,
    simulator: true,
  });
  const { inst } = mgr.get(cfg.id);
  inst.conn = 'ready';
  inst.spawned = true;
  inst.gameMode = 1;
  inst.inv.playerSynced = true;
  const sent: Array<{ name: string; data: Record<string, unknown> }> = [];
  inst.send = (name: string, data: Record<string, unknown>) => {
    sent.push({ name, data });
    return true;
  };
  disposers.push(() => mgr.mcp.dispose());
  return { deps: { mgr, library, mcp: mgr.mcp, knowledge } as McpDeps, instanceId: cfg.id, inst, library, sent };
}

afterEach(async () => {
  while (disposers.length) await disposers.pop()!();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('Generic Mod Adapter framework codecs & registry', () => {
  it('round-trips BufWriter/BufReader primitives and builds 7-part pipe sub-boxes', () => {
    const raw = new BufWriter().u8(5).i32(275).mcString('MEK').bool(true).f64(42.5).build();
    const r = new BufReader(raw);
    expect(r.u8()).toBe(5);
    expect(r.i32()).toBe(275);
    expect(r.mcString()).toBe('MEK');
    expect(r.bool()).toBe(true);
    expect(r.f64()).toBe(42.5);
    expect(r.remaining).toBe(0);

    const boxes = pipeSubBoxes(0.22, 0.22);
    expect(boxes.map((b) => b.id)).toEqual(['center', 'down', 'up', 'north', 'south', 'west', 'east']);
  });

  it('activates adapters by installed modIds and prefers higher priority over generic fallback', () => {
    const mods = new Set(['mekanism', 'thermalexpansion']);
    const active = modAdapters.activeFor(mods, '1.12.2').map((a) => a.id);
    expect(active).toEqual(['mekanism', 'thermal', 'generic']);
    expect(modAdapterTemplate.id).toBe('example_mod');
  });
});

describe('Mainstream Mod Adapters (Mekanism, Thermal, IC2, AE2, Botania, TC6, Drawers, Tinkers)', () => {
  it('resolves exact Mekanism & MekanismGenerators multi-meta block names and transmitter subBoxes', () => {
    const mods = new Set(['mekanism', 'mekanismgenerators']);
    const lang = new Map<string, string>([
      ['tile.MachineBlock2.RotaryCondensentrator.name', '回旋式气液转换机'],
      ['tile.MachineBlock3.ResistiveHeater.name', '电阻加热器'],
      ['tile.Reactor.ReactorController.name', '聚变反应堆控制器'],
      ['tile.Reactor.ReactorPort.name', '聚变反应堆端口'],
    ]);

    expect(modAdapters.resolveName('mekanism:machineblock2', 0, null, lang, mods, '1.12.2')?.name).toBe('回旋式气液转换机');
    expect(modAdapters.resolveName('mekanism:machineblock3', 4, null, lang, mods, '1.12.2')?.name).toBe('电阻加热器');
    expect(modAdapters.resolveName('mekanismgenerators:reactor', 0, null, lang, mods, '1.12.2')?.name).toBe('聚变反应堆控制器');
    expect(modAdapters.resolveName('mekanismgenerators:reactor', 2, null, lang, mods, '1.12.2')?.name).toBe('聚变反应堆端口');
    expect(modAdapters.subBoxesFor('mekanism:transmitter', 0, mods, '1.12.2')).toHaveLength(7);
  });

  it('decodes MEK PacketTileEntity packets and encodes mod_control commands accurately', async () => {
    const { deps, instanceId, inst, library, sent } = makeTestEnv();
    const prof = library.profileFor(instanceId);
    prof.lang.set('tile.MachineBlock2.RotaryCondensentrator.name', '回旋式气液转换机');
    prof.lang.set('tile.MachineBlock3.ResistiveHeater.name', '电阻加热器');
    (inst as any).fml = { serverMods: [{ modid: 'Mekanism', version: '9.8.3' }], channels: ['MEK'] };
    inst.registeredChannels.add('MEK');
    inst.blocks.setForgeBlocks(new Map([[300, 'mekanism:machineblock3']]));
    inst.world.setBlockEntity(275, 104, 264, compound({ id: { type: 'string', value: 'MEK:ResistiveHeater' } }));
    // Set chunk state directly via mock block lookup helper by stubbing world.getState / getInfo
    inst.world.getState = () => (300 << 4) | 4;
    inst.world.getInfo = () => ({ state: (300 << 4) | 4, id: 300, meta: 4, known: true, color: '#888', name: 'mekanism:machineblock3', displayName: 'Block 300', collision: 'full', collisionSource: 'vanilla', fluid: null, diggable: true, climbable: false, boxes: [] });

    // Construct real MEK TileEntity payload matching verified ResistiveHeater bytecode layout
    const pkt = new BufWriter()
      .u8(5) // PacketTileEntity
      .i32(275).i32(104).i32(264).i32(0)
      .i32(3).bool(false) // facing=south, redstone=false
      .i32(0).bool(false).bool(false) // skipSecurity: securityMode=0, hasOwner=false, hasFreq=false
      .f64(1200) // electricityStored
      .bool(true) // effectsActive
      .f64(10000) // energyUsage
      .f64(350) // temperature
      .bool(true) // isActive
      .f64(40000) // maxEnergy
      .f32(1.0) // soundScale
      .i32(0) // ControlType DISABLED
      .f64(0.5) // lastEnvironmentLoss
      .build();

    (inst as any).onModChannel('MEK', pkt);
    const detail = resolveBlockDetail(deps, inst, prof, { x: 275, y: 104, z: 264 });
    expect((detail as any).nameHow).toBe('adapter');
    expect((detail as any).name).toBe('电阻加热器');
    expect((detail as any).modState).toMatchObject({
      adapterId: 'mekanism',
      facing: 'south',
      energy: 1200,
      maxEnergy: 40000,
      temperature: 350,
      active: true,
      extra: { energyUsage: 10000 },
    });

    const listed = (await mcpModControl(deps, { instanceId, action: 'list', pos: { x: 275, y: 104, z: 264 }, verbose: true })) as any;
    expect(listed.activeAdapterIds).toEqual(['mekanism', 'generic']);
    expect(listed.activeAdapters.map((a: any) => a.id)).toEqual(['mekanism', 'generic']);
    expect(listed.controls[0]?.controls.map((c: any) => c.id)).toContain('set_energy_usage');

    const execRes = (await mcpModControl(deps, {
      instanceId,
      action: 'exec',
      pos: { x: 275, y: 104, z: 264 },
      control: 'set_energy_usage',
      params: { usage: 50000 },
      waitMs: 0,
    })) as any;
    expect(execRes.ok).toBe(true);
    expect(execRes.targetSynced).toBe(false);
    const payloadSent = sent.find((s) => s.name === 'custom_payload' && s.data.channel === 'MEK');
    expect(payloadSent).toBeDefined();
    const r = new BufReader(payloadSent!.data.data as Buffer);
    expect(r.u8()).toBe(5);
    expect([r.i32(), r.i32(), r.i32(), r.i32()]).toEqual([275, 104, 264, 0]);
    expect(r.i32()).toBe(50000);
    expect(r.remaining).toBe(0);
  });

  it('resolves Thermal, IC2, AE2, Botania, Thaumcraft, StorageDrawers, Tinkers & generic NBT states', () => {
    const tracker = new ModStateTracker(modAdapters);
    const allMods = new Set([
      'thermalexpansion', 'thermaldynamics', 'ic2', 'appliedenergistics2',
      'botania', 'thaumcraft', 'storagedrawers', 'tconstruct',
    ]);
    const lang = new Map<string, string>([
      ['tile.thermalexpansion.machine.pulverizer.name', '磨粉机'],
      ['tile.thermalexpansion.storage.cell.name', '能量单元'],
      ['ic2.te.coke_kiln', '焦炉'],
      ['tile.botania:flower.endoflame.name', '火红莲'],
    ]);

    expect(modAdapters.resolveName('thermalexpansion:machine', 1, null, lang, allMods, '1.12.2')?.name).toBe('磨粉机');
    expect(modAdapters.resolveName('thermalexpansion:cell', 4, { id: 'thermalexpansion:cell', nbt: compound({ Level: { type: 'byte', value: 4 } }) }, lang, allMods, '1.12.2')?.name).toBe('能量单元 (Resonant)');
    expect(modAdapters.resolveName('ic2:te', 0, { id: 'ic2:coke_kiln', nbt: compound({}) }, lang, allMods, '1.12.2')?.name).toBe('焦炉');
    expect(modAdapters.resolveName('botania:specialflower', 0, { id: 'botania:specialflower', nbt: compound({ subTileName: { type: 'string', value: 'endoflame' } }) }, lang, allMods, '1.12.2')?.name).toBe('火红莲');

    const tcState = tracker.getBlockState(
      { dim: 0, pos: { x: 1, y: 64, z: 1 }, reg: 'thaumcraft:jar_normal', meta: 0, mcVersion: '1.12.2' },
      { id: 'thaumcraft:jar', nbt: compound({ Aspect: { type: 'string', value: 'ignis' }, Amount: { type: 'int', value: 64 } }) },
      allMods,
    );
    expect(tcState?.aspects).toEqual([{ tag: 'ignis', amount: 64 }]);

    const drawersState = tracker.getBlockState(
      { dim: 0, pos: { x: 2, y: 64, z: 2 }, reg: 'storagedrawers:basicdrawers', meta: 0, mcVersion: '1.12.2' },
      { id: 'storagedrawers:drawers', nbt: compound({ Lock: { type: 'byte', value: 1 }, Drawers: { type: 'list', value: { type: 'compound', value: [compound({ Count: { type: 'int', value: 512 }, Item: compound({ id: { type: 'string', value: 'minecraft:iron_ingot' }, Damage: { type: 'short', value: 0 } }) })] } } }) },
      allMods,
    );
    expect(drawersState?.drawers?.[0]).toMatchObject({ slot: 0, item: 'minecraft:iron_ingot', count: 512, locked: true });

    const genericState = tracker.getBlockState(
      { dim: 0, pos: { x: 3, y: 64, z: 3 }, reg: 'unknownmod:boiler', meta: 0, mcVersion: '1.12.2' },
      { id: 'unknownmod:boiler', nbt: compound({ ForgeEnergy: { type: 'int', value: 8000 }, Heat: { type: 'double', value: 450 } }) },
      allMods,
    );
    expect(genericState).toMatchObject({ adapterId: 'generic', energy: 8000, temperature: 450 });
  });

  it('enumerates adapter knownMetaVariants cleanly in searchCatalog', () => {
    const { deps, instanceId, inst, library } = makeTestEnv();
    const prof = library.profileFor(instanceId);
    prof.lang.set('tile.Reactor.ReactorController.name', '聚变反应堆控制器');
    prof.lang.set('tile.Reactor.LaserFocusMatrix.name', '激光聚焦矩阵');
    (inst as any).fml = { serverMods: [{ modid: 'MekanismGenerators', version: '9.8.3' }], channels: [] };
    inst.items.setForgeItems(new Map([[400, 'mekanismgenerators:reactor']]));
    inst.items.setForgeBlockNames(['mekanismgenerators:reactor']);
    inst.blocks.setForgeBlocks(new Map([[400, 'mekanismgenerators:reactor']]));

    const res = searchCatalog(deps, { instanceId, query: '聚变', includeLang: false });
    expect(res.items.some((x) => x.reg === 'mekanismgenerators:reactor' && x.damage === 0 && x.name === '聚变反应堆控制器' && !x.guess)).toBe(true);
  });

  it('decodes ElectrolyticSeparator double-Security, pipe connections, CoFH:data bytes, and prevents cross-mod control leaks', async () => {
    const { deps, instanceId, inst, library } = makeTestEnv();
    const prof = library.profileFor(instanceId);
    prof.lang.set('tile.MachineBlock2.ElectrolyticSeparator.name', '电解分离器');
    prof.lang.set('tile.MachineBlock3.ResistiveHeater.name', '电阻加热装置');
    prof.enLang.set('tile.MachineBlock3.ResistiveHeater.name', 'Resistive Heater');
    prof.lang.set('tile.thermalexpansion.machine.pulverizer.name', '磨粉机');
    prof.lang.set('item.appliedenergistics2.material.cell4k_fluid_part.name', '§e4k§r-ME流体储存组件');
    (inst as any).fml = {
      serverMods: [
        { modid: 'Mekanism', version: '9.8.3' },
        { modid: 'ThermalExpansion', version: '5.5.7' },
        { modid: 'appliedenergistics2', version: '0.56.7' },
      ],
      channels: ['MEK', 'CoFH'],
    };

    // 1) ElectrolyticSeparator with SecurityFrequency (including override flag) + second SecurityComponent
    const writeNbtCompound = (fields: Record<string, string | number>) => {
      const w = new BufWriter().u8(10).u16(0);
      for (const [k, v] of Object.entries(fields)) {
        if (typeof v === 'string') {
          const b = Buffer.from(v, 'utf8');
          w.u8(8).u16(k.length).bytes(Buffer.from(k, 'utf8')).u16(b.length).bytes(b);
        } else {
          w.u8(3).u16(k.length).bytes(Buffer.from(k, 'utf8')).i32(v);
        }
      }
      return w.u8(0).build();
    };
    const sepPkt = new BufWriter()
      .u8(5).i32(275).i32(101).i32(256).i32(0)
      .i32(2).bool(false) // facing=north, redstone=false
      // security #1 with owner + frequency
      .i32(0).bool(true).mcString('00000000-0000-0000-0000-000000000001').mcString('Owner')
      .bool(true).mcString('SecFreq').mcString('00000000-0000-0000-0000-000000000001').mcString('Owner').bool(false).bool(false).i32(0).i32(0)
      // upgrade
      .i32(0).i32(0)
      // security #2 (separator ctor)
      .i32(0).bool(true).mcString('00000000-0000-0000-0000-000000000001').mcString('Owner').bool(false)
      .f64(160000).bool(true).i32(0).f64(640).f64(160000)
      .bytes(writeNbtCompound({ FluidName: 'heavywater', Amount: 24000 }))
      .bytes(writeNbtCompound({ gasName: 'deuterium', amount: 2400 }))
      .bytes(writeNbtCompound({ gasName: 'oxygen', amount: 1200 }))
      .i32(1).i32(2).f64(640)
      .build();

    inst.blocks.setForgeBlocks(new Map([
      [301, 'mekanism:machineblock2'],
      [302, 'mekanism:transmitter'],
      [303, 'thermalexpansion:machine'],
    ]));
    inst.world.getState = (x) => (x === 275 ? (301 << 4) | 4 : x === 276 ? (302 << 4) | 0 : (303 << 4) | 1);
    inst.world.getInfo = (x, _y, _z) => {
      if (x === 275) return { state: (301 << 4) | 4, id: 301, meta: 4, known: true, color: '#888', name: 'mekanism:machineblock2', displayName: 'Sep', collision: 'full', collisionSource: 'vanilla', fluid: null, diggable: true, climbable: false, boxes: [] };
      if (x === 276) return { state: (302 << 4) | 0, id: 302, meta: 0, known: true, color: '#888', name: 'mekanism:transmitter', displayName: 'Pipe', collision: 'none', collisionSource: 'assumed', fluid: null, diggable: true, climbable: false, boxes: [] };
      return { state: (303 << 4) | 1, id: 303, meta: 1, known: true, color: '#888', name: 'thermalexpansion:machine', displayName: 'Pulv', collision: 'full', collisionSource: 'vanilla', fluid: null, diggable: true, climbable: false, boxes: [] };
    };
    (inst as any).onModChannel('MEK', sepPkt);
    const sepDetail = resolveBlockDetail(deps, inst, prof, { x: 275, y: 101, z: 256 }) as any;
    expect(sepDetail.modState.energy).toBe(160000);
    expect(sepDetail.modState.tanks).toEqual({
      fluid: { name: 'heavywater', amount: 24000 },
      left: { name: 'deuterium', amount: 2400 },
      right: { name: 'oxygen', amount: 1200 },
    });
    expect(sepDetail.modState.extra.dumpLeft).toBe(1);
    expect(sepDetail.modState.extra.dumpRight).toBe(2);

    // 2) Pipe TileEntityUniversalCable (i32 tier + txMask + accMask + 6*i32 mode) -> subBoxes reflects connected
    const pipePkt = new BufWriter().u8(5).i32(276).i32(101).i32(256).i32(0)
      .i32(0) // UniversalCable tier = Basic
      .u8(0b00000100).u8(0b00001000) // north(2) tx, south(3) acc
      .i32(0).i32(0).i32(2).i32(1).i32(0).i32(0) // north=Pull, south=Push
      .build();
    (inst as any).onModChannel('MEK', pipePkt);
    const pipeDetail = resolveBlockDetail(deps, inst, prof, { x: 276, y: 101, z: 256 }) as any;
    expect(pipeDetail.hasSubBoxes).toBe(true);
    const northBox = pipeDetail.subBoxes.find((b: any) => b.id === 'north');
    const westBox = pipeDetail.subBoxes.find((b: any) => b.id === 'west');
    expect(northBox).toMatchObject({ connected: true, mode: 'Pull' });
    expect(westBox).toMatchObject({ connected: false, mode: 'Normal' });

    // 3) CoFH:data binary decoding on Thermal Pulverizer + zero Mekanism control leakage
    const utf = (s: string) => {
      const b = Buffer.from(s, 'utf8');
      return new BufWriter().u16(b.length).bytes(b).build();
    };
    const cofhBytes = new BufWriter()
      .u8(1).i32(277).i32(101).i32(256)
      .bytes(utf('')).bool(false).u8(1).bool(true) // customName, isPowered, rsMode=1, isActive=true
      .u8(0).i64(0n).i64(1n).bytes(utf('Player')).u8(2) // access, uuid, owner, level=2 (Reinforced)
      .bool(false).bool(true).bool(true).bool(true).bool(false).bool(true)
      .bytes(Buffer.from([0, 1, 2, 3, 0, 0])).u8(4).i32(32000) // sideCache[6], facing=west(4), energy=32000
      .build();
    inst.world.setBlockEntity(277, 101, 256, compound({ id: { type: 'string', value: 'thermalexpansion:machine_pulverizer' }, 'CoFH:data': { type: 'byteArray', value: [...cofhBytes] } }));
    const teList = (await mcpModControl(deps, { instanceId, action: 'list', pos: { x: 277, y: 101, z: 256 } })) as any;
    expect(teList.controls).toEqual([]); // no raw_tile_packet leak!
    expect(teList.modState).toMatchObject({ adapterId: 'thermal', facing: 'west', tier: 'Reinforced', energy: 32000, active: true });

    // 4) searchCatalog English query & formatting strip
    inst.items.setForgeItems(new Map([[405, 'mekanism:machineblock3'], [406, 'appliedenergistics2:material']]));
    const engSearch = searchCatalog(deps, { instanceId, query: 'resistive' });
    expect(engSearch.items.some((x) => x.reg === 'mekanism:machineblock3' && x.damage === 4 && x.name === '电阻加热装置')).toBe(true);
    expect(engSearch.items[0]?.name).not.toContain('§');

    // 5) ReactorController energy(f64)+formed, ResistiveHeater RF/J conversion, Thermal tank/dynamo, & deleteChunk
    inst.blocks.setForgeBlocks(new Map([
      [301, 'mekanismgenerators:reactor'],
      [302, 'mekanism:machineblock3'],
      [303, 'thermalexpansion:tank'],
      [304, 'thermalexpansion:dynamo'],
    ]));
    inst.world.getState = (x) => (x === 280 ? (301 << 4) | 0 : x === 281 ? (302 << 4) | 4 : x === 282 ? (303 << 4) | 0 : (304 << 4) | 1);
    inst.world.getInfo = (x, _y, _z) => {
      if (x === 280) return { state: 301 << 4, id: 301, meta: 0, known: true, color: '#888', name: 'mekanismgenerators:reactor', displayName: 'RC', collision: 'full', collisionSource: 'vanilla', fluid: null, diggable: true, climbable: false, boxes: [] };
      if (x === 281) return { state: (302 << 4) | 4, id: 302, meta: 4, known: true, color: '#888', name: 'mekanism:machineblock3', displayName: 'Heater', collision: 'full', collisionSource: 'vanilla', fluid: null, diggable: true, climbable: false, boxes: [] };
      if (x === 282) return { state: 303 << 4, id: 303, meta: 0, known: true, color: '#888', name: 'thermalexpansion:tank', displayName: 'Tank', collision: 'full', collisionSource: 'vanilla', fluid: null, diggable: true, climbable: false, boxes: [] };
      return { state: (304 << 4) | 1, id: 304, meta: 1, known: true, color: '#888', name: 'thermalexpansion:dynamo', displayName: 'Dynamo', collision: 'full', collisionSource: 'vanilla', fluid: null, diggable: true, climbable: false, boxes: [] };
    };
    const rcPkt = new BufWriter().u8(5).i32(280).i32(101).i32(256).i32(0)
      .i32(2).bool(false)
      .f64(123456) // energy before formed!
      .bool(true).f64(250000000).f64(90000000).i32(4).bool(true).i32(500).i32(1000).i32(1000)
      .build();
    (inst as any).onModChannel('MEK', rcPkt);
    const rcDetail = resolveBlockDetail(deps, inst, prof, { x: 280, y: 101, z: 256 }) as any;
    expect(rcDetail.modState).toMatchObject({ kind: 'reactor_controller', energy: 123456, formed: true, active: true });
    expect(rcDetail.modState.extra.injectionRate).toBe(4);

    // ResistiveHeater usageJ vs usage RF/t + mod_control mismatched control guard
    const hEnc = inst.modState.encodeControl(
      { dim: 0, pos: { x: 281, y: 101, z: 256 }, reg: 'mekanism:machineblock3', meta: 4, mcVersion: '1.12.2' },
      inst.loadedModIdSet(),
      'mekanism',
      'set_energy_usage',
      { usageJ: 20000 },
    );
    expect(new BufReader(hEnc.action.kind === 'plugin_message' ? hEnc.action.payload : Buffer.alloc(0)).bytes(17).length).toBe(17);
    expect(hEnc.action.kind === 'plugin_message' ? hEnc.action.payload.readInt32BE(17) : -1).toBe(8000);
    expect(() => inst.modState.encodeControl(
      { dim: 0, pos: { x: 281, y: 101, z: 256 }, reg: 'mekanism:machineblock3', meta: 4, mcVersion: '1.12.2' },
      inst.loadedModIdSet(),
      'mekanism',
      'set_injection_rate',
      { rate: 2 },
    )).toThrow(/不是聚变反应堆控制器/);

    // Thermal dynamo (facing without fake sideCache/energy)
    const dynBytes = new BufWriter()
      .u8(1).i32(283).i32(101).i32(256)
      .bytes(utf('')).bool(true).u8(0).bool(true)
      .u8(0).i64(0n).i64(2n).bytes(utf('')).u8(1)
      .bool(false).bool(false).bool(true).bool(true).bool(false).bool(false)
      .u8(3).bool(true).bool(false)
      .build();
    inst.world.setBlockEntity(283, 101, 256, compound({ id: { type: 'string', value: 'thermalexpansion:dynamo_magmatic' }, 'CoFH:data': { type: 'byteArray', value: [...dynBytes] } }));
    const dynDet = resolveBlockDetail(deps, inst, prof, { x: 283, y: 101, z: 256 }) as any;
    expect(dynDet.modState).toMatchObject({ adapterId: 'thermal', facing: 'south', tier: 'Hardened' });
    expect(dynDet.modState.energy).toBeUndefined();
    expect(dynDet.modState.extra.sideCache).toBeUndefined();

    // Chunk delete removes tracked tiles cleanly
    inst.modState.deleteChunk(0, 280 >> 4, 256 >> 4);
    expect((resolveBlockDetail(deps, inst, prof, { x: 280, y: 101, z: 256 }) as any).modState).toBeUndefined();

    // 6) RestrictiveTransporter (meta=4) starts with subType(i32) + Thermal PRIVATE accessMode=3 + cache/strongbox
    inst.blocks.setForgeBlocks(new Map([
      [305, 'mekanism:transmitter'],
      [306, 'thermalexpansion:machine'],
      [307, 'thermalexpansion:cache'],
      [308, 'thermalexpansion:strongbox'],
      [309, 'ic2:te'],
    ]));
    inst.world.getState = (x) => (x === 284 ? (305 << 4) | 4 : x === 285 ? (306 << 4) | 1 : x === 286 ? (307 << 4) | 0 : (308 << 4) | 0);
    inst.world.getInfo = (x) => {
      if (x === 284) return { state: (305 << 4) | 4, id: 305, meta: 4, known: true, color: '#888', name: 'mekanism:transmitter', displayName: 'Restr', collision: 'none', collisionSource: 'assumed', fluid: null, diggable: true, climbable: false, boxes: [] };
      if (x === 285) return { state: (306 << 4) | 1, id: 306, meta: 1, known: true, color: '#888', name: 'thermalexpansion:machine', displayName: 'Pulv', collision: 'full', collisionSource: 'vanilla', fluid: null, diggable: true, climbable: false, boxes: [] };
      if (x === 286) return { state: 307 << 4, id: 307, meta: 0, known: true, color: '#888', name: 'thermalexpansion:cache', displayName: 'Cache', collision: 'full', collisionSource: 'vanilla', fluid: null, diggable: true, climbable: false, boxes: [] };
      return { state: 308 << 4, id: 308, meta: 0, known: true, color: '#888', name: 'thermalexpansion:strongbox', displayName: 'Strongbox', collision: 'full', collisionSource: 'vanilla', fluid: null, diggable: true, climbable: false, boxes: [] };
    };
    const rtxPkt = new BufWriter().u8(5).i32(284).i32(101).i32(256).i32(0)
      .i32(0) // subType=0 full sync
      .u8(0b00001100).u8(0) // north+south
      .i32(0).i32(0).i32(0).i32(1).i32(0).i32(0) // south=Push
      .i32(0).i32(-1)
      .build();
    (inst as any).onModChannel('MEK', rtxPkt);
    const rtxDet = resolveBlockDetail(deps, inst, prof, { x: 284, y: 101, z: 256 }) as any;
    expect(rtxDet.subBoxes.find((b: any) => b.id === 'south')).toMatchObject({ connected: true, mode: 'Push' });

    // Thermal PRIVATE (accessMode = 3) over CoFH channel must NOT be dropped
    (inst as any).fml = { serverMods: [{ modid: 'Mekanism', version: '9.8.3' }, { modid: 'thermalexpansion', version: '5.5.7' }, { modid: 'ic2', version: '2.8.222' }], channels: ['MEK', 'CoFH'] };
    const privCofh = new BufWriter()
      .u8(1).i32(285).i32(101).i32(256)
      .bytes(utf('')).bool(true).u8(2).bool(true)
      .u8(3).i64(0n).i64(1n).bytes(utf('Alice')).u8(4) // accessMode=3 PRIVATE, level=4
      .bool(false).bool(true).bool(true).bool(true).bool(false).bool(true)
      .bytes(Buffer.from([0, 0, 1, 0, 0, 0])).u8(2).i32(55000)
      .build();
    (inst as any).onModChannel('CoFH', privCofh);
    const privDet = resolveBlockDetail(deps, inst, prof, { x: 285, y: 101, z: 256 }) as any;
    expect(privDet.modState).toMatchObject({ adapterId: 'thermal', facing: 'north', energy: 55000, tier: 'Resonant' });

    // ic2:te searchCatalog should not inject damage: 0; Cyrillic §к stripped from langMatches
    inst.items.setForgeItems(new Map([[409, 'ic2:te']]));
    prof.lang.set('theoneprobe.ae2.test', '%1$d§к / %2$d');
    const ic2Search = searchCatalog(deps, { instanceId, query: 'macerator' });
    expect(ic2Search.items.some((x) => x.reg === 'ic2:te' && x.damage === 0)).toBe(false);
    const secSearch = searchCatalog(deps, { instanceId, query: '§' });
    expect(secSearch.langMatches).toEqual([]);

    // 7) Round 3 hardening regressions:
    // - Thermal CoFH rejects invalid bool byte > 1, short packet < 44, and thermaldynamics:duct_*
    const badBoolCofh = Buffer.from(privCofh);
    badBoolCofh[15] = 2; // isPowered invalid bool byte
    expect(inst.modState.onChannel('CoFH', badBoolCofh, { dim: 0, mcVersion: '1.12.2', world: inst.modBlockResolver(), loadedModIds: inst.loadedModIdSet() })).toBeNull();
    const shortCofh = new BufWriter().u8(1).i32(285).i32(101).i32(256).bytes(Buffer.alloc(28)).build();
    expect(inst.modState.onChannel('CoFH', shortCofh, { dim: 0, mcVersion: '1.12.2', world: inst.modBlockResolver(), loadedModIds: inst.loadedModIdSet() })).toBeNull();
    inst.blocks.setForgeBlocks(new Map([...Array.from({ length: 1 }, () => [305, 'mekanism:transmitter'] as const), [306, 'thermalexpansion:machine'], [307, 'thermalexpansion:cache'], [308, 'thermalexpansion:strongbox'], [309, 'ic2:te'], [310, 'thermaldynamics:duct_0']]));
    const prevGetState = inst.world.getState;
    const prevGetInfo = inst.world.getInfo;
    inst.world.getState = (x, y, z) => (x === 289 ? (310 << 4) : x === 290 ? (305 << 4) : prevGetState.call(inst.world, x, y, z));
    inst.world.getInfo = (x, y, z) => {
      if (x === 289) return { state: 310 << 4, id: 310, meta: 0, known: true, color: '#888', name: 'thermaldynamics:duct_0', displayName: 'Duct', collision: 'none', collisionSource: 'assumed', fluid: null, diggable: true, climbable: false, boxes: [] };
      if (x === 290) return { state: 305 << 4, id: 305, meta: 0, known: true, color: '#888', name: 'mekanism:transmitter', displayName: 'Cable', collision: 'none', collisionSource: 'assumed', fluid: null, diggable: true, climbable: false, boxes: [] };
      return prevGetInfo.call(inst.world, x, y, z);
    };
    const ductCofh = new BufWriter().u8(1).i32(289).i32(101).i32(256).bytes(utf('')).bool(true).u8(0).bool(true).u8(0).i64(0n).i64(0n).bytes(utf('')).u8(0).bool(false).bool(false).bool(false).bool(false).bool(false).bool(false).bytes(Buffer.alloc(10)).build();
    expect(inst.modState.onChannel('CoFH', ductCofh, { dim: 0, mcVersion: '1.12.2', world: inst.modBlockResolver(), loadedModIds: inst.loadedModIdSet() })).toBeNull();

    // - Electric Pump clears stale tanks when tank NBT is absent; usage: null falls back to usageJ; onChannel does not merge across different kinds
    inst.world.setBlockEntity(285, 101, 256, null);
    (inst as any).statesBackup = undefined;
    const { thermalAdapter } = await import('../../src/server/mods/adapters/thermal');
    const pumpPos = { x: 291, y: 101, z: 256 };
    inst.blocks.setForgeBlocks(new Map([[305, 'mekanism:transmitter'], [306, 'thermalexpansion:machine'], [307, 'thermalexpansion:cache'], [308, 'thermalexpansion:strongbox'], [309, 'ic2:te'], [310, 'thermaldynamics:duct_0'], [311, 'mekanism:machineblock']]));
    let blockKindReg = 'mekanism:machineblock';
    let blockKindMeta = 12; // electric_pump
    inst.world.getState = (x, y, z) => (x === 291 ? (311 << 4) | blockKindMeta : prevGetState.call(inst.world, x, y, z));
    inst.world.getInfo = (x, y, z) => x === 291
      ? { state: (311 << 4) | blockKindMeta, id: 311, meta: blockKindMeta, known: true, color: '#888', name: blockKindReg, displayName: 'Pump', collision: 'full', collisionSource: 'vanilla', fluid: null, diggable: true, climbable: false, boxes: [] }
      : prevGetInfo.call(inst.world, x, y, z);
    const pumpWithFluid = new BufWriter().u8(5).i32(291).i32(101).i32(256).i32(0).i32(2).bool(false)
      .i32(0).i32(0).i32(0).bool(false).bool(false).f64(1000)
      .u8(10).u16(0).u8(8).u16(9).bytes(Buffer.from('FluidName', 'utf8')).u16(5).bytes(Buffer.from('water', 'utf8')).u8(3).u16(6).bytes(Buffer.from('Amount', 'utf8')).i32(500).u8(0).build();
    const s1 = inst.modState.onChannel('MEK', pumpWithFluid, { dim: 0, mcVersion: '1.12.2', world: inst.modBlockResolver(), loadedModIds: inst.loadedModIdSet() });
    expect(s1?.tanks?.fluid).toEqual({ name: 'water', amount: 500 });
    const pumpEmpty = new BufWriter().u8(5).i32(291).i32(101).i32(256).i32(0).i32(2).bool(false)
      .i32(0).i32(0).i32(0).bool(false).bool(false).f64(800).build();
    const s2 = inst.modState.onChannel('MEK', pumpEmpty, { dim: 0, mcVersion: '1.12.2', world: inst.modBlockResolver(), loadedModIds: inst.loadedModIdSet() });
    expect(s2?.tanks).toEqual({});
    // Swapping block kind at same coord resets prior tanks/extra
    blockKindReg = 'mekanism:machineblock2';
    blockKindMeta = 4; // separator
    const sepAtSameCoord = new BufWriter().u8(5).i32(291).i32(101).i32(256).i32(0).i32(2).bool(false).build();
    const s3 = inst.modState.onChannel('MEK', sepAtSameCoord, { dim: 0, mcVersion: '1.12.2', world: inst.modBlockResolver(), loadedModIds: inst.loadedModIdSet() });
    expect(s3?.kind).toBe('separator');
    expect(s3?.tanks).toBeUndefined();
    expect(s3?.extra?.controlType).toBeUndefined();
    void thermalAdapter; void pumpPos;

    // usage: null with usageJ: 20000 picks usageJ (8000 RF/t)
    const nullUsageEnc = inst.modState.encodeControl(
      { dim: 0, pos: { x: 281, y: 101, z: 256 }, reg: 'mekanism:machineblock3', meta: 4, mcVersion: '1.12.2' },
      inst.loadedModIdSet(),
      'mekanism',
      'set_energy_usage',
      { usage: null, usageJ: 20000 },
    );
    expect(nullUsageEnc.action.kind === 'plugin_message' ? nullUsageEnc.action.payload.readInt32BE(17) : -1).toBe(8000);

    // - IC2 resolveBlockName ignores non-ic2 placeholder TE id; nbtAsPlainObject preserves Buffer and arrays
    const { ic2Adapter } = await import('../../src/server/mods/adapters/ic2');
    const { nbtAsPlainObject } = await import('../../src/server/mods/adapters/generic');
    expect(ic2Adapter.resolveBlockName?.({ reg: 'ic2:te', meta: 0, lang: prof.lang, tileEntity: { id: 'fml:ic2:0', nbt: null } })).toBeNull();
    const rawBuf = Buffer.from([1, 2, 3]);
    expect(nbtAsPlainObject({ buf: rawBuf, arr: [10, { type: 'int', value: 20 }] })).toEqual({ buf: rawBuf, arr: [10, 20] });
  });

  it.each(['unsynced', 'cursor unknown', 'pending', 'resync'] as const)(
    'rejects AE2 grid clicks before sending while inventory is %s', async mode => {
      const { deps, inst, instanceId, sent } = makeTestEnv();
      inst.inv.onOpenWindow(7, 'fml:appliedenergistics2:128', 'terminal', 6, null);
      if (mode !== 'unsynced') inst.inv.onWindowItems(7, Array(42).fill({ blockId: -1 }));
      if (mode === 'cursor unknown') inst.inv.cursorKnown = false;
      if (mode === 'pending') inst.inv.hasPending = () => true;
      if (mode === 'resync') inst.inv.playerNeedsResync = true;
      await expect(mcpModControl(deps, { instanceId, action: 'exec', control: 'me_click', waitMs: 0 })).rejects.toThrow(/同步|光标|事务/);
      expect(sent.filter(p => p.name === 'custom_payload')).toEqual([]);
    },
  );

  it.each(['no reply', 'unrelated', 'identical', 'replaced', 'grid', 'cursor', 'inventory'] as const)(
    'uses same-generation authoritative changes for the AE2 click outcome (%s)', async mode => {
      const { deps, inst, instanceId } = makeTestEnv();
      const open = () => {
        inst.inv.onOpenWindow(7, 'fml:appliedenergistics2:128', 'terminal', 6, null);
        inst.inv.onWindowItems(7, Array(42).fill({ blockId: -1 }));
      };
      open();
      const gridEntry = { id: 1, reg: 'minecraft:stone', damage: 0, count: 10, craftable: false, nbtHash: null, rawBytes: Buffer.from([1]) };
      inst.inv.onAe2InventoryUpdate([gridEntry]);
      const listeners = inst.inv.listenerCount('serverInventory');
      inst.send = (name, p) => {
        if (name === 'custom_payload' && Buffer.isBuffer(p.data) && p.data.readInt32BE(0) === 2) {
          if (mode === 'unrelated') inst.inv.onWindowProperty(7, 1, 2);
          if (mode === 'identical') inst.inv.onAe2InventoryUpdate([gridEntry]);
          if (mode === 'replaced') open();
          if (mode === 'grid') inst.inv.onAe2InventoryUpdate([{ ...gridEntry, count: 7 }]);
          if (mode === 'cursor') inst.inv.onAe2UpdateHand({ id: 1, damage: 0, count: 3, nbt: null, nbtHash: null });
          if (mode === 'inventory') inst.inv.onSetSlot(7, 12, { blockId: 1, itemCount: 3, itemDamage: 0 });
        }
        return true;
      };
      const result = await mcpModControl(deps, { instanceId, action: 'exec', control: 'me_click', params: { itemReg: 'stone' }, waitMs: 0 });
      const confirmed = ['grid', 'cursor', 'inventory'].includes(mode);
      expect(result).toMatchObject({ ok: confirmed, targetSynced: confirmed, outcome: confirmed ? 'confirmed' : 'unknown' });
      if (mode === 'replaced') expect(result).toMatchObject({ reason: expect.stringMatching(/窗口/) });
      expect(inst.inv.listenerCount('serverInventory')).toBe(listeners);
    },
  );

  it('decodes AE2 ME terminal packets, resolves part/material meta names, exposes meGrid, and encodes me_click', async () => {
    const { deps, instanceId, inst } = makeTestEnv();
    const { gzipSync } = await import('node:zlib');
    const { decodeAe2Packet, encodeAe2InventoryAction, encodeAe2TargetItem, parseAe2WindowInfo } = await import('../../src/server/mods/adapters/ae2');
    const { inspectWindow } = await import('../../src/server/mcp/views');

    (inst as any).fml = { serverMods: [{ modid: 'appliedenergistics2', version: 'v0.56.7' }], channels: ['AE2'] };
    inst.items.setForgeItems(new Map([
      [1, 'minecraft:stone'],
      [265, 'minecraft:iron_ingot'],
      [501, 'appliedenergistics2:material'],
      [502, 'appliedenergistics2:part'],
      [503, 'appliedenergistics2:wireless_terminal'],
    ]));

    // Exact meta name catalog search for AE2 material & part subtypes
    const qlcSearch = searchCatalog(deps, { instanceId, query: 'quantum link card' });
    expect(qlcSearch.items.some((x) => x.reg === 'appliedenergistics2:material' && x.damage === 59)).toBe(true);
    const ctSearch = searchCatalog(deps, { instanceId, query: 'crafting terminal' });
    expect(ctSearch.items.some((x) => x.reg === 'appliedenergistics2:part' && x.damage === 360)).toBe(true);

    // GuiBridge window classification
    expect(parseAe2WindowInfo('fml:appliedenergistics2:128')).toMatchObject({ ordinal: 8, isItemTerminal: true, name: 'AE2 无线终端' });
    expect(parseAe2WindowInfo('fml:appliedenergistics2:272')).toMatchObject({ ordinal: 17, isItemTerminal: false, name: 'AE2 ME 驱动器' });

    // Build a real AE2 PacketMEInventoryUpdate (id=3, ref=0, gzipped AEItemStacks with signed-offset counts)
    const writeAeItemNbt = (id: string, damage: number) => {
      const w = new BufWriter();
      w.u8(10).u16(0); // root compound
      const s = Buffer.from(id, 'utf8');
      w.u8(8).u16(2).bytes(Buffer.from('id', 'utf8')).u16(s.length).bytes(s);
      w.u8(2).u16(6).bytes(Buffer.from('Damage', 'utf8')).i16(damage);
      w.u8(1).u16(5).bytes(Buffer.from('Count', 'utf8')).u8(1);
      w.u8(0);
      return w.build();
    };
    const buildAeStack = (id: string, damage: number, count: number, craftable = false) => {
      let type = 0;
      if (count > 255) type = 1;
      if (count > 65535) type = 2;
      const flags = (type << 2) | (craftable ? 64 : 0);
      const w = new BufWriter().u8(flags).bytes(writeAeItemNbt(id, damage));
      if (type === 0) w.u8((count - 128) & 0xff);
      else if (type === 1) w.i16(count - 32768);
      else w.i32(count - 2147483648);
      w.u8((0 - 128) & 0xff); // countRequestable = 0
      return w.build();
    };
    const stack1 = buildAeStack('minecraft:stone', 0, 64, false);
    const stack2 = buildAeStack('minecraft:iron_ingot', 0, 1000, true);
    const stack3 = buildAeStack('appliedenergistics2:material', 59, 100000, false);
    const gz = gzipSync(Buffer.concat([stack1, stack2, stack3]));
    const mePkt = new BufWriter().i32(3).u8(0).bytes(gz).build();
    const decoded = decodeAe2Packet(mePkt);
    expect(decoded?.kind).toBe('me_inventory_update');
    if (decoded?.kind === 'me_inventory_update') {
      expect(decoded.items).toHaveLength(3);
      expect(decoded.items[0]).toMatchObject({ reg: 'minecraft:stone', damage: 0, count: 64, craftable: false });
      expect(decoded.items[1]).toMatchObject({ reg: 'minecraft:iron_ingot', damage: 0, count: 1000, craftable: true });
      expect(decoded.items[2]).toMatchObject({ reg: 'appliedenergistics2:material', damage: 59, count: 100000 });
    }

    // Open Wireless Terminal (fml:appliedenergistics2:128) and deliver ME update + UPDATE_HAND
    const sent: Array<{ name: string; data: any }> = [];
    (inst as any).send = (name: string, data: any) => {
      sent.push({ name, data });
      if (name === 'custom_payload' && data.channel === 'AE2' && data.data.readInt32BE(0) === 2) {
        inst.inv.onSetSlot(41, 11, { blockId: 265, itemCount: 1, itemDamage: 0 });
      }
      return true;
    };
    inst.inv.onOpenWindow(41, 'fml:appliedenergistics2:128', 'fml:appliedenergistics2:128', 6, null);
    inst.inv.onWindowItems(41, new Array(42).fill({ blockId: -1 }));
    (inst as any).onModChannel('AE2', mePkt);

    const view = inspectWindow(deps, { instanceId }) as any;
    expect(view.open.title).toBe('AE2 无线终端');
    expect(view.open.modChannelWarning).toBeUndefined();
    expect(view.open.meGrid.totalTypes).toBe(3);
    expect(view.open.meGrid.totalItems).toBe(101064);

    // mod_control lists & executes me_click sending PacketTargetItemStack (17) + PacketInventoryAction (2)
    const listed = (await mcpModControl(deps, { instanceId, action: 'list' })) as any;
    expect(listed.controls.some((g: any) => g.adapterId === 'ae2' && g.controls.some((c: any) => c.id === 'me_click'))).toBe(true);
    const execRes = (await mcpModControl(deps, {
      instanceId,
      action: 'exec',
      control: 'me_click',
      params: { itemReg: 'minecraft:iron_ingot', action: 'shift' },
      waitMs: 40,
    })) as any;
    expect(execRes.ok).toBe(true);
    const aePayloads = sent.filter((s) => s.name === 'custom_payload' && s.data.channel === 'AE2').map((s) => s.data.data as Buffer);
    expect(aePayloads.length).toBe(2);
    expect(aePayloads[0]!.readInt32BE(0)).toBe(17); // PacketTargetItemStack
    expect(aePayloads[1]!.equals(encodeAe2InventoryAction('shift', -1))).toBe(true);
    expect(encodeAe2TargetItem(null).length).toBe(4);

    // UPDATE_HAND updates cursor item
    const handPkt = new BufWriter().i32(2).i32(11).i32(0).i64(0n).bool(true).bytes(stack1).build();
    (inst as any).onModChannel('AE2', handPkt);
    expect(inst.inv.cursor).toMatchObject({ id: 1, damage: 0, count: 64 });

    // UPDATE_HAND + ME_INVENTORY_UPDATE with compound NBT preserves prismarine-nbt AST for window_click serialization
    const writeAeItemWithEnchNbt = (id: string, damage: number) => {
      const w = new BufWriter();
      w.u8(10).u16(0); // root compound
      const s = Buffer.from(id, 'utf8');
      w.u8(8).u16(2).bytes(Buffer.from('id', 'utf8')).u16(s.length).bytes(s);
      w.u8(2).u16(6).bytes(Buffer.from('Damage', 'utf8')).i16(damage);
      w.u8(1).u16(5).bytes(Buffer.from('Count', 'utf8')).u8(1);
      // tag compound: { Energy: 200000, ench: [{ id: 32s, lvl: 5s }] }
      w.u8(10).u16(3).bytes(Buffer.from('tag', 'utf8'));
      w.u8(3).u16(6).bytes(Buffer.from('Energy', 'utf8')).i32(200000);
      w.u8(9).u16(4).bytes(Buffer.from('ench', 'utf8')).u8(10).i32(1);
      w.u8(2).u16(2).bytes(Buffer.from('id', 'utf8')).i16(32);
      w.u8(2).u16(3).bytes(Buffer.from('lvl', 'utf8')).i16(5);
      w.u8(0); // end ench[0]
      w.u8(0); // end tag
      w.u8(0); // end root
      return w.build();
    };
    const nbtAeStack = new BufWriter()
      .u8(0)
      .bytes(writeAeItemWithEnchNbt('appliedenergistics2:wireless_terminal', 0))
      .u8((1 - 128) & 0xff)
      .u8((0 - 128) & 0xff)
      .build();

    const nbtMePkt = new BufWriter().i32(3).u8(0).bytes(gzipSync(nbtAeStack)).build();
    (inst as any).onModChannel('AE2', nbtMePkt);
    const nbtHandPkt = new BufWriter().i32(2).i32(11).i32(0).i64(0n).bool(true).bytes(nbtAeStack).build();
    (inst as any).onModChannel('AE2', nbtHandPkt);

    expect(inst.inv.cursor).toMatchObject({
      id: 503,
      damage: 0,
      count: 1,
      nbt: { type: 'compound', name: '' },
    });
    expect(inst.inv.cursor?.nbtSummary).toContain('附魔×1');
    expect(inst.inv.cursor?.nbtSummary).toContain('200000E');
    const gridTerm = inst.inv.getAe2GridList().find((e) => e.reg === 'appliedenergistics2:wireless_terminal');
    expect(gridTerm?.nbtHash).toBeTruthy();
    expect(inst.inv.cursor?.nbtHash).toBe(gridTerm?.nbtHash);

    // Place NBT cursor item into empty player slot 10 of window 41, then pick it back up -> window_click must serialize cleanly
    inst.inv.allowResyncClick = false;
    const putClick = inst.inv.click({ windowId: 41, gen: inst.inv.open!.gen, slot: 10, button: 0, mode: 0, source: 'manual' });
    const putPkt = sent.at(-1)!;
    inst.inv.onTransaction(41, putPkt.data.action, true);
    await putClick;
    expect(inst.inv.cursor).toBeNull();

    const pickBack = inst.inv.click({ windowId: 41, gen: inst.inv.open!.gen, slot: 10, button: 0, mode: 0, source: 'manual' });
    const pickPkt = sent.at(-1)!;
    expect(pickPkt.name).toBe('window_click');
    const { createRequire } = await import('node:module');
    const req = createRequire(import.meta.url);
    const serializer = req('minecraft-protocol').createSerializer({
      state: 'play',
      isServer: false,
      version: '1.12.2',
      customPackets: {},
    });
    const wireBuf = serializer.createPacketBuffer({ name: 'window_click', params: pickPkt.data }) as Buffer;
    expect(wireBuf.length).toBeGreaterThan(20);
    inst.inv.onTransaction(41, pickPkt.data.action, true);
    await pickBack;
  });
});
