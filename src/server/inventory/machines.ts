// Checked GUI layouts for VANILLA container windows only (slot positions, background texture, progress gauges,
// buttons). Mod windows are never specially adapted: they are shown as generic slots plus the raw window data,
// and mod-private sync messages are only counted, never interpreted.
//
// Evidence: Minecraft 1.12.2 Gui* / Container* classes (numbers noted next to each layout). The player's
// backpack is not part of these layouts: the UI shows it as its own panel next to the container part, so each
// layout only describes the upper part of the real GUI (w x h from its top-left corner).
import { createRequire } from 'node:module';
import type { MachineGaugeDef, MachineLayoutWire, MachineView, MinecraftVersion } from '../../shared/types.js';
import { versionSpecOf } from '../../shared/versions.js';
import type { InvSlot } from './slots.js';
import type { Trade } from './trades.js';

const require = createRequire(import.meta.url);
const enchantByVersion = new Map<MinecraftVersion, Record<number, string>>();
function enchantRegName(id: number, mcVersion: MinecraftVersion): string | null {
  let map = enchantByVersion.get(mcVersion);
  if (!map) {
    map = {};
    try {
      const md = require('minecraft-data')(mcVersion);
      for (const e of (md?.enchantmentsArray ?? []) as { id: number; name: string }[]) map[e.id] = e.name;
    } catch { /* fall back to numeric label */ }
    enchantByVersion.set(mcVersion, map);
  }
  return map[id] ?? null;
}

/** everything a layout may look at (all from the server; nothing predicted) */
export interface MachineCtx {
  /** vanilla window properties (window_property / craft_progress_bar packets) */
  props: Map<number, number>;
  /** container part of the window */
  slots: InvSlot[];
  /** registry name of an item id, e.g. "minecraft:dye" */
  itemReg: (id: number) => string;
  /** registry name of the block the window was opened on (null if unknown) */
  blockReg: string | null;
  /** player experience level from the server (null = not received yet) */
  xpLevel: number | null;
  creative: boolean;
  /** display name of an item (language file); absent = registry name */
  itemName?: (s: NonNullable<InvSlot>) => string;
  /** per-window GUI state kept by the inventory (anvil name, villager trades + choice, beacon choice) */
  gui?: WindowMachineState;
  /** protocol version for versioned enchantment ID resolution */
  mcVersion?: MinecraftVersion;
}

interface Computed { gauges: MachineView['gauges']; buttons: MachineView['buttons']; notes: string[]; input?: MachineView['input'] }
interface LayoutDef {
  /** layout for a window with `containerSlots` container slots; null = this slot count is not the checked one */
  wire: (containerSlots: number) => MachineLayoutWire | null;
  compute: (c: MachineCtx) => Computed;
}
const NONE = (): Computed => ({ gauges: [], buttons: [], notes: [] });

/** GuiContainer-style scaling: floor(value / max * px), clamped */
function scaled(value: number, max: number, px: number) {
  if (!(max > 0) || !(value > 0)) return 0;
  return Math.max(0, Math.min(px, Math.floor((value / max) * px)));
}
const grid = (first: number, cols: number, rows: number, x0: number, y0: number, role: MachineLayoutWire['slots'][number]['role'], label: string) => {
  const out: MachineLayoutWire['slots'] = [];
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) out.push({ i: first + r * cols + c, x: x0 + c * 18, y: y0 + r * 18, role, label });
  return out;
};
/** fixed-size windows: the checked layout applies only to exactly that container slot count */
const fixed = (n: number, w: Omit<MachineLayoutWire, 'slots'> & { slots: MachineLayoutWire['slots'] }) => (cs: number) => (cs === n ? w : null);

// ------------------------------------------------------------------ chest / shulker box
// ContainerChest (1.12.2): rows = size / 9; slot (8 + c*18, 18 + r*18). GuiChest: texture generic_54, top part
// rows*18+17 high (the rest of the texture is the player inventory, drawn separately by vanilla too).
// Used for chest, trapped chest, ender chest and minecart chest (all "minecraft:chest", 27 or 54 slots).
// ContainerShulkerBox: 27 slots at the same positions; texture shulker_box.
const chestLike = (id: string, tex: string, source: string, sizes: number[]): LayoutDef => ({
  wire: (cs) => {
    if (!sizes.includes(cs)) return null;
    const rows = cs / 9;
    return { id, source, w: 176, h: rows * 18 + 17, tex, titleY: 6, slots: grid(0, 9, rows, 8, 18, 'storage', '存储'), gauges: [], buttons: [] };
  },
  compute: NONE,
});
const chest = chestLike('minecraft:chest', 'minecraft:container/generic_54', '原版 1.12.2 GuiChest / ContainerChest', [27, 54]);
const shulker = chestLike('minecraft:shulker_box', 'minecraft:container/shulker_box', '原版 1.12.2 GuiShulkerBox / ContainerShulkerBox', [27]);

