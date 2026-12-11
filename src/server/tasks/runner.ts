import { EventEmitter } from 'node:events';
import type { Condition, EventHandler, LeafStep, Step, Task } from '../../shared/task.js';
import { findStep, flatten, isMomentary } from '../../shared/task.js';
import type { StepRuntime, TaskRuntimeView } from '../../shared/messages.js';
import type { ItemSpec, Target, TaskStatus, Vec3 } from '../../shared/types.js';
import { ActionError, Instance, REACH, sleep } from '../instance/instance.js';
import { matches, sameItem, type InvSlot } from '../inventory/slots.js';
import type { ClickRequest } from '../inventory/inventory.js';
import { JsonStore } from '../store/persist.js';
import { logger } from '../diag/log.js';
import { BlockRegistry, blockFamily, HOSTILE_MOBS } from '../world/blocks.js';
import { simplifyNbt } from '../mcp/nbt.js';
import { computeModListHash, makeBlockMachineKey, type KnowledgeStore } from '../mcp/knowledge.js';
import { evaluateCondition } from './conditions.js';
import type { ConditionEnvironment } from './conditions.js';

export { inWindow, wallMinutes } from './conditions.js';

/** how often event triggers are checked while a goto step is walking */
const EVENT_POLL_MS = 300;
/** a walk interrupted this often by events pauses the task instead of looping forever */
const MAX_WALK_INTERRUPTIONS = 10;

export interface RunRecord {
  taskId: string | null;
  status: TaskStatus;
  cursor: string[]; // path of step ids from root to the current step
  vars: Record<string, number | string>;
  stepStates: Record<string, StepRuntime & { data?: Record<string, number | boolean> }>;
  message: string | null;
  needsUserAck: boolean;
  /** description of a mutating operation that was sent but not resolved (crash safety) */
  inflight: string | null;
  reconcile: boolean;
  eventRuns: Record<string, { count: number; lastAt: number }>;
  eventActive: string | null;
  startedAt: number | null;
  itemBaseline: Record<string, number>;
  breakpoints: string[];
  queue: { taskIds: string[]; position: number; active: boolean };
}

const emptyRecord = (): RunRecord => ({
  taskId: null, status: 'idle', cursor: [], vars: {}, stepStates: {}, message: null, needsUserAck: false, inflight: null,
  reconcile: false, eventRuns: {}, eventActive: null, startedAt: null, itemBaseline: {}, breakpoints: [], queue: { taskIds: [], position: 0, active: false },
});

class PauseSignal extends Error {
  constructor(public status: TaskStatus, msg: string, public ack = false) { super(msg); }
}
class EndSignal extends Error {}

export interface RunnerDeps {
  getTask(id: string): Task | undefined;
  getTarget(id: string): Target | undefined;
  dataDir: string;
  notify(instanceId: string, msg: string): void;
  /** IANA time zone for wall-clock conditions (same as the scheduler) */
  timezone?: string;
  prepareTaskStart?(): { reason: string; released?: Promise<void> } | null;
  knowledge?: KnowledgeStore;
}

type Ctx = { signal: AbortSignal; task: Task; iterKey: string };

export class TaskRunner extends EventEmitter {
  rec: RunRecord;
  private store: JsonStore<RunRecord>;
  private ac: AbortController | null = null;
  private running = false;
  private resuming: AbortController | null = null;
  private stepMode = false;
  private skipBreakpointOnce: string | null = null;
  private pausing: { status: TaskStatus; msg: string } | null = null;

  constructor(public inst: Instance, private deps: RunnerDeps) {
    super();
    this.store = new JsonStore<RunRecord>(`${deps.dataDir}/runs/${inst.config.id}.json`, emptyRecord);
    let rec: RunRecord;
    try { rec = { ...emptyRecord(), ...this.store.load() }; } catch (e) {
      logger.error('task', (e as Error).message, inst.config.id);
      rec = emptyRecord();
    }
    // Conservative recovery after backend restart: never auto-continue.
    if (['running', 'waiting', 'event'].includes(rec.status)) {
      rec.status = 'paused';
      rec.message = '后端重启：任务已保守暂停。请检查现场后点击“继续”。';
    }
    if (rec.inflight) {
      rec.needsUserAck = true;
      rec.status = rec.status === 'completed' ? rec.status : 'failed';
      rec.message = `后端重启前有未确认的操作：${rec.inflight}。结果未知，请检查背包/容器后确认继续。`;
    }
    rec.eventActive = null;
    this.rec = rec;
    inst.onTakeover = (reason) => {
      if (this.isBusy()) this.requestPause('paused', `手动接管：${reason}`);
    };
    inst.on('lost', (_s: string, detail: string) => {
      if (this.running) this.requestPause('failed', `连接中断：${detail}。重连后需核对再继续。`);
    });
    inst.on('death', () => { if (this.running) this.requestPause('failed', '角色死亡'); });
  }

  save() { this.store.save(this.rec); }
  saveAsync(): Promise<void> { return this.store.saveAsync(this.rec); }

  view(): TaskRuntimeView {
    const t = this.rec.taskId ? this.deps.getTask(this.rec.taskId) : undefined;
    const ui: Record<string, StepRuntime> = {};
    for (const [k, v] of Object.entries(this.rec.stepStates)) {
      const id = k.split('@')[0]!;
      const { data: _d, ...rest } = v;
      ui[id] = rest;
    }
    const itemDelta: { label: string; delta: number }[] = [];
    for (const [k, base] of Object.entries(this.rec.itemBaseline)) {
      const [id, dmg] = k.split(':').map(Number) as [number, number];
      const now = this.inst.inv.playerSynced ? this.inst.inv.countPlayer({ id, damage: dmg }) : NaN;
      if (!Number.isNaN(now)) itemDelta.push({ label: this.inst.items.info(id, dmg).displayName, delta: now - base });
    }
    return {
      instanceId: this.inst.config.id, taskId: this.rec.taskId, taskName: t?.name ?? null, status: this.rec.status,
      currentStepId: this.rec.cursor[this.rec.cursor.length - 1] ?? null, message: this.rec.message, needsUserAck: this.rec.needsUserAck,
      stepStates: ui, vars: this.rec.vars, breakpoints: this.rec.breakpoints, eventActive: this.rec.eventActive, itemDelta,
      startedAt: this.rec.startedAt, queue: { taskIds: this.rec.queue.taskIds, position: this.rec.queue.position }, schedules: [],
    };
  }

  private changed(persist = true) {
    if (persist) this.save();
    this.emit('changed');
  }

  isBusy() { return this.running || !!this.resuming || ['running', 'waiting', 'event'].includes(this.rec.status); }
  isActiveOrPaused() { return this.isBusy() || ['paused', 'failed'].includes(this.rec.status); }

  // ------------------------------------------------------------------ control API
  private launchBlock(): { reason: string; released?: Promise<void> } | null {
    if (this.inst.controlOwner) return { reason: '请先释放手动控制权' };
    if (this.inst.conn !== 'ready') return { reason: `实例未就绪（${this.inst.conn}）` };
    return this.deps.prepareTaskStart?.() ?? null;
  }

  start(taskId: string): { ok: boolean; error?: string } {
    if (this.isBusy()) return { ok: false, error: '该实例已有任务在运行' };
    const task = this.deps.getTask(taskId);
    if (!task) return { ok: false, error: '任务不存在' };
    if (task.instanceId !== this.inst.config.id) return { ok: false, error: '任务属于其他实例，请先复制并重新绑定目标' };
    const bad = this.validateTargets(task);
    if (bad) return { ok: false, error: bad };
    const block = this.launchBlock();
    if (block) return { ok: false, error: block.reason };
    const q = this.rec.queue;
    const bps = this.rec.breakpoints;
    this.rec = { ...emptyRecord(), queue: q, breakpoints: bps, taskId, status: 'running', startedAt: Date.now() };
    // baseline for "item change" display (not used for completion accounting)
    for (const s of flatten(task.steps)) {
      const it = (s.step as { item?: ItemSpec; product?: ItemSpec; input?: ItemSpec });
      for (const spec of [it.item, it.product, it.input]) if (spec && spec.damage !== null) this.rec.itemBaseline[`${spec.id}:${spec.damage}`] = this.inst.inv.countPlayer(spec);
    }
    this.rec.message = null;
    logger.info('task', `开始任务 ${task.name}`, this.inst.config.id);
    this.launch();
    return { ok: true };
  }

  requestPause(status: TaskStatus, msg: string) {
    this.resuming?.abort();
    if (!this.running) {
      if (this.rec.status === 'waiting' || this.rec.status === 'running') { this.rec.status = status; this.rec.message = msg; this.changed(); }
      return;
    }
    this.pausing = { status, msg };
    if (this.queueTimer) { clearTimeout(this.queueTimer); this.queueTimer = null; }
    this.ac?.abort();
  }

  pause() { this.requestPause('paused', '用户暂停'); }

