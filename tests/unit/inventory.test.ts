import { describe, expect, it, beforeEach, vi } from 'vitest';
import { Instance } from '../../src/server/instance/instance';
import { Inventory, PLAYER_SLOTS } from '../../src/server/inventory/inventory';
import type { WireSlot } from '../../src/server/inventory/slots';

const E: WireSlot = { blockId: -1 };
const it_ = (id: number, count: number, damage = 0): WireSlot => ({ blockId: id, itemCount: count, itemDamage: damage });
type Sent = { name: string; data: any };

function setup() {
  const sent: Sent[] = [];
  const inv = new Inventory((name, data) => sent.push({ name, data }), () => 64);
  const player = new Array(PLAYER_SLOTS).fill(E);
  player[36] = it_(4, 16);
  inv.onWindowItems(0, player);
  inv.onSetSlot(-1, -1, E);
  return { inv, sent, clicks: () => sent.filter((s) => s.name === 'window_click') };
}
const chestItems = (container: WireSlot[], playerMain: WireSlot[] = []) => {
  const c = new Array(27).fill(E).map((x, i) => container[i] ?? x);
  const p = new Array(36).fill(E).map((x, i) => playerMain[i] ?? x);
  return [...c, ...p];
};

it.each(['1.7.10', '1.12.2'] as const)('reports verified item durability in %s inventory updates', (mcVersion) => {
  const instance = new Instance({
    id: 'durability', name: 'Durability', host: '127.0.0.1', port: 25565, username: 'Bot_D',
    mcVersion, auth: 'offline', adapter: 'forge', autoReconnect: false, reconnectMaxAttempts: 0,
    reconnectBaseDelaySec: 1, viewDistance: 4, simulator: true,
  });
  instance.items.setForgeItems(new Map([
    [9100, 'minecraft:iron_pickaxe'], [257, 'testmod:variant'], [9101, 'TConstruct:pickaxe'],
  ]));
  const compound = (value: object) => ({ type: 'compound', name: '', value });
  const int = (value: number) => ({ type: 'int', value });
  const modTag = mcVersion === '1.7.10'
    ? { InfiTool: compound({ TotalDurability: int(600), Damage: int(80) }) }
    : { Stats: compound({ Durability: int(600) }) };
  const player = new Array(mcVersion === '1.7.10' ? 45 : PLAYER_SLOTS).fill(E);
  player[36] = it_(9100, 1, 150);
  player[37] = { ...it_(257, 1, 3), nbtData: compound(modTag) };
  player[38] = { ...it_(9101, 1, mcVersion === '1.7.10' ? 13 : 80), nbtData: compound(modTag) };
  player[39] = { ...it_(9100, 1), nbtData: compound({ Unbreakable: { type: 'byte', value: 1 } }) };
  instance.inv.onWindowItems(0, player);
  const slots = instance.inv.view().player.slots;
  expect(slots[36]?.durability).toEqual({ remaining: 100, max: 250 });
  expect(slots[37]?.durability).toBeUndefined();
  expect(slots[38]?.durability).toEqual({ remaining: 520, max: 600 });
  expect(slots[39]?.durability).toBeUndefined();
  instance.inv.onSetSlot(0, 36, it_(9100, 1, 248));
  expect(instance.inv.view().player.slots[36]?.durability).toEqual({ remaining: 2, max: 250 });
});

