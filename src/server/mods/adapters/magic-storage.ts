// Adapters for Botania, Thaumcraft 6, Storage Drawers, and Tinkers' Construct.
import { pipeSubBoxes } from '../codec.js';
import { facingNameOf } from '../registry.js';
import type { ModAdapter, ModTankView } from '../types.js';
import { nbtAsPlainObject } from './generic.js';

function humanizeSubTile(name: string): string {
  return name.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, (c) => c.toUpperCase());
}

const FLOWER_COLOR_NAMES = ['White', 'Orange', 'Magenta', 'Light Blue', 'Yellow', 'Lime', 'Pink', 'Gray', 'Light Gray', 'Cyan', 'Purple', 'Blue', 'Brown', 'Green', 'Red', 'Black'] as const;
const ALTAR_VARIANTS = ['Apothecary', 'Forest Apothecary', 'Plains Apothecary', 'Mountain Apothecary', 'Fungal Apothecary', 'Swamp Apothecary', 'Desert Apothecary', 'Taiga Apothecary', 'Mesa Apothecary'] as const;
const SPREADER_VARIANTS = ['Mana Spreader', 'Pulse Mana Spreader', 'Elven Mana Spreader', 'Gaia Mana Spreader'] as const;
const POOL_VARIANTS = ['Mana Pool', 'Everlasting Guilty Pool', 'Diluted Mana Pool', 'Fabulous Mana Pool'] as const;

export const botaniaAdapter: ModAdapter = {
  id: 'botania',
  name: 'Botania',
  modIds: ['botania'],
  channels: [],
  priority: 10,
  metaNames: {
    'botania:flower': Object.fromEntries(
      FLOWER_COLOR_NAMES.map((c, idx) => [idx, { langKey: `tile.botania:flower${idx}.name`, fallbackName: `Mystical ${c} Flower` }]),
    ),
    'botania:altar': Object.fromEntries(
      ALTAR_VARIANTS.map((n, idx) => [idx, { langKey: `tile.botania:altar${idx}.name`, fallbackName: `Petal ${n}` }]),
    ),
    'botania:spreader': Object.fromEntries(
      SPREADER_VARIANTS.map((n, idx) => [idx, { langKey: `tile.botania:spreader${idx}.name`, fallbackName: n }]),
    ),
    'botania:pool': Object.fromEntries(
      POOL_VARIANTS.map((n, idx) => [idx, { langKey: `tile.botania:pool${idx}.name`, fallbackName: n }]),
    ),
    'botania:runealtar': {
      0: { langKey: 'tile.botania:runeAltar.name', fallbackName: 'Runic Altar' },
    },
  },

  resolveBlockName(ctx) {
    if ((ctx.reg !== 'botania:specialflower' && ctx.reg !== 'botania:floatingspecialflower') || !ctx.tileEntity) {
      return null;
    }
    const o = nbtAsPlainObject(ctx.tileEntity.nbt);
    const blockEntityTag = o.BlockEntityTag && typeof o.BlockEntityTag === 'object'
      ? (o.BlockEntityTag as Record<string, unknown>)
      : null;
    const subTile = typeof o.subTileName === 'string'
      ? o.subTileName
      : typeof o.type === 'string'
        ? o.type
        : typeof blockEntityTag?.subTileName === 'string'
          ? blockEntityTag.subTileName
          : undefined;
    if (!subTile) return null;
    const baseName = ctx.lang.get(`tile.botania:flower.${subTile}.name`) ?? humanizeSubTile(subTile);
    if (ctx.reg === 'botania:floatingspecialflower') {
      const mini = ctx.lang.get(`tile.botania:miniIsland.${subTile}.name`);
      if (mini) return mini;
      const tpl = ctx.lang.get('tile.botania:floatingSpecialFlower.name');
      if (tpl && tpl.includes('%s')) return tpl.replace('%s', baseName);
      return /[\u4e00-\u9fff]/.test(baseName) ? `浮空${baseName}` : `Floating ${baseName}`;
    }
    return baseName;
  },

  decodeTileEntity(ctx, te) {
    if (!ctx.reg.startsWith('botania:')) return null;
    const o = nbtAsPlainObject(te.nbt);
    const sub = (o.subTileCmp && typeof o.subTileCmp === 'object' ? o.subTileCmp : o) as Record<string, unknown>;
    const mana = typeof sub.mana === 'number' ? sub.mana : typeof o.mana === 'number' ? o.mana : undefined;
    const maxMana = typeof o.manaToSend === 'number' ? o.manaToSend : typeof o.maxMana === 'number' ? o.maxMana : undefined;
    const subTileName = typeof o.subTileName === 'string' ? o.subTileName : undefined;
    const extra: Record<string, unknown> = {};
    if (subTileName) extra.subTileName = subTileName;
    if (typeof sub.burnTime === 'number') extra.burnTime = sub.burnTime;
    if (typeof sub.cooldown === 'number') extra.cooldown = sub.cooldown;
    if (typeof sub.bindX === 'number' && typeof sub.bindY === 'number' && typeof sub.bindZ === 'number') {
      extra.boundTo = { x: sub.bindX, y: sub.bindY, z: sub.bindZ };
    }
    return {
      adapterId: 'botania',
      updatedAt: Date.now(),
      dim: ctx.dim,
      pos: ctx.pos,
      kind: subTileName ?? ctx.reg,
      ...(mana !== undefined ? { energy: mana } : {}),
      ...(maxMana !== undefined ? { maxEnergy: maxMana } : {}),
      ...(Object.keys(extra).length ? { extra } : {}),
    };
  },
};