  async resume(ack: 'normal' | 'confirm_unknown', singleStep = false): Promise<{ ok: boolean; error?: string }> {
    if (this.isBusy()) return { ok: false, error: '任务正在运行或恢复中' };
    if (!this.rec.taskId || !['paused', 'failed'].includes(this.rec.status)) return { ok: false, error: '没有可继续的任务' };
    if (this.rec.needsUserAck && ack !== 'confirm_unknown') return { ok: false, error: '存在结果未知的操作，需要先确认已检查背包/容器' };
    const task = this.deps.getTask(this.rec.taskId);
    if (!task) return { ok: false, error: '任务已被删除' };
    const bad = this.validateTargets(task);
    if (bad) return { ok: false, error: bad };
    const controller = new AbortController();
    this.resuming = controller;
    const check = () => controller.signal.aborted ? '任务恢复已中止' : this.launchBlock()?.reason ?? null;
    try {
      const block = this.launchBlock();
      if (block?.released) {
        let aborted!: () => void;
        const cancelled = new Promise<void>((resolve) => { aborted = resolve; });
        controller.signal.addEventListener('abort', aborted, { once: true });
        try { if (!controller.signal.aborted) await Promise.race([block.released, cancelled]); }
        finally { controller.signal.removeEventListener('abort', aborted); }
      }
      const before = check();
      if (before) return { ok: false, error: before };
      if (this.inst.inv.open) this.inst.inv.closeWindow();
      if (!this.inst.inv.isReady().ok) await this.inst.inv.requestResync(check);
      if (!this.inst.inv.isReady().ok || this.inst.inv.hasPending()) await this.inst.waitInvReady(controller.signal, 5000);
      const after = check();
      if (after) return { ok: false, error: after };
      if (!this.inst.inv.isReady().ok) return { ok: false, error: '背包未同步' };
    } catch (e) {
      return { ok: false, error: `恢复任务失败：${(e as Error).message}` };
    } finally {
      this.resuming = null;
    }
    if (ack === 'confirm_unknown') {
      this.rec.needsUserAck = false;
      this.rec.inflight = null;
      if (this.rec.reconcile) this.rec.vars['reconcileRequested'] = 1;
      this.rec.reconcile = false;
      logger.warn('task', '用户确认未知结果后继续', this.inst.config.id);
    }
    const cur = this.rec.cursor[this.rec.cursor.length - 1];
    if (cur) this.skipBreakpointOnce = cur;
    this.rec.status = 'running';
    this.stepMode = singleStep;
    this.rec.message = '已重新核对，继续执行';
    this.launch();
    return { ok: true };
  }

  async step(): Promise<{ ok: boolean; error?: string }> {
    if (this.rec.status === 'idle' || this.rec.status === 'completed' || this.rec.status === 'cancelled') return { ok: false, error: '请先启动任务' };
    return this.resume('normal', true);
  }

  cancel() {
    this.resuming?.abort();
    if (this.queueTimer) { clearTimeout(this.queueTimer); this.queueTimer = null; }
    if (this.running) { this.pausing = { status: 'cancelled', msg: '用户取消' }; this.ac?.abort(); }
    else if (this.rec.taskId) { this.rec.status = 'cancelled'; this.rec.message = '用户取消'; this.rec.queue.active = false; this.changed(); }
    if (!this.running && this.inst.inv.open) this.inst.inv.closeWindow();
  }

  estop() {
    this.resuming?.abort();
    if (this.queueTimer) { clearTimeout(this.queueTimer); this.queueTimer = null; }
    this.rec.queue.active = false;
    this.inst.autoInput = null;
    if (this.running) { this.pausing = { status: 'paused', msg: '紧急停止' }; this.ac?.abort(); }
    else if (['waiting', 'running', 'event'].includes(this.rec.status)) { this.rec.status = 'paused'; this.rec.message = '紧急停止'; this.changed(); }
  }

  setBreakpoints(ids: string[]) { this.rec.breakpoints = ids; this.changed(); }

  setQueue(ids: string[]) {
    if (this.queueTimer) { clearTimeout(this.queueTimer); this.queueTimer = null; }
    this.rec.queue = { taskIds: ids, position: 0, active: false };
    this.changed();
  }
  startQueue(): { ok: boolean; error?: string } {
    if (!this.rec.queue.taskIds.length) return { ok: false, error: '队列为空' };
    const previous = this.rec.queue;
    const q = { ...previous, position: 0, active: true };
    this.rec.queue = q;
    const r = this.start(q.taskIds[0]!);
    if (!r.ok) this.rec.queue = previous;
    return r;
  }

  // ------------------------------------------------------------------ execution
  private launch() {
    if (this.queueTimer) { clearTimeout(this.queueTimer); this.queueTimer = null; }
    this.ac = new AbortController();
    this.running = true;
    this.pausing = null;
    this.changed();
    const task = this.deps.getTask(this.rec.taskId!)!;
    void this.execRoot(task, this.ac.signal);
  }

  private async execRoot(task: Task, signal: AbortSignal) {
    try {
      await this.execSeq(task.steps, [], { signal, task, iterKey: '' });
      this.rec.status = 'completed';
      this.rec.message = '任务完成';
      this.rec.cursor = [];
      logger.info('task', `任务完成 ${task.name}`, this.inst.config.id);
    } catch (e) {
      if (e instanceof EndSignal) {
        this.rec.status = 'completed'; this.rec.message = '在“结束”步骤处结束'; this.rec.cursor = [];
      } else if (e instanceof PauseSignal) {
        this.rec.status = e.status; this.rec.message = e.message; if (e.ack) this.rec.needsUserAck = true;
      } else if (this.pausing) {
        this.rec.status = this.pausing.status; this.rec.message = this.pausing.msg;
        if (this.rec.inflight) this.rec.needsUserAck = true;
      } else if (e instanceof ActionError) {
        this.rec.status = e.code === 'abort' ? 'paused' : 'failed';
        this.rec.message = e.message;
        if (e.code === 'unknown') this.rec.needsUserAck = true;
      } else {
        this.rec.status = 'failed';
        this.rec.message = `内部错误：${(e as Error).message}`;
        logger.error('task', (e as Error).stack ?? String(e), this.inst.config.id);
      }
    } finally {
      this.inst.autoInput = null;
      this.running = false;
      this.stepMode = false;
      this.rec.eventActive = null;
      // finished runs close the GUI they used (an open container blocks the player's own inventory clicks);
      // paused/failed runs leave it open so the user can inspect the container where it stopped
      if (!this.inst.controlOwner && (this.rec.status === 'cancelled' || this.rec.status === 'completed') && this.inst.inv.open) this.inst.inv.closeWindow();
      logger.info('task', `任务状态 -> ${this.rec.status}: ${this.rec.message ?? ''}`, this.inst.config.id);
      this.changed();
      if (this.rec.status === 'completed' && this.rec.queue.active) this.advanceQueue();
      else if (this.rec.status !== 'completed') this.rec.queue.active = this.rec.queue.active && ['paused', 'failed'].includes(this.rec.status);
    }
  }

  private queueTimer: NodeJS.Timeout | null = null;

  private advanceQueue() {
    if (this.queueTimer) clearTimeout(this.queueTimer);
    const q = this.rec.queue;
    q.position++;
    if (q.position >= q.taskIds.length) { q.active = false; this.changed(); return; }
    this.queueTimer = setTimeout(() => {
      this.queueTimer = null;
      const r = this.start(q.taskIds[q.position]!);
      if (!r.ok) { this.rec.message = `队列下一项无法启动：${r.error}`; q.active = false; this.changed(); }
    }, 300);
    this.queueTimer.unref?.();
  }

  private stateKey(id: string, ctx: Ctx) { return ctx.iterKey ? `${id}@${ctx.iterKey}` : id; }
  private ss(id: string, ctx: Ctx) {
    const k = this.stateKey(id, ctx);
    return (this.rec.stepStates[k] ??= { status: 'pending' });
  }

  private async execSeq(steps: Step[], path: string[], ctx: Ctx) {
    // resume support: skip to the step on the saved cursor at this depth
    let start = 0;
    const depth = path.length;
    const resumeId = this.rec.cursor.length > depth && this.rec.cursor.slice(0, depth).join('/') === path.join('/') ? this.rec.cursor[depth] : undefined;
    if (resumeId) { const i = steps.findIndex((s) => s.id === resumeId); if (i >= 0) start = i; }
    for (let i = start; i < steps.length; i++) {
      const s = steps[i]!;
      const p = [...path, s.id];
      if (this.ss(s.id, ctx).status === 'done' && s.kind !== 'loop' && s.kind !== 'if') continue;
      this.rec.cursor = p;
      await this.execStep(s, p, ctx);
    }
  }