// ------------------------------------------------------------------ dispenser / dropper
// ContainerDispenser: 9 slots (62 + c*18, 17 + r*18), 3x3. GuiDispenser: texture dispenser (dropper uses it too).
const dispenserLike = (id: string, title: string): LayoutDef => ({
  wire: fixed(9, { id, source: `原版 1.12.2 GuiDispenser / ContainerDispenser（${title}）`, w: 176, h: 78, tex: 'minecraft:container/dispenser', titleY: 6, slots: grid(0, 3, 3, 62, 17, 'storage', '存储'), gauges: [], buttons: [] }),
  compute: NONE,
});

// ------------------------------------------------------------------ hopper
// ContainerHopper: 5 slots (44 + i*18, 20); player inventory starts at y 51. GuiHopper: texture hopper, 176x133.
const hopper: LayoutDef = {
  wire: fixed(5, { id: 'minecraft:hopper', source: '原版 1.12.2 GuiHopper / ContainerHopper', w: 176, h: 46, tex: 'minecraft:container/hopper', titleY: 6, slots: grid(0, 5, 1, 44, 20, 'storage', '存储'), gauges: [], buttons: [] }),
  compute: NONE,
};

// ------------------------------------------------------------------ crafting table
// ContainerWorkbench: slot 0 = result (124, 35), 1..9 = 3x3 grid (30 + c*18, 17 + r*18). GuiCrafting: texture
// crafting_table. The window is opened with slot count 0; the real count (10) comes with the window items.
// Items left in the grid are given back to the player by the server when the window closes.
const crafting: LayoutDef = {
  wire: fixed(10, {
    id: 'minecraft:crafting_table', source: '原版 1.12.2 GuiCrafting / ContainerWorkbench', w: 176, h: 78, tex: 'minecraft:container/crafting_table', titleY: 6,
    slots: [{ i: 0, x: 124, y: 35, role: 'result', label: '合成结果' }, ...grid(1, 3, 3, 30, 17, 'grid', '合成格')], gauges: [], buttons: [],
  }),
  compute: () => ({ gauges: [], buttons: [], notes: ['合成结果由服务器计算；关闭窗口时合成格里剩下的物品由服务器还给玩家。'] }),
};

// ------------------------------------------------------------------ furnace
// GuiFurnace (1.12.2): flame drawTexturedModalRect(x+56, y+36+12-k, 176, 12-k, 14, k+1), k = burn*13/itemBurnTime
// (itemBurnTime 0 -> 200); arrow drawTexturedModalRect(x+79, y+34, 176, 14, l+1, 16), l = cook*24/total.
// ContainerFurnace: slot 0 (56,17) input, 1 (56,53) fuel, 2 (116,35) output. Properties 0 burnTime,
// 1 currentItemBurnTime, 2 cookTime, 3 totalCookTime.
const FURNACE_TEX = 'minecraft:container/furnace';
const FLAME: MachineGaugeDef = { id: 'burn', label: '燃料', x: 56, y: 35, w: 14, h: 14, dir: 'up', color: '#f28c28', fill: { tex: FURNACE_TEX, u: 176, v: -1 } };
const ARROW: MachineGaugeDef = { id: 'cook', label: '进度', x: 79, y: 34, w: 25, h: 16, dir: 'right', color: '#e8e8e8', fill: { tex: FURNACE_TEX, u: 176, v: 14 } };
function computeFurnace(c: MachineCtx): Computed {
  const burn = c.props.get(0), itemBurn = c.props.get(1), cook = c.props.get(2), total = c.props.get(3);
  const gauges: MachineView['gauges'] = [];
  if (burn === undefined) gauges.push({ id: 'burn', visible: false, px: 0, text: '燃料：服务器尚未发送' });
  else {
    const max = itemBurn ? itemBurn : 200;
    gauges.push({ id: 'burn', visible: burn > 0, px: burn > 0 ? scaled(burn, max, 13) + 1 : 0, text: burn > 0 ? `燃料剩余 ${burn}/${max} 刻` : '未燃烧' });
  }
  if (cook === undefined) gauges.push({ id: 'cook', visible: true, px: 1, text: '进度：服务器尚未发送' });
  else gauges.push({ id: 'cook', visible: true, px: (total ? scaled(cook, total, 24) : 0) + 1, text: `烧炼进度 ${cook}/${total ?? '?'} 刻` });
  return { gauges, buttons: [], notes: [] };
}
const furnaceLike = (id: string, source: string, inputLabel = '输入'): LayoutDef => ({
  wire: fixed(3, {
    id, source, w: 176, h: 78, tex: FURNACE_TEX, titleY: 6,
    slots: [
      { i: 0, x: 56, y: 17, role: 'input', label: inputLabel },
      { i: 1, x: 56, y: 53, role: 'fuel', label: '燃料' },
      { i: 2, x: 116, y: 35, role: 'output', label: '输出' },
    ],
    gauges: [FLAME, ARROW], buttons: [],
  }),
  compute: computeFurnace,
});
const furnace = furnaceLike('minecraft:furnace', '原版 GuiFurnace / ContainerFurnace');
const blastFurnace = furnaceLike('minecraft:blast_furnace', '原版 1.14+ / 1.20.1 BlastFurnace', '矿物输入');
const smoker = furnaceLike('minecraft:smoker', '原版 1.14+ / 1.20.1 Smoker', '食物输入');
const barrel = chestLike('minecraft:barrel', 'minecraft:container/generic_54', '原版 1.14+ / 1.20.1 Barrel', [27]);

