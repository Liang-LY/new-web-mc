import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { InstanceConfig, Target } from '../../shared/types.js';
import type { Task } from '../../shared/task.js';
import { referencedTargets, remapTargets, taskSchema } from '../../shared/task.js';
import { Instance } from './instance.js';
import { TaskRunner } from '../tasks/runner.js';
import { Scheduler, nextRun, fmtZoned, type Schedule } from '../tasks/scheduler.js';
import { JsonStore } from '../store/persist.js';
import { logger } from '../diag/log.js';
import { AccountStore } from '../auth/accounts.js';
import { SkinCache } from '../auth/skins.js';
import { McpCoordinator } from '../mcp/control.js';
import { KnowledgeStore } from '../mcp/knowledge.js';

export const MAX_INSTANCES = 3;
const MAX_COLLISION_MARKS = 500;

interface Entry { inst: Instance; runner: TaskRunner }

export const newId = (p: string) => `${p}_${crypto.randomBytes(5).toString('hex')}`;

/** Owns all instances and shared/persisted app data. Each instance's state stays inside its Entry. */
export class Manager extends EventEmitter {
  entries = new Map<string, Entry>();
  private cfgStore: JsonStore<InstanceConfig[]>;
  private targetStore: JsonStore<Target[]>;
  private taskStore: JsonStore<Task[]>;
  targets: Target[];
  tasks: Task[];
  scheduler: Scheduler;
  /** saved login accounts (tokens stay here) and the player-skin cache */
  accounts: AccountStore;
  skins = new SkinCache();
  mcp: McpCoordinator;
  knowledge: KnowledgeStore;
  private ephemeralTasks = new Map<string, Task>();

  constructor(public dataDir: string, public tz: string, accounts?: AccountStore) {
    super();
    this.accounts = accounts ?? new AccountStore(dataDir);
    this.mcp = new McpCoordinator(this);
    this.knowledge = new KnowledgeStore(dataDir);
    this.accounts.on('changed', () => { for (const e of this.entries.values()) if (e.inst.config.auth === 'account') this.emit('summary', e.inst.config.id); });
    this.cfgStore = new JsonStore(`${dataDir}/instances.json`, () => []);
    this.targetStore = new JsonStore(`${dataDir}/targets.json`, () => []);
    this.taskStore = new JsonStore(`${dataDir}/tasks.json`, () => []);
    this.targets = this.targetStore.load();
    this.tasks = this.taskStore.load().filter((t) => {
      const r = taskSchema.safeParse(t);
      if (!r.success) logger.error('store', `任务 ${t?.id} 数据无效，已跳过（原文件保留）: ${r.error.issues[0]?.message}`);
      return r.success;
    });
    for (const c of this.cfgStore.load()) this.addEntry(c);
    this.scheduler = new Scheduler(dataDir, tz, (s) => this.fireSchedule(s), () => { for (const e of this.entries.values()) this.emit('runtime', e.inst.config.id); });
  }

  start() { this.scheduler.start(); }

  private addEntry(c: InstanceConfig) {
    const inst = new Instance(c);
    inst.sessionProvider = (accountId) => this.accounts.session(accountId);
    inst.skins = this.skins;
    inst.labelFor = (accountId) => this.accounts.labelOf(accountId);
    const runner = new TaskRunner(inst, {
      getTask: (id) => this.tasks.find((t) => t.id === id) ?? this.ephemeralTasks.get(id),
      getTarget: (id) => this.targets.find((t) => t.id === id),
      dataDir: this.dataDir,
      notify: (iid, msg) => this.emit('notify', iid, msg),
      timezone: this.tz,
      prepareTaskStart: () => this.mcp.prepareTaskStart(c.id),
      knowledge: this.knowledge,
    });
    this.mcp.attachInstance(inst);
    runner.on('changed', () => this.emit('runtime', c.id));
    inst.on('summary', () => this.emit('summary', c.id));
    inst.on('ready', () => this.emit('summary', c.id));
    this.entries.set(c.id, { inst, runner });
    this.emit('instance.added', c.id);
    return { inst, runner };
  }

