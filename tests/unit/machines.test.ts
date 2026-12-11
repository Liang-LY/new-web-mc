import { describe, expect, it, vi } from 'vitest';
import { describeMachine, MACHINE_LAYOUTS, type WindowMachineState } from '../../src/server/inventory/machines';
import { Inventory } from '../../src/server/inventory/inventory';
import type { InvSlot } from '../../src/server/inventory/slots';
import { timeOfDay } from '../../src/server/instance/instance';
import { inWindow, wallMinutes } from '../../src/server/tasks/runner';
import { conditionSchema, isMomentary } from '../../src/shared/task';

const slot = (id: number, count = 1): InvSlot => ({ id, count, damage: 0, nbt: null, nbtHash: null });
const REG: Record<number, string> = { 276: 'minecraft:diamond_sword', 351: 'minecraft:dye' };
const ctx = (slots: InvSlot[], extra: Partial<{ blockReg: string | null; xpLevel: number | null; creative: boolean }> = {}) => ({
  slots, itemReg: (id: number) => REG[id] ?? `unknown:${id}`, blockReg: extra.blockReg ?? null, xpLevel: extra.xpLevel ?? null, creative: extra.creative ?? false,
});
const st = (props: [number, number][] = []): WindowMachineState => ({ props: new Map(props), mod: null });
const empty = (n: number) => new Array<InvSlot | null>(n).fill(null) as InvSlot[];
const g = (m: ReturnType<typeof describeMachine>, id: string) => m.gauges.find((x) => x.id === id)!;

