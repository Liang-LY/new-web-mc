import { afterEach, describe, expect, it } from 'vitest';
import { addBaseTargets, containerCount, IDS, produceTask, startHarness, totalOf, until, waitStatus, type Harness } from './harness';
import { taskSchema } from '../../src/shared/task';

let h: Harness;
afterEach(async () => { await h?.close(); });
const conserved = () => totalOf(h.sim, IDS.ironOre) + totalOf(h.sim, IDS.ironIngot);

describe('task executor against the protocol simulator', () => {
  it('keeps cycling after the legacy limit, unloads the matching stack, and resumes without retaining old rounds', async () => {
    h = await startHarness();
    const iid = await h.addBot('BotCycle');
    const tg = addBaseTargets(h, iid);
    const task = taskSchema.parse({ ...produceTask(iid, tg, 1), steps: [
      { id: 'cycle', kind: 'loop', mode: 'forever', count: 1, maxIterations: 1, body: [
        { id: 'all', kind: 'deposit', target: tg.out, slots: [0, 1], item: { id: IDS.cobble, damage: 0 }, count: 'all' },
        { id: 'hold', kind: 'wait', seconds: 0.08 },
      ] },
    ] });
    h.mgr.saveTask(task);
    const { runner } = h.mgr.get(iid);
    expect(runner.start(task.id)).toEqual({ ok: true });
    await until(() => Number(runner.rec.vars['loop:cycle']) >= 5, 'five continuous rounds');
    runner.pause();
    const paused = await waitStatus(h, iid, ['paused', 'failed']);
    expect(paused.status).toBe('paused');
    const round = Number(runner.rec.vars['loop:cycle']);
    expect(Object.keys(runner.rec.stepStates).filter((id) => id.startsWith('all@')).length).toBeLessThanOrEqual(2);
    expect(containerCount(h.sim, '3,6,-3', IDS.cobble)).toBe(16);
    expect(await runner.resume('normal')).toEqual({ ok: true });
    await until(() => Number(runner.rec.vars['loop:cycle']) > round, 'next round after resume');
    runner.cancel();
    await waitStatus(h, iid, ['cancelled']);
    expect(containerCount(h.sim, '3,6,-3', IDS.cobble)).toBe(16);
  });

  it('produce + deposit completes; exact counts, no loss/duplication', async () => {
    h = await startHarness();
    const iid = await h.addBot('BotA');
    const tg = addBaseTargets(h, iid);
    const task = produceTask(iid, tg, 5);
    h.mgr.saveTask(task);
    expect(h.mgr.get(iid).runner.start(task.id)).toEqual({ ok: true });
    const v = await waitStatus(h, iid, ['completed', 'failed', 'paused']);
    expect(v.status, v.message ?? '').toBe('completed');
    expect(containerCount(h.sim, '3,6,-3', IDS.ironIngot)).toBe(5);
    expect(conserved()).toBe(128);
    expect(v.stepStates['p']).toMatchObject({ confirmed: 5, target: 5 });
  });

  it('server rejects a click mid-task: resync, no duplicated or lost items', async () => {
    h = await startHarness();
    const iid = await h.addBot('BotA');
    const tg = addBaseTargets(h, iid);
    const task = produceTask(iid, tg, 4);
    h.mgr.saveTask(task);
    h.sim.faults.rejectNext = 1;
    h.mgr.get(iid).runner.start(task.id);
    const v = await waitStatus(h, iid, ['completed', 'failed', 'paused']);
    expect(h.sim.stats.rejected).toBeGreaterThanOrEqual(1);
    expect(conserved()).toBe(128);
    // a single rejection is re-planned from the resynced server state (bounded), not a task failure
    expect(v.status, v.message ?? '').toBe('completed');
    expect(containerCount(h.sim, '3,6,-3', IDS.ironIngot)).toBe(4);
    expect(v.stepStates['p']).toMatchObject({ confirmed: 4, target: 4 });
  });

  it('rejection while COLLECTING from a producing machine (the real in-flight race): exact counts, completes', async () => {
    h = await startHarness({ smeltMs: 600 });
    const iid = await h.addBot('BotA');
    const tg = addBaseTargets(h, iid);
    const task = produceTask(iid, tg, 4);
    h.mgr.saveTask(task);
    h.mgr.get(iid).runner.start(task.id);
    // inputs are in; as soon as the first ingot exists the next click is the collect pickup -> reject it
    const furnace = h.sim.containers.get('3,6,3')!;
    for (let i = 0; i < 200 && !furnace.slots[2]; i++) await new Promise((r) => setTimeout(r, 50));
    expect(furnace.slots[2]).toBeTruthy();
    const rejected0 = h.sim.stats.rejected;
    h.sim.faults.rejectNext = 1;
    const v = await waitStatus(h, iid, ['completed', 'failed', 'paused']);
    expect(h.sim.stats.rejected).toBe(rejected0 + 1);
    expect(v.status, v.message ?? '').toBe('completed');
    expect(containerCount(h.sim, '3,6,-3', IDS.ironIngot)).toBe(4);
    expect(v.stepStates['p']).toMatchObject({ confirmed: 4, target: 4 });
    expect(conserved()).toBe(128);
  });

  it('persistent rejections stay bounded: the task pauses with an explanation, nothing lost or duplicated', async () => {
    h = await startHarness();
    const iid = await h.addBot('BotA');
    const tg = addBaseTargets(h, iid);
    const task = produceTask(iid, tg, 4);
    h.mgr.saveTask(task);
    h.sim.faults.rejectNext = 1000;
    h.mgr.get(iid).runner.start(task.id);
    const v = await waitStatus(h, iid, ['completed', 'failed', 'paused']);
    expect(v.status).toBe('failed');
    expect(v.message).toMatch(/连续拒绝/);
    expect(h.sim.stats.clicks).toBeLessThan(40); // bounded, no retry storm
    expect(conserved()).toBe(128);
    h.sim.faults.rejectNext = 0;
  });

  it('lost confirmation -> result unknown -> task pauses for user confirmation; blind resume refused', async () => {
    h = await startHarness();
    const iid = await h.addBot('BotA');
    const tg = addBaseTargets(h, iid);
    const { inst, runner } = h.mgr.get(iid);
    inst.inv.txTimeoutMs = 800;
    const task = produceTask(iid, tg, 3);
    h.mgr.saveTask(task);
    h.sim.faults.dropConfirmNext = 1;
    runner.start(task.id);
    const v = await waitStatus(h, iid, ['paused', 'failed', 'completed']);
    expect(v.status).not.toBe('completed');
    expect(v.needsUserAck).toBe(true);
    expect(inst.inv.lastTx.some((t) => t.status === 'unknown')).toBe(true);
    expect(await runner.resume('normal')).toMatchObject({ ok: false });
    expect(await runner.resume('confirm_unknown')).toMatchObject({ ok: true });
    const v2 = await waitStatus(h, iid, ['completed', 'paused', 'failed']);
    expect(conserved()).toBe(128);
    if (v2.status === 'completed') expect(containerCount(h.sim, '3,6,-3', IDS.ironIngot)).toBe(3);
  });

  it('delayed confirmations (1.2s, below timeout) still complete correctly', async () => {
    h = await startHarness();
    const iid = await h.addBot('BotA');
    const tg = addBaseTargets(h, iid);
    const task = produceTask(iid, tg, 2);
    h.mgr.saveTask(task);
    h.sim.faults.delayConfirmMs = 1200;
    setTimeout(() => { h.sim.faults.delayConfirmMs = 0; }, 4000);
    h.mgr.get(iid).runner.start(task.id);
    const v = await waitStatus(h, iid, ['completed', 'failed', 'paused'], 90000);
    expect(v.status, v.message ?? '').toBe('completed');
    expect(containerCount(h.sim, '3,6,-3', IDS.ironIngot)).toBe(2);
    expect(conserved()).toBe(128);
  });

  it('malformed slot from server marks window unsynced; task never treats it as empty', async () => {
    h = await startHarness();
    const iid = await h.addBot('BotA');
    const tg = addBaseTargets(h, iid);
    const task = produceTask(iid, tg, 2);
    h.mgr.saveTask(task);
    h.sim.faults.badSlotNext = 1;
    h.mgr.get(iid).runner.start(task.id);
    const v = await waitStatus(h, iid, ['completed', 'failed', 'paused']);
    expect(h.mgr.get(iid).inst.inv.formatErrors).toBeGreaterThanOrEqual(1);
    expect(conserved()).toBe(128);
    if (v.status === 'completed') expect(containerCount(h.sim, '3,6,-3', IDS.ironIngot)).toBe(2);
  });

  it('window ids reused every 2 windows: all clicks target the right window generation', async () => {
    h = await startHarness({ windowIdCycle: 2 });
    const iid = await h.addBot('BotA');
    const tg = addBaseTargets(h, iid);
    const task = produceTask(iid, tg, 3);
    h.mgr.saveTask(task);
    h.mgr.get(iid).runner.start(task.id);
    const v = await waitStatus(h, iid, ['completed', 'failed', 'paused']);
    expect(v.status, v.message ?? '').toBe('completed');
    expect(containerCount(h.sim, '3,6,-3', IDS.ironIngot)).toBe(3);
    expect(conserved()).toBe(128);
  });

  it('Forge mod machine via FML OpenGui: cobble -> dust, rejecting output slot handled', async () => {
    h = await startHarness({ forge: true });
    const iid = await h.addBot('BotF');
    const tg = addBaseTargets(h, iid);
    const task = produceTask(iid, tg, 3);
    task.steps = [{ id: 'p', kind: 'produce', source: tg.raw, machine: tg.modMachine, input: { id: IDS.cobble, damage: 0 }, inputPerOutput: 1, inputSlots: [0], product: { id: IDS.modDust, damage: 0 }, outputSlots: [1], count: 3, batch: 8, timeoutSec: 30, preexistingOutput: 'pause' }];
    h.mgr.saveTask(task);
    h.mgr.get(iid).runner.start(task.id);
    const v = await waitStatus(h, iid, ['completed', 'failed', 'paused']);
    expect(v.status, v.message ?? '').toBe('completed');
    expect(totalOf(h.sim, IDS.modDust)).toBe(3);
    expect(totalOf(h.sim, IDS.cobble) + totalOf(h.sim, IDS.modDust)).toBe(32 + 16);
  });

  it('manual takeover pauses the task; resume refused until control released, then revalidates', async () => {
    h = await startHarness({ smeltMs: 600 });
    const iid = await h.addBot('BotA');
    const tg = addBaseTargets(h, iid);
    const { inst, runner } = h.mgr.get(iid);
    const task = produceTask(iid, tg, 4);
    h.mgr.saveTask(task);
    runner.start(task.id);
    await until(() => runner.view().currentStepId === 'p' && h.sim.stats.clicks > 2, 'task running');
    inst.claimControl('browser-1');
    runner.requestPause('paused', '用户接管');
    const v = await waitStatus(h, iid, ['paused']);
    expect(v.status).toBe('paused');
    expect(inst.autoInput).toBeNull();
    expect(await runner.resume('normal')).toMatchObject({ ok: false });
    inst.releaseControl('browser-1');
    const r = await runner.resume(v.needsUserAck ? 'confirm_unknown' : 'normal');
    expect(r).toMatchObject({ ok: true });
    const v2 = await waitStatus(h, iid, ['completed', 'paused', 'failed']);
    expect(v2.status, v2.message ?? '').toBe('completed');
    expect(containerCount(h.sim, '3,6,-3', IDS.ironIngot)).toBe(4);
    expect(conserved()).toBe(128);
  });

  it('disconnect during a task pauses it; manual disconnect is not undone by auto-reconnect', async () => {
    h = await startHarness({ smeltMs: 800 });
    const iid = await h.addBot('BotA', { autoReconnect: true, reconnectMaxAttempts: 2, reconnectBaseDelaySec: 2 });
    const tg = addBaseTargets(h, iid);
    const { inst, runner } = h.mgr.get(iid);
    const task = produceTask(iid, tg, 6);
    h.mgr.saveTask(task);
    runner.start(task.id);
    await until(() => h.sim.stats.clicks > 3, 'some clicks');
    inst.disconnect(true);
    const v = await waitStatus(h, iid, ['paused', 'failed']);
    expect(['paused', 'failed']).toContain(v.status);
    await new Promise((r) => setTimeout(r, 3000));
    expect(inst.conn).toBe('disconnected');
    expect(conserved()).toBe(128);
  });
});