describe('inventory transactions', () => {
  let t: ReturnType<typeof setup>;
  beforeEach(() => { t = setup(); });

  it('counts room in matching stacks even when the backpack has no empty slots', () => {
    const player = new Array(PLAYER_SLOTS).fill(E);
    player.fill(it_(1, 64), 9, 45);
    player[36] = it_(4, 63);
    t.inv.onWindowItems(0, player);
    const cobble = { id: 4, damage: 0, nbtHash: null };
    expect(t.inv.freePlayerSlots()).toBe(0);
    expect(t.inv.playerItemSpace(cobble)).toBe(1);
    t.inv.onSetSlot(0, 36, it_(4, 64));
    expect(t.inv.playerItemSpace(cobble)).toBe(0);
  });

  it('unsynced inventory is reported as unsynced, never as empty-and-ready', () => {
    const inv = new Inventory(() => {}, () => 64);
    expect(inv.view().player.synced).toBe(false);
    expect(inv.isReady().ok).toBe(false);
  });

  it('click sends the PRE-click slot contents and only applies after accept', async () => {
    const p = t.inv.click({ windowId: 0, gen: t.inv.playerGen, slot: 36, button: 0, mode: 0, source: 'manual' });
    const c = t.clicks()[0]!;
    expect(c.data).toMatchObject({ windowId: 0, slot: 36, mouseButton: 0, mode: 0, item: { blockId: 4, itemCount: 16 } });
    // not applied before confirmation
    expect(t.inv.player[36]?.count).toBe(16);
    expect(t.inv.view().lastTx.at(-1)!.status).toBe('pending');
    t.inv.onTransaction(0, c.data.action, true);
    expect(await p).toMatchObject({ status: 'done' });
    expect(t.inv.player[36]).toBeNull();
    expect(t.inv.cursor).toMatchObject({ id: 4, count: 16 });
  });

  it('set_slot updates that arrive while a click is in flight are kept (only the clicked slot + cursor take the prediction)', async () => {
    // furnace: 0 = input, 1 = fuel, 2 = output. Server state before the click: output already has 2 ingots.
    const furnace = (c: WireSlot[]) => [...c, ...new Array(36).fill(E)];
    t.inv.onOpenWindow(5, 'minecraft:furnace', 'Furnace', 3, { x: 3, y: 6, z: 3 });
    const main = new Array(36).fill(E); main[27] = it_(15, 3); // hotbar slot 0 (= window slot 3 + 27) holds 3 iron ore
    t.inv.onWindowItems(5, [E, E, it_(265, 2), ...main]);
    const g = t.inv.open!.gen;
    // pick up the 3 ore, then put 1 into the input slot (right click)
    let p = t.inv.click({ windowId: 5, gen: g, slot: 30, button: 0, mode: 0, source: 'task' });
    t.inv.onTransaction(5, t.clicks().at(-1)!.data.action, true);
    await p;
    p = t.inv.click({ windowId: 5, gen: g, slot: 0, button: 1, mode: 0, source: 'task' });
    // BEFORE the confirmation arrives the machine finishes an ingot from an earlier input and a mob drop is
    // picked up into the player inventory: the server reports both with set_slot
    t.inv.onSetSlot(5, 2, it_(265, 3));
    t.inv.onSetSlot(5, 3 + 5, it_(4, 1)); // window slot 8 -> player main slot 14
    t.inv.onTransaction(5, t.clicks().at(-1)!.data.action, true);
    expect(await p).toMatchObject({ status: 'done' });
    expect(t.inv.open!.slots[0]).toMatchObject({ id: 15, count: 1 }); // prediction for the clicked slot
    expect(t.inv.cursor).toMatchObject({ id: 15, count: 2 });            // prediction for the cursor
    expect(t.inv.open!.slots[2]).toMatchObject({ id: 265, count: 3 });  // server update kept (was reverted to 2)
    expect(t.inv.player[14]).toMatchObject({ id: 4, count: 1 });        // server update kept (was reverted to empty)
  });

  it('real 1.12.2 server: a slot change swallowed by an accepted click is fetched by ONE settle resync; decisions wait for it', async () => {
    // Observed on Forge 14.23.5.2860: the furnace ignited (coal 8 -> 7) between two clicks; the accepted second
    // click ran detectAndSendChanges with isChangingQuantityOnly=true, so coal=7 was never sent to the clicker.
    t.inv.settleMs = 20;
    t.inv.onOpenWindow(5, 'minecraft:furnace', 'Furnace', 3, { x: 3, y: 6, z: 3 });
    const main = new Array(36).fill(E); main[27] = it_(15, 3); // window slot 30 = hotbar 0: 3 iron ore
    t.inv.onWindowItems(5, [E, it_(263, 8), E, ...main]);
    const g = t.inv.open!.gen;
    let p = t.inv.click({ windowId: 5, gen: g, slot: 30, button: 0, mode: 0, source: 'task' });
    t.inv.onTransaction(5, t.clicks().at(-1)!.data.action, true);
    await p;
    p = t.inv.click({ windowId: 5, gen: g, slot: 0, button: 0, mode: 0, source: 'task' });
    t.inv.onTransaction(5, t.clicks().at(-1)!.data.action, true);
    expect(await p).toMatchObject({ status: 'done' });
    expect(t.inv.open!.slots[1]).toMatchObject({ id: 263, count: 8 }); // stale, exactly like the real client
    expect(t.inv.hasPending()).toBe(true); // runner.waitInvReady() blocks until the settle has run
    const before = t.clicks().length;
    await new Promise((r) => setTimeout(r, 60));
    const rs = t.clicks().slice(before);
    expect(rs).toHaveLength(1); // debounced: one resync after the burst, not one per click
    expect(rs[0]!.data).toMatchObject({ windowId: 5, slot: -999, mode: 5 });
    // the server rejects the no-op and sends the authoritative contents + cursor
    t.inv.onTransaction(5, rs[0]!.data.action, false);
    t.inv.onWindowItems(5, [it_(15, 3), it_(263, 7), E, ...new Array(36).fill(E)]);
    t.inv.onSetSlot(-1, -1, E);
    expect(t.inv.hasPending()).toBe(false);
    expect(t.inv.isReady().ok).toBe(true);
    expect(t.inv.open!.slots[1]).toMatchObject({ id: 263, count: 7 });
    expect(t.sent.filter((x) => x.name === 'transaction').at(-1)!.data).toMatchObject({ windowId: 5, accepted: true }); // ack
  });

  it('closing the window while a settle is due verifies the player inventory (window 0) instead', async () => {
    t.inv.settleMs = 20;
    t.inv.onOpenWindow(7, 'minecraft:chest', 'Chest', 27, { x: 1, y: 6, z: 1 });
    t.inv.onWindowItems(7, chestItems([it_(1, 5)]));
    const p = t.inv.click({ windowId: 7, gen: t.inv.open!.gen, slot: 0, button: 0, mode: 0, source: 'manual' });
    t.inv.onTransaction(7, t.clicks().at(-1)!.data.action, true);
    await p;
    t.inv.closeWindow();
    expect(t.inv.hasPending()).toBe(true);
    await new Promise((r) => setTimeout(r, 60));
    expect(t.clicks().at(-1)!.data).toMatchObject({ windowId: 0, slot: -999, mode: 5 });
  });

  it('right click splits (half to cursor, rounded up)', async () => {
    const p = t.inv.click({ windowId: 0, gen: t.inv.playerGen, slot: 36, button: 1, mode: 0, source: 'manual' });
    t.inv.onTransaction(0, t.clicks()[0]!.data.action, true);
    await p;
    expect(t.inv.cursor?.count).toBe(8);
    expect(t.inv.player[36]?.count).toBe(8);
  });

  it('rejection: acks the server, marks resync + cursor unknown, never applies the prediction', async () => {
    const p = t.inv.click({ windowId: 0, gen: t.inv.playerGen, slot: 36, button: 0, mode: 0, source: 'task' });
    t.inv.onTransaction(0, t.clicks()[0]!.data.action, false);
    expect(await p).toMatchObject({ status: 'rejected' });
    expect(t.sent.at(-1)).toMatchObject({ name: 'transaction', data: { accepted: true } });
    expect(t.inv.player[36]?.count).toBe(16);
    expect(t.inv.isReady().ok).toBe(false);
    // server then re-sends full contents + cursor -> ready again
    const player = new Array(PLAYER_SLOTS).fill(E); player[36] = it_(4, 16);
    t.inv.onWindowItems(0, player);
    t.inv.onSetSlot(-1, -1, E);
    expect(t.inv.isReady().ok).toBe(true);
  });

  it('missing confirmation -> result UNKNOWN (not done, not failed) and window needs resync', async () => {
    t.inv.txTimeoutMs = 30;
    const r = await t.inv.click({ windowId: 0, gen: t.inv.playerGen, slot: 36, button: 0, mode: 0, source: 'task' });
    expect(r.status).toBe('unknown');
    expect(t.inv.isReady().ok).toBe(false);
    expect(t.inv.player[36]?.count).toBe(16);
  });

  it('delayed confirmation within the timeout is still applied exactly once', async () => {
    t.inv.txTimeoutMs = 500;
    const p = t.inv.click({ windowId: 0, gen: t.inv.playerGen, slot: 36, button: 0, mode: 0, source: 'task' });
    await new Promise((r) => setTimeout(r, 150));
    const action = t.clicks()[0]!.data.action;
    t.inv.onTransaction(0, action, true);
    t.inv.onTransaction(0, action, true); // duplicate/late -> ignored
    expect((await p).status).toBe('done');
    expect(t.inv.cursor?.count).toBe(16);
  });

  it('only one click in flight; the second waits for the first confirmation', async () => {
    const p1 = t.inv.click({ windowId: 0, gen: t.inv.playerGen, slot: 36, button: 0, mode: 0, source: 'task' });
    const p2 = t.inv.click({ windowId: 0, gen: t.inv.playerGen, slot: 37, button: 0, mode: 0, source: 'task' });
    expect(t.clicks()).toHaveLength(1);
    t.inv.onTransaction(0, t.clicks()[0]!.data.action, true);
    await p1;
    await vi.waitFor(() => expect(t.clicks()).toHaveLength(2));
    expect(t.clicks()[1]!.data.item).toEqual({ blockId: -1 }); // slot 37 was empty before click 2
    t.inv.onTransaction(0, t.clicks()[1]!.data.action, true);
    await p2;
    expect(t.inv.player[37]).toMatchObject({ id: 4, count: 16 });
    expect(t.inv.cursor).toBeNull();
  });

  it('window ID reuse: a click prepared for an old window generation is refused', async () => {
    t.inv.onOpenWindow(1, 'minecraft:chest', 'Chest', 27, { x: 1, y: 2, z: 3 });
    t.inv.onWindowItems(1, chestItems([it_(15, 64)]));
    const oldGen = t.inv.open!.gen;
    t.inv.onCloseWindow(1);
    t.inv.onOpenWindow(1, 'minecraft:chest', 'Chest', 27, { x: 9, y: 9, z: 9 });
    t.inv.onWindowItems(1, chestItems([]));
    const r = await t.inv.click({ windowId: 1, gen: oldGen, slot: 0, button: 0, mode: 0, source: 'task' });
    expect(r.status).toBe('rejected');
    expect(r.reason).toContain('代次');
    expect(t.clicks()).toHaveLength(0);
  });

  it('confirmation arriving after the window changed resolves as UNKNOWN', async () => {
    t.inv.onOpenWindow(1, 'minecraft:chest', 'Chest', 27, null);
    t.inv.onWindowItems(1, chestItems([it_(15, 64)]));
    const p = t.inv.click({ windowId: 1, gen: t.inv.open!.gen, slot: 0, button: 0, mode: 0, source: 'task' });
    const action = t.clicks()[0]!.data.action;
    t.inv.onCloseWindow(1);
    t.inv.onTransaction(1, action, true);
    expect((await p).status).toBe('unknown');
  });

  it('set_slot for a stale window id is ignored', () => {
    t.inv.onOpenWindow(2, 'minecraft:chest', 'Chest', 27, null);
    t.inv.onWindowItems(2, chestItems([]));
    t.inv.onSetSlot(1, 0, it_(1, 64));
    expect(t.inv.open!.slots[0]).toBeNull();
    t.inv.onSetSlot(2, 0, it_(1, 64)); // partial update of the live window
    expect(t.inv.open!.slots[0]).toMatchObject({ id: 1, count: 64 });
  });

  it('malformed window_items: nothing applied, window shown as unsynced (not empty)', () => {
    const bad = new Array(PLAYER_SLOTS).fill(E); bad[10] = { blockId: 1, itemCount: 999 };
    expect(() => t.inv.onWindowItems(0, bad)).toThrow();
    expect(t.inv.player[36]?.count).toBe(16);
    const v = t.inv.view();
    expect(v.player.synced).toBe(false);
    expect(t.inv.isReady().ok).toBe(false);
  });

  it('disconnect while a click is pending -> UNKNOWN, inventory unsynced', async () => {
    const p = t.inv.click({ windowId: 0, gen: t.inv.playerGen, slot: 36, button: 0, mode: 0, source: 'task' });
    t.inv.reset('连接断开');
    expect((await p).status).toBe('unknown');
    expect(t.inv.view().player.synced).toBe(false);
    expect(t.inv.view().cursorKnown).toBe(false);
  });

  it('deposit: move 16 from hotbar to chest slot, no duplication; stale replay refused', async () => {
    t.inv.onOpenWindow(3, 'minecraft:chest', 'Chest', 27, null);
    const main = new Array(36).fill(E); main[27] = it_(4, 16); // hotbar 0 == window slot 27+27=54
    t.inv.onWindowItems(3, chestItems([], main));
    const gen = t.inv.open!.gen;
    const a = t.inv.click({ windowId: 3, gen, slot: 54, button: 0, mode: 0, source: 'task' });
    t.inv.onTransaction(3, t.clicks()[0]!.data.action, true); await a;
    const b = t.inv.click({ windowId: 3, gen, slot: 0, button: 0, mode: 0, source: 'task' });
    await vi.waitFor(() => expect(t.clicks()).toHaveLength(2));
    t.inv.onTransaction(3, t.clicks()[1]!.data.action, true); await b;
    const slots = t.inv.windowSlots(3);
    const total = slots.reduce((n, s) => n + (s?.id === 4 ? s.count : 0), 0) + (t.inv.cursor?.count ?? 0);
    expect(slots[0]).toMatchObject({ id: 4, count: 16 });
    expect(total).toBe(16);
    t.inv.onCloseWindow(3);
    const replay = await t.inv.click({ windowId: 3, gen, slot: 0, button: 0, mode: 0, source: 'task' });
    expect(replay.status).toBe('rejected');
  });

  it('merge into a partial stack respects max stack size', async () => {
    const player = new Array(PLAYER_SLOTS).fill(E); player[36] = it_(4, 40); player[37] = it_(4, 40);
    t.inv.onWindowItems(0, player);
    const g = t.inv.playerGen;
    const a = t.inv.click({ windowId: 0, gen: g, slot: 36, button: 0, mode: 0, source: 'manual' });
    t.inv.onTransaction(0, t.clicks()[0]!.data.action, true); await a;
    const b = t.inv.click({ windowId: 0, gen: g, slot: 37, button: 0, mode: 0, source: 'manual' });
    await vi.waitFor(() => expect(t.clicks()).toHaveLength(2));
    t.inv.onTransaction(0, t.clicks()[1]!.data.action, true); await b;
    expect(t.inv.player[37]?.count).toBe(64);
    expect(t.inv.cursor?.count).toBe(16);
  });

  it('clicks into window 0 while a container is open are refused', async () => {
    t.inv.onOpenWindow(1, 'minecraft:chest', 'Chest', 27, null);
    t.inv.onWindowItems(1, chestItems([]));
    const r = await t.inv.click({ windowId: 0, gen: t.inv.playerGen, slot: 36, button: 0, mode: 0, source: 'manual' });
    expect(r.status).toBe('rejected');
  });

  it('detects non-tail player inventory slices (e.g. AE2 Inscriber) without wiping player inventory on close', () => {
    // 43-slot container: [0..2] upgrades, [3..38] player[9..44], [39..42] machine slots
    const raw = new Array(43).fill(E);
    raw[3 + 27] = it_(4, 16); // matches player[36]
    raw[39] = it_(265, 5);    // machine input
    t.inv.onOpenWindow(9, 'fml:appliedenergistics2:625', 'Inscriber', 7, { x: 2, y: 6, z: 2 });
    t.inv.onWindowItems(9, raw);
    expect(t.inv.open!.playerStart).toBe(3);
    expect(t.inv.open!.playerStartConfirmed).toBe(true);
    expect(t.inv.open!.containerSlots).toBe(7);
    expect(t.inv.containerSlotIndices(9)).toEqual([0, 1, 2, 39, 40, 41, 42]);
    expect(t.inv.playerSlotIndices(9)[0]).toBe(3);
    expect(t.inv.playerSlotIndices(9)[35]).toBe(38);
    expect(t.inv.open!.slots[3]).toMatchObject({ id: 265, count: 5 });

    // set_slot at machine wire index 40 routes to container slots[4] (leaving player intact)
    t.inv.onSetSlot(9, 40, it_(331, 2));
    expect(t.inv.open!.slots[4]).toMatchObject({ id: 331, count: 2 });
    expect(t.inv.player[36]).toMatchObject({ id: 4, count: 16 });

    // closing non-standard container preserves pre-existing player inventory cleanly
    t.inv.closeWindow();
    expect(t.inv.player[36]).toMatchObject({ id: 4, count: 16 });
  });

  it('keeps playerStartConfirmed false and leaves player[9..44] intact when a container permutes player slots', () => {
    // 38-slot container (Research Table shape): [0..1] machine slots, [2..37] permuted player slots
    const raw = new Array(38).fill(E);
    raw[2 + 27] = E;          // pre-open player[36] missing from normal offset
    raw[2 + 30] = it_(4, 16); // moved to another index inside [2..37]
    t.inv.onOpenWindow(10, 'fml:thaumcraft:10', 'Research Table', 2, { x: 4, y: 6, z: 4 });
    t.inv.onWindowItems(10, raw);
    expect(t.inv.open!.playerStart).toBe(2);
    expect(t.inv.open!.playerStartConfirmed).toBe(false);
    // Original player inventory mirror must NOT be overwritten by permuted container slots
    expect(t.inv.player[36]).toMatchObject({ id: 4, count: 16 });
    expect(t.inv.player[39]).toBeNull();
  });

  it('records mod-private channel messages on type=unknown non-vanilla windows as well as fml windows', () => {
    t.inv.onOpenWindow(15, 'unknown', 'IC2 Generator', 2, { x: 1, y: 6, z: 1 });
    t.inv.onWindowItems(15, new Array(38).fill(E));
    expect(t.inv.onModMessage('ic2')).toBe(true);
    expect(t.inv.open!.machine.mod).toMatchObject({ channel: 'ic2', count: 1 });

    // Vanilla chest still ignores non-vanilla mod channel attachment unless non-trusted
    t.inv.onOpenWindow(16, 'minecraft:chest', 'Chest', 27, { x: 2, y: 6, z: 2 });
    t.inv.onWindowItems(16, chestItems([]));
    expect(t.inv.onModMessage('ic2')).toBe(false);
  });
});
