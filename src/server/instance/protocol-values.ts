/** Stateless conversions of Minecraft protocol values. */
/** protocol angle byte (1/256 turn, signed or unsigned depending on the field) -> degrees in -180..180 */
export function angle(v: unknown): number { const n = typeof v === 'number' ? v : 0; return ((((n * 360) / 256) % 360) + 540) % 360 - 180; }

/** time of day 0..23999 from an update_time i64 (BigInt, [hi, lo] or number); negative = daylight cycle stopped */
export function timeOfDay(v: unknown): number | null {
  let n: number;
  if (typeof v === 'bigint') { const b = v < 0n ? -v : v; return Number(b % 24000n); }
  if (Array.isArray(v) && v.length === 2 && v.every((x) => typeof x === 'number')) n = v[0]! * 4294967296 + (v[1]! >>> 0);
  else if (typeof v === 'number') n = v;
  else return null;
  if (!Number.isFinite(n)) return null;
  return Math.abs(n) % 24000;
}
