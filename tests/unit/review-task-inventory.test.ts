import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Task } from '../../src/shared/task';
import { Manager } from '../../src/server/instance/manager';
import { Inventory } from '../../src/server/inventory/inventory';
import type { FlattenedWireSlot, WireSlot } from '../../src/server/inventory/slots';
import { fmtZoned } from '../../src/server/tasks/scheduler';

const empty: WireSlot = { blockId: -1 };
const stone = (count: number): WireSlot => ({ blockId: 1, itemCount: count, itemDamage: 0 });
const item = { id: 1, damage: 0 };
const pos = { x: 0, y: 64, z: 0 };
const dirs: string[] = [];
const managers: Manager[] = [];

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

function taskHarness(steps: Task['steps'] = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-inventory-'));
  dirs.push(dir);
  const mgr = new Manager(dir, 'UTC');
  managers.push(mgr);
  const cfg = mgr.create({
    name: 'bot', host: 'localhost', port: 25565, username: 'Bot', auth: 'offline', adapter: 'vanilla',
    autoReconnect: false, reconnectMaxAttempts: 0, reconnectBaseDelaySec: 1, viewDistance: 4, simulator: true,
  });
  const { inst, runner } = mgr.get(cfg.id);
  const inv = inst.inv;
  inst.conn = 'ready';
  inst.spawned = true;
  inv.allowResyncClick = false;
  inv.settleMs = 0;
  inv.onWindowItems(0, Array(46).fill(empty));
  const task: Task = {
    id: 'task', name: 'task', instanceId: cfg.id, steps, events: [], layout: {}, updatedAt: 0,
    auth: { areas: ['area'], allowPlace: true, allowMine: false, allowAttack: false, allowAttackPlayers: false },
  };
  mgr.setEphemeralTask(task);
  const target = { instanceId: cfg.id, name: 't', group: '', server: inst.serverId, dimension: inst.world.dimension, createdAt: 0 };
  mgr.targets.push(
    { ...target, id: 'chest', kind: 'container', pos },
    { ...target, id: 'area', kind: 'area', min: pos, max: pos },
    { ...target, id: 'pos', kind: 'position', pos },
  );
  const save = vi.spyOn(runner, 'save').mockImplementation(() => {});
  const journal = vi.spyOn(runner, 'saveAsync').mockResolvedValue();
  const sent = vi.spyOn(inst, 'send').mockImplementation((name, packet) => {
    if (name === 'window_click') queueMicrotask(() => inv.onTransaction(Number(packet.windowId), Number(packet.action), true));
    return true;
  });
  const chest = (source: number, player: number) => {
    inv.onOpenWindow(1, 'minecraft:chest', 'Chest', 1, pos);
    const slots = Array<WireSlot>(37).fill(empty);
    if (source) slots[0] = stone(source);
    if (player) slots[1] = stone(player);
    inv.onWindowItems(1, slots);
  };
  const finished = () => vi.waitFor(() => expect(runner.isBusy()).toBe(false));
  return { mgr, inst, runner, inv, id: cfg.id, save, journal, sent, chest, finished };
}

function inventory() {
  const send = vi.fn();
  const inv = new Inventory(send, () => 64);
  inv.settleMs = 0;
  const slots = Array<WireSlot>(46).fill(empty);
  slots[9] = stone(8);
  inv.onWindowItems(0, slots);
  const click = (slot: number) => inv.click({ windowId: 0, gen: inv.playerGen, slot, button: 0, mode: 0, source: 'manual' });
  const clicks = () => send.mock.calls.filter(([name]) => name === 'window_click').map(([, packet]) => packet);
  return { inv, send, click, clicks };
}