// ------------------------------------------------------------------ brewing stand
// ContainerBrewingStand (1.12.2): slots 0..2 bottles (56,51) (79,58) (102,51), 3 ingredient (79,17), 4 blaze
// powder fuel (17,17). Properties 0 brewTime (counts down from 400 while brewing), 1 fuel (0..20).
// GuiBrewingStand: fuel bar drawTexturedModalRect(x+60, y+44, 176, 29, l, 4), l = clamp((18*fuel + 19) / 20, 0, 18);
// brew arrow (only while brewTime > 0) drawTexturedModalRect(x+97, y+16, 176, 0, 9, j), j = (int)(28 * (1 - brewTime/400)).
const BREW_TEX = 'minecraft:container/brewing_stand';
const brewing: LayoutDef = {
  wire: fixed(5, {
    id: 'minecraft:brewing_stand', source: '原版 1.12.2 GuiBrewingStand / ContainerBrewingStand', w: 176, h: 78, tex: BREW_TEX, titleY: 6,
    slots: [
      { i: 0, x: 56, y: 51, role: 'bottle', label: '药水瓶' },
      { i: 1, x: 79, y: 58, role: 'bottle', label: '药水瓶' },
      { i: 2, x: 102, y: 51, role: 'bottle', label: '药水瓶' },
      { i: 3, x: 79, y: 17, role: 'ingredient', label: '酿造材料' },
      { i: 4, x: 17, y: 17, role: 'fuel', label: '烈焰粉' },
    ],
    gauges: [
      { id: 'fuel', label: '燃料', x: 60, y: 44, w: 18, h: 4, dir: 'right', color: '#d8a01f', fill: { tex: BREW_TEX, u: 176, v: 29 } },
      { id: 'brew', label: '酿造进度', x: 97, y: 16, w: 9, h: 28, dir: 'down', color: '#e8e8e8', fill: { tex: BREW_TEX, u: 176, v: 0 } },
    ],
    buttons: [],
  }),
  compute(c) {
    const brew = c.props.get(0), fuel = c.props.get(1);
    const gauges: MachineView['gauges'] = [];
    if (fuel === undefined) gauges.push({ id: 'fuel', visible: false, px: 0, text: '燃料：服务器尚未发送' });
    else {
      const l = Math.max(0, Math.min(18, Math.floor((18 * fuel + 19) / 20)));
      gauges.push({ id: 'fuel', visible: l > 0, px: l, text: `燃料 ${fuel}/20 次` });
    }
    gauges.push(brewGauge(brew));
    return { gauges, buttons: [], notes: [] };
  },
};
/** brew arrow, same in 1.7.10 and 1.12.2: brewTime counts down from 400 while brewing */
function brewGauge(brew: number | undefined): MachineView['gauges'][number] {
  if (brew === undefined) return { id: 'brew', visible: false, px: 0, text: '酿造：服务器尚未发送' };
  if (brew <= 0) return { id: 'brew', visible: false, px: 0, text: '未在酿造' };
  return { id: 'brew', visible: true, px: Math.max(0, Math.min(28, Math.floor(28 * (1 - brew / 400)))), text: `酿造剩余 ${brew}/400 刻` };
}