  private async execStep(s: Step, path: string[], ctx: Ctx) {
    if (ctx.signal.aborted) throw new ActionError('已中止', 'abort');
    if (s.kind === 'if') {
      const key = `if:${this.stateKey(s.id, ctx)}`;
      let branch = this.rec.vars[key] as string | undefined;
      if (!branch) {
        branch = (await this.evalCond(s.cond, ctx, true)) ? 'then' : 'else';
        this.rec.vars[key] = branch;
        this.changed();
      }
      this.ss(s.id, ctx).detail = `分支: ${branch === 'then' ? '是' : '否'}`;
      await this.execSeq(branch === 'then' ? s.then : s.else, path, ctx);
      this.ss(s.id, ctx).status = 'done';
      return;
    }
    if (s.kind === 'loop') {
      const key = `loop:${this.stateKey(s.id, ctx)}`;
      const forever = s.mode === 'forever';
      if (forever && !s.body.length) throw new PauseSignal('failed', '持续循环需要至少一个步骤');
      const limit = forever ? Infinity : s.mode === 'count' ? Math.min(s.count, s.maxIterations) : s.maxIterations;
      let it = Number(this.rec.vars[key] ?? 0);
      const st = this.ss(s.id, ctx);
      st.status = 'running';
      const iterationKey = (index: number) => `${ctx.iterKey}${s.id}#${index};`;
      for (; it < limit; it++) {
        if (ctx.signal.aborted) throw new ActionError('已中止', 'abort');
        this.rec.vars[key] = it;
        this.rec.vars[`第${s.label ?? s.id}次`] = it + 1;
        if (s.mode === 'while' && s.cond && !(await this.evalCond(s.cond, { ...ctx }, true, it))) break;
        st.detail = forever ? `持续循环 · 第 ${it + 1} 次` : `第 ${it + 1}/${limit} 次`;
        this.changed();
        await this.execSeq(s.body, path, { ...ctx, iterKey: iterationKey(it) });
        // iteration done: cursor back to loop so resume continues at the next iteration
        this.rec.cursor = path;
        if (forever) {
          // Keep the latest round for display. Older checkpoints are no longer needed for resume.
          if (it > 0) {
            const previous = '@' + iterationKey(it - 1);
            for (const record of [this.rec.stepStates, this.rec.vars]) {
              for (const id of Object.keys(record)) if (id.includes(previous)) delete record[id];
            }
          }
          this.rec.vars[key] = it + 1;
          this.changed();
          await sleep(100, ctx.signal);
        }
      }
      if (s.mode === 'while' && it >= s.maxIterations) throw new PauseSignal('failed', `循环 ${s.label ?? s.id} 达到上限 ${s.maxIterations} 次（安全上限）`);
      delete this.rec.vars[key];
      st.status = 'done';
      st.detail = `完成 ${it} 次`;
      this.changed();
      return;
    }
    // leaf: breakpoints, events, then execute
    if (this.rec.breakpoints.includes(s.id) && this.skipBreakpointOnce !== s.id) {
      throw new PauseSignal('paused', `断点：${s.label ?? s.id}`);
    }
    this.skipBreakpointOnce = null;
    await this.checkEvents(ctx);
    const st = this.ss(s.id, ctx);
    st.status = 'running';
    this.rec.status = 'running';
    this.changed();
    await this.execLeaf(s, ctx);
    st.status = 'done';
    this.changed();
    if (this.stepMode) {
      // advance cursor past this step so "continue" doesn't redo it
      this.stepMode = false;
      throw new PauseSignal('paused', `单步完成：${s.label ?? s.id}`);
    }
  }

  // ------------------------------------------------------------------ events
  private async checkEvents(ctx: Ctx) {
    const handlers = ctx.task.events.filter((e) => e.enabled).sort((a, b) => b.priority - a.priority);
    for (const h of handlers) {
      if (this.rec.eventActive) return; // no re-entrance / recursion
      const runs = this.rec.eventRuns[h.id] ?? { count: 0, lastAt: 0 };
      if (Date.now() - runs.lastAt < h.cooldownSec * 1000) continue;
      // momentary triggers (damage, chat): only occurrences after the last handling / the task start count
      const since = Math.max(runs.lastAt, this.rec.startedAt ?? 0);
      if (!(await this.evalCond(h.trigger, ctx, false, 0, since))) continue;
      if (runs.count >= h.maxRunsPerTask) throw new PauseSignal('failed', `事件“${h.name}”已触发 ${runs.count} 次达到上限`);
      await this.runEvent(h, ctx);
    }
  }

  private async runEvent(h: EventHandler, ctx: Ctx) {
    const runs = (this.rec.eventRuns[h.id] ??= { count: 0, lastAt: 0 });
    runs.count++;
    runs.lastAt = Date.now();
    this.rec.eventActive = h.name;
    this.rec.status = 'event';
    this.rec.message = `事件处理中：${h.name}`;
    logger.info('task', `触发事件 ${h.name}`, this.inst.config.id);
    this.changed();
    try {
      for (const s of h.steps) {
        if (s.kind === 'if' || s.kind === 'loop' || s.kind === 'produce') throw new PauseSignal('failed', '事件步骤不允许包含判断/循环/生产');
        const key = `evt:${h.id}:${s.id}`;
        const evCtx = { ...ctx, iterKey: `evt${runs.count}` };
        this.rec.stepStates[key] = { status: 'running' };
        this.ss(s.id, evCtx).status = 'running'; // the handler step's own state (shown in the event editor)
        this.eventStepKey = this.stateKey(s.id, evCtx);
        try {
          await this.execLeaf(s as LeafStep, evCtx);
        } finally {
          this.eventStepKey = null;
        }
        this.ss(s.id, evCtx).status = 'done';
        this.rec.stepStates[key] = { status: 'done' };
      }
    } catch (e) {
      if (e instanceof PauseSignal || (e instanceof ActionError && e.code === 'abort')) throw e;
      throw new PauseSignal('failed', `事件“${h.name}”处理失败：${(e as Error).message}`, e instanceof ActionError && e.code === 'unknown');
    } finally {
      this.rec.eventActive = null;
    }
    // state triggers must be cleared by the handler; momentary ones (a hit, a message) are handled once
    if (!isMomentary(h.trigger) && (await this.evalCond(h.trigger, ctx, false))) throw new PauseSignal('failed', `事件“${h.name}”处理后触发条件仍成立，暂停`);
    this.rec.status = 'running';
    this.rec.message = `事件“${h.name}”处理完成，恢复主任务`;
    this.changed();
  }

  // ------------------------------------------------------------------ conditions
  /** `since`: momentary conditions only count occurrences after this time (ms) */
  private async evalCond(c: Condition, ctx: Ctx, mayAct: boolean, loopIndex = 0, since = 0): Promise<boolean> {
    const inv = this.inst.inv;
    const now = Date.now();
    const environment: ConditionEnvironment = {
      now,
      timezone: this.deps.timezone ?? 'Asia/Shanghai',
      damageLog: this.inst.damageLog,
      chatLog: this.inst.chatLog,
      dayTime: this.inst.dayTime,
      spawned: this.inst.spawned,
      position: this.inst.phys.pos,
      entities: this.inst.entities.values(),
      hostileMobs: new Set([...HOSTILE_MOBS, ...this.inst.observedHostileTypes]),
      food: this.inst.food,
      dimension: this.inst.world.dimension,
      health: this.inst.health,
      countPlayer: (item) => { this.requireInv(); return inv.countPlayer(item); },
      playerItemSpace: (item) => { this.requireInv(); return inv.playerItemSpace(item); },
      freePlayerSlots: () => { this.requireInv(); return inv.freePlayerSlots(); },
      slotCount: async (condition, canAct) => {
        const t = this.target(condition.target);
        const open = inv.open;
        const isOpen = open && open.origin && t.pos && open.origin.x === t.pos.x && open.origin.y === t.pos.y && open.origin.z === t.pos.z;
        if (!isOpen) {
          if (!canAct) return null;
          await this.ensureOpen(t, ctx);
        }
        const slots = inv.windowSlots(inv.open!.windowId);
        let count = 0;
        for (const i of condition.slots) { const s = slots[i] ?? null; if (s && (!condition.item || matches(s, condition.item))) count += s.count; }
        return count;
      },
      teNbtValue: (condition) => {
        const pos = condition.pos ?? (condition.target ? this.target(condition.target).pos : undefined);
        if (!pos) return undefined;
        const te = this.inst.world.getBlockEntity(pos.x, pos.y, pos.z);
        if (!te) return undefined;
        let cur: unknown = simplifyNbt(te.nbt);
        for (const seg of condition.path.split('.').filter(Boolean)) {
          if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
          cur = (cur as Record<string, unknown>)[seg];
        }
        return cur;
      },
      resolveTargetPos: (id) => this.target(id).pos,
    };
    return evaluateCondition(c, environment, mayAct, loopIndex, since);
  }

  private requireInv() {
    const r = this.inst.inv.isReady();
    if (!r.ok) throw new ActionError(r.reason!, 'blocked');
  }

  // ------------------------------------------------------------------ targets
  private target(id: string): Target {
    const t = this.deps.getTarget(id);
    if (!t) throw new PauseSignal('failed', `目标 ${id} 不存在（可能已删除）`);
    return t;
  }

