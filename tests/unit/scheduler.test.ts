import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { occurrences, zonedToUtc, Scheduler, nextRun, fmtZoned, type Schedule } from '../../src/server/tasks/scheduler';

const daily = (at: string): Schedule => ({ id: 's', instanceId: 'i', taskId: 't', kind: 'daily', at, enabled: true, lastNote: null });

describe('scheduler (explicit time zone)', () => {
  it('interprets wall clock in the configured zone', () => {
    expect(new Date(zonedToUtc(2026, 9, 26, 8, 0, 'Asia/Shanghai')).toISOString()).toBe('2026-09-26T00:00:00.000Z');
    expect(new Date(zonedToUtc(2026, 9, 26, 8, 0, 'America/Los_Angeles')).toISOString()).toBe('2026-09-26T15:00:00.000Z');
  });
  it('handles DST transitions (Los Angeles, 2026-03-08 / 2026-11-01)', () => {
    expect(new Date(zonedToUtc(2026, 3, 9, 8, 0, 'America/Los_Angeles')).toISOString()).toBe('2026-03-09T15:00:00.000Z');
    expect(new Date(zonedToUtc(2026, 3, 7, 8, 0, 'America/Los_Angeles')).toISOString()).toBe('2026-03-07T16:00:00.000Z');
    const from = Date.parse('2026-10-31T00:00:00Z'), to = Date.parse('2026-11-03T00:00:00Z');
    expect(occurrences(daily('08:00'), from, to, 'America/Los_Angeles').map((t) => new Date(t).toISOString())).toEqual(['2026-10-31T15:00:00.000Z', '2026-11-01T16:00:00.000Z', '2026-11-02T16:00:00.000Z']);
  });
  it('formats times as 24h wall clock in the schedule timezone (not UTC ISO)', () => {
    expect(fmtZoned(Date.parse('2026-09-26T00:00:00Z'), 'Asia/Shanghai')).toBe('2026-09-26 08:00');
    expect(fmtZoned(Date.parse('2026-09-26T15:30:59Z'), 'Asia/Shanghai')).toBe('2026-09-26 23:30');
    expect(fmtZoned(Date.parse('2026-07-01T12:00:00Z'), 'America/Los_Angeles')).toBe('2026-07-01 05:00');
  });
  it('once schedules and nextRun', () => {
    const s: Schedule = { ...daily('x'), kind: 'once', at: '2026-09-26T08:00' };
    const now = Date.parse('2026-09-25T00:00:00Z');
    expect(nextRun(s, now, 'Asia/Shanghai')).toBe(Date.parse('2026-09-26T00:00:00Z'));
    expect(nextRun({ ...s, firedOnce: true }, now, 'Asia/Shanghai')).toBeNull();
    expect(nextRun({ ...s, enabled: false }, now, 'Asia/Shanghai')).toBeNull();
  });
  it('runs missed while the backend was down are recorded, NOT batch-executed', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-'));
    fs.writeFileSync(path.join(dir, 'schedules.json'), JSON.stringify({ lastCheck: Date.now() - 3 * 86400000, list: [daily('08:00')] }));
    const fired: string[] = [];
    const sch = new Scheduler(dir, 'Asia/Shanghai', (s) => { fired.push(s.id); return 'started'; }, () => {});
    sch.start(60_000);
    sch.stop();
    expect(fired).toEqual([]);
    expect(sch.state.list[0]!.lastNote).toMatch(/错过 3 次/);
  });
  it('fires once when the time passes during operation', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-'));
    const fired: string[] = [];
    const sch = new Scheduler(dir, 'UTC', (s) => { fired.push(s.id); return 'started'; }, () => {});
    const t = new Date(Date.now() + 60_000);
    const hhmm = `${String(t.getUTCHours()).padStart(2, '0')}:${String(t.getUTCMinutes()).padStart(2, '0')}`;
    sch.upsert(daily(hhmm));
    sch.state.lastCheck = Date.now() - 1000;
    sch.check();
    expect(fired).toEqual([]);
    sch.state.lastCheck = Date.now() - 1000 - 120_000 + 0; // pretend 2 minutes elapsed
    const realNow = Date.now;
    Date.now = () => realNow() + 120_000;
    try { sch.state.lastCheck = realNow(); sch.check(); sch.check(); } finally { Date.now = realNow; }
    expect(fired).toEqual(['s']);
  });
});