  get(id: string): Entry {
    const e = this.entries.get(id);
    if (!e) throw new Error('实例不存在');
    return e;
  }

  /** account-based login: the account must exist; the stored name is the account's (display only) */
  private checkAuth(cfg: Omit<InstanceConfig, 'id'>): Omit<InstanceConfig, 'id'> {
    if (cfg.auth !== 'account') { const { accountId: _drop, ...rest } = cfg; return { ...rest, auth: 'offline' }; }
    const acc = this.accounts.list().find((a) => a.id === cfg.accountId);
    if (!acc) throw new Error('选择的登录账号不存在，请先在「设置 → 账号」里添加');
    return { ...cfg, username: acc.name.slice(0, 16) };
  }

  create(cfgIn: Omit<InstanceConfig, 'id'>): InstanceConfig {
    if (this.entries.size >= MAX_INSTANCES) throw new Error(`最多支持 ${MAX_INSTANCES} 个实例`);
    const cfg = this.checkAuth(cfgIn);
    const c: InstanceConfig = { ...cfg, id: newId('inst') };
    this.addEntry(c);
    this.saveCfg();
    return c;
  }

  update(id: string, cfgIn: Omit<InstanceConfig, 'id'>) {
    const e = this.get(id);
    const cfg = this.checkAuth(cfgIn);
    if (e.inst.conn !== 'disconnected' && e.inst.conn !== 'lost' && e.inst.conn !== 'error') throw new Error('请先断开连接再修改配置');
    e.inst.reconfigure({ ...cfg, collisionOverrides: e.inst.config.collisionOverrides, id });
    this.saveCfg();
  }

  /** user collision mark for a mod block type (persisted in the instance config; applies immediately, also while
   *  connected: movement and path finding read the registry on every step) */
  setCollision(id: string, reg: string, mode: 'full' | 'none' | 'auto') {
    const e = this.get(id);
    const o = { ...(e.inst.config.collisionOverrides ?? {}) };
    if (mode === 'auto') delete o[reg];
    else {
      if (!(reg in o) && Object.keys(o).length >= MAX_COLLISION_MARKS) throw new Error(`最多标记 ${MAX_COLLISION_MARKS} 种方块`);
      o[reg] = mode;
    }
    e.inst.config = { ...e.inst.config, collisionOverrides: o };
    e.inst.blocks.setOverrides(o);
    this.saveCfg();
  }

  /** Toggle allowResyncClick for an instance without requiring disconnect. */
  setAllowResyncClick(id: string, allow: boolean) {
    const e = this.get(id);
    e.inst.config = { ...e.inst.config, allowResyncClick: allow };
    e.inst.inv.allowResyncClick = allow;
    this.saveCfg();
    this.emit('summary', id);
  }

  remove(id: string) {
    const e = this.get(id);
    if (e.runner.isBusy()) throw new Error('任务运行中，不能删除实例');
    this.mcp.detachInstance(id);
    e.inst.disconnect(true);
    e.inst.removeAllListeners();
    this.entries.delete(id);
    this.saveCfg();
  }

  private saveCfg() { this.cfgStore.save([...this.entries.values()].map((e) => e.inst.config)); }

  summaries() {
    return [...this.entries.values()].map((e) => e.inst.summary(this.taskInfo(e)));
  }
  summary(id: string) { const e = this.get(id); return e.inst.summary(this.taskInfo(e)); }
  private taskInfo(e: Entry) {
    const r = e.runner.rec;
    const t = r.taskId ? (this.tasks.find((x) => x.id === r.taskId) ?? this.ephemeralTasks.get(r.taskId)) : undefined;
    return { taskId: r.taskId, name: t?.name ?? null, status: r.status, stepId: r.cursor[r.cursor.length - 1] ?? null, message: r.message ?? undefined };
  }