  validateTargets(task: Task): string | null {
    const ids = new Set<string>();
    const walk = (steps: Step[]) => {
      for (const s of steps) {
        const a = s as Record<string, unknown>;
        for (const k of ['target', 'source', 'machine']) if (typeof a[k] === 'string') ids.add(a[k] as string);
        if (s.kind === 'if') { walk(s.then); walk(s.else); } else if (s.kind === 'loop') walk(s.body);
      }
    };
    walk(task.steps);
    task.events.forEach((e) => walk(e.steps));
    for (const id of ids) {
      const t = this.deps.getTarget(id);
      if (!t) return `任务引用的目标 ${id} 不存在`;
      if (t.instanceId !== this.inst.config.id) return `目标“${t.name}”属于其他实例`;
      if (t.server !== this.inst.serverId) return `目标“${t.name}”属于服务器 ${t.server}，当前是 ${this.inst.serverId}`;
    }
    return null;
  }

  /** dimension + block identity check for containers / machines */
  private checkTarget(t: Target) {
    if (t.dimension !== this.inst.world.dimension) throw new PauseSignal('failed', `目标“${t.name}”在维度 ${t.dimension}，角色当前在维度 ${this.inst.world.dimension}`);
    if ((t.kind === 'container' || t.kind === 'machine') && t.pos) {
      const st = this.inst.world.getState(t.pos.x, t.pos.y, t.pos.z);
      if (st === undefined) return; // not loaded yet: will be checked again when near
      if (t.expectBlockState !== undefined && !this.inst.blocks.sameBlockFamily(st, t.expectBlockState)) {
        const baseline = this.inst.targetAirBaseline.get(t.id) ?? 0;
        const teNow = this.inst.world.getBlockEntityId(t.pos.x, t.pos.y, t.pos.z);
        const airUnchanged = this.inst.world.airTransitionCount(t.pos.x, t.pos.y, t.pos.z) === baseline;
        if (t.expectTeId && teNow === t.expectTeId && airUnchanged) return;
        const now = this.inst.blocks.info(st).displayName;
        throw new PauseSignal('failed', `目标“${t.name}”已变化（期望 ${t.expectBlockName}，现在是 ${now}），相关操作已停止`);
      }
    }
  }

  private targetPos(t: Target): Vec3 {
    if (t.pos) return t.pos;
    if (t.min && t.max) return { x: Math.floor((t.min.x + t.max.x) / 2), y: t.min.y, z: Math.floor((t.min.z + t.max.z) / 2) };
    if (t.points?.length) return t.points[0]!;
    throw new PauseSignal('failed', `目标“${t.name}”没有位置`);
  }

  private async approach(pos: Vec3, range: number, ctx: Ctx, label: string) {
    if (this.inst.bodyDistTo(pos) <= range) return;
    this.setWait(null);
    const progress = (s: string) => { this.curState(ctx).detail = `前往${label}：${s}`; this.changed(false); };
    // Walking can take long: poll the event triggers meanwhile. A due trigger stops the walk (child signal only),
    // the handler runs through the normal checkEvents path (priority/cooldown/limit/no recursion), then the walk
    // is planned again from where the bot now stands.
    for (let interruptions = 0; ; interruptions++) {
      const poll = !this.rec.eventActive && ctx.task.events.some((e) => e.enabled);
      if (!poll) return this.inst.goto(pos, range, ctx.signal, progress);
      const child = new AbortController();
      const relay = () => child.abort();
      ctx.signal.addEventListener('abort', relay, { once: true });
      let due = false, busy = false;
      const timer = setInterval(() => {
        if (busy || due) return;
        busy = true;
        this.anyEventDue(ctx).then((d) => { if (d && !due) { due = true; child.abort(); } }, () => {}).finally(() => { busy = false; });
      }, EVENT_POLL_MS);
      timer.unref?.();
      try {
        await this.inst.goto(pos, range, child.signal, progress);
        return;
      } catch (e) {
        if (!due || ctx.signal.aborted) throw e;
      } finally {
        clearInterval(timer);
        ctx.signal.removeEventListener('abort', relay);
      }
      if (interruptions >= MAX_WALK_INTERRUPTIONS) throw new PauseSignal('failed', `前往${label}途中事件打断超过 ${MAX_WALK_INTERRUPTIONS} 次`);
      progress('事件打断，先处理事件');
      await this.checkEvents(ctx);
      if (this.inst.bodyDistTo(pos) <= range) return;
      progress('事件处理完毕，重新规划路线');
    }
  }

  /** would checkEvents run (or refuse) a handler right now? Read-only; used while walking. */
  private async anyEventDue(ctx: Ctx): Promise<boolean> {
    if (this.rec.eventActive) return false;
    for (const h of ctx.task.events) {
      if (!h.enabled) continue;
      const runs = this.rec.eventRuns[h.id] ?? { count: 0, lastAt: 0 };
      if (Date.now() - runs.lastAt < h.cooldownSec * 1000) continue;
      const since = Math.max(runs.lastAt, this.rec.startedAt ?? 0);
      if (await this.evalCond(h.trigger, ctx, false, 0, since)) return true;
    }
    return false;
  }

  private curState(ctx: Ctx) {
    if (this.rec.eventActive && this.eventStepKey) return (this.rec.stepStates[this.eventStepKey] ??= { status: 'running' });
    return this.ss(this.rec.cursor[this.rec.cursor.length - 1] ?? '_', ctx);
  }
  private setWait(w: string | null, deadline?: number) {
    // inside an event handler: the wait belongs to the handler step, and the task stays "事件处理中"
    if (this.rec.eventActive && this.eventStepKey) {
      const st = this.rec.stepStates[this.eventStepKey];
      if (st) { st.wait = w ?? undefined; st.deadline = deadline; }
      return;
    }
    const cur = this.rec.cursor[this.rec.cursor.length - 1];
    if (!cur) return;
    const st = Object.entries(this.rec.stepStates).filter(([k]) => k.split('@')[0] === cur).pop()?.[1];
    if (st) { st.wait = w ?? undefined; st.deadline = deadline; }
    this.rec.status = w ? 'waiting' : 'running';
  }
  /** state key of the event-handler step being executed (null outside handlers) */
  private eventStepKey: string | null = null;

  private async ensureOpen(t: Target, ctx: Ctx) {
    this.checkTarget(t);
    const pos = t.pos!;
    const open = this.inst.inv.open;
    if (open && open.origin && open.origin.x === pos.x && open.origin.y === pos.y && open.origin.z === pos.z && open.synced && !open.needsResync) return;
    await this.approach(pos, Math.min(3.5, REACH - 0.5), ctx, t.name);
    this.checkTarget(t);
    await this.inst.openContainer(pos, ctx.signal);
  }

  // ------------------------------------------------------------------ inventory helpers
  /** One click, persisted in-flight marker; result must be confirmed by server.
   *  Abort is honoured only BEFORE sending; once sent we wait (bounded) for the server result so
   *  confirmed progress is never lost to a pause. */
  private async click(slot: number, button: 0 | 1, ctx: Ctx, what: string, onConfirmed?: () => void) {
    const w = this.inst.inv.open;
    if (!w) throw new ActionError('容器窗口已关闭', 'blocked');
    return this.journalClick({ windowId: w.windowId, gen: w.gen, slot, button, mode: 0, source: 'task' },
      ctx, `${what}（窗口 ${w.windowId}/${w.gen} 槽位 ${slot}）`, onConfirmed);
  }

  private clickBlock(ctx: Ctx, windowId: number, gen: number): string | null {
    if (ctx.signal.aborted) return '操作已中止';
    if (this.inst.controlOwner) return '用户已手动接管';
    if (this.inst.conn !== 'ready') return '实例不再就绪';
    const inv = this.inst.inv;
    if ((inv.open?.windowId ?? 0) !== windowId || (inv.open?.gen ?? inv.playerGen) !== gen) return '库存窗口代次已变化';
    return null;
  }

  private async journalClick(req: ClickRequest, ctx: Ctx, what: string, onConfirmed?: () => void) {
    const check = () => this.clickBlock(ctx, req.windowId, req.gen);
    const before = check();
    if (before) throw new ActionError(before, 'abort');
    this.rec.inflight = what;
    try { await this.saveAsync(); }
    catch (e) { this.rec.inflight = null; throw e; }
    const blocked = check();
    const r = blocked ? { status: 'rejected', sent: false, reason: blocked } as const : await this.inst.inv.click(req, check);
    if (r.sent === false) {
      const stopped = blocked || check();
      this.rec.inflight = null;
      await this.saveAsync();
      throw new ActionError(r.reason ?? '点击未发送', stopped ? 'abort' : 'rejected');
    }
    const noAbort = new AbortController().signal;
    if (r.status === 'done' || r.status === 'rejected') {
      // Vanilla can execute slotClick and then reject the client's pre-state. Its snapshot and
      // cursor still contain the real transfer, which must be accounted before clearing the marker.
      await this.inst.waitInvReady(noAbort, 6000);
      const inv = this.inst.inv;
      if ((inv.open?.windowId ?? 0) !== req.windowId || (inv.open?.gen ?? inv.playerGen) !== req.gen) {
        throw new ActionError(`无法核对已发送点击的窗口：${what}`, 'unknown');
      }
      onConfirmed?.();
      this.rec.inflight = null;
      await this.saveAsync();
      this.changed(false);
      const stop = check();
      if (stop) throw new ActionError(stop, 'abort');
      if (r.status === 'rejected') throw new ActionError(`服务器拒绝了操作：${what}（${r.reason ?? ''}）`, 'rejected');
      return;
    }
    throw new ActionError(`操作结果未知：${what}（${r.reason ?? ''}）。为避免重复投入/取物已暂停。`, 'unknown');
  }

