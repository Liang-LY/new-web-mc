import { describe, expect, it } from 'vitest';
import { Inventory } from '../../src/server/inventory/inventory.js';
import { describeMachine, enchantName } from '../../src/server/inventory/machines.js';
import { fromWire, itemDurability, toWire, type FlattenedWireSlot } from '../../src/server/inventory/slots.js';

describe('1.20.1 inventory, flattened slots, stateId transactions & machines', () => {
  it('encodes and decodes 1.20.1 flattened wire slots with NBT Damage durability', () => {
    expect(fromWire({ present: false }, 'flattened')).toBeNull();
    expect(toWire(null, 'flattened')).toEqual({ present: false });

    const wire = {
      present: true,
      itemId: 799,
      itemCount: 1,
      nbtData: { type: 'compound', name: '', value: { Damage: { type: 'int', value: 61 } } },
    };
    const slot = fromWire(wire, 'flattened')!;
    expect(slot.id).toBe(799);
    expect(slot.count).toBe(1);
    expect(slot.damage).toBe(61);
    expect(itemDurability(slot, { name: 'minecraft:diamond_pickaxe', maxDurability: 1561 }, '1.20.1')).toEqual({
      remaining: 1500,
      max: 1561,
    });

    const round = toWire({ id: 799, count: 1, damage: 12, nbt: null, nbtHash: null }, 'flattened');
    expect(round).toEqual({
      present: true,
      itemId: 799,
      itemCount: 1,
      nbtData: { type: 'compound', name: '', value: { Damage: { type: 'int', value: 12 } } },
    });
  });

  it('tracks stateId, sends changedSlots + cursorItem, and handles native GUI packets and resyncs', async () => {
    const sent: { name: string; data: Record<string, unknown> }[] = [];
    const inv = new Inventory(
      (name, data) => sent.push({ name, data }),
      () => 64,
      (id) => `item#${id}`,
      '1.20.1',
    );
    inv.settleMs = 0;

    // Initial window_items(0) with stateId = 5
    const items: FlattenedWireSlot[] = Array.from({ length: 46 }, () => ({ present: false }));
    items[9] = { present: true, itemId: 1, itemCount: 8 };
    inv.onWindowItems(0, items, 5, { present: false });
    expect(inv.playerStateId).toBe(5);
    expect(inv.player[9]?.id).toBe(1);

    // Click slot 9 (pickup 8 items)
    const pClick = inv.click({ windowId: 0, gen: inv.playerGen, slot: 9, button: 0, mode: 0, source: 'task' });
    const clickPkt = sent.find((x) => x.name === 'window_click')!;
    expect(clickPkt).toBeDefined();
    expect(clickPkt.data.stateId).toBe(5);
    expect(clickPkt.data.changedSlots).toEqual([{ location: 9, item: { present: false } }]);
    expect(clickPkt.data.cursorItem).toEqual({ present: true, itemId: 1, itemCount: 8 });
    const res = await pClick;
    expect(res.status).toBe('done');
    expect(inv.cursor?.id).toBe(1);
    expect(inv.player[9]).toBeNull();

    // Native name_item in anvil (50 char cap in 1.20.1)
    inv.onOpenWindow(2, 'minecraft:anvil', 'Repair & Name', 3, null);
    inv.onWindowItems(2, [
      { present: true, itemId: 799, itemCount: 1 },
      { present: false },
      { present: false },
      ...Array.from({ length: 36 }, () => ({ present: false })),
    ], 1, { present: false });
    const longName = 'A'.repeat(60);
    const rename = inv.renameItem({ windowId: 2, gen: inv.open!.gen, name: longName });
    expect(rename.status).toBe('done');
    const namePkt = sent.filter((x) => x.name === 'name_item').at(-1);
    expect(namePkt?.data.name).toBe('A'.repeat(50));

    // Forced resync sends mismatched stateId & safe mode=5/slot=-999, completes when window_items arrives
    const resyncPromise = inv.requestResync();
    const resyncPkt = sent.filter((x) => x.name === 'window_click').at(-1)!;
    expect(resyncPkt.data.stateId).toBe(-1);
    expect(resyncPkt.data.mode).toBe(5);
    expect(resyncPkt.data.slot).toBe(-999);
    inv.onWindowItems(2, Array.from({ length: 39 }, () => ({ present: false })), 9, { present: false });
    expect((await resyncPromise).status).toBe('done');
  });

  it('recognizes 1.20.1 blast_furnace, smoker, and barrel machine layouts', () => {
    const props = new Map<number, number>([[0, 100], [1, 200], [2, 50], [3, 100]]);
    const bf = describeMachine('minecraft:blast_furnace', { props, mod: null }, {
      slots: [null, null, null],
      itemReg: () => 'minecraft:iron_ore',
      blockReg: 'minecraft:blast_furnace',
      xpLevel: 0,
      creative: false,
    }, '1.20.1');
    expect(bf.layout?.id).toBe('minecraft:blast_furnace');
    expect(bf.gauges.length).toBe(2);

    const barrel = describeMachine('minecraft:barrel', { props: new Map(), mod: null }, {
      slots: new Array(27).fill(null),
      itemReg: () => 'minecraft:air',
      blockReg: 'minecraft:barrel',
      xpLevel: 0,
      creative: false,
    }, '1.20.1');
    expect(barrel.layout?.id).toBe('minecraft:barrel');
  });

  it('resolves 1.20.1 enchantment clue IDs separately from 1.12.2 IDs', () => {
    expect(enchantName(13, '1.20.1')).toBe('锋利');
    expect(enchantName(20, '1.20.1')).toBe('效率');
    expect(enchantName(37, '1.20.1')).toBe('经验修补');
    expect(enchantName(16, '1.12.2')).toBe('锋利');
    expect(enchantName(32, '1.12.2')).toBe('效率');
    expect(enchantName(70, '1.12.2')).toBe('经验修补');
  });

  it('marks stateId mode=0 click as rejected if server window_items reverts the predicted slots', async () => {
    const inv = new Inventory(() => {}, () => 64, (id) => `item#${id}`, '1.20.1');
    inv.settleMs = 0;
    const init: FlattenedWireSlot[] = Array.from({ length: 46 }, () => ({ present: false }));
    init[9] = { present: true, itemId: 1, itemCount: 4 };
    inv.onWindowItems(0, init, 1, { present: false });

    const pClick = inv.click({ windowId: 0, gen: inv.playerGen, slot: 9, button: 0, mode: 0, source: 'task' });
    // Simulate server rejecting & reverting slot 9 back to 4 items via window_items
    inv.onWindowItems(0, init, 2, { present: false });
    const res = await pClick;
    expect(res.status).toBe('rejected');
    expect(inv.player[9]?.count).toBe(4);
    expect(inv.cursor).toBeNull();
  });
});
