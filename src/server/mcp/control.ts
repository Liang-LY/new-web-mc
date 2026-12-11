import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import type { Manager } from '../instance/manager.js';
import type { Instance } from '../instance/instance.js';
import { ActionError } from '../instance/instance.js';
import type { McpActivityEntry, McpHelpKind, McpHelpView, McpLockReason, McpStateView, Vec3 } from '../../shared/types.js';
import { logger } from '../diag/log.js';
import { RollingNoiseTracker } from './receipt.js';

interface ActiveAction {
  id: string;
  tool: string;
  controller: AbortController;
  startedAt: number;
  released: Promise<void>;
}

interface HelpEntry extends McpHelpView {
  waiter?: { resolve: (res: { decision: 'approve' | 'deny' | 'done'; note?: string }) => void; timer: NodeJS.Timeout | null };
}

interface InstanceMcpSlot {
  lockedByHuman: boolean;
  lockReason: McpLockReason;
  lockDetail: string;
  activeAction: ActiveAction | null;
  help: HelpEntry[];
  recentActions: McpActivityEntry[];
  noise: RollingNoiseTracker | null;
  cleanups: (() => void)[];
}

const MAX_HELP_HISTORY = 12;
const MAX_ACTIVITY_HISTORY = 40;

export class McpCoordinator extends EventEmitter {
  private slots = new Map<string, InstanceMcpSlot>();
  /** Protected-area first-use approvals: `${instanceId}|${areaId}|${reg}` */
  private approvedAreaItems = new Set<string>();
  private disposed = false;
  private activeSessions = 0;

  constructor(private mgr: Manager) {
    super();
  }

  private slot(instanceId: string): InstanceMcpSlot {
    let s = this.slots.get(instanceId);
    if (!s) {
      s = { lockedByHuman: false, lockReason: 'none', lockDetail: '', activeAction: null, help: [], recentActions: [], noise: null, cleanups: [] };
      this.slots.set(instanceId, s);
    }
    return s;
  }

  attachInstance(inst: Instance) {
    const id = inst.config.id;
    const s = this.slot(id);
    if (s.cleanups.length > 0) return;

    const abortFor = (why: string) => {
      this.abortActive(id, why);
    };
    const onLost = () => abortFor('实例连接已断开');
    const onWorldReset = (_dim: number, reason: string) => abortFor(`世界重置: ${reason}`);
    const onDeath = () => abortFor('角色死亡');

    if (!s.noise) s.noise = new RollingNoiseTracker(inst);

    inst.on('lost', onLost);
    inst.on('world.reset', onWorldReset);
    inst.on('death', onDeath);
    s.cleanups.push(
      () => inst.off('lost', onLost),
      () => inst.off('world.reset', onWorldReset),
      () => inst.off('death', onDeath),
    );
  }

  detachInstance(instanceId: string) {
    const s = this.slots.get(instanceId);
    if (!s) return;
    this.abortActive(instanceId, '实例已移除');
    for (const h of s.help) {
      if (h.waiter) {
        if (h.waiter.timer) clearTimeout(h.waiter.timer);
        h.waiter.resolve({ decision: 'deny', note: '实例已移除' });
        h.waiter = undefined;
      }
    }
    for (const fn of s.cleanups) fn();
    s.cleanups = [];
    s.noise?.dispose();
    s.noise = null;
    this.slots.delete(instanceId);
    for (const k of [...this.approvedAreaItems]) {
      if (k.startsWith(instanceId + '|')) this.approvedAreaItems.delete(k);
    }
  }

  private abortActive(instanceId: string, reason: string) {
    const s = this.slots.get(instanceId);
    if (!s?.activeAction || s.activeAction.controller.signal.aborted) return;
    const a = s.activeAction;
    logger.warn('mcp', `中止在飞动作 ${a.tool}: ${reason}`, instanceId);
    a.controller.abort(new ActionError(reason, 'abort'));
    const entry = this.mgr.entries.get(instanceId);
    if (entry) entry.inst.autoInput = null;
  }

