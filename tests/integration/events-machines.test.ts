import { afterEach, describe, expect, it } from 'vitest';
import type { Condition, EventHandler, Task } from '../../src/shared/task';
import { addBaseTargets, IDS, sleep, startHarness, until, waitStatus, type Harness } from './harness';

let h: Harness;
afterEach(async () => { await h?.close(); });

/** simulator control API (loopback) */
const ctl = (path: string, body: object) =>
  fetch(`http://127.0.0.1:${h.sim.opt.controlPort}${path}`, { method: 'POST', body: JSON.stringify({ username: 'BotA', ...body }) }).then((r) => r.json());

function task(iid: string, steps: Task['steps'], events: EventHandler[] = []): Task {
  return {
    id: 't' + Math.random().toString(36).slice(2, 8), instanceId: iid, name: 'ev', updatedAt: 1, layout: {}, events,
    auth: { areas: [], allowMine: false, allowPlace: false, allowAttack: false, allowAttackPlayers: false }, steps,
  };
}
const handler = (trigger: Condition, message: string, extra: Partial<EventHandler> = {}): EventHandler => ({
  id: 'e' + Math.random().toString(36).slice(2, 6), name: message, enabled: true, trigger, priority: 50, cooldownSec: 0, maxRunsPerTask: 5,
  steps: [{ id: 'n' + Math.random().toString(36).slice(2, 6), kind: 'notify', message }], ...extra,
});

describe('event triggers (simulator)', () => {
  it('受到攻击 during a long wait: handled once per hit, damage before the task start ignored, main flow completes', async () => {
    h = await startHarness();
    const iid = await h.addBot('BotA');
    const notes: string[] = [];
    h.mgr.on('notify', (_i: string, m: string) => notes.push(m));
    await ctl('/hurt', { amount: 2 }); // before the task: must not trigger
    await until(() => h.mgr.get(iid).inst.health === 18, 'health 18');
    const t = task(iid, [{ id: 'w', kind: 'wait', seconds: 4 }, { id: 'n', kind: 'notify', message: 'main done' }], [handler({ kind: 'damaged', withinSec: 5, cmp: '>', value: 0 }, 'hit')]);
    h.mgr.saveTask(t);
    h.mgr.get(iid).runner.start(t.id);
    await sleep(1200);
    expect(notes).not.toContain('hit');
    await ctl('/hurt', { amount: 3 });
    await until(() => notes.includes('hit'), 'handler ran during the wait', 3000);
    expect(h.mgr.get(iid).inst.damageLog.at(-1)!.amount).toBe(3);
    const v = await waitStatus(h, iid, ['completed', 'paused', 'failed']);
    expect(v.status, v.message ?? '').toBe('completed');
    expect(notes.filter((n) => n === 'hit')).toHaveLength(1); // same hit is not handled twice (cooldown 0, still within 5s)
    const hid = t.events[0]!.steps[0]!.id;
    expect(v.stepStates[hid]?.status).toBe('done'); // handler step shown as done, not left pending
    expect(notes).toContain('main done');
  });

  it('聊天消息: case-insensitive substring, one run per message; wait_until only counts messages while waiting', async () => {
    h = await startHarness();
    const iid = await h.addBot('BotA');
    const notes: string[] = [];
    h.mgr.on('notify', (_i: string, m: string) => notes.push(m));
    await ctl('/chat', { text: 'go go' }); // before the wait: ignored
    await sleep(200);
    const t = task(iid, [
      { id: 'wu', kind: 'wait_until', cond: { kind: 'chat', text: 'GO', withinSec: 60 }, timeoutSec: 10 },
      { id: 'w', kind: 'wait', seconds: 2 },
      { id: 'n', kind: 'notify', message: 'main done' },
    ], [handler({ kind: 'chat', text: 'help', withinSec: 60 }, 'help seen')]);
    h.mgr.saveTask(t);
    h.mgr.get(iid).runner.start(t.id);
    await sleep(1200);
    expect(h.mgr.get(iid).runner.view().status).toBe('waiting');
    await ctl('/chat', { text: 'ok, Go now' });
    await until(() => h.mgr.get(iid).runner.view().stepStates['w']?.status === 'running' || notes.includes('main done'), 'wait_until satisfied', 4000);
    await ctl('/chat', { text: 'someone needs HELP' });
    await ctl('/chat', { text: 'unrelated' });
    const v = await waitStatus(h, iid, ['completed', 'paused', 'failed']);
    expect(v.status, v.message ?? '').toBe('completed');
    expect(notes.filter((n) => n === 'help seen')).toHaveLength(1);
  });

  it('game time / food / dimension / mobs and players nearby come from server data', async () => {
    h = await startHarness();
    const iid = await h.addBot('BotA');
    const { inst } = h.mgr.get(iid);
    await ctl('/time', { time: -14000 }); // daylight cycle stopped at 14000
    await until(() => inst.dayTime === 14000, 'day time');
    const p = h.sim.players.get('BotA')!.pos;
    h.sim.spawnZombie({ x: p.x + 3, y: p.y, z: p.z });
    await until(() => [...inst.entities.values()].some((e) => e.type === 'zombie'), 'zombie seen');
    const t = task(iid, [
      { id: 'a', kind: 'wait_until', cond: { kind: 'game_time', from: 13000, to: 23000 }, timeoutSec: 3 },
      { id: 'b', kind: 'wait_until', cond: { kind: 'mob_near', radius: 8, mobs: [], cmp: '>=', value: 1 }, timeoutSec: 3 },
      { id: 'c', kind: 'wait_until', cond: { kind: 'mob_near', radius: 2, mobs: [], cmp: '==', value: 0 }, timeoutSec: 3 },
      { id: 'd', kind: 'wait_until', cond: { kind: 'food', cmp: '>=', value: 20 }, timeoutSec: 3 },
      { id: 'e', kind: 'wait_until', cond: { kind: 'dimension', dim: 0 }, timeoutSec: 3 },
      { id: 'f', kind: 'wait_until', cond: { kind: 'player_near', radius: 16, cmp: '>=', value: 1 }, timeoutSec: 8 },
    ]);
    h.mgr.saveTask(t);
    h.mgr.get(iid).runner.start(t.id);
    await until(() => h.mgr.get(iid).runner.view().stepStates['f']?.status === 'running', 'reached player_near', 10000);
    await h.addBot('BotB'); // another player joins next to BotA
    const v = await waitStatus(h, iid, ['completed', 'paused', 'failed']);
    expect(v.status, v.message ?? '').toBe('completed');
  });

  it('state trigger still true after the handler -> paused (unchanged); momentary trigger is not re-checked', async () => {
    h = await startHarness();
    const iid = await h.addBot('BotA');
    const t = task(iid, [{ id: 'w', kind: 'wait', seconds: 3 }], [handler({ kind: 'food', cmp: '>=', value: 0 }, 'always')]);
    h.mgr.saveTask(t);
    h.mgr.get(iid).runner.start(t.id);
    const v = await waitStatus(h, iid, ['completed', 'paused', 'failed']);
    expect(v.status).toBe('failed');
    expect(v.message).toContain('处理后触发条件仍成立');
  });
});

