// Tier-2 vanilla GUIs (anvil rename, villager trading, beacon effects) for 1.12.2 and 1.7.10: layouts from the
// vanilla GUI classes (slots checked against the 1.7.10 server jar bytecode) and the plugin messages the vanilla
// client sends (MC|ItemName, MC|TrSel, MC|Beacon) in each version's encoding.
import { describe, expect, it, vi } from 'vitest';
import { describeMachine, type WindowMachineState } from '../../src/server/inventory/machines';
import { cleanItemName, Inventory } from '../../src/server/inventory/inventory';
import type { InvSlot } from '../../src/server/inventory/slots';
import type { Trade } from '../../src/server/inventory/trades';

const REG: Record<number, string> = { 3: 'minecraft:dirt', 264: 'minecraft:diamond', 265: 'minecraft:iron_ingot', 267: 'minecraft:iron_sword', 388: 'minecraft:emerald' };
const NAMES: Record<number, string> = { 3: '泥土', 264: '钻石', 265: '铁锭', 267: '铁剑', 388: '绿宝石' };
const item = (id: number, count = 1): InvSlot => ({ id, count, damage: 0, nbt: null, nbtHash: null });
const ctx = (slots: InvSlot[], over: Partial<{ xpLevel: number | null; creative: boolean }> = {}) => ({
  slots, itemReg: (id: number) => REG[id] ?? `x:${id}`, itemName: (s: NonNullable<InvSlot>) => NAMES[s.id] ?? `#${s.id}`,
  blockReg: null, xpLevel: over.xpLevel === undefined ? 30 : over.xpLevel, creative: over.creative ?? false,
});
const st = (props: [number, number][] = [], extra: Partial<WindowMachineState> = {}): WindowMachineState => ({ props: new Map(props), mod: null, ...extra });
const VERSIONS = ['1.12.2', '1.7.10'] as const;
const btn = (m: ReturnType<typeof describeMachine>, id: number) => m.buttons.find((b) => b.id === id)!;

