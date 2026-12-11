// Vanilla HUD values: attribute math, own-entity metadata/effects, eyes-in-water, and the icon layout rules of
// GuiIngameForge (hearts / armor / food / air). Evidence class: OFFLINE unit tests.
import { describe, expect, it } from 'vitest';
import { attributeValue, eyesInWater, PlayerStatsTracker } from '../../src/server/instance/stats';
import { buildLayers, type Layer } from '../../src/web/components/statusLayout';
import type { PlayerStats } from '../../src/shared/types';
import { flat, flatWorld, S } from './helpers';

const base: PlayerStats = {
  healthKnown: true, health: 20, maxHealth: 20, absorption: 0, food: 20, saturation: 5, air: 300, eyesInWater: false,
  armor: null, xpBar: 0, xpLevel: 0, xpTotal: 0, poison: false, wither: false, hunger: false, hardcore: false,
};
const layers = (o: Partial<PlayerStats>, tick = 1) => buildLayers({ ...base, ...o }, tick, () => 0);
const of = (ls: Layer[], prefix: string) => ls.filter((l) => l.alt.startsWith(prefix));

describe('attribute value (ModifiableAttributeInstance.computeValue)', () => {
  it('adds op0 to the base, then op1 on that sum, then op2 multiplies, clamped', () => {
    expect(attributeValue(0, [{ amount: 3, operation: 0 }, { amount: 8, operation: 0 }, { amount: 6, operation: 0 }, { amount: 3, operation: 0 }], 0, 30)).toBe(20); // diamond set
    expect(attributeValue(20, [{ amount: 4, operation: 0 }], 1, 1024)).toBe(24);
    expect(attributeValue(20, [{ amount: 0.5, operation: 1 }, { amount: 0.5, operation: 1 }], 1, 1024)).toBe(40);
    expect(attributeValue(20, [{ amount: 0.5, operation: 2 }, { amount: 1, operation: 2 }], 1, 1024)).toBe(60);
    expect(attributeValue(20, [{ amount: -100, operation: 0 }], 1, 1024)).toBe(1);
    expect(attributeValue(0, [{ amount: 99, operation: 0 }], 0, 30)).toBe(30);
  });
});

describe('PlayerStatsTracker', () => {
  it('reads hardcore from login, air/absorption from own metadata, armor/maxHealth from attributes, icon effects', () => {
    const t = new PlayerStatsTracker();
    t.onLogin(8 | 0);
    expect(t.view(false)).toMatchObject({ hardcore: true, healthKnown: false, air: null, armor: null, xpLevel: null });
    t.onHealth(13, 17, 2.5);
    t.onExperience(0.25, 7, 130);
    expect(t.onSelfMetadata([{ key: 1, value: 150 }, { key: 11, value: 4 }, { key: 7, value: 13 }])).toBe(true);
    expect(t.onSelfMetadata([{ key: 1, value: 150 }])).toBe(false); // unchanged
    expect(t.onSelfAttributes([{ key: 'generic.armor', value: 0, modifiers: [{ amount: 5, operation: 0 }] }, { key: 'generic.maxHealth', value: 20 }, { key: 'generic.movementSpeed', value: 0.1 }])).toBe(true);
    expect(t.onEffect(19, true)).toBe(true);
    expect(t.onEffect(1, true)).toBe(false); // speed: no icon change
    expect(t.view(true)).toMatchObject({ healthKnown: true, health: 13, food: 17, saturation: 2.5, air: 150, absorption: 4, armor: 5, maxHealth: 20, xpBar: 0.25, xpLevel: 7, xpTotal: 130, poison: true, wither: false, eyesInWater: true });
    expect(t.onEffect(19, false)).toBe(true);
    t.onRespawn();
    expect(t.view(false)).toMatchObject({ poison: false, air: null, absorption: 0, xpLevel: 7, hardcore: true });
    t.onLogin(0);
    expect(t.view(false)).toMatchObject({ hardcore: false, healthKnown: false, xpLevel: null });
  });
  it('ignores malformed values', () => {
    const t = new PlayerStatsTracker();
    t.onSelfMetadata([{ key: 1, value: 'x' }, { key: 11, value: NaN }]);
    t.onSelfAttributes([{ key: 'generic.armor', value: 4, modifiers: [{ amount: NaN, operation: 0 }, { amount: 2, operation: 7 }] }]);
    expect(t.view(false)).toMatchObject({ air: null, absorption: 0, armor: 4 });
  });
});

describe('eyes in water (Entity.isInsideOfMaterial)', () => {
  const water = (meta: number) => flatWorld(1, (x, y, z) => (x === 0 && z === 0 && (y === 6 || y === 7) ? S(9, meta) : flat(x, y, z)));
  it('counts the eyes below the water surface only', () => {
    expect(eyesInWater(water(0), { x: 0.5, y: 6, z: 0.5 }, false)).toBe(true); // source block, eyes at 7.62
    expect(eyesInWater(water(8), { x: 0.5, y: 6, z: 0.5 }, false)).toBe(true); // falling water counts as full
    expect(eyesInWater(water(7), { x: 0.5, y: 6, z: 0.5 }, false)).toBe(false); // thin layer: surface 7.22
    expect(eyesInWater(water(0), { x: 0.5, y: 4.5, z: 0.5 }, false)).toBe(true);
    expect(eyesInWater(water(0), { x: 1.5, y: 6, z: 0.5 }, false)).toBe(false); // next to the column
    expect(eyesInWater(flatWorld(1), { x: 0.5, y: 6, z: 0.5 }, false)).toBe(false);
  });
});