  prepareTaskStart(instanceId: string): { reason: string; released?: Promise<void> } | null {
    const s = this.slots.get(instanceId);
    if (this.disposed) return { reason: '实例控制服务已关闭' };
    if (s?.lockedByHuman) return { reason: s.lockDetail || '请先解除手动控制锁定' };
    if (!s?.activeAction) return null;
    const action = s.activeAction;
    this.abortActive(instanceId, '自动化任务请求控制权');
    return { reason: `正在等待 MCP 动作「${action.tool}」退出，请稍后重试`, released: action.released };
  }

  noiseCheckFor(instanceId: string): (posKey: string) => boolean {
    const tracker = this.slots.get(instanceId)?.noise;
    return tracker ? (pk) => tracker.isNoisy(pk) : () => false;
  }

  private emitState(instanceId: string) {
    this.emit('state', this.stateView(instanceId));
  }

  setSessionCount(count: number) {
    const next = Math.max(0, Math.floor(count));
    if (next === this.activeSessions) return;
    this.activeSessions = next;
    this.emit('sessions', next);
  }

  setActiveToolLabel(instanceId: string, label: string) {
    const s = this.slots.get(instanceId);
    if (!s?.activeAction) return;
    s.activeAction.tool = label.slice(0, 64);
    this.emitState(instanceId);
  }

  recordToolStart(
    instanceId: string,
    tool: string,
    category: McpActivityEntry['category'],
    argsSummary: string,
  ): string | null {
    if (this.disposed || !this.mgr.entries.has(instanceId)) return null;
    const s = this.slot(instanceId);
    const id = `act_${crypto.randomBytes(4).toString('hex')}`;
    const entry: McpActivityEntry = {
      id,
      t: Date.now(),
      instanceId,
      tool,
      category,
      argsSummary: argsSummary.slice(0, 140),
      status: 'running',
    };
    s.recentActions.push(entry);
    if (s.recentActions.length > MAX_ACTIVITY_HISTORY) {
      s.recentActions.splice(0, s.recentActions.length - MAX_ACTIVITY_HISTORY);
    }
    this.emitState(instanceId);
    return id;
  }

  recordToolFinish(instanceId: string, entryId: string | null, ok: boolean, resultSummary: string) {
    if (!entryId || this.disposed) return;
    const s = this.slots.get(instanceId);
    if (!s) return;
    const entry = s.recentActions.find((a) => a.id === entryId);
    if (!entry) return;
    entry.status = ok ? 'ok' : 'error';
    entry.durationMs = Math.max(0, Date.now() - entry.t);
    entry.resultSummary = resultSummary.slice(0, 140);
    this.emitState(instanceId);
  }

  clearActivity(instanceId: string) {
    this.mgr.get(instanceId);
    const s = this.slot(instanceId);
    if (!s.recentActions.length) return;
    s.recentActions = [];
    this.emitState(instanceId);
  }

  stateView(instanceId: string): McpStateView {
    const s = this.slots.get(instanceId);
    const inst = this.mgr.entries.get(instanceId)?.inst;
    const humanOwner = !!inst?.controlOwner;
    const locked = !!(s?.lockedByHuman || humanOwner);
    const lockReason: McpLockReason = s?.lockedByHuman ? s.lockReason : humanOwner ? 'manual_takeover' : 'none';
    const lockDetail = s?.lockDetail || (humanOwner ? '网页用户持有手动控制权' : '');
    return {
      instanceId,
      locked,
      lockReason,
      ...(lockDetail ? { lockDetail } : {}),
      activeTool: s?.activeAction?.tool ?? null,
      pendingHelp: (s?.help ?? [])
        .filter((h) => h.status === 'pending')
        .map(({ waiter: _w, ...view }) => view),
      recentActions: (s?.recentActions ?? []).map((a) => ({ ...a })),
      activeSessions: this.activeSessions,
    };
  }

  onHumanClaim(instanceId: string) {
    const s = this.slot(instanceId);
    this.abortActive(instanceId, '网页用户手动接管控制权');
    s.lockedByHuman = true;
    s.lockReason = 'manual_takeover';
    s.lockDetail = '网页用户手动接管控制权';
    this.emitState(instanceId);
  }

  onHumanRelease(instanceId: string) {
    const s = this.slot(instanceId);
    const inst = this.mgr.entries.get(instanceId)?.inst;
    if (inst?.controlOwner) return;
    if (s.lockReason === 'manual_takeover') {
      s.lockedByHuman = false;
      s.lockReason = 'none';
      s.lockDetail = '';
      this.emitState(instanceId);
    }
  }