describe('tier-2 vanilla GUI layouts (both versions)', () => {
  it.each(VERSIONS)('%s anvil: slots, name field, cost notes', (v) => {
    const m = describeMachine('minecraft:anvil', st([[0, 3]], { text: 'Hi' }), ctx([item(267), null, item(267)]), v);
    expect(m.layout!.slots.map((s) => [s.i, s.x, s.y])).toEqual([[0, 27, 47], [1, 76, 47], [2, 134, 47]]);
    expect(m.layout!.input).toEqual({ x: 62, y: 24, w: 103, h: 12 });
    expect(m.layout!.tex).toBe('minecraft:container/anvil');
    expect(m.layout!.source).toContain(v);
    expect(m.input).toEqual({ value: 'Hi', max: v === '1.7.10' ? 30 : 35, enabled: true, placeholder: '铁剑' });
    expect(m.notes[0]).toContain('花费 3 级');
    expect(describeMachine('minecraft:anvil', st([[0, 40]]), ctx([item(267), null, null]), v).notes[0]).toContain('过于昂贵');
    expect(describeMachine('minecraft:anvil', st([[0, 40]]), ctx([item(267), null, null], { creative: true }), v).notes[0]).not.toContain('过于昂贵');
    expect(describeMachine('minecraft:anvil', st([[0, 5]]), ctx([item(267), null, null], { xpLevel: 2 }), v).notes[0]).toContain('不够');
    expect(describeMachine('minecraft:anvil', st(), ctx([null, null, null]), v).input!.enabled).toBe(false);
    // the server sends property 0 only when the window opens (real 1.7.10 server): no live cost, honest notes
    expect(describeMachine('minecraft:anvil', st([[0, 0]]), ctx([item(267), null, item(267)]), v).notes[0]).toContain('不实时发送花费');
    expect(describeMachine('minecraft:anvil', st([[0, 0]]), ctx([item(267), null, null]), v).notes[0]).toContain('结果格会显示');
  });

  it.each(VERSIONS)('%s villager: slots, trade list notes, previous/next availability', (v) => {
    const trades: Trade[] = [
      { in1: item(3, 10), in2: null, out: item(388), disabled: false, uses: v === '1.7.10' ? null : 1, maxUses: v === '1.7.10' ? null : 7 },
      { in1: item(388, 5), in2: item(3), out: item(264), disabled: true, uses: null, maxUses: null },
    ];
    const none = describeMachine('minecraft:villager', st(), ctx([null, null, null]), v);
    expect(none.layout!.slots.map((s) => [s.i, s.x, s.y])).toEqual([[0, 36, 53], [1, 62, 53], [2, 120, 53]]);
    expect(none.layout!.buttons).toEqual([{ id: 0, x: 17, y: 23, w: 12, h: 19 }, { id: 1, x: 147, y: 23, w: 12, h: 19 }]);
    expect(none.buttons.every((b) => !b.enabled)).toBe(true);
    expect(none.notes[0]).toContain('MC|TrList');
    const m = describeMachine('minecraft:villager', st([], { trades, sel: 0 }), ctx([null, null, null]), v);
    expect([btn(m, 0).enabled, btn(m, 1).enabled]).toEqual([false, true]);
    expect(m.notes[1]).toContain('▶ 1. 10×泥土 → 1×绿宝石');
    if (v === '1.12.2') expect(m.notes[1]).toContain('已用 1/7');
    else expect(m.notes[1]).not.toContain('已用');
    expect(m.notes[2]).toContain('5×绿宝石 + 1×泥土 → 1×钻石（已停用）');
    const last = describeMachine('minecraft:villager', st([], { trades, sel: 1 }), ctx([null, null, null]), v);
    expect([btn(last, 0).enabled, btn(last, 1).enabled]).toEqual([true, false]);
  });

  it.each(VERSIONS)('%s beacon: effect buttons by pyramid levels, selection, confirm needs an active beacon + payment', (v) => {
    const at = (levels: number, pay: InvSlot, gui: Partial<WindowMachineState> = {}) =>
      describeMachine('minecraft:beacon', st([[0, levels], [1, 0], [2, 0]], gui), ctx([pay]), v);
    const m1 = at(1, null);
    expect(m1.layout!.w).toBe(230);
    expect(m1.layout!.slots).toEqual([{ i: 0, x: 136, y: 110, role: 'payment', label: '付款（绿宝石/钻石/金锭/铁锭）' }]);
    expect(m1.layout!.buttons.map((b) => [b.id, b.x, b.y])).toEqual([[10, 53, 22], [11, 77, 22], [12, 53, 47], [13, 77, 47], [14, 65, 72], [20, 144, 47], [21, 168, 47], [30, 164, 107]]);
    expect(m1.buttons.filter((b) => b.enabled).map((b) => b.id)).toEqual([10, 11]);
    expect(btn(m1, 12).reason).toBe('需要 2 层金字塔');
    expect(btn(m1, 30).reason).toBe('先选主效果');
    const chosen = at(1, item(265), { beacon: { primary: 1, secondary: 0 } });
    expect(btn(chosen, 10).selected).toBe(true);
    expect(btn(chosen, 30).enabled).toBe(true);
    expect(btn(at(1, item(3), { beacon: { primary: 1, secondary: 0 } }), 30).enabled).toBe(false); // dirt is no payment
    expect(btn(at(0, item(265), { beacon: { primary: 1, secondary: 0 } }), 30).reason).toContain('未激活');
    const m4 = at(4, item(264), { beacon: { primary: 5, secondary: 5 } });
    expect(m4.buttons.filter((b) => b.enabled).map((b) => b.id)).toEqual([10, 11, 12, 13, 14, 20, 21, 30]);
    expect(btn(m4, 21).selected).toBe(true);
    expect(m4.notes[1]).toContain('副 力量 II');
  });
});