  private slotsNow(): InvSlot[] { const w = this.inst.inv.open!; return this.inst.inv.windowSlots(w.windowId); }
  /** Items matching `pred` on the PLAYER side of the open window (player slots + cursor).
   *  Machines/other players never change this side, so its delta is the exact confirmed amount we moved
   *  (a machine consuming input / producing output concurrently cannot distort the accounting). */
  private playerSideCount(pred: (x: InvSlot) => boolean): number {
    const [a, b] = this.playerRange();
    const slots = this.slotsNow();
    let n = 0;
    for (let i = a; i < b; i++) { const x = slots[i] ?? null; if (x && pred(x)) n += x.count; }
    const c = this.inst.inv.cursor;
    if (c && pred(c)) n += c.count;
    return n;
  }
  private playerRange(): [number, number] {
    const start = this.inst.inv.open!.playerStart;
    if (start < 0) throw new PauseSignal('failed', '无法核对窗口中的玩家背包位置');
    return [start, start + 36];
  }

  /** Put whatever is on the cursor into player slots (merge first, then empty). */
  private async stashCursor(ctx: Ctx, preferSlot: number | null) {
    const [a, b] = this.playerRange();
    for (let guard = 0; guard < 40 && this.inst.inv.cursor; guard++) {
      const cur = this.inst.inv.cursor;
      const slots = this.slotsNow();
      const lim = this.inst.items.info(cur.id, cur.damage).stackSize;
      let dest = -1;
      if (preferSlot !== null && preferSlot >= a && preferSlot < b && (!slots[preferSlot] || (sameItem(slots[preferSlot]!, cur) && slots[preferSlot]!.count < lim))) dest = preferSlot;
      if (dest < 0) for (let i = a; i < b; i++) if (slots[i] && sameItem(slots[i]!, cur) && slots[i]!.count < lim) { dest = i; break; }
      if (dest < 0) for (let i = a; i < b; i++) if (!slots[i]) { dest = i; break; }
      if (dest < 0) throw new PauseSignal('failed', '背包已满，光标上的物品无法放回（请手动处理光标物品）');
      await this.click(dest, 0, ctx, '放回光标物品');
    }
    if (this.inst.inv.cursor) throw new PauseSignal('failed', '光标物品无法放回背包');
  }

  /** Move up to `want` items out of container slot `from` (into cursor, then player slots).
   *  `onMoved` receives the confirmed decrease of the source slot even if interrupted. */
  private async moveToPlayer(from: number, want: number, ctx: Ctx, what: string, onMoved: (n: number) => void): Promise<number> {
    const before = this.slotsNow()[from];
    if (!before) return 0;
    if (this.inst.inv.cursor) await this.stashCursor(ctx, null);
    const same = (x: InvSlot) => sameItem(x, before);
    const baseline = this.playerSideCount(same);
    let moved = 0;
    const confirm = () => {
      const now = Math.max(0, this.playerSideCount(same) - baseline);
      if (now !== moved) onMoved(now - moved);
      moved = now;
    };
    await this.click(from, 0, ctx, `${what}：拿起`, confirm);
    let extra = (this.inst.inv.cursor?.count ?? 0) - want;
    for (let g = 0; extra > 0 && g < 64; g++, extra--) await this.click(from, 1, ctx, `${what}：退回多余`, confirm);
    await this.stashCursor(ctx, null);
    return moved;
  }

  /** Move up to `want` matching items from player slots into container slot `to`.
   *  `onMoved` receives each confirmed increase of the target slot, even if interrupted. */
  private async moveToContainer(spec: ItemSpec, to: number, want: number, ctx: Ctx, what: string, onMoved: (n: number) => void): Promise<number> {
    const [a, b] = this.playerRange();
    let moved = 0;
    for (let guard = 0; moved < want && guard < 40; guard++) {
      const slots = this.slotsNow();
      const dst = slots[to] ?? null;
      if (dst && !matches(dst, spec)) throw new PauseSignal('failed', `目标槽位 ${to} 被其他物品占用（${this.inst.items.info(dst.id, dst.damage).displayName}）`);
      const lim = this.inst.items.info(spec.id, spec.damage ?? 0).stackSize;
      const cap = lim - (dst?.count ?? 0);
      if (cap <= 0) break;
      let src = -1;
      for (let i = a; i < b; i++) if (matches(slots[i] ?? null, spec)) { src = i; break; }
      if (src < 0) break;
      const isSpec = (x: InvSlot) => matches(x, spec);
      const baseline = this.playerSideCount(isSpec);
      let delta = 0;
      const confirm = () => {
        const now = Math.max(0, baseline - this.playerSideCount(isSpec));
        if (now !== delta) { moved += now - delta; onMoved(now - delta); }
        delta = now;
      };
      await this.click(src, 0, ctx, `${what}：拿起`);
      const n = Math.min(want - moved, cap, this.inst.inv.cursor?.count ?? 0);
      if ((this.inst.inv.cursor?.count ?? 0) <= n) await this.click(to, 0, ctx, `${what}：放入全部`, confirm);
      else for (let k = 0; k < n; k++) await this.click(to, 1, ctx, `${what}：放入1个`, confirm);
      await this.stashCursor(ctx, src);
      if (delta <= 0) throw new PauseSignal('failed', `槽位 ${to} 没有接收物品（机器可能不接受该物品）`);
    }
    return moved;
  }

  // ------------------------------------------------------------------ leaf steps
  /** sleeps while still handling events (every ~500ms); inside an event handler events are not checked (no recursion) */
  private async waitWithEvents(ms: number, ctx: Ctx) {
    const end = Date.now() + ms;
    let nextCheck = Date.now() + 500;
    while (Date.now() < end) {
      await sleep(Math.min(250, Math.max(0, end - Date.now())), ctx.signal);
      if (Date.now() >= nextCheck) { nextCheck = Date.now() + 500; await this.eventPoint(ctx); }
    }
  }

  /** safe point inside waiting steps: run due event handlers (then the wait continues) */
  private async eventPoint(ctx: Ctx) {
    if (this.rec.eventActive) return;
    const prev = this.rec.status;
    await this.checkEvents(ctx);
    if (prev === 'waiting' && this.rec.status === 'running') { this.rec.status = 'waiting'; this.changed(false); }
  }

  private checkAuth(ctx: Ctx, kind: 'mine' | 'place' | 'attack', areaId?: string) {
    const a = ctx.task.auth;
    if (kind === 'mine' && !a.allowMine) throw new PauseSignal('failed', '任务未授权采集');
    if (kind === 'place' && !a.allowPlace) throw new PauseSignal('failed', '任务未授权放置');
    if (kind === 'attack' && !a.allowAttack) throw new PauseSignal('failed', '任务未授权攻击');
    if (areaId && !a.areas.includes(areaId)) throw new PauseSignal('failed', '该区域不在任务授权区域内');
  }

  private inArea(t: Target, p: Vec3) {
    return !!t.min && !!t.max && p.x >= t.min.x && p.x <= t.max.x + 0.999 && p.y >= t.min.y && p.y <= t.max.y + 0.999 && p.z >= t.min.z && p.z <= t.max.z + 0.999;
  }

