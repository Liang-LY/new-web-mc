// Minecraft 1.7.10 vanilla machine layouts. Slot positions were checked against the bytecode of the exact
// minecraft_server.1.7.10.jar in test-env (see the 1.7.10 section in src/server/inventory/machines.ts).
import { describe, expect, it } from 'vitest';
import { describeMachine, MACHINE_LAYOUTS_1710, type WindowMachineState } from '../../src/server/inventory/machines';

const V = '1.7.10' as const;
const st = (props: [number, number][] = []): WindowMachineState => ({ props: new Map(props), mod: null });
const item = { id: 276, count: 1, damage: 0 };
const ctx = (slots: unknown[], over: { xpLevel?: number | null; creative?: boolean } = {}) =>
  ({ slots: slots as any, itemReg: () => 'minecraft:diamond_sword', blockReg: null, xpLevel: null, creative: false, ...over });
const g = (m: ReturnType<typeof describeMachine>, id: string) => m.gauges.find((x) => x.id === id)!;

describe('Minecraft 1.7.10 vanilla machine layouts', () => {
  it('brewing stand: 4 slots at the 1.7.10 positions, no fuel slot or gauge, brew arrow from property 0', () => {
    const m = describeMachine('minecraft:brewing_stand', st([[0, 200]]), ctx(Array(4).fill(null)), V);
    expect(m.layout!.slots.map((s) => [s.i, s.x, s.y, s.role])).toEqual([[0, 56, 46, 'bottle'], [1, 79, 53, 'bottle'], [2, 102, 46, 'bottle'], [3, 79, 17, 'ingredient']]);
    expect(m.layout!.gauges.map((x) => x.id)).toEqual(['brew']);
    expect(g(m, 'brew')).toMatchObject({ visible: true, px: 14, text: '酿造剩余 200/400 刻' });
    expect(g(describeMachine('minecraft:brewing_stand', st([[0, 0]]), ctx(Array(4).fill(null)), V), 'brew')).toMatchObject({ visible: false, text: '未在酿造' });
    // a 1.12-sized window (5 slots, with fuel) never gets a layout on 1.7.10
    expect(describeMachine('minecraft:brewing_stand', st(), ctx(Array(5).fill(null)), V).layout).toBeNull();
  });

  it('enchanting table: one item slot at (25,47), no lapis; an option only needs its level cost', () => {
    const props: [number, number][] = [[0, 3], [1, 6], [2, 9]];
    const empty = describeMachine('minecraft:enchanting_table', st(props), ctx([null], { xpLevel: 5 }), V);
    expect(empty.layout!.slots).toEqual([{ i: 0, x: 25, y: 47, role: 'item', label: '要附魔的物品' }]);
    expect(empty.layout!.buttons).toEqual([0, 1, 2].map((i) => ({ id: i, x: 60, y: 14 + 19 * i, w: 108, h: 19 })));
    expect(empty.buttons.every((b) => !b.enabled && b.reason === '没有放入物品')).toBe(true);
    const m = describeMachine('minecraft:enchanting_table', st(props), ctx([item], { xpLevel: 5 }), V);
    expect(m.buttons.map((b) => [b.enabled, b.text])).toEqual([[true, '3 级'], [false, '6 级'], [false, '9 级']]);
    expect(m.buttons[1]!.reason).toBe('需要 6 级经验（当前 5 级）');
    expect(describeMachine('minecraft:enchanting_table', st(props), ctx([item]), V).buttons[0]!.reason).toBe('经验等级未知（服务器尚未发送）');
    expect(describeMachine('minecraft:enchanting_table', st([[2, 30]]), ctx([item], { creative: true }), V).buttons[2]!.enabled).toBe(true);
    // the 1.12 layout with its lapis slot is never used on 1.7.10
    expect(describeMachine('minecraft:enchanting_table', st(), ctx([null, null]), V).layout).toBeNull();
  });

  it('furnace: properties mean 0 cookTime, 1 burnTime, 2 currentItemBurnTime (the cook time is always 200)', () => {
    // mid-smelt with coal: cooked 100/200, 800 of 1600 burn ticks left
    const m = describeMachine('minecraft:furnace', st([[0, 100], [1, 800], [2, 1600]]), ctx(Array(3).fill(null)), V);
    expect(g(m, 'cook')).toMatchObject({ px: 13, text: '烧炼进度 100/200 刻' });
    expect(g(m, 'burn')).toMatchObject({ visible: true, px: 8, text: '燃料剩余 800/1600 刻' });
    expect(m.layout!.source).toContain('1.7.10');
    expect(m.layout!.slots.map((s) => [s.i, s.x, s.y])).toEqual([[0, 56, 17], [1, 56, 53], [2, 116, 35]]);
    const idle = describeMachine('minecraft:furnace', st([[0, 0], [1, 0], [2, 0]]), ctx(Array(3).fill(null)), V);
    expect(g(idle, 'burn')).toMatchObject({ visible: false, text: '未燃烧' });
    expect(g(idle, 'cook').px).toBe(1);
    // the same numbers read as 1.12.2 properties would mean something else entirely
    expect(g(describeMachine('minecraft:furnace', st([[0, 100], [1, 800], [2, 1600]]), ctx(Array(3).fill(null))), 'cook').text).not.toBe('烧炼进度 100/200 刻');
  });

  it('shares 1.12.2 layouts only for machines whose slots are identical', () => {
    expect(Object.keys(MACHINE_LAYOUTS_1710).sort()).toEqual([
      'minecraft:anvil', 'minecraft:beacon', 'minecraft:brewing_stand', 'minecraft:chest', 'minecraft:crafting_table',
      'minecraft:dispenser', 'minecraft:dropper', 'minecraft:enchanting_table', 'minecraft:furnace', 'minecraft:hopper',
      'minecraft:villager',
    ]);
    expect(describeMachine('minecraft:hopper', st(), ctx(Array(5).fill(null)), V).layout!.source).toBe('原版 1.7.10 通用槽位布局（1.12.2 共用位置）');
    expect(describeMachine('minecraft:shulker_box', st(), ctx(Array(27).fill(null)), V).layout).toBeNull(); // no shulker boxes in 1.7.10
  });
});