export const thaumcraftAdapter: ModAdapter = {
  id: 'thaumcraft',
  name: 'Thaumcraft 6',
  modIds: ['thaumcraft'],
  channels: [],
  priority: 10,

  subBoxes(reg) {
    if (reg.startsWith('thaumcraft:tube')) return pipeSubBoxes(0.2, 0.2);
    return null;
  },

  decodeTileEntity(ctx, te) {
    if (!ctx.reg.startsWith('thaumcraft:')) return null;
    const o = nbtAsPlainObject(te.nbt);
    const aspects: Array<{ tag: string; amount: number }> = [];
    if (Array.isArray(o.Aspects)) {
      for (const a of o.Aspects) {
        if (a && typeof a === 'object') {
          const rec = a as Record<string, unknown>;
          if (typeof rec.key === 'string' && typeof rec.amount === 'number') {
            aspects.push({ tag: rec.key, amount: rec.amount });
          }
        }
      }
    } else if (typeof o.Aspect === 'string' && typeof o.Amount === 'number') {
      aspects.push({ tag: o.Aspect, amount: o.Amount });
    }
    const facingId = typeof o.facing === 'number' ? o.facing : typeof o.Facing === 'number' ? o.Facing : undefined;
    const facing = facingId !== undefined ? facingNameOf(facingId) : undefined;
    const temperature = typeof o.Heat === 'number' ? o.Heat : typeof o.heat === 'number' ? o.heat : undefined;
    const extra: Record<string, unknown> = {};
    if (typeof o.Water === 'number') extra.water = o.Water;
    if (typeof o.burnTime === 'number') extra.burnTime = o.burnTime;
    return {
      adapterId: 'thaumcraft',
      updatedAt: Date.now(),
      dim: ctx.dim,
      pos: ctx.pos,
      kind: ctx.reg,
      ...(facing ? { facing, facingId } : {}),
      ...(temperature !== undefined ? { temperature } : {}),
      ...(aspects.length ? { aspects } : {}),
      ...(Object.keys(extra).length ? { extra } : {}),
    };
  },
};

