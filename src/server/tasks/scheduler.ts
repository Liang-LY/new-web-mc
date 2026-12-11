import { JsonStore } from '../store/persist.js';
import { logger } from '../diag/log.js';

export interface Schedule {
  id: string;
  instanceId: string;
  taskId: string;
  kind: 'once' | 'daily';
  at: string; // once: "YYYY-MM-DDTHH:MM" local to tz; daily: "HH:MM"
  enabled: boolean;
  lastNote: string | null;
  firedOnce?: boolean;
}

interface SchedState { lastCheck: number; list: Schedule[] }

/** Offset (ms) of `tz` at instant `t` (UTC ms): localWallClock - utc */
export function tzOffset(t: number, tz: string): number {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const parts = Object.fromEntries(f.formatToParts(new Date(t)).map((p) => [p.type, p.value]));
  const asUtc = Date.UTC(+parts.year!, +parts.month! - 1, +parts.day!, +parts.hour!, +parts.minute!, +parts.second!);
  return asUtc - Math.floor(t / 1000) * 1000;
}
/** "YYYY-MM-DD HH:MM" wall-clock time of instant `t` in `tz` (24h; shown next to the schedule's timezone) */
export function fmtZoned(t: number, tz: string): string {
  return new Date(Math.floor(t / 1000) * 1000 + tzOffset(t, tz)).toISOString().slice(0, 16).replace('T', ' ');
}
export function zonedToUtc(y: number, mo: number, d: number, h: number, mi: number, tz: string): number {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  let t = guess - tzOffset(guess, tz);
  t = guess - tzOffset(t, tz);
  return t;
}
export function localDate(t: number, tz: string) {
  const o = tzOffset(t, tz);
  const d = new Date(t + o);
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() };
}

/** All trigger instants of a schedule in (from, to]. */
export function occurrences(s: Schedule, from: number, to: number, tz: string): number[] {
  const out: number[] = [];
  if (s.kind === 'once') {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(s.at);
    if (!m) return out;
    const t = zonedToUtc(+m[1]!, +m[2]!, +m[3]!, +m[4]!, +m[5]!, tz);
    if (t > from && t <= to) out.push(t);
    return out;
  }
  const m = /^(\d{2}):(\d{2})$/.exec(s.at);
  if (!m) return out;
  const start = localDate(from - 86400000, tz);
  for (let i = 0; i < 400; i++) {
    const base = Date.UTC(start.y, start.m - 1, start.d + i);
    const dd = new Date(base);
    const t = zonedToUtc(dd.getUTCFullYear(), dd.getUTCMonth() + 1, dd.getUTCDate(), +m[1]!, +m[2]!, tz);
    if (t > to) break;
    if (t > from) out.push(t);
  }
  return out;
}

export function nextRun(s: Schedule, now: number, tz: string): number | null {
  if (!s.enabled) return null;
  const o = occurrences(s, now, now + 2 * 86400000, tz);
  if (s.kind === 'once') return s.firedOnce ? null : (occurrences(s, now, now + 3650 * 86400000, tz)[0] ?? null);
  return o[0] ?? null;
}

export class Scheduler {
  private store: JsonStore<SchedState>;
  state: SchedState;
  private timer: NodeJS.Timeout | null = null;
  constructor(dataDir: string, public tz: string, private fire: (s: Schedule) => string, private onChange: () => void) {
    this.store = new JsonStore<SchedState>(`${dataDir}/schedules.json`, () => ({ lastCheck: Date.now(), list: [] }));
    this.state = this.store.load();
  }
  start(intervalMs = 5000) {
    const now = Date.now();
    // Missed while backend was down: record, never batch-run.
    for (const s of this.state.list) {
      if (!s.enabled) continue;
      const missed = occurrences(s, this.state.lastCheck, now - intervalMs * 2, this.tz);
      if (missed.length) {
        s.lastNote = `后端未运行期间错过 ${missed.length} 次（最近 ${fmtZoned(missed[missed.length - 1]!, this.tz)}），按规则未补跑`;
        if (s.kind === 'once') s.firedOnce = true;
        logger.warn('schedule', s.lastNote, s.instanceId);
      }
    }
    this.state.lastCheck = Math.max(this.state.lastCheck, now - intervalMs * 2);
    this.save();
    this.timer = setInterval(() => this.check(), intervalMs);
    this.timer.unref?.();
    this.check();
  }
  stop() { if (this.timer) { clearInterval(this.timer); this.timer = null; } }
  check() {
    const now = Date.now();
    for (const s of this.state.list) {
      if (!s.enabled) continue;
      const occ = occurrences(s, this.state.lastCheck, now, this.tz);
      if (!occ.length) continue;
      if (s.kind === 'once') s.firedOnce = true;
      s.lastNote = `${fmtZoned(occ[occ.length - 1]!, this.tz)} 触发：${this.fire(s)}`;
      logger.info('schedule', s.lastNote, s.instanceId);
    }
    this.state.lastCheck = now;
    this.save();
  }
  upsert(s: Schedule) {
    const i = this.state.list.findIndex((x) => x.id === s.id);
    if (i >= 0) this.state.list[i] = s; else this.state.list.push(s);
    this.save();
  }
  remove(id: string) { this.state.list = this.state.list.filter((s) => s.id !== id); this.save(); }
  forInstance(id: string) { return this.state.list.filter((s) => s.instanceId === id); }
  private save() { this.store.save(this.state); this.onChange(); }
}
