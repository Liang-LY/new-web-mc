// Round 31 item 5: armor slots, worn armor / held items of player models, third-person camera helpers, entity-rendered
// item icons and manual mod item icons. Evidence class: OFFLINE unit tests (no Minecraft server).
import { describe, expect, it } from 'vitest';
import { PNG } from 'pngjs';
import { armorSlotFor, armorTexture } from '../../src/shared/armor';
import { Inventory, PLAYER_SLOTS } from '../../src/server/inventory/inventory';
import type { WireSlot } from '../../src/server/inventory/slots';
import { nextF5, playerView, thirdPersonDist, shouldGuardUnload, clampViewPitch } from '../../src/web/three/controls';
import { rankTextures } from '../../src/shared/looks';
import { ItemIcons } from '../../src/server/resources/itemIcons';
import type { ResourceStore } from '../../src/server/resources/appearance';
import { clientMessage } from '../../src/shared/messages';

describe('armor slots of the player window', () => {
  it('vanilla pieces, pumpkin, skulls and the 1.12.2 elytra go to their slot; other vanilla items never; mod items by name', () => {
    expect(armorSlotFor('iron_helmet')).toBe(5);
    expect(armorSlotFor('minecraft:diamond_chestplate')).toBe(6);
    expect(armorSlotFor('golden_leggings')).toBe(7);
    expect(armorSlotFor('leather_boots')).toBe(8);
    expect(armorSlotFor('chainmail_boots', '1.7.10')).toBe(8);
    expect(armorSlotFor('pumpkin')).toBe(5);
    expect(armorSlotFor('skull')).toBe(5);
    expect(armorSlotFor('elytra', '1.12.2')).toBe(6);
    expect(armorSlotFor('elytra', '1.7.10')).toBeNull();
    expect(armorSlotFor('stone')).toBeNull();
    expect(armorSlotFor('lit_pumpkin')).toBeNull(); // jack o'lantern cannot be worn
    expect(armorSlotFor('wooden_helmet')).toBeNull(); // not a vanilla material
    expect(armorSlotFor('thaumcraft:ItemHelmetThaumium')).toBe(5);
    expect(armorSlotFor('somemod:robe_boots')).toBe(8);
    expect(armorSlotFor('chisel:chisel')).toBeUndefined();
    expect(armorSlotFor('somemod:bootstrap_tool')).toBeUndefined(); // "boots" only as a whole piece name at the start
    expect(armorSlotFor('somemod:helmet_stand')).toBe(5); // (a name heuristic: only a prediction, the server decides)
    expect(armorSlotFor(undefined)).toBeUndefined();
  });

  it('armor textures: material layer 1, leggings layer 2, golden -> gold, undyed leather tinted', () => {
    expect(armorTexture('iron_helmet')).toEqual({ tex: 'minecraft:models/armor/iron_layer_1', layer: 1 });
    expect(armorTexture('minecraft:golden_leggings')).toEqual({ tex: 'minecraft:models/armor/gold_layer_2', layer: 2 });
    expect(armorTexture('leather_boots')).toEqual({ tex: 'minecraft:models/armor/leather_layer_1', layer: 1, tint: 0xa06540 });
    expect(armorTexture('pumpkin')).toBeNull();
    expect(armorTexture('somemod:robe_boots')).toBeNull();
  });
});

const E: WireSlot = { blockId: -1 };
const it_ = (id: number, count: number, damage = 0): WireSlot => ({ blockId: id, itemCount: count, itemDamage: damage });
// ids: 306 iron helmet, 307 iron chestplate, 86 pumpkin, 4 cobblestone, 900 unknown mod item
const REG: Record<number, string> = { 306: 'iron_helmet', 307: 'iron_chestplate', 86: 'pumpkin', 4: 'cobblestone', 900: 'somemod:thing' };
function setup() {
  const sent: { name: string; data: any }[] = [];
  const inv = new Inventory((name, data) => sent.push({ name, data }), () => 64);
  inv.armorSlotOf = (id) => armorSlotFor(REG[id]);
  inv.armorLookOf = (id) => armorTexture(REG[id]);
  const player = new Array(PLAYER_SLOTS).fill(E);
  player[36] = it_(306, 1);
  player[37] = it_(86, 5);
  player[38] = it_(4, 16);
  player[39] = it_(900, 1);
  inv.onWindowItems(0, player);
  inv.onSetSlot(-1, -1, E);
  const clicks = () => sent.filter((s) => s.name === 'window_click');
  const click = async (slot: number, button: 0 | 1 = 0) => {
    const p = inv.click({ windowId: 0, gen: inv.playerGen, slot, button, mode: 0, source: 'manual' });
    inv.onTransaction(0, clicks().at(-1)!.data.action, true);
    return p;
  };
  return { inv, sent, clicks, click };
}