export const storageDrawersAdapter: ModAdapter = {
  id: 'storagedrawers',
  name: 'Storage Drawers',
  modIds: ['storagedrawers', 'framedcompactdrawers'],
  channels: [],
  priority: 10,

  decodeTileEntity(ctx, te) {
    if (!ctx.reg.startsWith('storagedrawers:') && !ctx.reg.startsWith('framedcompactdrawers:')) return null;
    const o = nbtAsPlainObject(te.nbt);
    const drawers: Array<{ slot: number; item?: string; count: number; max?: number; locked?: boolean; void?: boolean }> = [];
    const list = Array.isArray(o.Drawers) ? o.Drawers : [];
    const locked = Boolean(o.Lock) || Boolean(o.locked);
    const isVoid = Boolean(o.Void);
    list.forEach((entry, idx) => {
      if (!entry || typeof entry !== 'object') return;
      const d = entry as Record<string, unknown>;
      const count = typeof d.Count === 'number' ? d.Count : 0;
      const itemObj = (d.Item && typeof d.Item === 'object' ? d.Item : null) as Record<string, unknown> | null;
      const itemId = itemObj && typeof itemObj.id === 'string'
        ? `${itemObj.id}${typeof itemObj.Damage === 'number' && itemObj.Damage > 0 ? `@${itemObj.Damage}` : ''}`
        : undefined;
      drawers.push({
        slot: idx,
        ...(itemId ? { item: itemId } : {}),
        count,
        ...(locked ? { locked } : {}),
        ...(isVoid ? { void: isVoid } : {}),
      });
    });
    const facingId = typeof o.Dir === 'number' ? o.Dir : undefined;
    const facing = facingId !== undefined ? facingNameOf(facingId) : undefined;
    return {
      adapterId: 'storagedrawers',
      updatedAt: Date.now(),
      dim: ctx.dim,
      pos: ctx.pos,
      kind: ctx.reg,
      ...(facing ? { facing, facingId, extra: { frontFace: facingId } } : {}),
      ...(drawers.length ? { drawers } : {}),
    };
  },
};

export const tinkersAdapter: ModAdapter = {
  id: 'tconstruct',
  name: "Tinkers' Construct",
  modIds: ['tconstruct'],
  channels: [],
  priority: 10,

  decodeTileEntity(ctx, te) {
    if (!ctx.reg.startsWith('tconstruct:')) return null;
    const o = nbtAsPlainObject(te.nbt);
    const tanks: Record<string, ModTankView> = {};
    const tank = (o.tank && typeof o.tank === 'object' ? o.tank : o.Tank) as Record<string, unknown> | undefined;
    if (tank && typeof tank.FluidName === 'string' && typeof tank.Amount === 'number') {
      tanks.main = { name: tank.FluidName, amount: tank.Amount };
    }
    if (Array.isArray(o.Liquids)) {
      o.Liquids.forEach((l, i) => {
        if (l && typeof l === 'object') {
          const rec = l as Record<string, unknown>;
          if (typeof rec.FluidName === 'string' && typeof rec.Amount === 'number') {
            tanks[`liquid_${i}`] = { name: rec.FluidName, amount: rec.Amount };
          }
        }
      });
    }
    const temperature = typeof o.temperature === 'number' ? o.temperature : typeof o.Temp === 'number' ? o.Temp : undefined;
    const active = typeof o.active === 'boolean' ? o.active : typeof o.Fuel === 'number' ? o.Fuel > 0 : undefined;
    const facingId = typeof o.facing === 'number' ? o.facing : undefined;
    const facing = facingId !== undefined ? facingNameOf(facingId) : undefined;
    const extra: Record<string, unknown> = {};
    if (typeof o.Fuel === 'number') extra.fuel = o.Fuel;
    if (typeof o.MaxFuel === 'number') extra.maxFuel = o.MaxFuel;
    return {
      adapterId: 'tconstruct',
      updatedAt: Date.now(),
      dim: ctx.dim,
      pos: ctx.pos,
      kind: ctx.reg,
      ...(facing ? { facing, facingId } : {}),
      ...(active !== undefined ? { active } : {}),
      ...(temperature !== undefined ? { temperature } : {}),
      ...(Object.keys(tanks).length ? { tanks } : {}),
      ...(Object.keys(extra).length ? { extra } : {}),
    };
  },
};