  onEstopAll() {
    for (const id of this.mgr.entries.keys()) {
      const s = this.slot(id);
      this.abortActive(id, '全局急停已触发');
      s.lockedByHuman = true;
      s.lockReason = 'estop';
      s.lockDetail = '全局急停已锁定 MCP 写操作';
      this.emitState(id);
    }
  }

  manualLock(instanceId: string, detail?: string) {
    this.mgr.get(instanceId);
    const s = this.slot(instanceId);
    this.abortActive(instanceId, detail || '网页用户已在 MCP 面板暂停 AI 写操作');
    s.lockedByHuman = true;
    s.lockReason = 'user_lock';
    s.lockDetail = (detail || '已在 MCP 面板暂停 AI 写操作').slice(0, 120);
    logger.info('mcp', `已手动锁定 MCP 写操作: ${s.lockDetail}`, instanceId);
    this.emitState(instanceId);
  }

  unlock(instanceId: string) {
    const { inst } = this.mgr.get(instanceId);
    if (inst.controlOwner) {
      throw new Error('请先在控制台释放网页端手动控制权');
    }
    const s = this.slot(instanceId);
    s.lockedByHuman = false;
    s.lockReason = 'none';
    s.lockDetail = '';
    logger.info('mcp', '已解除 MCP 控制锁定', instanceId);
    this.emitState(instanceId);
  }

  async runExclusiveAction<T>(
    instanceId: string,
    toolName: string,
    fn: (signal: AbortSignal) => Promise<T>,
    opts?: { allowWhileLoading?: boolean },
  ): Promise<T> {
    if (this.disposed) throw new Error('MCP 服务已关闭');
    const e = this.mgr.get(instanceId);
    this.attachInstance(e.inst);
    const s = this.slot(instanceId);

    if (e.inst.controlOwner || s.lockedByHuman) {
      const why = s.lockDetail || (s.lockReason === 'estop' ? '处于急停锁定状态' : '网页用户正手动接管控制权');
      throw new Error(`MCP 写操作被拒绝：${why}，请在控制台解除锁定后再试`);
    }
    if (e.runner.isBusy()) {
      throw new Error(`任务「${e.runner.view().taskName ?? e.runner.rec.taskId ?? ''}」正在运行（${e.runner.rec.status}），MCP 禁止直接微操；请先通过 manage_task 暂停或取消任务`);
    }
    if (s.activeAction) {
      throw new Error(`另一个 MCP 动作「${s.activeAction.tool}」正在执行中，请勿并发抢占控制权`);
    }
    if (!opts?.allowWhileLoading) {
      e.inst.requireReady();
    }

    const controller = new AbortController();
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    s.activeAction = { id: `mcp_${crypto.randomBytes(4).toString('hex')}`, tool: toolName, controller, startedAt: Date.now(), released };
    this.emitState(instanceId);
    logger.info('mcp', `执行动作 ${toolName}`, instanceId);
    try {
      const res = await fn(controller.signal);
      if (controller.signal.aborted) {
        const reason = controller.signal.reason;
        throw reason instanceof Error ? reason : new ActionError(String(reason ?? 'MCP 动作已中止'), 'abort');
      }
      return res;
    } finally {
      if (s.activeAction?.controller === controller) s.activeAction = null;
      e.inst.autoInput = null;
      release();
      this.emitState(instanceId);
    }
  }