describe('equipping armor by clicks (prediction; the server decides)', () => {
  it('a helmet goes on the head slot and shows its armor look in the view', async () => {
    const t = setup();
    await t.click(36);
    expect(t.inv.cursor).toMatchObject({ id: 306 });
    await t.click(5);
    expect(t.inv.player[5]).toMatchObject({ id: 306, count: 1 });
    expect(t.inv.cursor).toBeNull();
    expect(t.inv.view().player.slots[5]).toMatchObject({ id: 306, armor: { tex: 'minecraft:models/armor/iron_layer_1', layer: 1 } });
    expect(t.inv.view().player.slots[36]).toBeNull();
  });

  it('a helmet is not predicted into the chest slot; a stack of pumpkins puts ONE on the head', async () => {
    const t = setup();
    await t.click(36);
    await t.click(6);
    expect(t.inv.player[6]).toBeNull();
    expect(t.inv.cursor).toMatchObject({ id: 306 });
    await t.click(36); // back
    await t.click(37);
    await t.click(5);
    expect(t.inv.player[5]).toMatchObject({ id: 86, count: 1 });
    expect(t.inv.cursor).toMatchObject({ id: 86, count: 4 });
  });

  it('cobblestone and unknown mod items are never predicted into armor slots (the click is still sent, resync shows the result)', async () => {
    const t = setup();
    await t.click(38);
    const n = t.clicks().length;
    await t.click(8);
    expect(t.clicks().length).toBe(n + 1);
    expect(t.inv.player[8]).toBeNull();
    expect(t.inv.cursor).toMatchObject({ id: 4, count: 16 });
  });

  it('creative mode: only the matching single piece may be set into an armor slot', async () => {
    const t = setup();
    const r1 = await t.inv.creativeSet(6, { id: 306, damage: 0, count: 1 }, 'manual');
    expect(r1).toMatchObject({ status: 'rejected' });
    const r2 = await t.inv.creativeSet(5, { id: 86, damage: 0, count: 2 }, 'manual');
    expect(r2).toMatchObject({ status: 'rejected' });
    const r3 = await t.inv.creativeSet(7, { id: 4, damage: 0, count: 1 }, 'manual');
    expect(r3).toMatchObject({ status: 'rejected' });
    expect(t.sent.filter((s) => s.name === 'set_creative_slot')).toHaveLength(0);
    void t.inv.creativeSet(5, { id: 306, damage: 0, count: 1 }, 'manual');
    expect(t.sent.filter((s) => s.name === 'set_creative_slot').at(-1)?.data).toMatchObject({ slot: 5, item: { blockId: 306, itemCount: 1 } });
  });
});

describe('protocol', () => {
  it('the creative action accepts the armor slots 5..8 (the inventory checks the piece), still not the crafting grid', () => {
    const msg = (slot: number) => clientMessage.safeParse({ type: 'inv.creative', instanceId: 'inst_20bce4ae51', slot, item: { id: 306, damage: 0, count: 1 } }).success;
    expect([4, 5, 8, 9, 45, 46].map(msg)).toEqual([false, true, true, true, true, false]);
    const look = (meta: number | null) => clientMessage.safeParse({ type: 'resources.itemLooks.set', item: 'chisel:chisel', meta, tex: 'chisel:items/chisel_iron' }).success;
    expect([look(0), look(null), look(32767), look(32768), look(-1)]).toEqual([true, true, true, false, false]);
    expect(clientMessage.safeParse({ type: 'resources.itemLooks.set', item: 'chisel:chisel', meta: 0, tex: 'Not A Key' }).success).toBe(false);
  });
});

describe('camera views', () => {
  it('clamps pitch before the vertical lookAt singularity', () => {
    expect(clampViewPitch(90)).toBe(89);
    expect(clampViewPitch(-90)).toBe(-89);
    expect(clampViewPitch(120)).toBe(89);
    expect(clampViewPitch(-120)).toBe(-89);
    expect(clampViewPitch(35)).toBe(35);
  });
  it('F5 cycles first -> behind -> in front -> first; the free camera returns to first person', () => {
    expect(nextF5('first')).toBe('third');
    expect(nextF5('third')).toBe('front');
    expect(nextF5('front')).toBe('first');
    expect(nextF5('free')).toBe('first');
    expect(playerView('third')).toBe(true);
    expect(playerView('front')).toBe(true);
    expect(playerView('free')).toBe(false);
    expect(shouldGuardUnload({ owner: false, camMode: 'third' })).toBe(false);
  });
  it('third-person distance: 4 blocks, pulled in before a block, never inside the head', () => {
    expect(thirdPersonDist(null)).toBe(4);
    expect(thirdPersonDist(10)).toBe(4);
    expect(thirdPersonDist(2)).toBeCloseTo(1.7);
    expect(thirdPersonDist(0.1)).toBe(0.6);
  });
});