// ------------------------------------------------------------------ enchanting table
// GuiEnchantment (1.12.2): 3 option buttons at (60, 14+19*i) size 108x19; ContainerEnchantment slots 0 (15,47)
// item, 1 (35,47) lapis; properties 0-2 enchantLevels (xp cost), 3 xpSeed, 4-6 enchantClue (enchantment id),
// 7-9 worldClue (its level). enchantItem(player, id): needs lapis >= id+1, cost > 0, item present and
// level >= cost and >= id+1 (creative: always). Client sends CPacketEnchantItem(windowId, id).
// The window is opened with slot count 0; the real count (2) comes with the window items.
const ENCHANT_ZH_BY_NAME: Record<string, string> = {
  protection: '保护', fire_protection: '火焰保护', feather_falling: '摔落保护', blast_protection: '爆炸保护',
  projectile_protection: '弹射物保护', respiration: '水下呼吸', aqua_affinity: '水下速掘', thorns: '荆棘',
  depth_strider: '深海探索者', frost_walker: '冰霜行者', binding_curse: '绑定诅咒', soul_speed: '灵魂疾行',
  swift_sneak: '迅捷潜行', sharpness: '锋利', smite: '亡灵杀手', bane_of_arthropods: '节肢杀手',
  knockback: '击退', fire_aspect: '火焰附加', looting: '抢夺', sweeping: '横扫之刃',
  efficiency: '效率', silk_touch: '精准采集', unbreaking: '耐久', fortune: '时运',
  power: '力量', punch: '冲击', flame: '火矢', infinity: '无限',
  luck_of_the_sea: '海之眷顾', lure: '饵钓', loyalty: '忠诚', impaling: '穿刺',
  riptide: '激流', channeling: '引雷', multishot: '多重射击', quick_charge: '快速装填',
  piercing: '穿透', mending: '经验修补', vanishing_curse: '消失诅咒',
};
const ROMAN = ['', 'I', 'II', 'III', 'IV', 'V'];
export const enchantName = (id: number, mcVersion: MinecraftVersion = '1.12.2') => {
  const reg = enchantRegName(id, mcVersion);
  return (reg && ENCHANT_ZH_BY_NAME[reg]) ?? `附魔 #${id}`;
};
const enchanting: LayoutDef = {
  wire: fixed(2, {
    id: 'minecraft:enchanting_table', source: '原版 1.12.2 GuiEnchantment / ContainerEnchantment', w: 176, h: 78, tex: 'minecraft:container/enchanting_table', titleY: 6,
    slots: [{ i: 0, x: 15, y: 47, role: 'item', label: '要附魔的物品' }, { i: 1, x: 35, y: 47, role: 'lapis', label: '青金石' }],
    gauges: [], buttons: [0, 1, 2].map((i) => ({ id: i, x: 60, y: 14 + 19 * i, w: 108, h: 19 })),
  }),
  compute(c) {
    const item = c.slots[0] ?? null, lapis = c.slots[1] ?? null;
    const buttons = [0, 1, 2].map((i) => {
      const cost = c.props.get(i) ?? 0;
      const clue = c.props.get(4 + i) ?? -1, clueLvl = c.props.get(7 + i) ?? -1;
      const clueText = clue >= 0 ? `${enchantName(clue, c.mcVersion)}${clueLvl > 0 ? ' ' + (ROMAN[clueLvl] ?? clueLvl) : ''}……` : '';
      let reason: string | undefined;
      if (!item) reason = '没有放入物品';
      else if (cost <= 0) reason = '这个选项不可用';
      else if (!c.creative && (!lapis || lapis.count < i + 1)) reason = `需要 ${i + 1} 个青金石`;
      else if (!c.creative && c.xpLevel === null) reason = '经验等级未知（服务器尚未发送）';
      else if (!c.creative && (c.xpLevel! < cost || c.xpLevel! < i + 1)) reason = `需要 ${cost} 级经验（当前 ${c.xpLevel} 级）`;
      return { id: i, enabled: !reason, text: cost > 0 ? `${cost} 级 · ${i + 1} 青金石${clueText ? ' · ' + clueText : ''}` : '—', reason };
    });
    return { gauges: [], buttons, notes: c.xpLevel !== null ? [`当前经验等级 ${c.xpLevel}`] : [] };
  },
};