describe('machine layouts + gauges', () => {
  it('only vanilla window types have layouts: no mod window is specially adapted', () => {
    expect(Object.keys(MACHINE_LAYOUTS).every((k) => k.startsWith('minecraft:'))).toBe(true);
    expect(Object.keys(MACHINE_LAYOUTS).sort()).toEqual([
      'minecraft:anvil', 'minecraft:beacon', 'minecraft:brewing_stand', 'minecraft:chest', 'minecraft:crafting_table',
      'minecraft:dispenser', 'minecraft:dropper', 'minecraft:enchanting_table', 'minecraft:furnace', 'minecraft:hopper',
      'minecraft:shulker_box', 'minecraft:villager',
    ]);
    const bfr = describeMachine('fml:betterfurnacesreforged:1', st(), ctx(empty(6)));
    expect(bfr.layout).toBeNull();
    expect(bfr.notes.join()).toContain('不做专门适配');
  });
  it('chest: 27 and 54 slots in the vanilla rows; any other size falls back to generic slots', () => {
    const small = describeMachine('minecraft:chest', st(), ctx(empty(27))).layout!;
    expect(small.h).toBe(3 * 18 + 17);
    expect(small.slots).toHaveLength(27);
    expect(small.slots[0]).toMatchObject({ i: 0, x: 8, y: 18 });
    expect(small.slots[26]).toMatchObject({ i: 26, x: 8 + 8 * 18, y: 18 + 2 * 18 });
    const big = describeMachine('minecraft:chest', st(), ctx(empty(54))).layout!;
    expect(big.h).toBe(6 * 18 + 17);
    expect(big.slots[53]).toMatchObject({ x: 152, y: 18 + 5 * 18 });
    const odd = describeMachine('minecraft:chest', st(), ctx(empty(20)));
    expect(odd.layout).toBeNull();
    expect(odd.notes.join()).toContain('与原版布局不符');
    expect(describeMachine('minecraft:shulker_box', st(), ctx(empty(27))).layout!.tex).toBe('minecraft:container/shulker_box');
  });
  it('crafting table, dispenser, dropper, hopper: vanilla slot positions', () => {
    const c = describeMachine('minecraft:crafting_table', st(), ctx(empty(10))).layout!;
    expect(c.slots[0]).toMatchObject({ i: 0, x: 124, y: 35, role: 'result' });
    expect(c.slots.slice(1).map((s) => [s.i, s.x, s.y])).toEqual([[1, 30, 17], [2, 48, 17], [3, 66, 17], [4, 30, 35], [5, 48, 35], [6, 66, 35], [7, 30, 53], [8, 48, 53], [9, 66, 53]]);
    for (const t of ['minecraft:dispenser', 'minecraft:dropper']) {
      const d = describeMachine(t, st(), ctx(empty(9))).layout!;
      expect(d.slots.map((s) => [s.x, s.y])).toEqual([[62, 17], [80, 17], [98, 17], [62, 35], [80, 35], [98, 35], [62, 53], [80, 53], [98, 53]]);
    }
    const h = describeMachine('minecraft:hopper', st(), ctx(empty(5))).layout!;
    expect(h.slots.map((s) => [s.x, s.y])).toEqual([[44, 20], [62, 20], [80, 20], [98, 20], [116, 20]]);
    expect(describeMachine('minecraft:hopper', st(), ctx(empty(6))).layout).toBeNull();
  });
  it('brewing stand: fuel bar and brew arrow from window properties (vanilla GuiBrewingStand formulas)', () => {
    const m = describeMachine('minecraft:brewing_stand', st([[0, 200], [1, 10]]), ctx(empty(5)));
    expect(m.layout!.slots.map((s) => [s.i, s.x, s.y])).toEqual([[0, 56, 51], [1, 79, 58], [2, 102, 51], [3, 79, 17], [4, 17, 17]]);
    expect(g(m, 'fuel')).toMatchObject({ visible: true, px: 9 }); // (18*10+19)/20 = 9
    expect(g(m, 'brew')).toMatchObject({ visible: true, px: 14 }); // 28*(1-200/400)
    const idle = describeMachine('minecraft:brewing_stand', st([[0, 0], [1, 20]]), ctx(empty(5)));
    expect(g(idle, 'brew').visible).toBe(false);
    expect(g(idle, 'fuel').px).toBe(18);
    expect(g(describeMachine('minecraft:brewing_stand', st([[1, 1]]), ctx(empty(5))), 'fuel').px).toBe(1); // (18+19)/20
    expect(g(describeMachine('minecraft:brewing_stand', st(), ctx(empty(5))), 'brew').text).toContain('尚未发送');
  });
  it('vanilla furnace uses window properties', () => {
    const m = describeMachine('minecraft:furnace', st([[0, 100], [1, 200], [2, 100], [3, 200]]), ctx([null, null, null]));
    expect(g(m, 'burn').px).toBe(7); // floor(100/200*13)+1
    expect(g(m, 'cook').px).toBe(13);
    expect(describeMachine('minecraft:furnace', st(), ctx([null, null, null])).gauges[0]!.text).toContain('尚未发送');
  });
  it('enchanting table: buttons only when the vanilla server rules allow them', () => {
    const props: [number, number][] = [[0, 3], [1, 12], [2, 30], [3, 0], [4, 16], [5, -1], [6, 32], [7, 2], [8, -1], [9, 3]];
    const b = (slots: InvSlot[], xp: number | null, creative = false) => describeMachine('minecraft:enchanting_table', st(props), ctx(slots, { xpLevel: xp, creative })).buttons;
    expect(b([null, slot(351, 3)], 30).every((x) => !x.enabled && x.reason === '没有放入物品')).toBe(true);
    const r = b([slot(276), slot(351, 2)], 20);
    expect(r.map((x) => x.enabled)).toEqual([true, true, false]);
    expect(r[2]!.reason).toContain('3 个青金石');
    expect(r[0]!.text).toContain('锋利 II');
    expect(b([slot(276), slot(351, 3)], 10).map((x) => x.enabled)).toEqual([true, false, false]); // costs 3 / 12 / 30
    expect(b([slot(276), slot(351, 3)], 10)[1]!.reason).toContain('需要 12 级经验（当前 10 级）');
    expect(b([slot(276), slot(351, 3)], 10)[2]!.reason).toContain('需要 30 级经验');
    expect(b([slot(276), slot(351, 3)], null)[0]!.reason).toContain('经验等级未知');
    expect(b([slot(276), null], 0, true).map((x) => x.enabled)).toEqual([true, true, true]);
  });
  it('mod window: no layout, raw data honestly labelled, private messages only counted', () => {
    const m = describeMachine('fml:othermod:3', { props: new Map([[0, 5]]), mod: { channel: 'othermod', at: 1, count: 7 } }, ctx(empty(1)));
    expect(m.layout).toBeNull();
    expect(m.props).toEqual([[0, 5]]);
    expect(m.notes.join()).toContain('通用槽位');
    expect(m.notes.join()).toContain('7 条），不解析');
  });
  it('every layout keeps slots/gauges/buttons inside its (container part of the) GUI, one slot per container index', () => {
    const sizes: Record<string, number[]> = { 'minecraft:chest': [27, 54], 'minecraft:shulker_box': [27], 'minecraft:dispenser': [9], 'minecraft:dropper': [9], 'minecraft:hopper': [5], 'minecraft:crafting_table': [10], 'minecraft:furnace': [3], 'minecraft:brewing_stand': [5], 'minecraft:enchanting_table': [2],
      'minecraft:anvil': [3], 'minecraft:villager': [3], 'minecraft:beacon': [1] };
    for (const [k, d] of Object.entries(MACHINE_LAYOUTS)) {
      for (const n of sizes[k]!) {
        const L = d.wire(n)!;
        expect(L, `${k} ${n}`).toBeTruthy();
        expect(L.slots.map((s) => s.i).sort((a, b) => a - b)).toEqual([...Array(n).keys()]);
        for (const s of L.slots) expect(s.x >= 0 && s.y >= 0 && s.x + 16 <= L.w && s.y + 16 <= L.h, `${k} slot ${s.i}`).toBe(true);
        for (const q of L.gauges) expect(q.x + q.w <= L.w && q.y + q.h <= L.h, `${k} gauge ${q.id}`).toBe(true);
        for (const b of L.buttons) expect(b.x + b.w <= L.w && b.y + b.h <= L.h, `${k} button ${b.id}`).toBe(true);
      }
    }
  });
});