describe('item icons drawn from entity textures and manual mod item icons', () => {
  const png = (w: number, h: number, fill: (x: number, y: number) => [number, number, number, number]) => {
    const p = new PNG({ width: w, height: h });
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const c = fill(x, y); p.data.set(c, (y * w + x) * 4); }
    return PNG.sync.write(p);
  };
  const tile = (rgba: [number, number, number, number]) => { const t = new Uint8Array(16 * 16 * 4); for (let i = 0; i < 256; i++) t.set(rgba, i * 4); return t; };
  const store = (): ResourceStore => ({
    textures: new Map([['somemod:items/thing', tile([10, 200, 30, 255])], ['somemod:items/other_thing', tile([1, 2, 3, 255])]]),
    blockstates: new Map(), models: new Map(),
    gui: new Map([
      // creeper texture: head front (8..16, 8..16) green, the (unused) hat area transparent, everything else grey
      ['minecraft:entity/creeper/creeper', png(64, 32, (x, y) => (x >= 8 && x < 16 && y >= 8 && y < 16 ? [0, 255, 0, 255] : x >= 32 && y < 16 ? [0, 0, 0, 0] : [90, 90, 90, 255]))],
      ['minecraft:entity/banner_base', png(64, 64, () => [255, 255, 255, 255])],
      ['minecraft:entity/shield_base_nopattern', png(64, 64, () => [120, 80, 40, 255])],
      ['minecraft:entity/shulker/shulker_red', png(64, 64, () => [200, 30, 30, 255])],
    ]),
  } as unknown as ResourceStore);
  const pixels = (b: Buffer | null) => { const p = PNG.sync.read(b!); return p; };

  it('skull, banner (tinted with its base colour), shield and shulker box get icons; the dragon head (5) does not', () => {
    const icons = new ItemIcons(store(), null);
    const skull = icons.icon('skull', 4);
    expect(skull).toMatch(/^e:skull:minecraft:entity\/creeper\/creeper/);
    const sp = pixels(icons.render(skull!));
    let green = 0;
    for (let i = 0; i < sp.data.length; i += 4) if (sp.data[i + 1]! > 150 && sp.data[i]! < 80 && sp.data[i + 3]! > 0) green++;
    expect(green).toBeGreaterThan(20); // the creeper face is visible on the front face
    expect(icons.icon('skull', 5)).toBeNull();
    expect(icons.icon('skull', 0)).toBeNull(); // skeleton texture not imported
    const banner = icons.icon('banner', 1); // red
    const bp = pixels(icons.render(banner!));
    const mid = (16 * 32 + 16) * 4;
    expect([bp.data[mid], bp.data[mid + 1], bp.data[mid + 2]]).toEqual([0xb0, 0x2e, 0x26]);
    expect(icons.icon('banner', 11)).not.toBe(banner); // another colour, another icon
    expect(icons.icon('shield', 0)).toMatch(/^e:shield:/);
    expect(icons.render(icons.icon('shield', 0)!)).not.toBeNull();
    expect(icons.icon('red_shulker_box', 0)).toMatch(/^e:shulker:minecraft:entity\/shulker\/shulker_red/);
    expect(icons.icon('blue_shulker_box', 0)).toBeNull();
  });

  it('a manual icon wins for that damage value; a null entry covers the other damage values; missing textures are ignored', () => {
    const manual = [{ item: 'somemod:thing', meta: 3, tex: 'somemod:items/other_thing' }, { item: 'somemod:thing', meta: null, tex: 'somemod:items/thing' }, { item: 'somemod:gone', meta: null, tex: 'somemod:items/none' }];
    const icons = new ItemIcons(store(), null, null, manual);
    expect(icons.icon('somemod:thing', 3)).toBe('f:somemod:items/other_thing');
    expect(icons.icon('somemod:thing', 0)).toBe('f:somemod:items/thing');
    expect(icons.icon('somemod:gone', 0)).toBeNull();
    expect(new ItemIcons(store(), null).icon('somemod:thing', 3)).toBe('f:somemod:items/thing'); // own name matches the texture anyway
  });

  it('texture suggestions for an item: same mod and words of its name first', () => {
    const keys = ['chisel:items/chisel_iron', 'chisel:items/chisel_diamond', 'othermod:items/iron_chisel', 'chisel:items/ball_o_moss'];
    const r = rankTextures('chisel:chisel', 'Iron Chisel', keys);
    expect(r[0]).toBe('chisel:items/chisel_iron');
    expect(r).toContain('chisel:items/chisel_diamond');
    expect(r.indexOf('othermod:items/iron_chisel')).toBeGreaterThan(r.indexOf('chisel:items/chisel_diamond'));
  });
});