  setEphemeralTask(task: Task) {
    this.ephemeralTasks.set(task.id, task);
    if (this.ephemeralTasks.size > 32) {
      const oldest = this.ephemeralTasks.keys().next().value;
      if (oldest) this.ephemeralTasks.delete(oldest);
    }
  }

  annotateTarget(instanceId: string, targetId: string, patch: { note?: string; slotNotes?: Record<number, string>; protected?: boolean }): Target {
    this.get(instanceId);
    const idx = this.targets.findIndex((t) => t.id === targetId && t.instanceId === instanceId);
    if (idx < 0) throw new Error(`目标不存在或不属于该实例：${targetId}`);
    const next: Target = { ...this.targets[idx]!, ...patch };
    this.targets = [...this.targets.slice(0, idx), next, ...this.targets.slice(idx + 1)];
    this.targetStore.save(this.targets);
    this.emit('targets', instanceId);
    return next;
  }

  runtimeView(id: string) {
    const e = this.get(id);
    const v = e.runner.view();
    v.schedules = this.scheduler.forInstance(id).map((s) => {
      const n = nextRun(s, Date.now(), this.tz);
      return { id: s.id, taskId: s.taskId, kind: s.kind, at: s.at, enabled: s.enabled, lastNote: s.lastNote, nextRun: n ? fmtZoned(n, this.tz) : null };
    });
    return v;
  }

  // ---------------- targets
  upsertTarget(instanceId: string, t: Omit<Target, 'id' | 'instanceId' | 'server' | 'dimension' | 'createdAt'> & { id?: string }): Target {
    const e = this.get(instanceId);
    if (e.inst.conn !== 'ready') throw new Error('需要实例连接并就绪后，才能在世界中绑定目标（记录维度与方块校验信息）');
    const existing = t.id ? this.targets.find((x) => x.id === t.id) : undefined;
    if (existing && existing.instanceId !== instanceId) throw new Error('目标属于其他实例');
    const full: Target = {
      ...existing, ...t, id: existing?.id ?? newId('tg'), instanceId, server: e.inst.serverId, dimension: e.inst.world.dimension,
      createdAt: existing?.createdAt ?? Date.now(),
    } as Target;
    if ((t.kind === 'container' || t.kind === 'machine' || t.kind === 'position') && !t.pos) throw new Error('该类型目标需要位置');
    if (t.kind === 'area' && (!t.min || !t.max)) throw new Error('区域需要两个角点');
    if (t.kind === 'route' && !(t.points?.length)) throw new Error('路线至少需要一个路径点');
    if (t.kind === 'area' && t.min && t.max) {
      const vol = (Math.abs(t.max.x - t.min.x) + 1) * (Math.abs(t.max.y - t.min.y) + 1) * (Math.abs(t.max.z - t.min.z) + 1);
      if (vol > 64 * 64 * 32) throw new Error('区域过大（上限 131072 方块）');
      full.min = { x: Math.min(t.min.x, t.max.x), y: Math.min(t.min.y, t.max.y), z: Math.min(t.min.z, t.max.z) };
      full.max = { x: Math.max(t.min.x, t.max.x), y: Math.max(t.min.y, t.max.y), z: Math.max(t.min.z, t.max.z) };
    }
    if ((t.kind === 'container' || t.kind === 'machine') && t.pos) {
      const st = e.inst.world.getState(t.pos.x, t.pos.y, t.pos.z);
      if (st === undefined) throw new Error('该位置所在区块未加载，无法记录校验信息');
      if (st === 0) throw new Error('该位置是空气，不是容器/机器');
      full.expectBlockState = st;
      full.expectBlockName = e.inst.blocks.info(st).displayName;
      full.expectTeId = e.inst.world.getBlockEntityId(t.pos.x, t.pos.y, t.pos.z);
      e.inst.targetAirBaseline.set(full.id, e.inst.world.airTransitionCount(t.pos.x, t.pos.y, t.pos.z));
    }
    this.targets = [...this.targets.filter((x) => x.id !== full.id), full];
    this.targetStore.save(this.targets);
    this.emit('targets', instanceId);
    return full;
  }