describe('event handler details (simulator)', () => {
  it('a wait inside a handler: task stays 事件处理中, the wait shows on the handler step, not on the main step', async () => {
    h = await startHarness();
    const iid = await h.addBot('BotA');
    const { runner } = h.mgr.get(iid);
    const ev: EventHandler = {
      id: 'eh', name: 'help', enabled: true, trigger: { kind: 'chat', text: 'help', withinSec: 30 }, priority: 50, cooldownSec: 0, maxRunsPerTask: 3,
      steps: [{ id: 'hw', kind: 'wait', seconds: 2 }, { id: 'hn', kind: 'notify', message: 'handled' }],
    };
    const t = task(iid, [{ id: 'mw', kind: 'wait', seconds: 6 }], [ev]);
    h.mgr.saveTask(t);
    runner.start(t.id);
    await sleep(800);
    await ctl('/chat', { text: 'HELP please' });
    await until(() => runner.view().status === 'event', 'handler running', 3000);
    await sleep(600); // inside the handler's wait
    const v = runner.view();
    expect(v.status).toBe('event');
    expect(v.stepStates['hw']?.wait).toMatch(/等待 2s/);
    expect(v.stepStates['mw']?.wait ?? '').not.toMatch(/等待 2s/);
    expect(Object.keys(v.stepStates).filter((k) => k.includes('@'))).toEqual([]); // no stray per-iteration keys in the view
    const done = await waitStatus(h, iid, ['completed', 'paused', 'failed']);
    expect(done.status, done.message ?? '').toBe('completed');
    expect(done.stepStates['hw']?.status).toBe('done');
    expect(done.stepStates['hn']?.status).toBe('done');
  });

  it('受到攻击 while walking: the walk is interrupted, the handler runs before arrival, then the walk resumes and arrives', async () => {
    h = await startHarness();
    const iid = await h.addBot('BotA');
    const { inst, runner } = h.mgr.get(iid);
    const notes: { m: string; at: number; dist: number }[] = [];
    const far = { x: Math.floor(inst.phys.pos.x) - 24, y: Math.floor(inst.phys.pos.y), z: Math.floor(inst.phys.pos.z) };
    h.mgr.on('notify', (_i: string, m: string) => notes.push({ m, at: Date.now(), dist: inst.bodyDistTo(far) }));
    const wp = h.mgr.upsertTarget(iid, { name: 'far', group: 'walk', kind: 'position', pos: far } as any).id;
    const t = task(iid, [{ id: 'g', kind: 'goto', target: wp, range: 1 }, { id: 'n', kind: 'notify', message: 'arrived' }], [handler({ kind: 'damaged', cmp: '>=', value: 1, withinSec: 10 }, 'hit')]);
    h.mgr.saveTask(t);
    runner.start(t.id);
    await until(() => inst.bodyDistTo(far) < 20, 'walking', 8000);
    await ctl('/hurt', { amount: 1 });
    const done = await waitStatus(h, iid, ['completed', 'paused', 'failed'], 40000);
    expect(done.status, done.message ?? '').toBe('completed');
    const hit = notes.find((n) => n.m === 'hit'), arrived = notes.find((n) => n.m === 'arrived');
    expect(hit, JSON.stringify(notes)).toBeTruthy();
    expect(arrived).toBeTruthy();
    expect(hit!.dist).toBeGreaterThan(3); // handled mid-walk, not after arriving
    expect(hit!.at).toBeLessThan(arrived!.at);
    expect(inst.bodyDistTo(far)).toBeLessThanOrEqual(1.5);
    expect(notes.filter((n) => n.m === 'hit')).toHaveLength(1);
  }, 60000);

  it('opening air answers at once (invalid), without waiting for the 5 s window timeout', async () => {
    h = await startHarness();
    const iid = await h.addBot('BotA');
    const { inst } = h.mgr.get(iid);
    const p = inst.phys.pos;
    const air = { x: Math.floor(p.x) + 1, y: Math.floor(p.y) + 1, z: Math.floor(p.z) };
    expect(inst.world.getState(air.x, air.y, air.z)).toBe(0);
    const t0 = Date.now();
    await expect(inst.openContainer(air, new AbortController().signal)).rejects.toMatchObject({ code: 'invalid' });
    expect(Date.now() - t0).toBeLessThan(300);
  });
});