describe('inventory machine state + GUI buttons', () => {
  const mk = () => {
    const sent: [string, any][] = [];
    const inv = new Inventory((n, d) => sent.push([n, d]), () => 64);
    inv.machineThrottleMs = 0;
    inv.machineEnv = { itemReg: (id) => REG[id] ?? `x:${id}`, blockReg: () => null, xpLevel: () => 30, creative: () => false };
    inv.onWindowItems(0, new Array(46).fill({ blockId: -1 }));
    return { inv, sent };
  };
  it('window properties and mod messages belong to the open window only and vanish with it', async () => {
    const { inv } = mk();
    inv.onOpenWindow(3, 'fml:othermod:1', 'Machine', 6, { x: 1, y: 2, z: 3 });
    expect(inv.onModMessage('othermod')).toBe(true);
    expect(inv.onModMessage('othermod')).toBe(true);
    expect(inv.onModMessage('thirdmod')).toBe(false); // the first channel seen stays attached
    inv.onWindowProperty(3, 2, 50);
    inv.onWindowProperty(9, 2, 70); // other window: ignored
    const v = inv.view().open!.machine!;
    expect(v.modData).toMatchObject({ channel: 'othermod', count: 2 });
    expect(v.props).toEqual([[2, 50]]);
    inv.onCloseWindow(3);
    inv.onOpenWindow(4, 'fml:othermod:1', 'Machine', 6, null);
    expect(inv.view().open!.machine!.modData).toBeNull();
    inv.onOpenWindow(5, 'minecraft:chest', 'Chest', 27, null);
    expect(inv.onModMessage('othermod')).toBe(false); // vanilla windows never collect mod data
  });
  it('machine updates are coalesced (at most one UI update per interval)', async () => {
    vi.useFakeTimers();
    try {
      const { inv } = mk();
      inv.machineThrottleMs = 250;
      inv.onOpenWindow(3, 'minecraft:furnace', 'F', 3, null);
      let n = 0; inv.on('changed', () => n++);
      for (let i = 0; i < 20; i++) inv.onWindowProperty(3, 2, i);
      expect(n).toBe(0);
      vi.advanceTimersByTime(260);
      expect(n).toBe(1);
    } finally { vi.useRealTimers(); }
  });
  it('button guards: closed window / reused id / refused check send nothing', async () => {
    const { inv, sent } = mk();
    inv.onOpenWindow(2, 'minecraft:enchanting_table', 'E', 2, null);
    inv.onWindowItems(2, new Array(38).fill({ blockId: -1 }));
    const gen = inv.view().open!.gen;
    expect((await inv.buttonClick({ windowId: 5, gen, button: 0, source: 'manual' })).status).toBe('rejected');
    expect((await inv.buttonClick({ windowId: 2, gen: gen + 1, button: 0, source: 'manual' })).reason).toContain('代次');
    const r = await inv.buttonClick({ windowId: 2, gen, button: 0, source: 'manual' }, () => '需要 1 个青金石');
    expect(r).toMatchObject({ status: 'rejected', reason: '需要 1 个青金石' });
    expect(sent.filter(([n]) => n === 'enchant_item')).toHaveLength(0);
    expect(inv.lastTx.at(-1)!.kind).toBe('button');
  });
});