  async createHelp(
    instanceId: string,
    opts: { kind: McpHelpKind; title: string; detail: string; waitMs?: number },
    signal?: AbortSignal,
  ): Promise<{ help: McpHelpView; resolution?: { decision: 'approve' | 'deny' | 'done'; note?: string }; timedOut?: boolean }> {
    this.mgr.get(instanceId);
    const s = this.slot(instanceId);
    const entry: HelpEntry = {
      id: `help_${crypto.randomBytes(4).toString('hex')}`,
      instanceId,
      kind: opts.kind,
      title: opts.title.slice(0, 120),
      detail: opts.detail.slice(0, 600),
      createdAt: Date.now(),
      status: 'pending',
    };
    s.help.push(entry);
    if (s.help.length > MAX_HELP_HISTORY) {
      const idx = s.help.findIndex((h) => h.status !== 'pending');
      if (idx >= 0) s.help.splice(idx, 1);
      else s.help.shift();
    }
    logger.warn('mcp', `AI 请求协助 [${opts.kind}] ${entry.title}: ${entry.detail}`, instanceId);
    this.emitState(instanceId);

    const view = (): McpHelpView => {
      const { waiter: _w, ...v } = entry;
      return { ...v };
    };
    const waitMs = Math.min(Math.max(opts.waitMs ?? 0, 0), 120_000);
    if (!waitMs) return { help: view() };

    return new Promise((resolve) => {
      const done = (resolution?: { decision: 'approve' | 'deny' | 'done'; note?: string }, timedOut = false) => {
        if (entry.waiter?.timer) clearTimeout(entry.waiter.timer);
        entry.waiter = undefined;
        signal?.removeEventListener('abort', onAbort);
        resolve({ help: view(), resolution, ...(timedOut ? { timedOut: true } : {}) });
      };
      const onAbort = () => {
        if (entry.status === 'pending') {
          entry.status = 'denied';
          entry.note = '操作已中止';
          this.emitState(instanceId);
        }
        done({ decision: 'deny', note: '操作已中止' }, false);
      };
      if (signal?.aborted) return onAbort();
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => {
        if (entry.status === 'pending') {
          entry.status = 'denied';
          entry.note = '等待人类响应超时';
          this.emitState(instanceId);
        }
        done(undefined, true);
      }, waitMs);
      timer.unref?.();
      entry.waiter = {
        timer,
        resolve: (res) => done(res, false),
      };
    });
  }

  respondHelp(instanceId: string, helpId: string, decision: 'approve' | 'deny' | 'done', note?: string) {
    this.mgr.get(instanceId);
    const s = this.slot(instanceId);
    const entry = s.help.find((h) => h.id === helpId);
    if (!entry) throw new Error('未找到该求助请求');
    if (entry.status !== 'pending') return;
    entry.status = decision === 'approve' ? 'approved' : decision === 'deny' ? 'denied' : 'done';
    if (note) entry.note = note.slice(0, 200);
    logger.info('mcp', `人类回应求助 [${helpId}] -> ${decision}${note ? ` (${note})` : ''}`, instanceId);
    if (entry.waiter) {
      if (entry.waiter.timer) clearTimeout(entry.waiter.timer);
      const w = entry.waiter;
      entry.waiter = undefined;
      w.resolve({ decision, note });
    }
    this.emitState(instanceId);
  }

  async ensureProtectedAreaApproved(
    instanceId: string,
    pos: Vec3,
    dimension: number,
    itemReg: string,
    actionLabel: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const protectedAreas = this.mgr.targets.filter(
      (t) =>
        t.instanceId === instanceId &&
        t.kind === 'area' &&
        t.protected &&
        t.dimension === dimension &&
        t.min &&
        t.max &&
        pos.x >= t.min.x && pos.x <= t.max.x &&
        pos.y >= t.min.y && pos.y <= t.max.y &&
        pos.z >= t.min.z && pos.z <= t.max.z,
    );
    for (const area of protectedAreas) {
      const key = `${instanceId}|${area.id}|${itemReg}`;
      if (this.approvedAreaItems.has(key)) continue;
      const res = await this.createHelp(
        instanceId,
        {
          kind: 'confirm_action',
          title: `保护区域首次使用物品确认`,
          detail: `AI 试图在受保护区域「${area.name}」(${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}) 首次使用/放置「${itemReg}」（动作：${actionLabel}），是否批准？`,
          waitMs: 60_000,
        },
        signal,
      );
      if (res.resolution?.decision === 'approve') {
        this.approvedAreaItems.add(key);
      } else {
        throw new Error(`受保护区域「${area.name}」首次使用「${itemReg}」未获批准（${res.timedOut ? '等待确认超时' : res.help.note ?? '已拒绝'}）`);
      }
    }
  }

  dispose() {
    this.disposed = true;
    for (const id of [...this.slots.keys()]) {
      this.detachInstance(id);
    }
  }
}