// ------------------------------------------------------------------ Minecraft 1.7.10 differences
// Slot positions verified from the bytecode of the exact minecraft_server.1.7.10.jar in test-env (javap of the
// Container constructors; obfuscated names from Forge's deobfuscation_data-1.7.10): ContainerBrewingStand (zz)
// bottles (56,46) (79,53) (102,46), ingredient (79,17), no fuel slot; ContainerEnchantment (aag) one item slot
// (25,47), no lapis slot. Chest, dispenser/dropper, hopper, crafting table and furnace slots equal 1.12.2.
// Window properties (1.7.10 Container*.addCraftingToCrafters): furnace 0 cookTime, 1 burnTime,
// 2 currentItemBurnTime (the cook time is always 200); brewing stand 0 brewTime (no fuel); enchanting 0-2 the
// level cost of each option. 1.7.10 GuiFurnace: flame 12*burn/max + 2 px high (max 0 -> 200), arrow
// 24*cook/200 + 1 px wide. 1.7.10 ContainerEnchantment.enchantItem: cost > 0, item present and level >= cost
// (creative: always); no lapis; the whole cost is taken. Buttons at (60, 14+19*i) 108x19 as in 1.12.2.
const furnace1710: LayoutDef = {
  wire: (cs) => {
    const w = furnace.wire(cs);
    return w && { ...w, source: '原版 1.7.10 GuiFurnace / ContainerFurnace（槽位与 1.12.2 相同，进度按 1.7.10 属性含义）' };
  },
  compute(c) {
    const cook = c.props.get(0), burn = c.props.get(1), itemBurn = c.props.get(2);
    const gauges: MachineView['gauges'] = [];
    if (burn === undefined) gauges.push({ id: 'burn', visible: false, px: 0, text: '燃料：服务器尚未发送' });
    else {
      const max = itemBurn ? itemBurn : 200;
      gauges.push({ id: 'burn', visible: burn > 0, px: burn > 0 ? Math.min(14, Math.floor((burn * 12) / max) + 2) : 0, text: burn > 0 ? `燃料剩余 ${burn}/${max} 刻` : '未燃烧' });
    }
    if (cook === undefined) gauges.push({ id: 'cook', visible: true, px: 1, text: '进度：服务器尚未发送' });
    else gauges.push({ id: 'cook', visible: true, px: scaled(cook, 200, 24) + 1, text: `烧炼进度 ${cook}/200 刻` });
    return { gauges, buttons: [], notes: [] };
  },
};
const brewing1710: LayoutDef = {
  wire: fixed(4, {
    id: 'minecraft:brewing_stand', source: '原版 1.7.10 GuiBrewingStand / ContainerBrewingStand（槽位按服务端 jar 字节码核实）', w: 176, h: 78, tex: BREW_TEX, titleY: 6,
    slots: [
      { i: 0, x: 56, y: 46, role: 'bottle', label: '药水瓶' },
      { i: 1, x: 79, y: 53, role: 'bottle', label: '药水瓶' },
      { i: 2, x: 102, y: 46, role: 'bottle', label: '药水瓶' },
      { i: 3, x: 79, y: 17, role: 'ingredient', label: '酿造材料' },
    ],
    gauges: [{ id: 'brew', label: '酿造进度', x: 97, y: 16, w: 9, h: 28, dir: 'down', color: '#e8e8e8', fill: { tex: BREW_TEX, u: 176, v: 0 } }],
    buttons: [],
  }),
  compute: (c) => ({ gauges: [brewGauge(c.props.get(0))], buttons: [], notes: ['1.7.10 酿造台不需要烈焰粉（没有燃料格）。'] }),
};
const enchanting1710: LayoutDef = {
  wire: fixed(1, {
    id: 'minecraft:enchanting_table', source: '原版 1.7.10 GuiEnchantment / ContainerEnchantment（槽位按服务端 jar 字节码核实）', w: 176, h: 78, tex: 'minecraft:container/enchanting_table', titleY: 6,
    slots: [{ i: 0, x: 25, y: 47, role: 'item', label: '要附魔的物品' }],
    gauges: [], buttons: [0, 1, 2].map((i) => ({ id: i, x: 60, y: 14 + 19 * i, w: 108, h: 19 })),
  }),
  compute(c) {
    const item = c.slots[0] ?? null;
    const buttons = [0, 1, 2].map((i) => {
      const cost = c.props.get(i) ?? 0;
      let reason: string | undefined;
      if (!item) reason = '没有放入物品';
      else if (cost <= 0) reason = '这个选项不可用';
      else if (!c.creative && c.xpLevel === null) reason = '经验等级未知（服务器尚未发送）';
      else if (!c.creative && c.xpLevel! < cost) reason = `需要 ${cost} 级经验（当前 ${c.xpLevel} 级）`;
      return { id: i, enabled: !reason, text: cost > 0 ? `${cost} 级` : '—', reason };
    });
    const notes = ['1.7.10 附魔不需要青金石，会扣除所示的全部等级。'];
    if (c.xpLevel !== null) notes.push(`当前经验等级 ${c.xpLevel}`);
    return { gauges: [], buttons, notes };
  },
};

// ------------------------------------------------------------------ anvil (1.12.2 + 1.7.10)
// ContainerRepair: slot 0 (27,47) item, 1 (76,47) material, 2 (134,47) result - identical in 1.7.10 (server jar
// bytecode) and 1.12.2; property 0 = repair cost, but the server sends it only when the window opens (the vanilla
// client computes later costs itself - seen on the real 1.7.10 server), so it is no live value and later costs
// are only visible as the XP the server takes. GuiRepair: title at y 6, name field (62,24) 103x12 whose
// text the client sends as MC|ItemName; max. 30 characters in 1.7.10, 35 in 1.12.2. An empty name removes a custom
// name, so like the vanilla GUI the field is reset to the item's own custom name whenever the item changes
// (inventory.ts). The result can be taken with cost > 0 and enough levels; cost >= 40 is "Too Expensive!" outside
// creative mode.
const itemLabel = (c: MachineCtx, s: NonNullable<InvSlot>) => `${s.count}×${c.itemName?.(s) ?? c.itemReg(s.id)}`;
const anvil = (maxName: number, source: string): LayoutDef => ({
  wire: fixed(3, {
    id: 'minecraft:anvil', source, w: 176, h: 78, tex: 'minecraft:container/anvil', titleY: 6,
    slots: [
      { i: 0, x: 27, y: 47, role: 'input', label: '要修理/改名的物品' },
      { i: 1, x: 76, y: 47, role: 'input', label: '材料（可空）' },
      { i: 2, x: 134, y: 47, role: 'result', label: '结果' },
    ],
    gauges: [], buttons: [], input: { x: 62, y: 24, w: 103, h: 12 },
  }),
  compute(c) {
    const item = c.slots[0] ?? null;
    const cost = c.props.get(0) ?? 0;
    const notes: string[] = [];
    if (!item) notes.push('把要修理或改名的物品放进左边的格子；名字框里是它当前的自定义名字，清空＝去掉自定义名字。');
    else if (cost > 0) {
      if (!c.creative && cost >= 40) notes.push(`过于昂贵！（需要 ${cost} 级，服务器不允许取出）`);
      else if (!c.creative && c.xpLevel !== null && c.xpLevel < cost) notes.push(`花费 ${cost} 级经验：当前 ${c.xpLevel} 级，不够`);
      else notes.push(`花费 ${cost} 级经验${c.creative ? '（创造模式不消耗）' : ''}；取出结果即完成`);
    } else notes.push(c.slots[2] ? '结果由服务器给出：取出即完成，服务器按原版规则扣经验（这个版本的服务器不实时发送花费；经验不足时取出会被拒绝）。' : '输入新名字或放入修理材料后，结果格会显示服务器给出的结果。');
    return {
      gauges: [], buttons: [], notes,
      input: { value: c.gui?.text ?? '', max: maxName, enabled: !!item, placeholder: item ? c.itemName?.(item) ?? c.itemReg(item.id) : '先放入物品' },
    };
  },
});

