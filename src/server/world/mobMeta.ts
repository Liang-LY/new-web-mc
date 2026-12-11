// Appearance of mobs from their entity metadata (round 28): only what the web models need (baby size, sheep wool colour
// / sheared, villager profession, slime size, 1.7.10 wither skeleton / zombie villager). Indices per protocol version
// (vanilla EntityDataManager / DataWatcher layout); anything unknown is simply left out.
import type { MinecraftVersion, MobLook } from '../../shared/types.js';
import { versionSpecOf } from '../../shared/versions.js';

type Meta = { key: number; value: unknown }[];
const num = (v: unknown): number | undefined => (typeof v === 'number' ? v : typeof v === 'boolean' ? (v ? 1 : 0) : undefined);
const AGEABLE = new Set(['pig', 'sheep', 'cow', 'chicken', 'wolf', 'mushroomcow', 'mooshroom', 'ozelot', 'ocelot', 'villager', 'entityhorse', 'horse', 'rabbit', 'polarbear', 'llama', 'zombifiedpiglin']);

/** normalized mob type ("PigZombie" -> "pigzombie", "zombie_pigman" -> "zombiepigman") */
export const mobKey = (type: string) => type.toLowerCase().replace(/[^a-z0-9]/g, '');

/** new look from a metadata list (spawn packet or entity_metadata), keeping earlier fields the list does not carry */
export function mobLook(version: MinecraftVersion, type: string, meta: Meta, prev: MobLook = {}): MobLook {
  const t = mobKey(type);
  const get = (k: number) => num(meta.find((m) => m && m.key === k)?.value);
  const out: MobLook = { ...prev };
  if (version === '1.7.10') {
    const k12 = get(12);
    if (k12 !== undefined) {
      if (t === 'zombie' || t === 'pigzombie') out.baby = k12 === 1; // byte isChild
      else if (AGEABLE.has(t)) out.baby = k12 < 0; // int growing age
    }
    if (t === 'sheep') { const s = get(16); if (s !== undefined) { out.color = s & 15; out.sheared = (s & 16) !== 0; } }
    if (t === 'villager') { const p = get(16); if (p !== undefined) out.profession = p; }
    if (t === 'slime' || t === 'lavaslime') { const s = get(16); if (s !== undefined) out.size = s; }
    if (t === 'skeleton') { const s = get(13); if (s !== undefined) out.wither = s === 1; }
    if (t === 'zombie') { const s = get(13); if (s !== undefined) out.villager = s === 1; }
  } else if (versionSpecOf(version).isFlattened) {
    const k16 = get(16);
    if (k16 !== undefined) {
      if (t === 'slime' || t === 'magmacube') out.size = k16;
      else if (AGEABLE.has(t) || t === 'zombie' || t === 'zombievillager' || t === 'husk' || t === 'drowned' || t === 'zombifiedpiglin') out.baby = k16 === 1;
    }
    if (t === 'sheep') { const s = get(17); if (s !== undefined) { out.color = s & 15; out.sheared = (s & 16) !== 0; } }
  } else {
    const k12 = get(12);
    if (k12 !== undefined) {
      if (t === 'slime' || t === 'magmacube') out.size = k12; // int size
      else if (AGEABLE.has(t) || t === 'zombie' || t === 'zombievillager' || t === 'husk' || t === 'zombiepigman') out.baby = k12 === 1; // boolean
    }
    if (t === 'sheep') { const s = get(13); if (s !== undefined) { out.color = s & 15; out.sheared = (s & 16) !== 0; } }
    if (t === 'villager') { const p = get(13); if (p !== undefined) out.profession = p; }
  }
  return out;
}