  private async execLeaf(s: LeafStep, ctx: Ctx): Promise<void> {
    const st = this.ss(s.id, ctx);
    const data = (st.data ??= {});
    this.inst.requireReady();
    switch (s.kind) {
      case 'goto': {
        const t = this.target(s.target);
        this.checkTarget(t);
        await this.approach(this.targetPos(t), Math.max(0.5, s.range), ctx, t.name);
        return;
      }
      case 'follow_route': {
        const t = this.target(s.target);
        this.checkTarget(t);
        const pts = t.points ?? [];
        const startIdx = Number(data.idx ?? 0);
        for (let i = startIdx; i < pts.length; i++) {
          st.detail = `路径点 ${i + 1}/${pts.length}`;
          this.changed(false);
          await this.inst.goto(pts[i]!, 1.2, ctx.signal);
          data.idx = i + 1;
          this.save();
        }
        return;
      }
      case 'open_container': await this.ensureOpen(this.target(s.target), ctx); return;
      case 'close_container': if (this.inst.inv.open) this.inst.inv.closeWindow(); return;
      case 'withdraw': {
        const t = this.target(s.target);
        st.target = s.count;
        let moved = Number(data.moved ?? 0);
        for (let guard = 0; moved < s.count && guard < 100; guard++) {
          await this.ensureOpen(t, ctx);
          const slots = this.slotsNow();
          const w = this.inst.inv.open!;
          let from = -1;
          for (let i = 0; i < w.containerSlots; i++) if (matches(slots[i] ?? null, s.item)) { from = i; break; }
          if (from < 0) throw new PauseSignal('failed', `来源“${t.name}”中 ${s.item.label ?? s.item.id} 不足：还差 ${s.count - moved} 个`);
          const m = await this.moveToPlayer(from, s.count - moved, ctx, `从${t.name}取${s.item.label ?? ''}`, (n) => {
            moved += n; data.moved = moved; st.confirmed = moved;
          });
          if (m <= 0) throw new PauseSignal('failed', '取物没有产生可确认的变化');
        }
        return;
      }
      case 'deposit': {
        const t = this.target(s.target);
        const all = s.count === 'all';
        if (all && data.wanted === undefined) {
          this.requireInv();
          data.wanted = this.inst.inv.countPlayer(s.item);
          this.save();
        }
        const wanted = s.count === 'all' ? Number(data.wanted) : s.count;
        st.target = wanted;
        let moved = Number(data.moved ?? 0);
        for (const slot of s.slots) {
          if (moved >= wanted) break;
          await this.ensureOpen(t, ctx);
          if (all) {
            if (slot >= this.inst.inv.open!.containerSlots) throw new PauseSignal('failed', `槽位 ${slot} 不属于容器`);
            const dest = this.slotsNow()[slot];
            if (dest && !matches(dest, s.item)) continue;
          }
          await this.moveToContainer(s.item, slot, wanted - moved, ctx, `向${t.name}槽位${slot}放入`, (n) => {
            moved += n; data.moved = moved; st.confirmed = moved;
          });
        }
        if (moved < wanted) throw new PauseSignal('failed', `只放入了 ${moved}/${wanted} 个（背包材料不足或目标槽位已满）`);
        return;
      }
      case 'wait_slot': {
        const t = this.target(s.target);
        const deadline = Date.now() + s.timeoutSec * 1000;
        await this.ensureOpen(t, ctx);
        for (;;) {
          const slots = this.slotsNow();
          const n = s.slots.reduce((acc, i) => acc + (matches(slots[i] ?? null, s.item) ? slots[i]!.count : 0), 0);
          st.confirmed = n; st.target = s.count;
          if (n >= s.count) { this.setWait(null); return; }
          if (Date.now() > deadline) throw new PauseSignal('failed', `等待槽位物品超时（${s.timeoutSec}s）：当前 ${n}/${s.count}`);
          this.setWait(`等待槽位 ${s.slots.join(',')} 达到 ${s.count}`, deadline);
          this.changed(false);
          await sleep(300, ctx.signal);
          await this.eventPoint(ctx);
          if (!this.inst.inv.open) await this.ensureOpen(t, ctx);
        }
      }
      case 'collect': {
        const t = this.target(s.target);
        st.target = s.count;
        let got = Number(data.got ?? 0);
        let lastNew = Date.now();
        while (got < s.count) {
          await this.ensureOpen(t, ctx);
          let progressed = false;
          for (const slot of s.slots) {
            const cur = this.slotsNow()[slot];
            if (!cur || !matches(cur, s.item)) continue;
            const m = await this.moveToPlayer(slot, s.count - got, ctx, `从${t.name}收取`, (n) => {
              got += n; data.got = got; st.confirmed = got;
            });
            if (m > 0) progressed = true;
            if (got >= s.count) break;
          }
          if (got >= s.count) break;
          if (progressed) { lastNew = Date.now(); continue; }
          const deadline = lastNew + s.timeoutSec * 1000;
          if (Date.now() > deadline) throw new PauseSignal('failed', `收取超时：${s.timeoutSec}s 内无新产物（已确认 ${got}/${s.count}）`);
          this.setWait('等待产物出现', deadline);
          this.changed(false);
          await sleep(400, ctx.signal);
        }
        this.setWait(null);
        return;
      }
      case 'produce': return this.produce(s, ctx);
      case 'mine_area': {
        const t = this.target(s.target);
        this.checkAuth(ctx, 'mine', t.id);
        this.checkTarget(t);
        const names = new Set(s.blocks.map((b) => b.replace(/^minecraft:/, '')));
        // "*" = every diggable block in the area. Vanilla names must exist, so a typo fails with a reason instead of
        // silently mining nothing ("mod:name" cannot be checked before such a block is seen).
        const unknown = [...names].filter((n) => n !== '*' && !n.includes(':') && !this.inst.blocks.hasVanillaBlock(n));
        if (unknown.length) throw new PauseSignal('failed', `未知的方块名：${unknown.join('、')}（请用注册名，如 stone、dirt；* 表示区域内全部可挖方块）`);
        let mined = Number(data.mined ?? 0);
        st.target = s.maxBlocks;
        const failed = new Set<string>();
        let seen = false;
        while (mined < s.maxBlocks) {
          const cand = this.findBlockInArea(t, names, failed);
          if (!cand) break;
          seen = true;
          try {
            await this.approach(cand, 3.5, ctx, '采集点');
            await this.inst.dig(cand, ctx.signal);
            mined++;
            data.mined = mined; st.confirmed = mined;
            this.changed();
          } catch (e) {
            if (e instanceof ActionError && (e.code === 'abort')) throw e;
            failed.add(`${cand.x},${cand.y},${cand.z}`);
            logger.warn('task', `采集 (${cand.x},${cand.y},${cand.z}) 失败：${(e as Error).message}`, this.inst.config.id);
            if (failed.size >= 5) throw new PauseSignal('failed', `多个方块采集失败（最后：${(e as Error).message}）`);
          }
        }
        if (!seen && mined === 0) {
          const allowed = [...names].join(', ');
          st.detail = `区域内没有匹配的方块（允许：${allowed}）`;
          logger.warn('task', `区域采集「${t.name}」：区域内没有匹配的方块（允许：${allowed}）`, this.inst.config.id);
        } else st.detail = `已采集 ${mined}`;
        return;
      }
      case 'place_block': {
        const t = this.target(s.target);
        this.checkAuth(ctx, 'place');
        this.checkTarget(t);
        const pos = t.pos!;
        // placement must lie inside one of the task's authorised areas (same rule as mining/combat)
        const okArea = ctx.task.auth.areas.some((id) => { const a = this.deps.getTarget(id); return !!a && a.kind === 'area' && this.inArea(a, { x: pos.x + 0.5, y: pos.y + 0.5, z: pos.z + 0.5 }); });
        if (!okArea) throw new PauseSignal('failed', `放置位置 (${pos.x},${pos.y},${pos.z}) 不在任务授权区域内`);
        const curState = this.inst.world.getState(pos.x, pos.y, pos.z);
        if (curState !== undefined && this.inst.blocks.matchesItem(curState, s.item.id, this.inst.items)) return; // already placed (resume-safe)
        await this.equipHotbar(s.item, ctx);
        await this.approach(pos, 3.5, ctx, t.name);
        this.rec.inflight = `放置方块于 (${pos.x},${pos.y},${pos.z})`;
        await this.saveAsync();
        await this.inst.place(pos, ctx.signal);
        this.rec.inflight = null;
        await this.saveAsync();
        return;
      }
      case 'combat_area': return this.combat(s, ctx);
      case 'wait': {
        const end = Number(data.end ?? Date.now() + s.seconds * 1000);
        data.end = end;
        this.setWait(`等待 ${s.seconds}s`, end);
        this.changed();
        await this.waitWithEvents(Math.max(0, end - Date.now()), ctx);
        this.setWait(null);
        return;
      }
      case 'wait_until': {
        const deadline = Number(data.deadline ?? Date.now() + s.timeoutSec * 1000);
        data.deadline = deadline;
        const since = Number(data.since ?? Date.now()); // momentary conditions: only what happens while waiting
        data.since = since;
        for (;;) {
          if (await this.evalCond(s.cond, ctx, true, 0, since - 1)) { this.setWait(null); return; }
          if (Date.now() > deadline) throw new PauseSignal('failed', `等待条件超时（${s.timeoutSec}s）`);
          this.setWait('等待条件成立', deadline);
          this.changed(false);
          await sleep(500, ctx.signal);
          await this.eventPoint(ctx);
        }
      }
      case 'notify':
        logger.info('notify', s.message, this.inst.config.id);
        this.deps.notify(this.inst.config.id, s.message);
        return;
      case 'pause':
        st.status = 'done';
        this.rec.cursor = [...this.rec.cursor];
        throw new PauseSignal('paused', s.message || '任务中的暂停步骤');
      case 'end':
        throw new EndSignal();
    }
  }