// ------------------------------------------------------------------ villager trading (1.12.2 + 1.7.10)
// ContainerMerchant: payment slots 0 (36,53) and 1 (62,53), result 2 (120,53) - identical in 1.7.10 and 1.12.2.
// The trade list arrives as MC|TrList (trades.ts); GuiMerchant shows one trade at a time with the previous/next
// buttons at (17,23) / (147,23), 12x19, and sends the chosen index as MC|TrSel (int). The server then fills the
// result slot from the payment slots; taking the result performs the trade.
export const MERCHANT_PREV = 0;
export const MERCHANT_NEXT = 1;
const merchant = (source: string): LayoutDef => ({
  wire: fixed(3, {
    id: 'minecraft:villager', source, w: 176, h: 78, tex: 'minecraft:container/villager', titleY: 6,
    slots: [
      { i: 0, x: 36, y: 53, role: 'payment', label: '付款 1' },
      { i: 1, x: 62, y: 53, role: 'payment', label: '付款 2' },
      { i: 2, x: 120, y: 53, role: 'result', label: '交易结果' },
    ],
    gauges: [],
    buttons: [{ id: MERCHANT_PREV, x: 17, y: 23, w: 12, h: 19 }, { id: MERCHANT_NEXT, x: 147, y: 23, w: 12, h: 19 }],
  }),
  compute(c) {
    const trades = c.gui?.trades ?? null;
    const n = trades?.length ?? 0;
    const sel = Math.min(c.gui?.sel ?? 0, Math.max(0, n - 1));
    const buttons: MachineView['buttons'] = [
      { id: MERCHANT_PREV, enabled: n > 0 && sel > 0, text: '‹', reason: n === 0 ? '还没有交易列表' : sel <= 0 ? '已是第一个交易' : undefined },
      { id: MERCHANT_NEXT, enabled: n > 0 && sel < n - 1, text: '›', reason: n === 0 ? '还没有交易列表' : sel >= n - 1 ? '已是最后一个交易' : undefined },
    ];
    const notes: string[] = [];
    if (!trades) notes.push('等待服务器发送交易列表（MC|TrList）…');
    else if (!n) notes.push('这个村民没有交易。');
    else {
      notes.push(`交易 ${sel + 1}/${n}：把付款物品放进左边两个格子，结果格出现物品后取出即完成交易。`);
      trades.forEach((t, i) => {
        const pay = [t.in1, t.in2].filter((x): x is NonNullable<InvSlot> => !!x).map((x) => itemLabel(c, x)).join(' + ');
        const uses = t.uses !== null && t.maxUses !== null ? `（已用 ${t.uses}/${t.maxUses}）` : '';
        notes.push(`${i === sel ? '▶' : '　'} ${i + 1}. ${pay || '？'} → ${t.out ? itemLabel(c, t.out) : '？'}${t.disabled ? '（已停用）' : ''}${uses}`);
      });
    }
    return { gauges: [], buttons, notes };
  },
});

