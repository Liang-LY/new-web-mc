import type { Condition } from '../../shared/task.js';
import type { ItemSpec } from '../../shared/types.js';

export type ConditionEntity = {
  kind: string;
  type: string;
  pos: { x: number; y: number; z: number };
  item?: { id: number; damage: number; count: number; nbtHash?: string | null } | null;
};

/** Live values and the one permitted side effect needed to evaluate conditions. */
export interface ConditionEnvironment {
  now: number;
  timezone: string;
  damageLog: { t: number; amount: number }[];
  chatLog: { kind: string; t: number; text: string }[];
  dayTime: number | null;
  spawned: boolean;
  position: { x: number; y: number; z: number };
  entities: Iterable<ConditionEntity>;
  hostileMobs: ReadonlySet<string>;
  food: number;
  dimension: number;
  health: number;
  countPlayer(item: ItemSpec): number;
  playerItemSpace(item: ItemSpec): number;
  freePlayerSlots(): number;
  slotCount(condition: Extract<Condition, { kind: 'slot_count' }>, mayAct: boolean): Promise<number | null>;
  teNbtValue?(condition: Extract<Condition, { kind: 'te_nbt' }>): unknown;
  resolveTargetPos?(targetId: string): { x: number; y: number; z: number } | undefined;
}

const hm = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));

/** Minutes since local midnight of instant `t` in time zone `tz`. */
export function wallMinutes(t: number, tz: string): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(t));
  const get = (k: string) => Number(parts.find((p) => p.type === k)?.value ?? 0);
  return (get('hour') % 24) * 60 + get('minute');
}

/** `from <= value < to` on a circular period; equal endpoints mean all values. */
export function inWindow(value: number, from: number, to: number, period: number): boolean {
  if (from === to) return true;
  value = ((value % period) + period) % period;
  return from < to ? value >= from && value < to : value >= from || value < to;
}

export function compareConditionValue(a: number, op: string, b: number): boolean {
  switch (op) { case '<': return a < b; case '<=': return a <= b; case '==': return a === b; case '>=': return a >= b; default: return a > b; }
}

/** `since`: momentary conditions only count occurrences after this time (ms). */
export async function evaluateCondition(
  c: Condition,
  env: ConditionEnvironment,
  mayAct: boolean,
  loopIndex = 0,
  since = 0,
): Promise<boolean> {
  const now = env.now;
  switch (c.kind) {
    case 'damaged': {
      const from = Math.max(since + 1, now - c.withinSec * 1000);
      const sum = env.damageLog.filter((d) => d.t >= from).reduce((a, d) => a + d.amount, 0);
      return compareConditionValue(sum, c.cmp, c.value);
    }
    case 'chat': {
      const from = Math.max(since + 1, now - c.withinSec * 1000), needle = c.text.toLowerCase();
      return env.chatLog.some((m) => m.kind !== 'sent' && m.t >= from && m.text.toLowerCase().includes(needle));
    }
    case 'time_between': return inWindow(wallMinutes(now, env.timezone), hm(c.from), hm(c.to), 1440);
    case 'game_time': return env.dayTime !== null && inWindow(env.dayTime, c.from, c.to, 24000);
    case 'mob_near': case 'player_near': {
      if (!env.spawned) return false;
      let n = 0;
      for (const e of env.entities) {
        if (c.kind === 'mob_near' ? e.kind !== 'mob' || !(c.mobs.length ? c.mobs.includes(e.type) : env.hostileMobs.has(e.type)) : e.kind !== 'player') continue;
        if (Math.hypot(e.pos.x - env.position.x, e.pos.y - env.position.y, e.pos.z - env.position.z) <= c.radius) n++;
      }
      return compareConditionValue(n, c.cmp, c.value);
    }
    case 'food': return compareConditionValue(env.food, c.cmp, c.value);
    case 'dimension': return env.dimension === c.dim;
    case 'inv_count': return compareConditionValue(env.countPlayer(c.item), c.cmp, c.value);
    case 'item_space': return compareConditionValue(env.playerItemSpace(c.item), c.cmp, c.value);
    case 'free_slots': return compareConditionValue(env.freePlayerSlots(), c.cmp, c.value);
    case 'health': return compareConditionValue(env.health, c.cmp, c.value);
    case 'loop_index': return compareConditionValue(loopIndex, c.cmp, c.value);
    case 'slot_count': {
      const count = await env.slotCount(c, mayAct);
      return count !== null && compareConditionValue(count, c.cmp, c.value);
    }
    case 'te_nbt': {
      const v = env.teNbtValue?.(c);
      if (v === undefined) return false;
      if (c.equals !== undefined) return v === c.equals;
      if (typeof v === 'number' && c.cmp && c.value !== undefined) return compareConditionValue(v, c.cmp, c.value);
      return Boolean(v);
    }
    case 'ground_item': {
      const anchor = c.pos ?? (c.target ? env.resolveTargetPos?.(c.target) : undefined) ?? env.position;
      let count = 0;
      for (const e of env.entities) {
        if (e.kind !== 'item') continue;
        if (Math.hypot(e.pos.x - anchor.x, e.pos.y - anchor.y, e.pos.z - anchor.z) > c.radius) continue;
        const st = e.item;
        if (!st) continue;
        if (c.item) {
          if (st.id !== c.item.id) continue;
          if (c.item.damage !== null && st.damage !== c.item.damage) continue;
          if (c.item.nbtHash !== undefined && st.nbtHash !== c.item.nbtHash) continue;
        }
        count += st.count;
      }
      return compareConditionValue(count, c.cmp, c.value);
    }
  }
}