  private findBlockInArea(t: Target, names: Set<string>, skip: Set<string>): Vec3 | null {
    if (!t.min || !t.max) throw new PauseSignal('failed', '采集目标不是区域');
    let best: Vec3 | null = null, bd = Infinity;
    const p = this.inst.phys.pos;
    for (let x = t.min.x; x <= t.max.x; x++) for (let y = t.min.y; y <= t.max.y; y++) for (let z = t.min.z; z <= t.max.z; z++) {
      if (skip.size > 0 && skip.has(`${x},${y},${z}`)) continue;
      const info = this.inst.world.getInfo(x, y, z);
      // Wildcard "*" excludes mod blocks (namespace present) and TileEntity blocks to protect machines/ritual blocks.
      const matched = !!info && (names.has(info.name) || (names.has('*') && info.diggable && !info.name.includes(':') && !this.inst.world.hasBlockEntity(x, y, z)));
      if (!matched) continue;
      const d = (x - p.x) ** 2 + (y - p.y) ** 2 + (z - p.z) ** 2;
      if (d < bd) { bd = d; best = { x, y, z }; }
    }
    return best;
  }

  private async equipHotbar(spec: ItemSpec, ctx: Ctx) {
    const inv = this.inst.inv;
    const before = this.clickBlock(ctx, inv.open?.windowId ?? 0, inv.open?.gen ?? inv.playerGen);
    if (before) throw new ActionError(before, 'abort');
    this.requireInv();
    for (let i = 0; i < 9; i++) if (matches(inv.player[36 + i] ?? null, spec)) { this.inst.holdHotbar(i); return; }
    let src = -1;
    for (let i = 9; i <= 35; i++) if (matches(inv.player[i] ?? null, spec)) { src = i; break; }
    if (src < 0) throw new PauseSignal('failed', `背包中没有 ${spec.label ?? spec.id}`);
    if (inv.open) inv.closeWindow();
    let dst = 36 + inv.heldSlot;
    for (let i = 0; i < 9; i++) if (!inv.player[36 + i]) { dst = 36 + i; break; }
    const gen = inv.playerGen;
    const clickP = (slot: number, what: string) => this.journalClick({ windowId: 0, gen, slot, button: 0, mode: 0, source: 'task' }, ctx, what);
    await clickP(src, '整理快捷栏：拿起');
    await clickP(dst, '整理快捷栏：放入');
    if (inv.cursor) await clickP(src, '整理快捷栏：放回');
    const stop = this.clickBlock(ctx, 0, gen);
    if (stop) throw new ActionError(stop, 'abort');
    this.inst.holdHotbar(dst - 36);
  }

  private async combat(s: Extract<LeafStep, { kind: 'combat_area' }>, ctx: Ctx) {
    const t = this.target(s.target);
    this.checkAuth(ctx, 'attack', t.id);
    this.checkTarget(t);
    const st = this.ss(s.id, ctx);
    const data = (st.data ??= {});
    const end = Number(data.end ?? Date.now() + s.durationSec * 1000);
    data.end = end;
    let kills = Number(data.kills ?? 0);
    st.target = s.maxKills;
    const hitIds = new Set<number>();
    /** entities we failed to path to: skipped for 10s (prevents a hot retry loop) */
    const unreachable = new Map<number, number>();
    const reachable = (id: number) => (unreachable.get(id) ?? 0) < Date.now();
    const onDestroy = (e: { id: number; kind: string }) => { if (hitIds.has(e.id) && e.kind === 'mob') { kills++; data.kills = kills; st.confirmed = kills; this.changed(); } };
    /** walk onto the nearest reachable dropped item in the area; false = nothing (left) to pick up */
    const pickOne = async () => {
      const p = this.inst.phys.pos;
      const items = [...this.inst.entities.values()].filter((e) => e.kind === 'item' && this.inArea(t, e.pos) && reachable(e.id));
      items.sort((a, b) => Math.hypot(a.pos.x - p.x, a.pos.z - p.z) - Math.hypot(b.pos.x - p.x, b.pos.z - p.z));
      const it = items[0];
      if (!it) return false;
      st.detail = `拾取掉落物（击杀 ${kills}）`;
      this.changed(false);
      // +0.25: a resting item's fixed-point y (1.7: 1/32 steps) can read just below the block top it lies on
      const cell = { x: Math.floor(it.pos.x), y: Math.floor(it.pos.y + 0.25), z: Math.floor(it.pos.z) };
      const ok = await this.inst.goto(cell, 0.6, ctx.signal).then(() => true, (e) => { if (e instanceof ActionError && e.code === 'abort') throw e; return false; });
      await sleep(400, ctx.signal);
      // unreachable, or still lying there after we stood on it (inventory full): skip it for 10 s
      if (!ok || this.inst.entities.has(it.id)) unreachable.set(it.id, Date.now() + 10_000);
      return true;
    };
    this.inst.on('entity.destroyed', onDestroy);
    try {
      while (Date.now() < end && kills < s.maxKills) {
        if (this.inst.health <= s.retreatHealth) throw new PauseSignal('failed', `生命值 ${this.inst.health} 低于撤退阈值 ${s.retreatHealth}，已停止战斗`);
        const p = this.inst.phys.pos;
        const mobs = [...this.inst.entities.values()].filter((e) => e.kind === 'mob' && s.mobs.includes(e.type) && this.inArea(t, e.pos) && reachable(e.id));
        mobs.sort((a, b) => Math.hypot(a.pos.x - p.x, a.pos.z - p.z) - Math.hypot(b.pos.x - p.x, b.pos.z - p.z));
        const m = mobs[0];
        if (m) {
          const d = Math.hypot(m.pos.x - p.x, m.pos.y - p.y, m.pos.z - p.z);
          if (d > 3) {
            if (!this.inArea(t, p) && !this.inArea(t, m.pos)) throw new PauseSignal('failed', '目标离开授权区域');
            const ok = await this.inst.goto({ x: Math.floor(m.pos.x), y: Math.floor(m.pos.y), z: Math.floor(m.pos.z) }, 2.2, ctx.signal).then(() => true, (e) => { if (e instanceof ActionError && e.code === 'abort') throw e; return false; });
            if (!ok) { unreachable.set(m.id, Date.now() + 10_000); await sleep(300, ctx.signal); }
            continue;
          }
          hitIds.add(m.id);
          this.inst.attack(m.id);
          st.detail = `攻击 ${m.type}#${m.id}，击杀 ${kills}`;
          this.changed(false);
          await sleep(650, ctx.signal);
          continue;
        }
        if (s.pickup && await pickOne()) continue;
        this.setWait('区域内暂无目标', end);
        this.changed(false);
        await sleep(500, ctx.signal);
      }
      // maxKills reached: the last kill's drops are still on the ground — collect what lies in the area (bounded)
      if (s.pickup && kills >= s.maxKills) {
        const stop = Math.min(end, Date.now() + 10_000);
        while (Date.now() < stop && await pickOne()) { /* one item per round */ }
      }
    } finally {
      this.inst.off('entity.destroyed', onDestroy);
      this.setWait(null);
    }
  }

