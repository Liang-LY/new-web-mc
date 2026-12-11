// Values behind the vanilla HUD (hearts, food, air bubbles, armor, experience), kept exactly as the server sends
// them. Sources (Minecraft 1.12.2):
//  - update_health: health, food, saturation
//  - experience: bar 0..1, level, total
//  - entity_metadata of the player's own entity: index 1 = air (VarInt, 300 = full), index 11 = absorption (float)
//  - entity_update_attributes of the own entity: generic.maxHealth (default 20), generic.armor (0..30)
//    value = ModifiableAttributeInstance.computeValue: base + op0 sums, then *(1 + sum op1) on that, then each
//    op2 multiplies (1 + amount); clamped to the attribute's range
//  - entity_effect / remove_entity_effect on the own entity: 17 hunger, 19 poison, 20 wither (icon variants)
//  - login game mode bit 3 = hardcore
import type { PlayerStats } from '../../shared/types.js';
import type { World } from '../world/world.js';

export interface AttrModifier { amount: number; operation: number }

/** vanilla ModifiableAttributeInstance.computeValue + RangedAttribute.clampValue */
export function attributeValue(base: number, modifiers: AttrModifier[], min: number, max: number) {
  let d0 = base;
  for (const m of modifiers) if (m.operation === 0) d0 += m.amount;
  let d1 = d0;
  for (const m of modifiers) if (m.operation === 1) d1 += d0 * m.amount;
  for (const m of modifiers) if (m.operation === 2) d1 *= 1 + m.amount;
  if (!Number.isFinite(d1)) return min;
  return Math.max(min, Math.min(max, d1));
}

const EFFECT_HUNGER = 17, EFFECT_POISON = 19, EFFECT_WITHER = 20;

export class PlayerStatsTracker {
  healthKnown = false;
  health = 20;
  maxHealth = 20;
  absorption = 0;
  food = 20;
  saturation = 5;
  air: number | null = null;
  armor: number | null = null;
  xpBar: number | null = null;
  xpLevel: number | null = null;
  xpTotal: number | null = null;
  hardcore = false;
  private effects = new Set<number>();

  /** a new connection: nothing is known yet */
  onLogin(gameModeByte: number, isHardcore?: boolean) {
    this.healthKnown = false;
    this.health = 20; this.maxHealth = 20; this.absorption = 0; this.food = 20; this.saturation = 5;
    this.air = null; this.armor = null; this.xpBar = null; this.xpLevel = null; this.xpTotal = null;
    this.hardcore = isHardcore === true || (gameModeByte & 8) === 8;
    this.effects.clear();
  }

  /** respawn / dimension change: the server resends health, attributes, metadata and effects of the new entity */
  onRespawn() {
    this.air = null;
    this.absorption = 0;
    this.effects.clear();
  }

  onHealth(health: number, food: number, saturation: number) {
    this.healthKnown = true;
    this.health = health; this.food = food;
    if (Number.isFinite(saturation)) this.saturation = saturation;
  }

  onExperience(bar: number, level: number, total: number) {
    if (Number.isFinite(bar)) this.xpBar = Math.max(0, Math.min(1, bar));
    if (Number.isFinite(level)) this.xpLevel = level;
    if (Number.isFinite(total)) this.xpTotal = total;
  }

  /** metadata of the own entity; returns true when a HUD value changed */
  onSelfMetadata(metadata: { key: number; value: unknown }[], absorptionKey = 11) {
    let changed = false;
    for (const m of metadata) {
      if (m.key === 1 && typeof m.value === 'number' && Number.isFinite(m.value)) {
        const air = Math.max(-20, Math.min(300, Math.round(m.value)));
        if (air !== this.air) { this.air = air; changed = true; }
      } else if (m.key === absorptionKey && typeof m.value === 'number' && Number.isFinite(m.value)) {
        const a = Math.max(0, m.value);
        if (a !== this.absorption) { this.absorption = a; changed = true; }
      }
    }
    return changed;
  }

  /** attributes of the own entity; returns true when a HUD value changed */
  onSelfAttributes(properties: { key?: string; name?: string; value: number; modifiers?: AttrModifier[] }[]) {
    let changed = false;
    for (const p of properties) {
      const k = p.key ?? p.name ?? '';
      const mods = (p.modifiers ?? []).filter((m) => Number.isFinite(m.amount) && [0, 1, 2].includes(m.operation));
      if (k === 'generic.maxHealth' || k === 'minecraft:generic.max_health') {
        const v = attributeValue(p.value, mods, 1, 1024);
        if (v !== this.maxHealth) { this.maxHealth = v; changed = true; }
      } else if (k === 'generic.armor' || k === 'minecraft:generic.armor') {
        const v = attributeValue(p.value, mods, 0, 30);
        if (v !== this.armor) { this.armor = v; changed = true; }
      }
    }
    return changed;
  }

  onEffect(effectId: number, active: boolean) {
    if (![EFFECT_HUNGER, EFFECT_POISON, EFFECT_WITHER].includes(effectId)) return false;
    const had = this.effects.has(effectId);
    if (active) this.effects.add(effectId); else this.effects.delete(effectId);
    return had !== active;
  }

  view(eyesInWater: boolean): PlayerStats {
    return {
      healthKnown: this.healthKnown, health: this.health, maxHealth: this.maxHealth, absorption: this.absorption,
      food: this.food, saturation: this.saturation, air: this.air, eyesInWater, armor: this.armor,
      xpBar: this.xpBar, xpLevel: this.xpLevel, xpTotal: this.xpTotal,
      poison: this.effects.has(EFFECT_POISON), wither: this.effects.has(EFFECT_WITHER), hunger: this.effects.has(EFFECT_HUNGER),
      hardcore: this.hardcore,
    };
  }
}

/**
 * Entity.isInsideOfMaterial(WATER) for the player's eyes (1.12.2): the block at eye height is water and the eyes
 * are below its surface: surface = y + 1 - (BlockLiquid.getLiquidHeightPercent(level) - 1/9), where
 * heightPercent = (level + 1) / 9 and falling water (level >= 8) counts as level 0.
 */
export function eyesInWater(world: World, pos: { x: number; y: number; z: number }, sneaking: boolean, eyeOffset?: number) {
  const eyeY = pos.y + (eyeOffset ?? (sneaking ? 1.54 : 1.62));
  const bx = Math.floor(pos.x), by = Math.floor(eyeY), bz = Math.floor(pos.z);
  const info = world.getInfo(bx, by, bz);
  if (!info || info.fluid !== 'water') return false;
  const isWaterBlock = info.name === 'water' || info.name === 'flowing_water';
  const level = !isWaterBlock ? 0 : info.meta >= 8 ? 0 : Math.min(7, info.meta);
  const surface = by + 1 - ((level + 1) / 9 - 1 / 9);
  return eyeY < surface;
}