// ------------------------------------------------------------------ beacon (1.12.2 + 1.7.10)
// ContainerBeacon: payment slot 0 at (136,110) - identical in 1.7.10 and 1.12.2 (GUI 230x219, backpack below).
// GuiBeacon (same in both): tier-i effect buttons 22x22 at x = 76 + j*24 - k/2 (k = n*22 + (n-1)*2), y = 22 + i*25;
// secondary row at x = 167 + j*24 - k/2, y = 47 (regeneration + "level II" of the chosen primary); confirm at
// (164,107). Effects: tier 1 speed(1) / haste(3), tier 2 resistance(11) / jump boost(8), tier 3 strength(5),
// secondary regeneration(10). A tier-i button needs levels > i, the secondary row 4 levels. Properties: 0 levels,
// 1 primary, 2 secondary (sent when the window opens). Choosing effects is GUI-local like in the vanilla client;
// confirm sends MC|Beacon (int primary, int secondary) and the server takes one payment item (emerald, diamond,
// gold or iron ingot) - even when the effect is not allowed, so confirm also requires an active beacon here.
export const BEACON_LEVEL2 = 21;
export const BEACON_CONFIRM = 30;
/** effect buttons: id -> potion id + tier (3 = secondary row) */
export const BEACON_EFFECTS: Record<number, { effect: number; tier: number }> = {
  10: { effect: 1, tier: 0 }, 11: { effect: 3, tier: 0 }, 12: { effect: 11, tier: 1 }, 13: { effect: 8, tier: 1 }, 14: { effect: 5, tier: 2 }, 20: { effect: 10, tier: 3 },
};
const EFFECT_NAMES: Record<number, string> = { 1: '速度', 3: '急迫', 5: '力量', 8: '跳跃提升', 10: '生命恢复', 11: '抗性提升' };
const effectName = (e: number) => (e > 0 ? EFFECT_NAMES[e] ?? `效果 #${e}` : '无');
const BEACON_PAYMENT = new Set(['minecraft:emerald', 'minecraft:diamond', 'minecraft:gold_ingot', 'minecraft:iron_ingot']);
/** the GUI's current choice: the user's pick, else what the server reported */
export const beaconChoice = (st: WindowMachineState) => st.beacon ?? { primary: st.props.get(1) ?? 0, secondary: st.props.get(2) ?? 0 };
const beacon = (source: string): LayoutDef => ({
  wire: fixed(1, {
    id: 'minecraft:beacon', source, w: 230, h: 133, tex: 'minecraft:container/beacon', titleY: null,
    slots: [{ i: 0, x: 136, y: 110, role: 'payment', label: '付款（绿宝石/钻石/金锭/铁锭）' }],
    gauges: [],
    buttons: [
      { id: 10, x: 53, y: 22, w: 22, h: 22 }, { id: 11, x: 77, y: 22, w: 22, h: 22 },
      { id: 12, x: 53, y: 47, w: 22, h: 22 }, { id: 13, x: 77, y: 47, w: 22, h: 22 },
      { id: 14, x: 65, y: 72, w: 22, h: 22 },
      { id: 20, x: 144, y: 47, w: 22, h: 22 }, { id: BEACON_LEVEL2, x: 168, y: 47, w: 22, h: 22 },
      { id: BEACON_CONFIRM, x: 164, y: 107, w: 22, h: 22 },
    ],
  }),
  compute(c) {
    const levels = c.props.get(0) ?? 0;
    const cur = beaconChoice(c.gui ?? { props: c.props, mod: null });
    const buttons: MachineView['buttons'] = [];
    for (const [id, { effect, tier }] of Object.entries(BEACON_EFFECTS)) {
      const second = tier === 3;
      const ok = second ? levels >= 4 && cur.primary > 0 : levels > tier;
      const selected = second ? cur.secondary === effect : cur.primary === effect;
      const reason = ok ? undefined : second && levels >= 4 ? '先选主效果' : `需要 ${second ? 4 : tier + 1} 层金字塔`;
      buttons.push({ id: Number(id), enabled: ok, selected, text: effectName(effect), reason });
    }
    const l2 = levels >= 4 && cur.primary > 0;
    buttons.push({ id: BEACON_LEVEL2, enabled: l2, selected: cur.primary > 0 && cur.secondary === cur.primary, text: 'II', reason: l2 ? undefined : levels >= 4 ? '先选主效果' : '需要 4 层金字塔' });
    const pay = c.slots[0] ?? null;
    const payOk = !!pay && BEACON_PAYMENT.has(c.itemReg(pay.id));
    const why = levels <= 0 ? '信标未激活（金字塔不完整或上方被遮挡）' : cur.primary <= 0 ? '先选主效果' : !payOk ? '付款格需要绿宝石、钻石、金锭或铁锭' : undefined;
    buttons.push({ id: BEACON_CONFIRM, enabled: !why, text: '确认', reason: why });
    const second = cur.secondary > 0 && cur.secondary === cur.primary ? `${effectName(cur.primary)} II` : effectName(cur.secondary);
    const notes = [
      `金字塔层数：${levels}；打开时服务器上的效果：主 ${effectName(c.props.get(1) ?? 0)}，副 ${effectName(c.props.get(2) ?? 0)}`,
      `已选择：主 ${effectName(cur.primary)}，副 ${second}；放入付款物品后点“确认”（消耗 1 个）`,
    ];
    return { gauges: [], buttons, notes };
  },
});

/** vanilla window type (open_window inventoryType) -> checked 1.12.2 layout */
export const MACHINE_LAYOUTS: Record<string, LayoutDef> = {
  'minecraft:chest': chest,
  'minecraft:shulker_box': shulker,
  'minecraft:dispenser': dispenserLike('minecraft:dispenser', '发射器'),
  'minecraft:dropper': dispenserLike('minecraft:dropper', '投掷器'),
  'minecraft:hopper': hopper,
  'minecraft:crafting_table': crafting,
  'minecraft:furnace': furnace,
  'minecraft:brewing_stand': brewing,
  'minecraft:enchanting_table': enchanting,
  'minecraft:anvil': anvil(35, '原版 1.12.2 GuiRepair / ContainerRepair'),
  'minecraft:villager': merchant('原版 1.12.2 GuiMerchant / ContainerMerchant'),
  'minecraft:beacon': beacon('原版 1.12.2 GuiBeacon / ContainerBeacon'),
};