  // ------------------------------------------------------------------ produce (recipe) — the core quantity semantics
  private async produce(s: Extract<LeafStep, { kind: 'produce' }>, ctx: Ctx) {
    const st = this.ss(s.id, ctx);
    const d = (st.data ??= {}) as Record<string, number | boolean>;
    const src = this.target(s.source);
    const mach = this.target(s.machine);
    const ratio = s.inputPerOutput;
    let collected = Number(d.collected ?? 0); // confirmed NEW products collected this run
    let deposited = Number(d.deposited ?? 0); // confirmed inputs this run put into the machine
    let uncounted = Number(d.uncounted ?? 0); // products still expected from pre-existing inputs (not ours)
    let lastOut = Number(d.lastOut ?? Date.now());
    st.target = s.count;
    const updateProgress = () => { Object.assign(d, { collected, deposited, uncounted, lastOut }); st.confirmed = collected; };
    const persist = () => { updateProgress(); this.changed(); };
    const observe = () => {
      const slots = this.slotsNow();
      let inM = 0, out = 0, foreign = 0;
      for (const i of s.inputSlots) { const x = slots[i] ?? null; if (x) { if (matches(x, s.input)) inM += x.count; else foreign++; } }
      for (const i of s.outputSlots) { const x = slots[i] ?? null; if (x) { if (matches(x, s.product)) out += x.count; else foreign++; } }
      return { inM, out, foreign };
    };
    const tolerance = ratio * 2; // inputs a machine may hold internally while processing
    let machineSnap: {
      key: string;
      reg: string;
      meta: number | null;
      teId: string | null;
      windowType: string;
      containerSlots: number;
      modListHash: string;
    } | null = null;
    const captureMachineSnap = () => {
      if (machineSnap || !mach.pos || !this.inst.inv.open) return;
      const stBlock = this.inst.world.getState(mach.pos.x, mach.pos.y, mach.pos.z);
      if (stBlock === undefined) return;
      const info = this.inst.blocks.info(stBlock);
      const rawName = info.name;
      if (!rawName || /^\d+$/.test(rawName)) return;
      const reg = rawName.includes(':') ? rawName : `minecraft:${rawName}`;
      const meta = info.meta;
      const teId = this.inst.world.getBlockEntityId(mach.pos.x, mach.pos.y, mach.pos.z) ?? null;
      const windowType = this.inst.inv.open.type;
      const containerSlots = this.inst.inv.open.containerSlots;
      const modListHash = computeModListHash(this.inst.fmlMods());
      const key = makeBlockMachineKey({ reg, meta, teId, windowType, containerSlots });
      machineSnap = { key, reg, meta, teId, windowType, containerSlots, modListHash };
    };
    const markFailure = () => {
      const snap = machineSnap;
      if (snap && this.deps.knowledge) this.deps.knowledge.recordFailure(snap.key);
    };

    for (let guard = 0; guard < 10000; guard++) {
      await this.ensureOpen(mach, ctx);
      captureMachineSnap();
      let o = observe();
      if (o.foreign) {
        markFailure();
        throw new PauseSignal('failed', '机器输入/输出槽中有非本配方的物品，无法归因，已暂停');
      }
      if (!d.init) {
        d.startedClean = o.inM === 0 && o.out === 0;
        if (o.out > 0 || o.inM > 0) {
          if (s.preexistingOutput === 'pause') throw new PauseSignal('failed', `机器在开始前已有 ${o.inM} 个原料 / ${o.out} 个产物，无法区分是否属于本次任务。请清空机器，或把“已有产物”策略改为“收取但不计入”。`);
          uncounted = Math.floor(o.inM / ratio) + o.out;
          d.foreignRem = o.inM % ratio; // leftover pre-existing inputs that can't form a full product
        }
        d.init = true;
        persist();
      }
      if (this.rec.vars['reconcileRequested']) {
        d.tainted = true;
        // user confirmed after a discrepancy: trust observed machine content
        deposited = collected * ratio + Math.max(0, o.inM + o.out * ratio - uncounted * ratio);
        delete this.rec.vars['reconcileRequested'];
        persist();
      }
      if (this.rec.reconcile || this.rec.needsUserAck) d.tainted = true;
      // attribution balance: what should be inside the machine vs. what is observed
      const ourInFlight = deposited - collected * ratio;
      const expected = ourInFlight + uncounted * ratio + Number(d.foreignRem ?? 0);
      const observed = o.inM + o.out * ratio;
      if (observed > expected) {
        d.tainted = true;
        this.rec.reconcile = true;
        throw new PauseSignal('failed', `机器中物品多于可归因数量（观察 ${observed} > 预期 ${expected}，可能有人手动放入）。确认后将以当前机器内容为准继续。`, true);
      }
      if (expected - observed > tolerance) {
        d.tainted = true;
        this.rec.reconcile = true;
        throw new PauseSignal('failed', `机器中物品少于预期（观察 ${observed} < 预期 ${expected}，可能被手动取走）。确认后将以当前机器内容为准继续。`, true);
      }
      try {
        // leftover on the cursor (e.g. after a rejected click + resync) goes back to the player first;
        // inside the try so a rejection here uses the same bounded budget
        if (this.inst.inv.cursor) await this.stashCursor(ctx, null);
        // 1) collect outputs
        let tookAny = false;
        for (const slot of s.outputSlots) {
          const x = this.slotsNow()[slot] ?? null;
          if (!x || !matches(x, s.product)) continue;
          if (this.inst.inv.freePlayerSlots() === 0 && this.inst.inv.countPlayer(s.product) % 64 === 0) throw new PauseSignal('failed', '背包已满，无法收取产物');
          const want = x.count; // take everything present: may include uncounted ones
          await this.moveToPlayer(slot, want, ctx, `从${mach.name}收取产物`, (m) => {
            if (m <= 0) return;
            const u = Math.min(uncounted, m);
            uncounted -= u;
            // never count more than can be attributed to inputs WE deposited
            const attributable = Math.floor(deposited / ratio) - collected;
            const counted = Math.min(m - u, Math.max(0, attributable));
            if (m - u > counted) logger.warn('task', `收取的产物中有 ${m - u - counted} 个无法归因，不计入`, this.inst.config.id);
            collected += counted;
            if (counted > 0) d.rejects = 0; // confirmed progress resets the rejection budget
            lastOut = Date.now();
            tookAny = true;
            if (u) logger.info('task', `收取 ${u} 个开始前已存在的产物（不计入本次完成量）`, this.inst.config.id);
            updateProgress();
          });
        }
        if (collected >= s.count) {
          const snap = machineSnap as {
            key: string;
            reg: string;
            meta: number | null;
            teId: string | null;
            windowType: string;
            containerSlots: number;
            modListHash: string;
          } | null;
          if (d.startedClean && !d.tainted && snap && this.deps.knowledge) {
            const slotRoles: Record<number, string> = {};
            for (const idx of s.inputSlots) slotRoles[idx] = 'input';
            for (const idx of s.outputSlots) slotRoles[idx] = 'output';
            this.deps.knowledge.recordCleanMachineRun({
              key: snap.key,
              kind: 'block_machine',
              reg: snap.reg,
              meta: snap.meta,
              teId: snap.teId,
              windowType: snap.windowType,
              containerSlots: snap.containerSlots,
              modListHash: snap.modListHash,
              slotRoles,
            });
          }
          st.detail = `完成：本次新增 ${collected}（目标 ${s.count}）`;
          if (this.inst.inv.open) this.inst.inv.closeWindow();
          persist();
          return;
        }
        if (tookAny) continue;
        o = observe();
        // 2) top up inputs: only what is still needed for the remaining products
        const inFlight = deposited - collected * ratio;
        const need = (s.count - collected) * ratio - inFlight;
        if (need > 0) {
          const batch = Math.min(need, s.batch * ratio);
          const have = this.inst.inv.countPlayer(s.input);
          if (have < batch) {
            await this.withdrawFrom(src, s.input, batch - have, ctx);
            continue; // reopen machine next loop
          }
          let placed = 0;
          for (const slot of s.inputSlots) {
            if (placed >= batch) break;
            await this.moveToContainer(s.input, slot, batch - placed, ctx, `向${mach.name}投入原料`, (n) => {
              placed += n; deposited += n; updateProgress();
            });
          }
          if (placed === 0) {
            markFailure();
            throw new PauseSignal('failed', '输入槽已满或不接受原料');
          }
          lastOut = Math.max(lastOut, Date.now());
          persist();
          continue;
        }
      } catch (e) {
        if (!(e instanceof ActionError) || e.code !== 'rejected') throw e;
        const n = Number(d.rejects ?? 0) + 1;
        d.rejects = n;
        persist();
        if (n > 3) {
          markFailure();
          throw new PauseSignal('failed', `服务器连续拒绝点击 ${n - 1} 次后仍失败：${e.message}；已确认完成 ${collected}/${s.count}`);
        }
        logger.warn('task', `服务器拒绝了一次点击（机器内容在点击途中变化）；已完整同步，按服务器状态重新核对后继续（${n}/3）`, this.inst.config.id);
        continue; // cursor leftovers are stashed at the start of the next round (same budget)
      }
      // 3) wait for the machine
      const deadline = lastOut + s.timeoutSec * 1000;
      if (Date.now() > deadline) {
        markFailure();
        throw new PauseSignal('failed', `等待产物超时（${s.timeoutSec}s 无新产物）；机器内原料 ${o.inM}，已确认完成 ${collected}/${s.count}`);
      }
      this.setWait(`等待机器产出（已确认 ${collected}/${s.count}，机器内原料 ${o.inM}）`, deadline);
      st.detail = `本次新增 ${collected}/${s.count}；本次投入 ${deposited}`;
      this.changed(false);
      await sleep(500, ctx.signal);
      this.setWait(null);
    }
    throw new PauseSignal('failed', '生产步骤循环次数达到安全上限');
  }

  private async withdrawFrom(t: Target, spec: ItemSpec, count: number, ctx: Ctx) {
    let moved = 0;
    for (let guard = 0; moved < count && guard < 50; guard++) {
      await this.ensureOpen(t, ctx);
      const slots = this.slotsNow();
      const w = this.inst.inv.open!;
      let from = -1;
      for (let i = 0; i < w.containerSlots; i++) if (matches(slots[i] ?? null, spec)) { from = i; break; }
      if (from < 0) throw new PauseSignal('failed', `原料来源“${t.name}”中 ${spec.label ?? spec.id} 不足：还差 ${count - moved}`);
      const m = await this.moveToPlayer(from, count - moved, ctx, `从${t.name}取原料`, (n) => { moved += n; });
      if (m <= 0) throw new PauseSignal('failed', '取原料没有产生可确认的变化');
    }
  }
}

export function stepById(task: Task, id: string) { return findStep(task.steps, id); }

