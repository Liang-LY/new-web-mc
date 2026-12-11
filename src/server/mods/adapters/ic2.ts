// IndustrialCraft 2 adapter (ic2:te dynamic TE resolution, ic2:cable subBoxes, EU NBT decoding).
import { pipeSubBoxes } from '../codec.js';
import { facingNameOf } from '../registry.js';
import type { ModAdapter, ModMetaNameEntry, ModTankView } from '../types.js';
import { nbtAsPlainObject } from './generic.js';

function humanizeIc2Id(rawId: string): string {
  const clean = rawId.replace(/^ic2:(?:te\.)?/, '').replace(/^ic2\.te\./, '');
  return clean
    .split('_')
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

const IC2_RESOURCE_NAMES = [
  'basalt', 'copper_ore', 'lead_ore', 'tin_ore',
  'uranium_ore', 'bronze_block', 'copper_block', 'lead_block',
  'steel_block', 'tin_block', 'uranium_block', 'reinforced_stone',
  'machine', 'advanced_machine', 'reactor_vessel', 'silver_block',
] as const;

const IC2_TE_META_PAIRS: readonly [number, string][] = [
  [3, 'generator'], [4, 'geo_generator'], [5, 'kinetic_generator'], [6, 'rt_generator'],
  [7, 'semifluid_generator'], [8, 'solar_generator'], [9, 'stirling_generator'], [10, 'water_generator'],
  [11, 'wind_generator'], [22, 'nuclear_reactor'], [27, 'condenser'], [28, 'fluid_bottler'],
  [29, 'fluid_distributor'], [30, 'fluid_regulator'], [34, 'pump'], [36, 'steam_generator'],
  [43, 'compressor'], [44, 'electric_furnace'], [45, 'extractor'], [46, 'iron_furnace'],
  [47, 'macerator'], [48, 'recycler'], [50, 'blast_furnace'], [51, 'block_cutter'],
  [52, 'centrifuge'], [53, 'fermenter'], [54, 'induction_furnace'], [55, 'metal_former'],
  [56, 'ore_washing_plant'], [57, 'advanced_miner'], [60, 'miner'], [63, 'replicator'],
  [64, 'scanner'], [72, 'batbox'], [73, 'cesu'], [77, 'lv_transformer'],
  [78, 'mv_transformer'], [79, 'hv_transformer'], [80, 'ev_transformer'], [81, 'tank'],
  [82, 'chunk_loader'], [89, 'batch_crafter'], [100, 'coke_kiln'],
];

const IC2_META_NAMES: Record<string, Record<number, ModMetaNameEntry>> = {
  'ic2:resource': Object.fromEntries(
    IC2_RESOURCE_NAMES.map((n, idx) => [idx, { langKey: `ic2.resource.${n}`, fallbackName: humanizeIc2Id(n) }]),
  ),
  'ic2:te': Object.fromEntries(
    IC2_TE_META_PAIRS.map(([id, name]) => [id, { langKey: `ic2.te.${name}`, fallbackName: humanizeIc2Id(name) }]),
  ),
};

export const ic2Adapter: ModAdapter = {
  id: 'ic2',
  name: 'IndustrialCraft 2',
  modIds: ['ic2'],
  channels: [],
  priority: 10,
  metaNames: IC2_META_NAMES,

  resolveBlockName(ctx) {
    if (ctx.reg !== 'ic2:te' || !ctx.tileEntity?.id) return null;
    const teId = ctx.tileEntity.id;
    if (!teId.startsWith('ic2:') && !teId.startsWith('ic2.')) return null;
    const short = teId.replace(/^ic2:(?:te\.)?/, '').replace(/^ic2\.te\./, '');
    if (!short) return null;
    return (
      ctx.lang.get(`ic2.te.${short}`)
      ?? ctx.lang.get(`ic2.te.${short}.name`)
      ?? ctx.lang.get(`ic2.${short}`)
      ?? humanizeIc2Id(short)
    );
  },

  subBoxes(reg) {
    if (reg === 'ic2:cable' || reg.startsWith('ic2:pipe')) return pipeSubBoxes(0.2, 0.2);
    return null;
  },

  decodeTileEntity(ctx, te) {
    if (!ctx.reg.startsWith('ic2:')) return null;
    const o = nbtAsPlainObject(te.nbt);
    const comp = (o.components && typeof o.components === 'object' ? o.components : {}) as Record<string, unknown>;
    const energyObj = (comp.energy && typeof comp.energy === 'object' ? comp.energy : null) as Record<string, unknown> | null;
    const energy = typeof o.energy === 'number' ? o.energy
      : typeof o.storage === 'number' ? o.storage
      : typeof energyObj?.storage === 'number' ? energyObj.storage
      : undefined;
    const maxEnergy = typeof o.maxStorage === 'number' ? o.maxStorage
      : typeof energyObj?.capacity === 'number' ? energyObj.capacity
      : undefined;
    const facingId = typeof o.facing === 'number' ? o.facing : undefined;
    const facing = facingId !== undefined ? facingNameOf(facingId) : undefined;
    const active = typeof o.active === 'boolean' ? o.active : typeof o.active === 'number' ? o.active !== 0 : undefined;

    const tanks: Record<string, ModTankView> = {};
    const tank = (o.fluidTank && typeof o.fluidTank === 'object' ? o.fluidTank : null) as Record<string, unknown> | null;
    if (tank && typeof tank.FluidName === 'string' && typeof tank.Amount === 'number') {
      tanks.main = { name: tank.FluidName, amount: tank.Amount };
    }

    const extra: Record<string, unknown> = te.id ? { teId: te.id } : {};
    if (typeof o.progress === 'number') extra.progress = o.progress;
    if (typeof o.heat === 'number') extra.heat = o.heat;

    return {
      adapterId: 'ic2',
      updatedAt: Date.now(),
      dim: ctx.dim,
      pos: ctx.pos,
      kind: te.id ?? ctx.reg,
      ...(facing ? { facing, facingId } : {}),
      ...(active !== undefined ? { active } : {}),
      ...(energy !== undefined ? { energy } : {}),
      ...(maxEnergy !== undefined ? { maxEnergy } : {}),
      ...(Object.keys(tanks).length ? { tanks } : {}),
      extra,
    };
  },
};