  deleteTarget(instanceId: string, id: string) {
    const used = this.tasks.filter((t) => t.instanceId === instanceId && referencedTargets(t).includes(id));
    if (used.length) throw new Error(`目标被任务使用：${used.map((t) => t.name).join('、')}`);
    this.targets = this.targets.filter((t) => !(t.id === id && t.instanceId === instanceId));
    this.targetStore.save(this.targets);
    this.emit('targets', instanceId);
  }

  // ---------------- tasks
  saveTask(t: Task) {
    this.get(t.instanceId);
    for (const id of referencedTargets(t)) {
      const tg = this.targets.find((x) => x.id === id);
      if (!tg) throw new Error(`引用的目标不存在：${id}`);
      if (tg.instanceId !== t.instanceId) throw new Error(`目标“${tg.name}”属于其他实例，需要重新绑定`);
    }
    const running = [...this.entries.values()].find((e) => e.runner.rec.taskId === t.id && e.runner.isBusy());
    if (running) throw new Error('任务运行中，不能修改（请先暂停或取消）');
    const next = { ...t, updatedAt: Date.now() };
    this.tasks = [...this.tasks.filter((x) => x.id !== t.id), next];
    this.taskStore.save(this.tasks);
    this.emit('tasks');
    return next;
  }

  deleteTask(id: string) {
    const busy = [...this.entries.values()].find((e) => e.runner.rec.taskId === id && e.runner.isActiveOrPaused());
    if (busy) throw new Error('任务正在执行或暂停中，请先取消');
    this.tasks = this.tasks.filter((t) => t.id !== id);
    this.taskStore.save(this.tasks);
    this.emit('tasks');
  }

  /** Share a template to another instance: every referenced target must be explicitly re-mapped. */
  copyTask(id: string, toInstance: string, mapping: Record<string, string>) {
    const src = this.tasks.find((t) => t.id === id);
    if (!src) throw new Error('任务不存在');
    this.get(toInstance);
    for (const [from, to] of Object.entries(mapping)) {
      const tg = this.targets.find((x) => x.id === to);
      if (!tg || tg.instanceId !== toInstance) throw new Error(`映射目标 ${to}（对应 ${from}）不属于目标实例`);
    }
    const remapped = remapTargets(src, mapping);
    const copy: Task = { ...remapped, id: newId('task'), instanceId: toInstance, name: `${src.name}（副本）`, updatedAt: Date.now() };
    return this.saveTask(copy);
  }

  // ---------------- schedules
  upsertSchedule(instanceId: string, s: { id?: string; taskId: string; kind: 'once' | 'daily'; at: string; enabled: boolean }) {
    const task = this.tasks.find((t) => t.id === s.taskId);
    if (!task || task.instanceId !== instanceId) throw new Error('任务不属于该实例');
    if (s.kind === 'daily' && !/^\d{2}:\d{2}$/.test(s.at)) throw new Error('每日时间格式应为 HH:MM');
    if (s.kind === 'once' && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(s.at)) throw new Error('单次时间格式应为 YYYY-MM-DDTHH:MM');
    const sched: Schedule = { id: s.id ?? newId('sch'), instanceId, taskId: s.taskId, kind: s.kind, at: s.at, enabled: s.enabled, lastNote: null };
    this.scheduler.upsert(sched);
  }

  private fireSchedule(s: Schedule): string {
    const e = this.entries.get(s.instanceId);
    if (!e) return '实例不存在，跳过';
    if (e.runner.isBusy()) return '实例正在执行其他任务，本次跳过（不排队补跑）';
    const r = e.runner.start(s.taskId);
    return r.ok ? '已启动' : `未启动：${r.error}`;
  }

  estopAll() {
    this.mcp.onEstopAll();
    for (const e of this.entries.values()) e.runner.estop();
  }
}