describe('machine windows (simulator)', () => {
  it('vanilla furnace: gauges from window properties; layout = vanilla furnace', async () => {
    h = await startHarness({ smeltMs: 1500 });
    const iid = await h.addBot('BotA');
    const { inst } = h.mgr.get(iid);
    h.sim.containers.get('3,6,3')!.slots = [{ id: IDS.ironOre, count: 4, damage: 0 }, null, null];
    await inst.openContainer({ x: 3, y: 6, z: 3 }, new AbortController().signal);
    const m = await until(() => { const mm = inst.inv.view().open?.machine; return mm && (mm.gauges.find((g) => g.id === 'cook')?.px ?? 0) > 1 ? mm : null; }, 'cook progress', 5000);
    expect(m.layout!.id).toBe('minecraft:furnace');
    expect(m.gauges.find((g) => g.id === 'cook')!.text).toMatch(/\/200 刻/);
    expect(m.gauges.find((g) => g.id === 'burn')!.visible).toBe(true);
  });

  it('enchanting table button: guarded by the real rules, done only when the server changed the slots, silent refusal = 被拒绝', async () => {
    h = await startHarness();
    const iid = await h.addBot('BotA');
    const { inst } = h.mgr.get(iid);
    const sp = h.sim.players.get('BotA')!;
    h.sim.teleport(sp, { x: 3.5, y: 6, z: 7.5 }, 0);
    await until(() => Math.abs(inst.phys.pos.z - 7.5) < 0.01 && Math.abs(sp.pos.z - 7.5) < 0.01, 'teleported');
    const table = h.sim.containers.get('3,6,9')!;
    table.slots = [{ id: 276, count: 1, damage: 0 }, { id: IDS.dye, count: 2, damage: 4 }];
    await inst.openContainer({ x: 3, y: 6, z: 9 }, new AbortController().signal);
    const open = await until(() => (inst.inv.view().open?.machine?.buttons.length === 3 ? inst.inv.view().open : null), 'enchant window');
    expect(open.machine!.layout!.id).toBe('minecraft:enchanting_table');
    // level 0: refused locally, nothing sent
    let r = await inst.buttonClick({ windowId: open.windowId, gen: open.gen, button: 0, source: 'manual' });
    expect(r.status).toBe('rejected');
    expect(table.slots[1]!.count).toBe(2);
    await ctl('/xp', { level: 5 });
    await until(() => inst.inv.view().open?.machine?.buttons[0]?.enabled, 'button 1 enabled');
    expect(inst.inv.view().open!.machine!.buttons[2]!.reason).toContain('3 个青金石');
    r = await inst.buttonClick({ windowId: open.windowId, gen: open.gen, button: 0, source: 'manual' });
    expect(r, r.reason).toMatchObject({ status: 'done' });
    expect(table.slots[0]!.nbt).toBeTruthy();
    expect(table.slots[1]!.count).toBe(1);
    expect(inst.inv.view().open!.slots[1]!.count).toBe(1); // client agrees with the server
    // server silently refuses (its xp is 0 but the client still believes 4): result is 被拒绝, not 已完成
    table.slots = [{ id: 276, count: 1, damage: 0 }, { id: IDS.dye, count: 3, damage: 4 }];
    sp.xpLevel = 0;
    inst.inv.closeWindow();
    await inst.openContainer({ x: 3, y: 6, z: 9 }, new AbortController().signal);
    const w2 = await until(() => (inst.inv.view().open?.machine?.buttons[0]?.enabled ? inst.inv.view().open : null), 'reopened');
    r = await inst.buttonClick({ windowId: w2.windowId, gen: w2.gen, button: 0, source: 'manual' });
    expect(r.status).toBe('rejected');
    expect(r.reason).toContain('槽位无变化');
    expect(table.slots[1]!.count).toBe(3);
  });
});