describe('trigger condition helpers', () => {
  it('time windows wrap midnight / tick 0; equal bounds = always', () => {
    expect(inWindow(23 * 60, 22 * 60, 6 * 60, 1440)).toBe(true);
    expect(inWindow(5 * 60 + 59, 22 * 60, 6 * 60, 1440)).toBe(true);
    expect(inWindow(6 * 60, 22 * 60, 6 * 60, 1440)).toBe(false);
    expect(inWindow(12 * 60, 9 * 60, 17 * 60, 1440)).toBe(true);
    expect(inWindow(8 * 60, 9 * 60, 17 * 60, 1440)).toBe(false);
    expect(inWindow(100, 500, 500, 24000)).toBe(true);
    expect(inWindow(23500, 23000, 1000, 24000)).toBe(true);
  });
  it('wall clock minutes use the given zone', () => {
    const t = Date.UTC(2026, 8, 26, 14, 30); // 14:30 UTC
    expect(wallMinutes(t, 'Asia/Shanghai')).toBe(22 * 60 + 30);
    expect(wallMinutes(t, 'UTC')).toBe(14 * 60 + 30);
  });
  it('update_time i64 in every shape; negative = daylight cycle stopped', () => {
    expect(timeOfDay([0, 30000])).toBe(6000);
    expect(timeOfDay([-1, -18000])).toBe(18000);
    expect(timeOfDay(BigInt(-13000))).toBe(13000);
    expect(timeOfDay(1234)).toBe(1234);
    expect(timeOfDay('x')).toBeNull();
  });
  it('schema: new kinds validate, bad input is refused; momentary kinds flagged', () => {
    expect(conditionSchema.safeParse({ kind: 'time_between', from: '22:00', to: '06:00' }).success).toBe(true);
    expect(conditionSchema.safeParse({ kind: 'time_between', from: '24:00', to: '06:00' }).success).toBe(false);
    expect(conditionSchema.safeParse({ kind: 'chat', text: '', withinSec: 10 }).success).toBe(false);
    expect(conditionSchema.safeParse({ kind: 'mob_near', radius: 100, mobs: [], cmp: '>=', value: 1 }).success).toBe(false);
    expect(conditionSchema.safeParse({ kind: 'dimension', dim: 2 }).success).toBe(false);
    expect(isMomentary({ kind: 'damaged', withinSec: 5, cmp: '>', value: 0 })).toBe(true);
    expect(isMomentary({ kind: 'health', cmp: '<', value: 5 })).toBe(false);
  });
});