describe('vanilla status icon layout', () => {
  it('full health and food: 10 hearts from the left, 10 shanks from the right, no armor/air', () => {
    const ls = layers({});
    expect(of(ls, 'heartbg')).toHaveLength(10);
    expect(of(ls, 'heart:red:full')).toHaveLength(10);
    expect(of(ls, 'foodbg')).toHaveLength(10);
    expect(of(ls, 'food:normal:full')).toHaveLength(10);
    expect(of(ls, 'armor')).toHaveLength(0);
    expect(of(ls, 'bubble')).toHaveLength(0);
    const h0 = ls.find((l) => l.alt === 'heart:red:full' && l.x === 0)!;
    expect(h0).toMatchObject({ y: -17, u: 52, v: 0 });
    expect(of(ls, 'food:normal:full').map((l) => l.x).sort((a, b) => a - b)).toEqual([101, 109, 117, 125, 133, 141, 149, 157, 165, 173]);
  });
  it('odd values show half icons; hearts deplete from the right, food from the left', () => {
    const ls = layers({ health: 7, food: 7 });
    expect(of(ls, 'heart:red:full').map((l) => l.x)).toEqual([16, 8, 0]);
    expect(of(ls, 'heart:red:half')).toMatchObject([{ x: 24, u: 61 }]);
    expect(of(ls, 'food:normal:full').map((l) => l.x)).toEqual([173, 165, 157]);
    expect(of(ls, 'food:normal:half')).toMatchObject([{ x: 149, u: 61, v: 27 }]);
  });
  it('more max health stacks rows upward and moves the armor row', () => {
    let ls = layers({ maxHealth: 40, health: 40, armor: 20 });
    expect(of(ls, 'heartbg')).toHaveLength(20);
    expect(new Set(of(ls, 'heartbg').map((l) => l.y))).toEqual(new Set([-17, -27]));
    expect(new Set(of(ls, 'armor').map((l) => l.y))).toEqual(new Set([-37]));
    ls = layers({ maxHealth: 60, health: 60, armor: 1 });
    expect(new Set(of(ls, 'heartbg').map((l) => l.y))).toEqual(new Set([-17, -26, -35])); // row height 9
    expect(new Set(of(ls, 'armor').map((l) => l.y))).toEqual(new Set([-45])); // 67 + 22
  });
  it('absorption hearts come after the normal ones, odd absorption starts with a half golden heart', () => {
    const ls = layers({ absorption: 3 });
    expect(of(ls, 'heartbg')).toHaveLength(12);
    expect(of(ls, 'heart:gold:half')).toMatchObject([{ x: 8, y: -27, u: 169 }]);
    expect(of(ls, 'heart:gold:full')).toMatchObject([{ x: 0, y: -27, u: 160 }]);
    expect(of(ls, 'heart:red:full')).toHaveLength(10);
  });
  it('armor points: full / half / empty chestplates in the row above the hearts', () => {
    const ls = layers({ armor: 7 });
    expect(of(ls, 'armor:full')).toHaveLength(3);
    expect(of(ls, 'armor:half')).toMatchObject([{ x: 24, y: -27, u: 25, v: 9 }]);
    expect(of(ls, 'armor:empty')).toHaveLength(6);
  });
  it('air bubbles only while the eyes are in water, with the popping bubble', () => {
    expect(of(layers({ air: 150 }), 'bubble')).toHaveLength(0);
    expect(of(layers({ air: 150, eyesInWater: true }), 'bubble')).toHaveLength(5);
    expect(of(layers({ air: 300, eyesInWater: true }), 'bubble')).toHaveLength(10);
    const pop = layers({ air: 31, eyesInWater: true });
    expect(of(pop, 'bubble')).toMatchObject([{ x: 173, y: -27, u: 16, v: 18 }]);
    expect(of(pop, 'pop')).toMatchObject([{ x: 165, u: 25 }]);
    expect(of(layers({ air: 0, eyesInWater: true }), 'bubble')).toHaveLength(0);
  });
  it('poison / wither / hunger / hardcore use their sprite rows', () => {
    expect(of(layers({ poison: true }), 'heart:poison:full')[0]).toMatchObject({ u: 88 });
    expect(of(layers({ wither: true }), 'heart:wither:full')[0]).toMatchObject({ u: 124 });
    const hg = layers({ hunger: true, food: 3 });
    expect(of(hg, 'foodbg:hunger')[0]).toMatchObject({ u: 133 });
    expect(of(hg, 'food:hunger:full')[0]).toMatchObject({ u: 88 });
    expect(of(hg, 'food:hunger:half')[0]).toMatchObject({ u: 97 });
    expect(of(layers({ hardcore: true }), 'heartbg')[0]).toMatchObject({ v: 45 });
  });
  it('low health shakes the hearts (jitter 0..1 px)', () => {
    const ls = buildLayers({ ...base, health: 3 }, 1, () => 0.9);
    expect(new Set(of(ls, 'heartbg').map((l) => l.y))).toEqual(new Set([-16]));
  });
});
