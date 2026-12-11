// Mekanism + MekanismGenerators (1.12.2 v9.8.3) adapter:
// Exact metaNames (verified via javap), transmitter sub-hitboxes, MEK TileEntity packet decoder & control encoder.
import { BufReader, BufWriter, pipeSubBoxes } from '../codec.js';
import { facingNameOf } from '../registry.js';
import type { ModAdapter, ModBlockState, ModControlDef, ModMetaNameEntry, ModTankView } from '../types.js';
import { nbtAsPlainObject } from './generic.js';

const e = (suffix: string, fallbackName: string, scope = 'tile'): ModMetaNameEntry => ({
  langKey: `${scope}.${suffix}.name`,
  fallbackName,
});

const GAS_MODE_NAMES = ['Idle', 'Dumping', 'Dumping Excess'] as const;
const REDSTONE_OUTPUT_NAMES = ['Off', 'Entity Detection', 'Energy Contents'] as const;

/** Known TileComponent ordering per Mekanism 9.8.3 machine so PacketTileEntity skips components cleanly. */
type MekTileKind =
  | 'separator'
  | 'condensentrator'
  | 'resistive_heater'
  | 'evaporation_controller'
  | 'laser_amplifier'
  | 'reactor_controller'
  | 'electric_pump'
  | 'solar_neutron_activator'
  | 'transmitter';

function identifyMekTile(reg: string, meta: number): MekTileKind | null {
  if (reg === 'mekanism:transmitter') return 'transmitter';
  if (reg === 'mekanism:machineblock' && meta === 12) return 'electric_pump';
  if (reg === 'mekanism:machineblock2' && meta === 0) return 'condensentrator';
  if (reg === 'mekanism:machineblock2' && meta === 4) return 'separator';
  if (reg === 'mekanism:machineblock2' && meta === 14) return 'laser_amplifier';
  if (reg === 'mekanism:machineblock3' && meta === 1) return 'solar_neutron_activator';
  if (reg === 'mekanism:machineblock3' && meta === 4) return 'resistive_heater';
  if (reg === 'mekanism:basicblock' && meta === 14) return 'evaporation_controller';
  if (reg === 'mekanismgenerators:reactor' && meta === 0) return 'reactor_controller';
  return null;
}

const PIPE_CONNECTION_MODES = ['Normal', 'Push', 'Pull', 'None'] as const;
const FACING_ORDER = ['down', 'up', 'north', 'south', 'west', 'east'] as const;

function skipSecurity(r: BufReader): string | undefined {
  r.i32(); // securityMode
  let owner: string | undefined;
  if (r.bool()) {
    r.mcString(); // ownerUUID string
    owner = r.mcString(); // clientOwner username
  }
  if (r.bool()) {
    // Frequency.write: name, ownerUUID, ownerUsername, publicFreq; SecurityFrequency.write adds override(bool), securityMode(i32), trustedCount(i32) + N*mcString
    r.mcString();
    r.mcString();
    r.mcString();
    r.bool();
    r.bool();
    r.i32();
    const n = r.i32();
    if (n < 0 || n > 256) throw new RangeError(`Bad security trustedCount ${n}`);
    for (let i = 0; i < n; i++) r.mcString();
  }
  return owner;
}

function skipUpgrade(r: BufReader): void {
  const count = r.i32();
  if (count < 0 || count > 32) throw new RangeError(`Bad upgrade count ${count}`);
  for (let i = 0; i < count; i++) {
    r.i32(); // Upgrade ordinal
    r.i32(); // count
  }
  r.i32(); // upgradeTicks
}

function skipConfig(r: BufReader): void {
  const count = r.i32();
  if (count < 0 || count > 16) throw new RangeError(`Bad config count ${count}`);
  for (let i = 0; i < count; i++) r.i32(); // TransmissionType ordinal
  for (let i = 0; i < count; i++) {
    r.bytes(6); // SideConfig bytes
    r.bool(); // ejecting
  }
}

function skipEjector(r: BufReader): void {
  r.bool(); // strictInput
  r.i32(); // outputColor
  for (let i = 0; i < 6; i++) r.i32(); // inputColors[6]
}

function readTank(nbt: Record<string, unknown> | null): ModTankView | undefined {
  if (!nbt) return undefined;
  const gasName = typeof nbt.gasName === 'string' ? nbt.gasName : undefined;
  const fluidName = typeof nbt.FluidName === 'string' ? nbt.FluidName : undefined;
  const stored = nbt.stored && typeof nbt.stored === 'object' ? (nbt.stored as Record<string, unknown>) : null;
  const name = gasName ?? fluidName ?? (typeof stored?.gasName === 'string' ? stored.gasName : undefined);
  const amount = typeof nbt.amount === 'number' ? nbt.amount
    : typeof nbt.Amount === 'number' ? nbt.Amount
    : typeof stored?.amount === 'number' ? stored.amount
    : 0;
  if (!name && amount === 0) return undefined;
  return { ...(name ? { name } : {}), amount };
}