afterEach(() => {
  vi.useRealTimers();
  for (const mgr of managers.splice(0)) mgr.mcp.dispose();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('task launch arbitration', () => {
  it.each(['manual owner', 'MCP panel lock'] as const)('blocks direct, queue and scheduled starts under %s', (lock) => {
    const { mgr, id, inst, runner } = taskHarness();
    if (lock === 'manual owner') inst.claimControl('web');
    else mgr.mcp.manualLock(id);
    expect(runner.start('task').ok).toBe(false);
    runner.setQueue(['task']);
    expect(runner.startQueue().ok).toBe(false);
    mgr.scheduler.state.lastCheck = Date.now() - 61000;
    mgr.scheduler.state.list.push({ id: 's', instanceId: id, taskId: 'task', kind: 'once',
      enabled: true, at: fmtZoned(Date.now(), 'UTC').replace(' ', 'T'), lastNote: null });
    mgr.scheduler.check();
    expect(mgr.scheduler.state.list[0]!.lastNote).toContain('未启动');
    expect(runner.rec.taskId).toBeNull();
  });

  it('holds synchronous starts until an aborted MCP writer releases ownership', async () => {
    const { mgr, id, runner } = taskHarness();
    const finish = gate();
    let signal!: AbortSignal;
    const active = mgr.mcp.runExclusiveAction(id, 'moving', async (s) => { signal = s; await finish.promise; }).catch((e) => e);
    expect(runner.start('task').ok).toBe(false);
    expect(signal.aborted).toBe(true);
    expect(runner.start('task').ok).toBe(false);
    expect(runner.isBusy()).toBe(false);
    finish.release();
    await active;
    expect(runner.start('task').ok).toBe(true);
  });

  it('reserves resume while the previous MCP action is cleaning up', async () => {
    const { mgr, id, runner, finished } = taskHarness();
    Object.assign(runner.rec, { taskId: 'task', status: 'paused' });
    const release = gate();
    const active = mgr.mcp.runExclusiveAction(id, 'cleanup', async () => release.promise).catch((e) => e);
    const resuming = runner.resume('normal');
    expect(mgr.mcp.stateView(id).activeTool).toBe('cleanup');
    expect(runner.rec.status).toBe('paused');
    expect((await runner.resume('normal')).ok).toBe(false);
    release.release();
    await active;
    expect((await resuming).ok).toBe(true);
    await finished();
  });

  it('rechecks manual ownership between queue entries', async () => {
    vi.useFakeTimers();
    const { runner, inst } = taskHarness();
    runner.setQueue(['task', 'task']);
    expect(runner.startQueue().ok).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(runner.rec.queue.position).toBe(1);
    inst.claimControl('web');
    await vi.advanceTimersByTimeAsync(300);
    expect(runner.rec.queue.active).toBe(false);
    expect(runner.rec.message).toContain('手动控制');
  });

  it.each(['manual', 'MCP lock', 'disconnect'] as const)('rechecks %s after waiting to resume', async (change) => {
    const { mgr, id, runner, inst, inv } = taskHarness();
    Object.assign(runner.rec, { taskId: 'task', status: 'paused', inflight: 'previous', needsUserAck: true });
    inv.playerSynced = false;
    vi.spyOn(inv, 'requestResync').mockResolvedValue({ txId: 'r', status: 'done' });
    const waiting = gate(), ready = gate();
    vi.spyOn(inst, 'waitInvReady').mockImplementation(async () => { waiting.release(); await ready.promise; });
    const res = runner.resume('confirm_unknown');
    await waiting.promise;
    inv.playerSynced = true;
    if (change === 'manual') inst.claimControl('web');
    else if (change === 'MCP lock') mgr.mcp.manualLock(id);
    else inst.conn = 'disconnected';
    ready.release();
    expect((await res).ok).toBe(false);
    expect(runner.rec).toMatchObject({ status: 'paused', needsUserAck: true, inflight: 'previous' });
  });
});

describe('journal and packet boundary', () => {
  it('clears the unsent marker when writing the pre-send journal fails', async () => {
    const { runner, journal, sent, chest, finished } = taskHarness([{ id: 'step', kind: 'withdraw', target: 'chest', count: 1, item }]);
    chest(1, 0);
    journal.mockRejectedValueOnce(new Error('fsync failed'));
    runner.start('task');
    await finished();
    expect(sent.mock.calls.filter(([name]) => name === 'window_click')).toHaveLength(0);
    expect(runner.rec).toMatchObject({ status: 'failed', inflight: null, needsUserAck: false });
  });
  it('settles a packet already sent before respecting a task pause', async () => {
    const { runner, inv, sent, chest, finished } = taskHarness([{ id: 'step', kind: 'withdraw', target: 'chest', count: 2, item }]);
    chest(2, 0);
    const dispatched = gate();
    sent.mockImplementation(() => { dispatched.release(); return true; });
    runner.start('task');
    await dispatched.promise;
    runner.pause();
    expect(runner.rec.inflight).toContain('拿起');
    inv.onTransaction(1, 1, true);
    await finished();
    expect(runner.rec).toMatchObject({ status: 'paused', inflight: null, needsUserAck: false,
      stepStates: { step: { confirmed: 2, data: { moved: 2 } } } });
    expect(sent.mock.calls.filter(([name]) => name === 'window_click')).toHaveLength(1);
  });
  it('journals the actual transfer when vanilla applies a pickup then rejects the client prediction', async () => {
    const { runner, inv, sent, chest, save, journal, finished } = taskHarness([{ id: 'step', kind: 'withdraw', target: 'chest', count: 2, item }]);
    chest(1, 0);
    const checkpoints: number[] = [];
    const capture = () => {
      if (!runner.rec.inflight && inv.cursor?.count === 2) checkpoints.push(Number(runner.rec.stepStates['step']?.data?.moved ?? 0));
    };
    save.mockImplementation(capture);
    journal.mockImplementation(async () => capture());
    sent.mockImplementation((name, packet) => {
      if (name === 'window_click') queueMicrotask(() => {
        inv.onTransaction(1, Number(packet.action), false);
        inv.onWindowItems(1, Array(37).fill(empty));
        inv.onSetSlot(-1, -1, stone(2));
      });
      return true;
    });
    runner.start('task');
    await finished();
    expect(runner.rec.stepStates['step']).toMatchObject({ confirmed: 2, data: { moved: 2 } });
    expect(checkpoints.length).toBeGreaterThan(0);
    expect(checkpoints.every((n) => n === 2)).toBe(true);
  });
  it.each(['pause', 'takeover', 'generation', 'hotbar'] as const)('does not send an uncommitted click after %s during fsync', async (change) => {
    const steps: Task['steps'] = change === 'hotbar'
      ? [{ id: 'step', kind: 'place_block', target: 'pos', item }]
      : [{ id: 'step', kind: 'withdraw', target: 'chest', count: 1, item }];
    const { runner, inst, inv, journal, sent, chest, finished } = taskHarness(steps);
    if (change === 'hotbar') inv.onSetSlot(0, 9, stone(1));
    else chest(1, 0);
    const writing = gate(), release = gate();
    journal.mockImplementationOnce(async () => { writing.release(); await release.promise; });
    expect(runner.start('task').ok).toBe(true);
    await writing.promise;
    if (change === 'generation') chest(1, 0);
    else if (change === 'takeover') inst.claimControl('web');
    else runner.pause();
    release.release();
    await finished();
    expect(sent.mock.calls.filter(([name]) => name === 'window_click')).toHaveLength(0);
    expect(runner.rec.inflight).toBeNull();
    expect(runner.rec.needsUserAck).toBe(false);
  });

  it('drops a journalled task click taken over while waiting for an earlier transaction', async () => {
    const { runner, inst, inv, chest, sent, finished } = taskHarness([{ id: 'step', kind: 'withdraw', target: 'chest', count: 1, item }]);
    chest(1, 0);
    sent.mockImplementation(() => true);
    const first = inv.click({ windowId: 1, gen: inv.open!.gen, slot: 1, button: 0, mode: 0, source: 'manual' });
    const entered = gate();
    const click = inv.click.bind(inv);
    vi.spyOn(inv, 'click').mockImplementation((...args) => { const r = click(...args); entered.release(); return r; });
    runner.start('task');
    await entered.promise;
    inst.claimControl('web');
    inv.onTransaction(1, 1, true);
    await first;
    await new Promise<void>((r) => setImmediate(r));
    expect(sent.mock.calls.filter(([name]) => name === 'window_click')).toHaveLength(1);
    await finished();
    expect(runner.rec.inflight).toBeNull();
  });

  it.each(['withdraw', 'collect', 'deposit'] as const)('commits each confirmed %s delta in the record clearing its marker', async (kind) => {
    const params = { id: 'step', target: 'chest', count: 2, item };
    const step: Task['steps'][number] = kind === 'collect' ? { ...params, kind, slots: [0], timeoutSec: 1 }
      : kind === 'deposit' ? { ...params, kind, slots: [0] } : { ...params, kind };
    const { runner, inv, chest, save, journal, finished } = taskHarness([step]);
    chest(kind === 'deposit' ? 0 : 4, kind === 'deposit' ? 4 : 0);
    const clean: { actual: number; confirmed: number; saved: number }[] = [];
    const capture = () => {
      if (runner.rec.inflight !== null || !inv.open) return;
      const owned = inv.countPlayer(item) + (inv.cursor?.count ?? 0);
      const state = runner.rec.stepStates['step'];
      clean.push({ actual: kind === 'deposit' ? 4 - owned : owned, confirmed: state?.confirmed ?? 0,
        saved: Number(state?.data?.[kind === 'collect' ? 'got' : 'moved'] ?? 0) });
    };
    save.mockImplementation(capture);
    journal.mockImplementation(async () => capture());
    runner.start('task');
    await finished();
    expect(runner.rec.status).toBe('completed');
    expect(clean.some((x) => x.actual === 2)).toBe(true);
    for (const snapshot of clean) {
      expect(snapshot.confirmed).toBe(snapshot.actual);
      expect(snapshot.saved).toBe(snapshot.actual);
    }
  });
});

describe('inventory serialisation and authoritative receipts', () => {
  it('checks creative permission again when the queued request reaches the wire', async () => {
    const { click, clicks, send, inv } = inventory();
    const first = click(9);
    let reason: string | null = null;
    const creative = inv.creativeSet(10, { id: 1, damage: 0, count: 2 }, 'manual', () => reason);
    reason = 'control released';
    inv.onTransaction(0, clicks()[0]!.action, true);
    await first;
    await new Promise<void>((r) => setImmediate(r));
    expect(send.mock.calls.filter(([name]) => name === 'set_creative_slot')).toHaveLength(0);
    expect(await creative).toMatchObject({ status: 'rejected', reason });
  });
  it('keeps FIFO when a new click arrives between confirmation and dequeue', async () => {
    const { inv, click, clicks } = inventory();
    const first = click(9), second = click(10);
    inv.onTransaction(0, clicks()[0]!.action, true);
    const third = click(11);
    await first;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(clicks().map((p) => p.slot)).toEqual([9, 10]);
    inv.onTransaction(0, clicks()[1]!.action, true);
    await second;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(clicks().map((p) => p.slot)).toEqual([9, 10, 11]);
    inv.onTransaction(0, clicks()[2]!.action, true);
    expect((await third).status).toBe('done');
  });

  it.each(['creative', 'button'] as const)('settles a %s snapshot waiter and queued resync on reset', async (kind) => {
    const { inv, clicks } = inventory();
    const id = kind === 'button' ? 1 : 0;
    if (id) {
      inv.onOpenWindow(1, 'minecraft:enchanting_table', 'Enchant', 2, null);
      inv.onWindowItems(1, Array(38).fill(empty));
    }
    const listeners = inv.listenerCount('changed');
    const work = kind === 'creative' ? inv.creativeSet(10, { id: 1, damage: 0, count: 2 }, 'manual')
      : inv.buttonClick({ windowId: 1, gen: inv.open!.gen, button: 0, source: 'manual' });
    inv.onTransaction(id, clicks()[0]!.action, false);
    const queued = inv.requestResync();
    inv.reset('reconnect');
    expect(inv.listenerCount('changed')).toBe(listeners);
    expect(clicks()).toHaveLength(1);
    expect((await work).status).toBe('unknown');
    expect((await queued).status).toBe('unknown');
    expect(inv.hasPending()).toBe(false);
  });

  it.each(['no change', 'source only', 'matching transfer', 'direct player slot'] as const)('requires authoritative source and destination changes for flattened Shift: %s', async (change) => {
    vi.useFakeTimers();
    const inv = new Inventory(() => {}, () => 64, undefined, '1.20.1');
    inv.settleMs = 0;
    inv.txTimeoutMs = 500;
    inv.allowResyncClick = false;
    const blank: FlattenedWireSlot = { present: false };
    const slots = Array<FlattenedWireSlot>(37).fill(blank);
    slots[0] = { present: true, itemId: 1, itemCount: 8 };
    inv.onWindowItems(0, Array(46).fill(blank), 0, blank);
    inv.onOpenWindow(1, 'minecraft:chest', 'Chest', 1, null);
    inv.onWindowItems(1, slots, 1, blank);
    const click = inv.click({ windowId: 1, gen: inv.open!.gen, slot: 0, button: 0, mode: 1, source: 'task' });
    inv.onWindowItems(1, slots, 2, blank);
    expect(inv.hasPending()).toBe(true);
    await vi.advanceTimersByTimeAsync(101);
    expect(inv.hasPending()).toBe(true);
    if (change !== 'no change') {
      inv.onSetSlot(1, 0, { present: true, itemId: 1, itemCount: 5 }, 3);
      expect(inv.hasPending()).toBe(true);
    }
    if (change === 'matching transfer') inv.onSetSlot(1, 1, { present: true, itemId: 1, itemCount: 3 }, 4);
    if (change === 'direct player slot') inv.onSetSlot(-2, 9, { present: true, itemId: 1, itemCount: 3 });
    await vi.advanceTimersByTimeAsync(500);
    const result = await click;
    if (change === 'matching transfer' || change === 'direct player slot') expect(result).toMatchObject({ status: 'done', movedCount: 3 });
    else expect(result.status).toBe('unknown');
  });
});