describe('tier-2 GUI actions send what the vanilla client sends', () => {
  const mk = (v: '1.12.2' | '1.7.10') => {
    const sent: [string, any][] = [];
    const inv = new Inventory((n, d) => sent.push([n, d]), () => 64, (id) => NAMES[id] ?? `#${id}`, v);
    inv.machineThrottleMs = 0;
    inv.machineEnv = { itemReg: (id) => REG[id] ?? `x:${id}`, blockReg: () => null, xpLevel: () => 30, creative: () => false };
    inv.onWindowItems(0, new Array(v === '1.7.10' ? 45 : 46).fill({ blockId: -1 }));
    const payloads = () => sent.filter(([n]) => n === 'custom_payload').map(([, d]) => [d.channel, Buffer.from(d.data).toString('hex')]);
    return { inv, sent, payloads };
  };
  const wire = (id: number, count = 1, nbt?: unknown) => ({ blockId: id, itemCount: count, itemDamage: 0, ...(nbt ? { nbtData: nbt } : {}) });
  const empty = { blockId: -1 };
  const hex = (s: string) => Buffer.from(s).toString('hex');

  it('item names: control characters and § removed, UTF-16 length like Java, no half surrogate pair', () => {
    expect(cleanItemName('a§b\u0000c\u007f', 35)).toBe('abc');
    expect(cleanItemName('😀'.repeat(20), 35)).toHaveLength(34);
  });

  it.each(VERSIONS)('%s anvil: MC|ItemName encoding, cleaned + limited name, custom name re-sent when the item changes', (v) => {
    const { inv, payloads } = mk(v);
    inv.onOpenWindow(2, 'minecraft:anvil', 'Repair', v === '1.7.10' ? 9 : 0, null);
    inv.onWindowItems(2, new Array(39).fill(empty));
    const gen = inv.view().open!.gen;
    expect(inv.renameItem({ windowId: 2, gen, name: 'x' }).reason).toContain('先把物品');
    expect(payloads()).toEqual([]);
    const enc = (s: string) => (v === '1.7.10' ? hex(s) : Buffer.from([Buffer.byteLength(s)]).toString('hex') + hex(s));
    // an item with a custom name arrives: the field is reset to that name and sent (vanilla GuiRepair)
    const named = { type: 'compound', name: '', value: { display: { type: 'compound', value: { Name: { type: 'string', value: 'Old' } } } } };
    inv.onSetSlot(2, 0, wire(267, 1, named));
    expect(payloads()).toEqual([['MC|ItemName', enc('Old')]]);
    expect(inv.machineView()!.input!.value).toBe('Old');
    expect(inv.renameItem({ windowId: 2, gen, name: '新名字§a\u0001' }).status).toBe('done');
    expect(payloads().at(-1)).toEqual(['MC|ItemName', enc('新名字a')]);
    expect(inv.machineView()!.input!.value).toBe('新名字a');
    inv.renameItem({ windowId: 2, gen, name: 'x'.repeat(50) });
    expect(inv.machineView()!.input!.value).toHaveLength(v === '1.7.10' ? 30 : 35);
    expect(inv.renameItem({ windowId: 2, gen: gen + 1, name: 'y' }).status).toBe('rejected');
    // same item again (e.g. count update): the typed name stays; item taken out: field cleared, nothing sent
    const n = payloads().length;
    inv.onSetSlot(2, 0, wire(267, 1, named));
    expect(payloads()).toHaveLength(n);
    inv.onSetSlot(2, 0, empty);
    expect(payloads()).toHaveLength(n);
    expect(inv.machineView()!.input).toMatchObject({ value: '', enabled: false });
    // an item without custom name: "" (the server keeps its normal name)
    inv.onSetSlot(2, 0, wire(267));
    expect(payloads().at(-1)).toEqual(['MC|ItemName', v === '1.7.10' ? '' : '00']);
  });

  it.each(VERSIONS)('%s villager: trade list for the open window only, MC|TrSel with the chosen index', (v) => {
    const { inv, payloads } = mk(v);
    const t = (id: number): Trade => ({ in1: item(3), in2: null, out: item(id), disabled: false, uses: null, maxUses: null });
    expect(inv.onTradeList(3, [t(388)])).toBe(false); // no window yet
    inv.onOpenWindow(3, 'minecraft:villager', 'Villager', 3, null);
    inv.onWindowItems(3, new Array(39).fill(empty));
    const gen = inv.view().open!.gen;
    const press = (button: number, g = gen) => inv.guiButton({ windowId: 3, gen: g, button, source: 'manual' });
    expect(inv.onTradeList(4, [t(388)])).toBe(false); // other window
    expect(press(1)!.reason).toBe('还没有交易列表');
    expect(inv.onTradeList(3, [t(388), t(264), t(265)])).toBe(true);
    expect(press(0)!.status).toBe('rejected');
    expect(press(1)!.status).toBe('done');
    expect(press(1)!.reason).toContain('3/3');
    expect(press(1)!.reason).toBe('已是最后一个交易');
    expect(payloads()).toEqual([['MC|TrSel', '00000001'], ['MC|TrSel', '00000002']]);
    expect(inv.machineView()!.notes[3]).toContain('▶ 3.');
    inv.onTradeList(3, [t(388)]); // a shorter list keeps the choice inside the list
    expect(inv.machineView()!.notes[1]).toContain('▶ 1.');
    expect(press(1, gen + 1)).toBeNull(); // stale window: left to buttonClick (which rejects it)
  });

  it.each(VERSIONS)('%s villager: window contents sent BEFORE open_window (vanilla order for merchants) are kept', (v) => {
    const { inv } = mk(v);
    inv.onWindowItems(3, [wire(3, 5), empty, empty, ...new Array(36).fill(empty)]);
    expect(inv.view().open!.type).toBe('unknown');
    inv.onOpenWindow(3, 'minecraft:villager', 'ProbeTrader', 3, null);
    const o = inv.view().open!;
    expect([o.type, o.title, o.synced, o.containerSlots, o.slots[0]?.id, o.slots[0]?.count]).toEqual(['minecraft:villager', 'ProbeTrader', true, 3, 3, 5]);
    // another window id is a new window as before: not synced until its contents arrive
    inv.onOpenWindow(4, 'minecraft:chest', 'C', 27, null);
    expect(inv.view().open!.synced).toBe(false);
  });

  it.each(VERSIONS)('%s button result is judged only after the full window that follows the rejected sync click', async (v) => {
    const { inv, sent } = mk(v);
    inv.onOpenWindow(5, 'minecraft:beacon', 'Beacon', 1, null);
    inv.onWindowItems(5, [wire(265), ...new Array(36).fill(empty)]);
    inv.onWindowProperty(5, 0, 1);
    const gen = inv.view().open!.gen;
    inv.guiButton({ windowId: 5, gen, button: 10, source: 'manual' });
    const p = inv.buttonClick({ windowId: 5, gen, button: 30, source: 'manual' }, () => null, () => inv.sendBeaconConfirm());
    const sync = sent.filter(([n]) => n === 'window_click').at(-1)![1];
    // like the vanilla server: MC|Beacon takes the payment without a slot update; the sync click is rejected and
    // only then the whole window follows (real 1.7.10 server)
    inv.onTransaction(5, sync.action, false);
    inv.onWindowItems(5, new Array(37).fill(empty));
    expect(await p).toMatchObject({ status: 'done' });
  });

  it.each(VERSIONS)('%s beacon: effect choice stays local, confirm sends MC|Beacon (primary, secondary), not enchant_item', async (v) => {
    const { inv, sent, payloads } = mk(v);
    inv.onOpenWindow(5, 'minecraft:beacon', 'Beacon', 1, null);
    inv.onWindowItems(5, new Array(37).fill(empty));
    inv.onWindowProperty(5, 0, 4);
    inv.onWindowProperty(5, 1, 0);
    inv.onWindowProperty(5, 2, 0);
    const gen = inv.view().open!.gen;
    const press = (button: number) => inv.guiButton({ windowId: 5, gen, button, source: 'manual' });
    expect(press(20)!.reason).toBe('先选主效果');
    expect(press(12)!.status).toBe('done'); // resistance
    expect(press(21)!.status).toBe('done'); // level II = secondary resistance
    expect(press(30)).toBeNull(); // confirm is a slot transaction (buttonClick)
    expect(payloads()).toEqual([]);
    expect(inv.machineView()!.buttons.find((b) => b.id === 30)!.reason).toContain('付款');
    inv.onSetSlot(5, 0, wire(265));
    expect(inv.machineView()!.buttons.find((b) => b.id === 30)!.enabled).toBe(true);
    vi.useFakeTimers();
    try {
      const p = inv.buttonClick({ windowId: 5, gen, button: 30, source: 'manual' }, () => null, () => inv.sendBeaconConfirm());
      expect(payloads()).toEqual([['MC|Beacon', '0000000b0000000b']]);
      expect(sent.some(([n]) => n === 'enchant_item')).toBe(false);
      await vi.runAllTimersAsync();
      expect((await p).status).not.toBe('done'); // no server here: the payment slot never changed
    } finally {
      vi.useRealTimers();
    }
  });
});