export const mekanismAdapter: ModAdapter = {
  id: 'mekanism',
  name: 'Mekanism & MekanismGenerators (1.12.2)',
  modIds: ['mekanism', 'mekanismgenerators'],
  channels: ['MEK'],
  mcVersions: ['1.12.2'],
  priority: 10,

  metaNames: {
    'mekanism:machineblock': {
      0: e('MachineBlock.EnrichmentChamber', 'Enrichment Chamber'),
      1: e('MachineBlock.OsmiumCompressor', 'Osmium Compressor'),
      2: e('MachineBlock.Combiner', 'Combiner'),
      3: e('MachineBlock.Crusher', 'Crusher'),
      4: e('MachineBlock.DigitalMiner', 'Digital Miner'),
      5: e('MachineBlock.Factory', 'Basic Factory'),
      6: e('MachineBlock.Factory', 'Advanced Factory'),
      7: e('MachineBlock.Factory', 'Elite Factory'),
      8: e('MachineBlock.MetallurgicInfuser', 'Metallurgic Infuser'),
      9: e('MachineBlock.PurificationChamber', 'Purification Chamber'),
      10: e('MachineBlock.EnergizedSmelter', 'Energized Smelter'),
      11: e('MachineBlock.Teleporter', 'Teleporter'),
      12: e('MachineBlock.ElectricPump', 'Electric Pump'),
      13: e('MachineBlock.PersonalChest', 'Personal Chest'),
      14: e('MachineBlock.Chargepad', 'Chargepad'),
      15: e('MachineBlock.LogisticalSorter', 'Logistical Sorter'),
    },
    'mekanism:machineblock2': {
      0: e('MachineBlock2.RotaryCondensentrator', 'Rotary Condensentrator'),
      1: e('MachineBlock2.ChemicalOxidizer', 'Chemical Oxidizer'),
      2: e('MachineBlock2.ChemicalInfuser', 'Chemical Infuser'),
      3: e('MachineBlock2.ChemicalInjectionChamber', 'Chemical Injection Chamber'),
      4: e('MachineBlock2.ElectrolyticSeparator', 'Electrolytic Separator'),
      5: e('MachineBlock2.PrecisionSawmill', 'Precision Sawmill'),
      6: e('MachineBlock2.ChemicalDissolutionChamber', 'Chemical Dissolution Chamber'),
      7: e('MachineBlock2.ChemicalWasher', 'Chemical Washer'),
      8: e('MachineBlock2.ChemicalCrystallizer', 'Chemical Crystallizer'),
      9: e('MachineBlock2.SeismicVibrator', 'Seismic Vibrator'),
      10: e('MachineBlock2.PressurizedReactionChamber', 'Pressurized Reaction Chamber'),
      11: e('MachineBlock2.FluidTank', 'Fluid Tank'),
      12: e('MachineBlock2.FluidicPlenisher', 'Fluidic Plenisher'),
      13: e('MachineBlock2.Laser', 'Laser'),
      14: e('MachineBlock2.LaserAmplifier', 'Laser Amplifier'),
      15: e('MachineBlock2.LaserTractorBeam', 'Laser Tractor Beam'),
    },
    'mekanism:machineblock3': {
      0: e('MachineBlock3.QuantumEntangloporter', 'Quantum Entangloporter'),
      1: e('MachineBlock3.SolarNeutronActivator', 'Solar Neutron Activator'),
      2: e('MachineBlock3.AmbientAccumulator', 'Ambient Accumulator'),
      3: e('MachineBlock3.Oredictionificator', 'Oredictionificator'),
      4: e('MachineBlock3.ResistiveHeater', 'Resistive Heater'),
      5: e('MachineBlock3.FormulaicAssemblicator', 'Formulaic Assemblicator'),
      6: e('MachineBlock3.FuelwoodHeater', 'Fuelwood Heater'),
    },
    'mekanism:basicblock': {
      0: e('BasicBlock.OsmiumBlock', 'Osmium Block'),
      1: e('BasicBlock.BronzeBlock', 'Bronze Block'),
      2: e('BasicBlock.RefinedObsidian', 'Refined Obsidian'),
      3: e('BasicBlock.CharcoalBlock', 'Charcoal Block'),
      4: e('BasicBlock.RefinedGlowstone', 'Refined Glowstone'),
      5: e('BasicBlock.SteelBlock', 'Steel Block'),
      6: e('BasicBlock.BinBasic', 'Bin'),
      7: e('BasicBlock.TeleporterFrame', 'Teleporter Frame'),
      8: e('BasicBlock.SteelCasing', 'Steel Casing'),
      9: e('BasicBlock.DynamicTank', 'Dynamic Tank'),
      10: e('BasicBlock.StructuralGlass', 'Structural Glass'),
      11: e('BasicBlock.DynamicValve', 'Dynamic Valve'),
      12: e('BasicBlock.CopperBlock', 'Copper Block'),
      13: e('BasicBlock.TinBlock', 'Tin Block'),
      14: e('BasicBlock.ThermalEvaporationController', 'Thermal Evaporation Controller'),
      15: e('BasicBlock.ThermalEvaporationValve', 'Thermal Evaporation Valve'),
    },
    'mekanism:basicblock2': {
      0: e('BasicBlock2.ThermalEvaporationBlock', 'Thermal Evaporation Block'),
      1: e('BasicBlock2.InductionCasing', 'Induction Casing'),
      2: e('BasicBlock2.InductionPort', 'Induction Port'),
      3: e('BasicBlock2.InductionCellBasic', 'Induction Cell'),
      4: e('BasicBlock2.InductionProviderBasic', 'Induction Provider'),
      5: e('BasicBlock2.SuperheatingElement', 'Superheating Element'),
      6: e('BasicBlock2.PressureDisperser', 'Pressure Disperser'),
      7: e('BasicBlock2.BoilerCasing', 'Boiler Casing'),
      8: e('BasicBlock2.BoilerValve', 'Boiler Valve'),
      9: e('BasicBlock2.SecurityDesk', 'Security Desk'),
    },
    'mekanism:energycube': {
      0: { langKey: 'tile.EnergyCubeBasic.name', fallbackName: 'Basic Energy Cube' },
    },
    'mekanism:transmitter': {
      0: e('Transmitter.UniversalCable', 'Universal Cable'),
      1: e('Transmitter.MechanicalPipe', 'Mechanical Pipe'),
      2: e('Transmitter.PressurizedTube', 'Pressurized Tube'),
      3: e('Transmitter.LogisticalTransporter', 'Logistical Transporter'),
      4: e('Transmitter.RestrictiveTransporter', 'Restrictive Transporter'),
      5: e('Transmitter.DiversionTransporter', 'Diversion Transporter'),
      6: e('Transmitter.ThermodynamicConductor', 'Thermodynamic Conductor'),
    },
    'mekanismgenerators:generator': {
      0: e('Generator.HeatGenerator', 'Heat Generator'),
      1: e('Generator.SolarGenerator', 'Solar Generator'),
      2: e('Generator.BioGenerator', 'Bio-Generator'),
      3: e('Generator.WindGenerator', 'Wind Generator'),
      4: e('Generator.GasGenerator', 'Gas-Burning Generator'),
      5: e('Generator.AdvancedSolarGenerator', 'Advanced Solar Generator'),
      6: e('Generator.TurbineRotor', 'Turbine Rotor'),
      7: e('Generator.RotationalComplex', 'Rotational Complex'),
      8: e('Generator.ElectromagneticCoil', 'Electromagnetic Coil'),
      9: e('Generator.TurbineCasing', 'Turbine Casing'),
      10: e('Generator.TurbineValve', 'Turbine Valve'),
      11: e('Generator.TurbineVent', 'Turbine Vent'),
      12: e('Generator.SaturatingCondenser', 'Saturating Condenser'),
    },
    'mekanismgenerators:reactor': {
      0: e('Reactor.ReactorController', 'Reactor Controller'),
      1: e('Reactor.ReactorFrame', 'Reactor Frame'),
      2: e('Reactor.ReactorPort', 'Reactor Port'),
      3: e('Reactor.ReactorLogicAdapter', 'Reactor Logic Adapter'),
    },
    'mekanismgenerators:reactorglass': {
      0: e('ReactorGlass.ReactorGlass', 'Reactor Glass'),
      1: e('ReactorGlass.ReactorLaserFocusMatrix', 'Laser Focus Matrix'),
    },
  },

  resolveBlockName(ctx) {
    const o = ctx.tileEntity ? nbtAsPlainObject(ctx.tileEntity.nbt) : {};
    const tierId = typeof o.tier === 'number' ? o.tier : typeof ctx.modState?.tier === 'number' ? ctx.modState.tier : undefined;
    const tierNames = ['Basic', 'Advanced', 'Elite', 'Ultimate', 'Creative'] as const;
    const tierKey = typeof tierId === 'number' && tierId >= 0 && tierId < tierNames.length ? tierNames[tierId]! : 'Basic';
    const tierZh = (k: string) => ctx.lang.get(`tier.${k}`) ?? k;
    if (ctx.reg === 'mekanism:machineblock' && (ctx.meta === 5 || ctx.meta === 6 || ctx.meta === 7)) {
      const fTier = ctx.meta === 5 ? 'Basic' : ctx.meta === 6 ? 'Advanced' : 'Elite';
      const base = ctx.lang.get('tile.MachineBlock.Factory.name') ?? 'Factory';
      const sep = /[\u4e00-\u9fff]/.test(base) ? '' : ' ';
      return `${tierZh(fTier)}${sep}${base}`;
    }
    if (ctx.reg === 'mekanism:machineblock2' && ctx.meta === 11) {
      return ctx.lang.get(`tile.FluidTank${tierKey}.name`) ?? ctx.lang.get('tile.FluidTankBasic.name') ?? 'Basic Fluid Tank';
    }
    if (ctx.reg === 'mekanism:energycube') {
      return ctx.lang.get(`tile.EnergyCube${tierKey}.name`) ?? ctx.lang.get('tile.EnergyCubeBasic.name') ?? 'Energy Cube';
    }
    if (ctx.reg === 'mekanism:transmitter') {
      const baseKinds = ['UniversalCable', 'MechanicalPipe', 'PressurizedTube', 'LogisticalTransporter', 'RestrictiveTransporter', 'DiversionTransporter', 'ThermodynamicConductor'] as const;
      const base = baseKinds[ctx.meta];
      if (base) {
        const prefix = (ctx.meta === 4 || ctx.meta === 5) ? '' : (tierKey === 'Creative' ? 'Ultimate' : tierKey);
        return ctx.lang.get(`tile.Transmitter.${prefix}${base}.name`) ?? ctx.lang.get(`tile.Transmitter.Basic${base}.name`) ?? null;
      }
    }
    return null;
  },

  subBoxes(reg, _meta, state) {
    if (reg === 'mekanism:transmitter') {
      const sides = (state?.extra?.sides as Record<string, { connected: boolean; mode?: string }> | undefined);
      return pipeSubBoxes(0.22, 0.22, sides);
    }
    return null;
  },

  extractPacketPos(channel, data) {
    if (channel !== 'MEK' || data.length < 17 || data[0] !== 5) return null;
    return {
      pos: { x: data.readInt32BE(1), y: data.readInt32BE(5), z: data.readInt32BE(9) },
      dim: data.readInt32BE(13),
    };
  },

  decodeChannel(ctx, _channel, data) {
    if (data.length < 18) return null;
    const r = new BufReader(data);
    const packetId = r.u8();
    if (packetId !== 5) return null; // PacketTileEntity
    const x = r.i32(), y = r.i32(), z = r.i32(), dim = r.i32();
    if (dim !== ctx.dim) return null;
    const pos = { x, y, z };
    const info = ctx.world.getBlockInfo(pos);
    if (!info) return null;
    const reg = info.name.includes(':') ? info.name : `minecraft:${info.name}`;
    if (!reg.startsWith('mekanism:') && !reg.startsWith('mekanismgenerators:')) return null;
    const meta = info.meta;
    const kind = identifyMekTile(reg, meta);

    if (kind === 'transmitter') {
      try {
        // Logistical, Restrictive (meta 4 extends Logistical), and Diversion transporters all start with subType(i32)
        const isLogistical = meta === 3 || meta === 4 || meta === 5;
        let txTier: number | undefined;
        let colorIdx: number | undefined;
        if (isLogistical) {
          const subType = r.i32();
          if (subType !== 0) return null; // skip item transit / batch sync packets
        } else {
          txTier = r.i32(); // UniversalCable/MechanicalPipe/PressurizedTube/ThermodynamicConductor write tier ordinal first
        }
        const txMask = r.u8();
        const accMask = r.u8();
        const sides: Record<string, { connected: boolean; transmitter: boolean; acceptor: boolean; mode: string }> = {};
        for (let i = 0; i < 6; i++) {
          const ord = r.i32();
          if (ord < 0 || ord >= PIPE_CONNECTION_MODES.length) return null;
          const dir = FACING_ORDER[i]!;
          const tx = Boolean((txMask >> i) & 1);
          const acc = Boolean((accMask >> i) & 1);
          sides[dir] = {
            connected: tx || acc,
            transmitter: tx,
            acceptor: acc,
            mode: PIPE_CONNECTION_MODES[ord]!,
          };
        }
        if (isLogistical && r.remaining >= 8) {
          txTier = r.i32();
          colorIdx = r.i32();
        } else if (meta === 6 && r.remaining >= 8) {
          const temperature = r.f64();
          return {
            adapterId: 'mekanism',
            updatedAt: Date.now(),
            dim,
            pos,
            kind: 'transmitter',
            ...(txTier !== undefined ? { tier: txTier } : {}),
            temperature,
            extra: { txMask, accMask, sides, ...(txTier !== undefined ? { txTier } : {}), rawBytes: data.length, tileKind: 'transmitter' },
          };
        }
        return {
          adapterId: 'mekanism',
          updatedAt: Date.now(),
          dim,
          pos,
          kind: 'transmitter',
          ...(txTier !== undefined ? { tier: txTier } : {}),
          extra: {
            txMask,
            accMask,
            sides,
            ...(txTier !== undefined ? { txTier } : {}),
            ...(colorIdx !== undefined ? { colorIdx } : {}),
            rawBytes: data.length,
            tileKind: 'transmitter',
          },
        };
      } catch {
        return null;
      }
    }

    let state: ModBlockState | null = null;
    try {
      if (r.remaining < 5) return null;
      const facingId = r.i32();
      const facing = facingNameOf(facingId);
      const redstone = r.bool();

      state = {
        adapterId: 'mekanism',
        updatedAt: Date.now(),
        dim,
        pos,
        ...(kind ? { kind } : {}),
        ...(facing ? { facing, facingId } : {}),
        extra: { redstone, rawBytes: data.length, tileKind: kind ?? 'basic' },
      };

      if (kind === 'separator') {
        skipSecurity(r); // TileEntityMachine.securityComponent
        skipUpgrade(r); // TileEntityMachine.upgradeComponent
        skipSecurity(r); // TileEntityElectrolyticSeparator constructor adds its own securityComponent
        state.energy = r.f64();
        state.active = r.bool();
        const controlType = r.i32();
        state.extra!.energyPerTick = r.f64();
        state.maxEnergy = r.f64();
        const fluid = readTank(r.readNbtTag());
        const left = readTank(r.readNbtTag());
        const right = readTank(r.readNbtTag());
        const dumpLeft = r.i32();
        const dumpRight = r.i32();
        const clientEnergyUsed = r.f64();
        state.tanks = { ...(fluid ? { fluid } : {}), ...(left ? { left } : {}), ...(right ? { right } : {}) };
        state.mode = `${GAS_MODE_NAMES[dumpLeft] ?? dumpLeft} / ${GAS_MODE_NAMES[dumpRight] ?? dumpRight}`;
        Object.assign(state.extra!, {
          controlType,
          dumpLeft,
          dumpLeftName: GAS_MODE_NAMES[dumpLeft] ?? String(dumpLeft),
          dumpRight,
          dumpRightName: GAS_MODE_NAMES[dumpRight] ?? String(dumpRight),
          clientEnergyUsed,
        });
      } else if (kind === 'condensentrator') {
        skipSecurity(r);
        skipUpgrade(r);
        state.energy = r.f64();
        state.active = r.bool();
        const controlType = r.i32();
        state.extra!.energyPerTick = r.f64();
        state.maxEnergy = r.f64();
        const mode = r.i32();
        const clientEnergyUsed = r.f64();
        const fluid = readTank(r.readNbtTag());
        const gas = readTank(r.readNbtTag());
        state.mode = mode === 1 ? 'Decondensentrating(液->气)' : 'Condensentrating(气->液)';
        state.tanks = { ...(fluid ? { fluid } : {}), ...(gas ? { gas } : {}) };
        Object.assign(state.extra!, { controlType, modeId: mode, clientEnergyUsed });
      } else if (kind === 'resistive_heater') {
        skipSecurity(r);
        state.energy = r.f64();
        const effectsActive = r.bool();
        const energyUsage = r.f64();
        state.temperature = r.f64();
        state.active = r.bool();
        state.maxEnergy = r.f64();
        const soundScale = r.f32();
        const controlType = r.i32();
        const lastEnvironmentLoss = r.f64();
        const energyUsageRF = Math.round((energyUsage / 2.5) * 100) / 100;
        Object.assign(state.extra!, {
          effectsActive,
          energyUsage,
          energyUsageJ: energyUsage,
          energyUsageRF,
          energyUnitNote: 'internal energyUsage stored in J/t; server default GUI/control unit RF/t (1 RF = 2.5 J)',
          soundScale,
          controlType,
          lastEnvironmentLoss,
        });
      } else if (kind === 'laser_amplifier') {
        skipSecurity(r);
        const on = r.bool();
        const minThreshold = r.f64();
        const maxThreshold = r.f64();
        const delay = r.i32();
        const collectedEnergy = r.f64();
        const lastFired = r.f64();
        const controlType = r.i32();
        const emittingRedstone = r.bool();
        const outputMode = r.i32();
        state.active = on;
        state.energy = collectedEnergy;
        state.mode = REDSTONE_OUTPUT_NAMES[outputMode] ?? String(outputMode);
        Object.assign(state.extra!, { minThreshold, maxThreshold, delay, lastFired, controlType, emittingRedstone, outputMode });
      } else if (kind === 'evaporation_controller') {
        const input = readTank(r.readNbtTag());
        const output = readTank(r.readNbtTag());
        state.formed = r.bool();
        const controllerConflict = r.bool();
        const activeSolars = r.i32();
        const height = r.i32();
        state.temperature = r.f32();
        const biomeTemp = r.f32();
        const isLeftOnFace = r.bool();
        const lastGain = r.f32();
        const totalLoss = r.f32();
        const renderY = r.i32();
        state.tanks = { ...(input ? { input } : {}), ...(output ? { output } : {}) };
        Object.assign(state.extra!, { controllerConflict, activeSolars, height, biomeTemp, isLeftOnFace, lastGain, totalLoss, renderY });
      } else if (kind === 'reactor_controller') {
        state.energy = r.f64(); // TileEntityElectricBlock writes energy(f64) before reactor fields
        const formed = r.bool();
        state.formed = formed;
        if ((formed || r.remaining >= 33) && r.remaining >= 33) {
          const plasmaTemp = r.f64();
          const caseTemp = r.f64();
          const injectionRate = r.i32();
          const burning = r.bool();
          const fuelStored = r.i32();
          const deuteriumStored = r.i32();
          const tritiumStored = r.i32();
          state.temperature = plasmaTemp;
          state.active = burning;
          state.tanks = {
            fuel: { name: 'fusionfuel', amount: fuelStored },
            deuterium: { name: 'deuterium', amount: deuteriumStored },
            tritium: { name: 'tritium', amount: tritiumStored },
          };
          if (r.remaining > 0) {
            const water = readTank(r.readNbtTag());
            const steam = r.remaining > 0 ? readTank(r.readNbtTag()) : undefined;
            if (water) state.tanks.water = water;
            if (steam) state.tanks.steam = steam;
          }
          Object.assign(state.extra!, { plasmaTemp, caseTemp, injectionRate, burning });
        } else {
          state.active = false;
          state.tanks = {};
        }
      } else if (kind === 'solar_neutron_activator') {
        skipUpgrade(r);
        skipSecurity(r);
        state.active = r.bool();
        const controlType = r.i32();
        const input = r.remaining > 0 ? readTank(r.readNbtTag()) : undefined;
        const output = r.remaining > 0 ? readTank(r.readNbtTag()) : undefined;
        state.tanks = { ...(input ? { input } : {}), ...(output ? { output } : {}) };
        Object.assign(state.extra!, { controlType });
      } else if (kind === 'electric_pump') {
        skipUpgrade(r);
        skipSecurity(r);
        state.energy = r.f64();
        const fluid = r.remaining > 0 ? readTank(r.readNbtTag()) : undefined;
        state.tanks = fluid ? { fluid } : {};
        if (r.remaining >= 4) Object.assign(state.extra!, { controlType: r.i32() });
      }
    } catch {
      // Partial component layout mismatch still keeps coordinate/facing/redstone decoded above
    }
    return state;
  },

  slotRoles(ctx): Record<number, string> | null {
    if (!ctx.reg || (!ctx.reg.startsWith('mekanism:') && !ctx.reg.startsWith('mekanismgenerators:'))) return null;
    const kind = ctx.meta !== null ? identifyMekTile(ctx.reg, ctx.meta) : null;
    switch (kind) {
      case 'separator':
        return { 0: 'fluid_input', 1: 'left_gas_slot', 2: 'right_gas_slot', 3: 'energy_slot' };
      case 'condensentrator':
        return { 0: 'gas_slot', 1: 'fluid_input', 2: 'fluid_output', 3: 'energy_slot' };
      case 'resistive_heater':
        return { 0: 'energy_slot' };
      case 'reactor_controller':
        return { 0: 'hohlraum_slot' };
      default:
        return null;
    }
  },

  controls(ctx): ModControlDef[] {
    if (!ctx.reg || (!ctx.reg.startsWith('mekanism:') && !ctx.reg.startsWith('mekanismgenerators:'))) return [];
    const kind = ctx.meta !== null ? identifyMekTile(ctx.reg, ctx.meta) : null;
    const out: ModControlDef[] = [];
    if (kind === 'separator') {
      out.push(
        { id: 'cycle_dump_left', label: '切换左槽气体倾倒模式', description: '在空闲/倾倒/多余时倾倒间循环左槽模式' },
        { id: 'cycle_dump_right', label: '切换右槽气体倾倒模式', description: '在空闲/倾倒/多余时倾倒间循环右槽模式' },
      );
    } else if (kind === 'condensentrator') {
      out.push({ id: 'toggle_mode', label: '切换气液转换方向', description: '切换气态<->液态转换方向' });
    } else if (kind === 'resistive_heater') {
      out.push({
        id: 'set_energy_usage',
        label: '设置目标功率(RF/t)',
        description: '向电阻加热器发送功率设定值（服务端按配置单位 RF/t 换算，1 RF = 2.5 J；可传 usage(RF/t) 或 usageJ(J/t)）',
        params: [
          { name: 'usage', type: 'number', min: 0, max: 100000, description: '目标功耗 RF/t（整数，例如设 8000 对应 20000 J/t）' },
          { name: 'usageJ', type: 'number', min: 0, max: 250000, description: '目标功耗 J/t（未传 usage 时自动除以 2.5 换算为 RF/t 发送）' },
        ],
      });
    } else if (kind === 'reactor_controller') {
      out.push({
        id: 'set_injection_rate',
        label: '设置聚变注入速率',
        description: '设置聚变反应堆燃料注入速率（0..98 偶数）',
        params: [{ name: 'rate', type: 'number', required: true, min: 0, max: 98, description: '注入速率 0..98' }],
      });
    } else if (kind === 'laser_amplifier') {
      out.push(
        {
          id: 'set_min_threshold',
          label: '设置激光最小激发阈值(J)',
          description: '设置 Laser Amplifier 最小能量阈值（焦耳）',
          params: [{ name: 'joules', type: 'number', required: true, min: 0, description: '能量阈值（焦耳，如 1100000000）' }],
        },
        {
          id: 'set_max_threshold',
          label: '设置激光最大激发阈值(J)',
          description: '设置 Laser Amplifier 最大能量阈值（焦耳）',
          params: [{ name: 'joules', type: 'number', required: true, min: 0, description: '能量阈值（焦耳）' }],
        },
        {
          id: 'set_delay',
          label: '设置激光延迟(ticks)',
          description: '设置脉冲间隔 ticks',
          params: [{ name: 'ticks', type: 'number', required: true, min: 0, max: 10000, description: '延迟 ticks' }],
        },
        { id: 'cycle_output_mode', label: '切换红石输出模式', description: '循环切换 Laser Amplifier 红石输出条件' },
      );
    }
    const isDecorativeBasic = ctx.reg === 'mekanism:basicblock' && ctx.meta !== 6 && ctx.meta !== 9 && ctx.meta !== 11 && ctx.meta !== 14 && ctx.meta !== 15 && (ctx.meta !== null || ctx.tileEntity === null);
    const isPlainBlock =
      ctx.reg === 'mekanism:oreblock'
      || ctx.reg === 'mekanism:plasticblock'
      || ctx.reg === 'mekanism:slickplasticblock'
      || ctx.reg === 'mekanism:glowplasticblock'
      || ctx.reg === 'mekanism:reinforcedplasticblock'
      || ctx.reg === 'mekanism:roadplasticblock'
      || ctx.reg === 'mekanism:plasticfence'
      || ctx.reg === 'mekanism:saltblock'
      || ctx.reg === 'mekanism:obsidiantnt'
      || isDecorativeBasic;
    if (ctx.pos && (kind !== null || ctx.tileEntity !== null || !isPlainBlock)) {
      out.push({
        id: 'raw_tile_packet',
        label: '发送自定义 MEK TileEntity 参数',
        description: '自动封装 PacketTileEntity 坐标包头 [u8:5, i32:x,y,z,dim]，按整数/布尔/浮点数组追加后缀',
        params: [
          { name: 'ints', type: 'string', description: '可选逗号分隔整数参数，如 "0,2"' },
          { name: 'double', type: 'number', description: '可选末尾双精度浮点值' },
        ],
      });
    }
    return out;
  },

  encodeAction(ctx, control, params) {
    if (!ctx.pos || !ctx.reg || (!ctx.reg.startsWith('mekanism:') && !ctx.reg.startsWith('mekanismgenerators:'))) return null;
    const kind = ctx.meta !== null ? identifyMekTile(ctx.reg, ctx.meta) : null;
    const head = () => new BufWriter().u8(5).i32(Math.floor(ctx.pos!.x)).i32(Math.floor(ctx.pos!.y)).i32(Math.floor(ctx.pos!.z)).i32(ctx.dim);
    switch (control) {
      case 'cycle_dump_left':
        if (kind !== 'separator') throw new Error(`当前方块 ${ctx.reg}@${ctx.meta ?? 0} 不是电解分离器，拒绝发送 ${control}`);
        return { kind: 'plugin_message', channel: 'MEK', payload: head().i8(0).build(), description: '切换左槽气体倾倒模式' };
      case 'cycle_dump_right':
        if (kind !== 'separator') throw new Error(`当前方块 ${ctx.reg}@${ctx.meta ?? 0} 不是电解分离器，拒绝发送 ${control}`);
        return { kind: 'plugin_message', channel: 'MEK', payload: head().i8(1).build(), description: '切换右槽气体倾倒模式' };
      case 'toggle_mode':
        if (kind !== 'condensentrator') throw new Error(`当前方块 ${ctx.reg}@${ctx.meta ?? 0} 不是回旋气液转换机，拒绝发送 ${control}`);
        return { kind: 'plugin_message', channel: 'MEK', payload: head().i32(0).build(), description: '切换回旋气液转换方向' };
      case 'set_energy_usage': {
        if (kind !== 'resistive_heater') throw new Error(`当前方块 ${ctx.reg}@${ctx.meta ?? 0} 不是电阻加热器，拒绝发送 ${control}`);
        let usage: number;
        if (params.usage !== undefined && params.usage !== null && params.usage !== '') {
          const n = Number(params.usage);
          if (!Number.isFinite(n)) throw new Error('usage 必须是有效数字');
          usage = Math.max(0, Math.round(n));
        } else if (params.usageJ !== undefined && params.usageJ !== null && params.usageJ !== '') {
          const nj = Number(params.usageJ);
          if (!Number.isFinite(nj)) throw new Error('usageJ 必须是有效数字');
          usage = Math.max(0, Math.round(nj / 2.5));
        } else {
          throw new Error('请提供 usage (RF/t) 或 usageJ (J/t)');
        }
        return { kind: 'plugin_message', channel: 'MEK', payload: head().i32(usage).build(), description: `设置加热器功耗 ${usage} RF/t (约 ${Math.round(usage * 2.5)} J/t)` };
      }
      case 'set_injection_rate': {
        if (kind !== 'reactor_controller') throw new Error(`当前方块 ${ctx.reg}@${ctx.meta ?? 0} 不是聚变反应堆控制器，拒绝发送 ${control}`);
        if (params.rate === undefined || params.rate === null || params.rate === '' || !Number.isFinite(Number(params.rate))) {
          throw new Error('rate 必须是有效数字');
        }
        const rate = Math.min(98, Math.max(0, Math.round(Number(params.rate))));
        return { kind: 'plugin_message', channel: 'MEK', payload: head().i32(0).i32(rate).build(), description: `设置聚变注入速率 ${rate}` };
      }
      case 'set_min_threshold': {
        if (kind !== 'laser_amplifier') throw new Error(`当前方块 ${ctx.reg}@${ctx.meta ?? 0} 不是激光增幅器，拒绝发送 ${control}`);
        const joules = Number(params.joules);
        if (!Number.isFinite(joules) || joules < 0) throw new Error('joules 必须是非负数字');
        return { kind: 'plugin_message', channel: 'MEK', payload: head().i32(0).f64(joules).build(), description: `设置激光最小阈值 ${joules}` };
      }
      case 'set_max_threshold': {
        if (kind !== 'laser_amplifier') throw new Error(`当前方块 ${ctx.reg}@${ctx.meta ?? 0} 不是激光增幅器，拒绝发送 ${control}`);
        const joules = Number(params.joules);
        if (!Number.isFinite(joules) || joules < 0) throw new Error('joules 必须是非负数字');
        return { kind: 'plugin_message', channel: 'MEK', payload: head().i32(1).f64(joules).build(), description: `设置激光最大阈值 ${joules}` };
      }
      case 'set_delay': {
        if (kind !== 'laser_amplifier') throw new Error(`当前方块 ${ctx.reg}@${ctx.meta ?? 0} 不是激光增幅器，拒绝发送 ${control}`);
        if (params.ticks === undefined || params.ticks === null || params.ticks === '' || !Number.isFinite(Number(params.ticks))) {
          throw new Error('ticks 必须是有效整数');
        }
        const ticks = Math.max(0, Math.round(Number(params.ticks)));
        return { kind: 'plugin_message', channel: 'MEK', payload: head().i32(2).i32(ticks).build(), description: `设置激光延迟 ${ticks} ticks` };
      }
      case 'cycle_output_mode':
        if (kind !== 'laser_amplifier') throw new Error(`当前方块 ${ctx.reg}@${ctx.meta ?? 0} 不是激光增幅器，拒绝发送 ${control}`);
        return { kind: 'plugin_message', channel: 'MEK', payload: head().i32(3).build(), description: '切换激光增幅器红石输出模式' };
      case 'raw_tile_packet': {
        const w = head();
        if (typeof params.ints === 'string' && params.ints.trim()) {
          for (const seg of params.ints.split(',')) {
            const s = seg.trim();
            if (!s) continue;
            const n = Number(s);
            if (!Number.isInteger(n)) throw new Error(`ints 包含非整数项: "${s}"`);
            w.i32(n);
          }
        }
        if (params.double !== undefined) {
          if (typeof params.double !== 'number' || !Number.isFinite(params.double)) throw new Error('double 必须是有限数字');
          w.f64(params.double);
        }
        return { kind: 'plugin_message', channel: 'MEK', payload: w.build(), description: '发送自定义 MEK TileEntity 包' };
      }
      default:
        return null;
    }
  },
};