/** 1.20.1 / flattened window types -> checked layouts (extends 1.12.2 with barrel, blast_furnace, smoker, 50-char anvil) */
export const MACHINE_LAYOUTS_1201: Record<string, LayoutDef> = {
  ...MACHINE_LAYOUTS,
  'minecraft:barrel': barrel,
  'minecraft:blast_furnace': blastFurnace,
  'minecraft:smoker': smoker,
  'minecraft:anvil': anvil(50, '原版 1.20.1 GuiRepair / ContainerRepair'),
  'minecraft:villager': merchant('原版 1.20.1 GuiMerchant / ContainerMerchant'),
  'minecraft:beacon': beacon('原版 1.20.1 GuiBeacon / ContainerBeacon'),
};

/** 1.7.10 window type -> checked layout: 1.12.2 layouts only where the slots are identical */
export const MACHINE_LAYOUTS_1710: Record<string, LayoutDef> = {
  'minecraft:chest': chest,
  'minecraft:dispenser': MACHINE_LAYOUTS['minecraft:dispenser']!,
  'minecraft:dropper': MACHINE_LAYOUTS['minecraft:dropper']!,
  'minecraft:hopper': hopper,
  'minecraft:crafting_table': crafting,
  'minecraft:furnace': furnace1710,
  'minecraft:brewing_stand': brewing1710,
  'minecraft:enchanting_table': enchanting1710,
  'minecraft:anvil': anvil(30, '原版 1.7.10 GuiRepair / ContainerRepair（槽位按服务端 jar 字节码核对）'),
  'minecraft:villager': merchant('原版 1.7.10 GuiMerchant / ContainerMerchant（槽位按服务端 jar 字节码核对）'),
  'minecraft:beacon': beacon('原版 1.7.10 GuiBeacon / ContainerBeacon（槽位按服务端 jar 字节码核对）'),
};

/** vanilla/Forge channels that are never mod machine data */
export const isSystemChannel = (ch: string) => ch.startsWith('MC|') || ch.startsWith('FML') || ch.startsWith('minecraft:') || ch.startsWith('fml:') || ch === 'REGISTER' || ch === 'UNREGISTER' || ch === 'FORGE';

export interface WindowMachineState {
  props: Map<number, number>;
  /** mod-private messages received while this (mod) window is open: counted only */
  mod: { channel: string; at: number; count: number } | null;
  /** anvil: name field as last sent (MC|ItemName) and the slot-0 item it belongs to */
  text?: string;
  anvilKey?: string;
  /** villager: trade list from MC|TrList (absent = not received yet) and the chosen trade */
  trades?: Trade[];
  sel?: number;
  /** beacon: effects chosen in the GUI (absent = what the server reported) */
  beacon?: { primary: number; secondary: number };
}

export function describeMachine(type: string, st: WindowMachineState, ctx: Omit<MachineCtx, 'props'>, mcVersion: MinecraftVersion = '1.12.2'): MachineView {
  const spec = versionSpecOf(mcVersion);
  const table = mcVersion === '1.7.10' ? MACHINE_LAYOUTS_1710 : spec.isFlattened ? MACHINE_LAYOUTS_1201 : MACHINE_LAYOUTS;
  const def = table[type];
  const props = [...st.props.entries()].sort((a, b) => a[0] - b[0]).slice(0, 64);
  const baseWire = def?.wire(ctx.slots.length) ?? null;
  const wire = mcVersion === '1.7.10' && baseWire && !baseWire.source.includes('1.7.10')
    ? { ...baseWire, source: '原版 1.7.10 通用槽位布局（1.12.2 共用位置）' } : baseWire;
  if (!def || !wire) {
    const notes: string[] = [];
    if (type.startsWith('fml:')) notes.push('mod 界面：按通用槽位显示（不做专门适配，没有背景、进度条和按钮）。');
    else if (def) notes.push(`槽位数 ${ctx.slots.length} 与原版布局不符：按通用槽位显示。`);
    if (st.mod) notes.push(`收到这个 mod 的私有同步数据（频道 ${st.mod.channel}，${st.mod.count} 条），不解析。`);
    if (props.length) notes.push('下面是服务器发来的原始窗口属性（含义取决于具体机器）。');
    return { layout: null, gauges: [], buttons: [], props, modData: st.mod, notes };
  }
  const c = def.compute({ ...ctx, props: st.props, gui: st, mcVersion });
  return { layout: wire, gauges: c.gauges, buttons: c.buttons, props, modData: st.mod, notes: [...c.notes], ...(c.input ? { input: c.input } : {}) };
}
