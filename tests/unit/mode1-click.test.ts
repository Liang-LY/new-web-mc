import { describe, expect, it } from 'vitest';
import { Inventory } from '../../src/server/inventory/inventory';

function makeInv() {
  const sent: { name: string; data: Record<string, unknown> }[] = [];
  const inv = new Inventory(
    (name, data) => sent.push({ name, data }),
    () => 64,
    (id) => `item_${id}`,
    '1.12.2',
  );
  inv.playerSynced = true;
  inv.player[9] = { id: 1, count: 16, damage: 0, nbt: null, nbtHash: null };
  inv.player[0] = { id: 5, count: 4, damage: 0, nbt: null, nbtHash: null };
  return { inv, sent };
}

describe('Phase 2: Safe mode:1 Shift-click', () => {
  it('refuses mode:1 on crafting output slots to prevent accidental batch craft drain', async () => {
    const { inv, sent } = makeInv();
    const res = await inv.click({ windowId: 0, gen: inv.playerGen, slot: 0, button: 0, mode: 1, source: 'task' });
    expect(res.status).toBe('rejected');
    expect(res.reason).toMatch(/合成输出槽/);
    expect(sent).toHaveLength(0);

    inv.onOpenWindow(2, 'minecraft:crafting_table', 'Bench', 10, { x: 1, y: 6, z: 1 });
    inv.onWindowItems(2, [
      { blockId: 5, itemCount: 4, itemDamage: 0 },
      ...new Array(45).fill({ blockId: -1 }),
    ]);
    const res2 = await inv.click({ windowId: 2, gen: inv.open!.gen, slot: 0, button: 0, mode: 1, source: 'task' });
    expect(res2.status).toBe('rejected');
    expect(res2.reason).toMatch(/合成输出槽/);
  });

  it('sends honest clickedItem for mode:1, skips prediction, and signals reopen fallback when allowResyncClick=false', async () => {
    const { inv, sent } = makeInv();
    inv.allowResyncClick = false;
    inv.onOpenWindow(3, 'fml:ic2:0', 'Machine', 3, { x: 2, y: 6, z: 2 });
    const items = new Array(3 + 36).fill({ blockId: -1 });
    items[3] = { blockId: 4, itemCount: 8, itemDamage: 0 };
    inv.onWindowItems(3, items);

    const txPromise = inv.click({ windowId: 3, gen: inv.open!.gen, slot: 3, button: 0, mode: 1, source: 'task' });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.data.mode).toBe(1);
    expect((sent[0]!.data.item as { blockId: number; itemCount: number }).blockId).toBe(4);
    expect((sent[0]!.data.item as { itemCount: number }).itemCount).toBe(8);

    // Server accepts click; no forged resync click sent when allowResyncClick=false
    inv.onTransaction(3, sent[0]!.data.action as number, true);
    const res = await txPromise;
    expect(res.status).toBe('done');
    expect(res.needsReopenResync).toBe(true);
    expect(sent).toHaveLength(1);
  });

  it('treats mode:1 transaction rejection followed by window_items showing moved slot as done, and unchanged slot as rejected', async () => {
    const { inv, sent } = makeInv();
    inv.onOpenWindow(4, 'minecraft:furnace', 'Furnace', 3, { x: 2, y: 6, z: 2 });
    const items = new Array(3 + 36).fill({ blockId: -1 });
    items[3] = { blockId: 12, itemCount: 7, itemDamage: 0 };
    inv.onWindowItems(4, items);

    // Case 1: server moves sand into furnace slot 0, rejects tx mismatch, then sends window_items reflecting move
    const p1 = inv.click({ windowId: 4, gen: inv.open!.gen, slot: 3, button: 0, mode: 1, source: 'task' });
    inv.onTransaction(4, sent[0]!.data.action as number, false);
    const afterMoved = new Array(3 + 36).fill({ blockId: -1 });
    afterMoved[0] = { blockId: 12, itemCount: 7, itemDamage: 0 };
    inv.onWindowItems(4, afterMoved);
    const r1 = await p1;
    expect(r1.status).toBe('done');
    expect(inv.isReady().ok).toBe(true);

    // Case 2: destination full -> slot 3 unchanged in window_items -> rejected
    const fullItems = new Array(3 + 36).fill({ blockId: -1 });
    fullItems[0] = { blockId: 12, itemCount: 7, itemDamage: 0 };
    fullItems[4] = { blockId: 4, itemCount: 5, itemDamage: 0 };
    inv.onWindowItems(4, fullItems);
    const p2 = inv.click({ windowId: 4, gen: inv.open!.gen, slot: 4, button: 0, mode: 1, source: 'task' });
    inv.onTransaction(4, sent.at(-1)!.data.action as number, false);
    inv.onWindowItems(4, fullItems);
    const r2 = await p2;
    expect(r2.status).toBe('rejected');
  });

  it('clears cursor cleanly on closeWindow and onCloseWindow without leaving ghost items', async () => {
    const { inv, sent } = makeInv();
    inv.allowResyncClick = false;
    inv.onOpenWindow(5, 'minecraft:chest', 'Chest', 27, { x: 1, y: 6, z: 1 });
    const items = new Array(27 + 36).fill({ blockId: -1 });
    items[27] = { blockId: 4, itemCount: 16, itemDamage: 0 };
    inv.onWindowItems(5, items);

    const pick = inv.click({ windowId: 5, gen: inv.open!.gen, slot: 27, button: 0, mode: 0, source: 'task' });
    inv.onTransaction(5, sent[0]!.data.action as number, true);
    await pick;
    expect(inv.cursor).toMatchObject({ id: 4, count: 16 });

    inv.closeWindow();
    expect(inv.cursor).toBeNull();
    expect(inv.cursorKnown).toBe(true);

    inv.onOpenWindow(6, 'minecraft:chest', 'Chest', 27, { x: 1, y: 6, z: 1 });
    inv.onWindowItems(6, items);
    const pick2 = inv.click({ windowId: 6, gen: inv.open!.gen, slot: 27, button: 0, mode: 0, source: 'task' });
    inv.onTransaction(6, sent.at(-1)!.data.action as number, true);
    await pick2;
    expect(inv.cursor).toMatchObject({ id: 4, count: 16 });
    inv.onCloseWindow(6);
    expect(inv.cursor).toBeNull();
    expect(inv.cursorKnown).toBe(true);
  });
});
