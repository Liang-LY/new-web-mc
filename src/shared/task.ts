// One task model (a structured step tree). The step list view and the node graph view are
// BOTH projections of this single model, so switching views never converts or loses data.
import { z } from 'zod';

export const itemSpecSchema = z.object({
  id: z.number().int().min(0).max(0x7fffffff),
  damage: z.number().int().min(0).max(32767).nullable(),
  nbtHash: z.string().max(64).nullable().optional(),
  label: z.string().max(120).optional(),
});

const cmp = z.enum(['<', '<=', '==', '>=', '>']);
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, '时间格式应为 HH:MM');
const tick = z.number().int().min(0).max(23999);

export const conditionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('inv_count'), item: itemSpecSchema, cmp, value: z.number().int().min(0) }),
  z.object({ kind: z.literal('item_space'), item: itemSpecSchema, cmp, value: z.number().int().min(0) }),
  z.object({ kind: z.literal('free_slots'), cmp, value: z.number().int().min(0).max(36) }),
  z.object({ kind: z.literal('health'), cmp, value: z.number().min(0).max(40) }),
  z.object({
    kind: z.literal('slot_count'),
    target: z.string(),
    slots: z.array(z.number().int().min(0).max(200)).min(1).max(64),
    item: itemSpecSchema.nullable(),
    cmp,
    value: z.number().int().min(0),
  }),
  z.object({ kind: z.literal('loop_index'), cmp, value: z.number().int().min(0) }),
  /** total damage taken within the last `withinSec` seconds (momentary: each hit counts once, see MOMENTARY_KINDS) */
  z.object({ kind: z.literal('damaged'), withinSec: z.number().int().min(1).max(600), cmp, value: z.number().min(0).max(1000) }),
  /** a chat/system message containing `text` (case-insensitive) arrived within the last `withinSec` seconds (momentary) */
  z.object({ kind: z.literal('chat'), text: z.string().min(1).max(100), withinSec: z.number().int().min(1).max(3600) }),
  /** wall-clock time in the scheduler time zone between from (inclusive) and to (exclusive); wraps midnight; from == to = all day */
  z.object({ kind: z.literal('time_between'), from: hhmm, to: hhmm }),
  /** Minecraft time of day (0..23999 ticks, 0 = 6:00, 6000 noon, 13000 night) between from and to; wraps */
  z.object({ kind: z.literal('game_time'), from: tick, to: tick }),
  /** number of mobs within `radius` blocks; empty `mobs` = any vanilla hostile mob */
  z.object({ kind: z.literal('mob_near'), radius: z.number().min(1).max(48), mobs: z.array(z.string().min(1).max(60)).max(20), cmp, value: z.number().int().min(0).max(100) }),
  /** number of other players within `radius` blocks */
  z.object({ kind: z.literal('player_near'), radius: z.number().min(1).max(128), cmp, value: z.number().int().min(0).max(100) }),
  z.object({ kind: z.literal('food'), cmp, value: z.number().int().min(0).max(20) }),
  z.object({ kind: z.literal('dimension'), dim: z.union([z.literal(-1), z.literal(0), z.literal(1)]) }),
  z.object({
    kind: z.literal('te_nbt'),
    target: z.string().optional(),
    pos: z.object({ x: z.number().int(), y: z.number().int(), z: z.number().int() }).optional(),
    path: z.string().min(1).max(160),
    cmp: cmp.optional(),
    value: z.number().optional(),
    equals: z.union([z.string(), z.number(), z.boolean()]).optional(),
  }),
  z.object({
    kind: z.literal('ground_item'),
    target: z.string().optional(),
    pos: z.object({ x: z.number().finite(), y: z.number().finite(), z: z.number().finite() }).optional(),
    radius: z.number().min(0.5).max(32).default(3),
    item: itemSpecSchema.nullable(),
    cmp,
    value: z.number().int().min(0),
  }),
]);
export type Condition = z.infer<typeof conditionSchema>;
/** conditions about something that HAPPENED (not a state): an occurrence triggers once; the "still true after the
 *  handler" check does not apply to them */
export const MOMENTARY_KINDS: readonly Condition['kind'][] = ['damaged', 'chat'];
export const isMomentary = (c: Condition) => MOMENTARY_KINDS.includes(c.kind);

const base = { id: z.string().min(1).max(40), label: z.string().max(80).optional() };
const timeout = z.number().int().min(1).max(24 * 3600);

// Leaf steps
const leafSchemas = [
  z.object({ ...base, kind: z.literal('goto'), target: z.string(), range: z.number().min(0).max(6).default(2) }),
  z.object({ ...base, kind: z.literal('follow_route'), target: z.string() }),
  z.object({ ...base, kind: z.literal('open_container'), target: z.string() }),
  z.object({ ...base, kind: z.literal('close_container') }),
  z.object({
    ...base,
    kind: z.literal('withdraw'),
    target: z.string(),
    item: itemSpecSchema,
    count: z.number().int().min(1).max(64 * 36),
  }),
  z.object({
    ...base,
    kind: z.literal('deposit'),
    target: z.string(),
    slots: z.array(z.number().int().min(0).max(200)).min(1).max(64),
    item: itemSpecSchema,
    count: z.union([z.number().int().min(1).max(64 * 36), z.literal('all')]),
  }),
  z.object({
    ...base,
    kind: z.literal('wait_slot'),
    target: z.string(),
    slots: z.array(z.number().int().min(0).max(200)).min(1).max(64),
    item: itemSpecSchema,
    count: z.number().int().min(1).max(64 * 64),
    timeoutSec: timeout,
  }),
  z.object({
    ...base,
    kind: z.literal('collect'),
    target: z.string(),
    slots: z.array(z.number().int().min(0).max(200)).min(1).max(64),
    item: itemSpecSchema,
    /** how many NEW items this run must collect */
    count: z.number().int().min(1).max(64 * 36),
    timeoutSec: timeout,
  }),
  z.object({
    ...base,
    kind: z.literal('produce'),
    source: z.string(), // container holding raw material
    machine: z.string(),
    input: itemSpecSchema,
    inputPerOutput: z.number().int().min(1).max(64),
    inputSlots: z.array(z.number().int().min(0).max(200)).min(1).max(16),
    product: itemSpecSchema,
    outputSlots: z.array(z.number().int().min(0).max(200)).min(1).max(16),
    /** number of products THIS run must newly produce and collect */
    count: z.number().int().min(1).max(64 * 27),
    batch: z.number().int().min(1).max(64).default(16),
    /** max seconds without any new output before failing */
    timeoutSec: timeout,
    preexistingOutput: z.enum(['pause', 'collect_uncounted']).default('pause'),
  }),
  z.object({
    ...base,
    kind: z.literal('mine_area'),
    target: z.string(),
    blocks: z.array(z.string().max(80)).min(1).max(32),
    maxBlocks: z.number().int().min(1).max(4096),
  }),
  z.object({ ...base, kind: z.literal('place_block'), target: z.string(), item: itemSpecSchema }),
  z.object({
    ...base,
    kind: z.literal('combat_area'),
    target: z.string(),
    mobs: z.array(z.string().max(60)).min(1).max(16),
    durationSec: timeout,
    maxKills: z.number().int().min(1).max(1000),
    pickup: z.boolean().default(true),
    retreatHealth: z.number().min(0).max(20).default(8),
  }),
  z.object({ ...base, kind: z.literal('wait'), seconds: z.number().min(0.05).max(24 * 3600) }),
  z.object({ ...base, kind: z.literal('wait_until'), cond: conditionSchema, timeoutSec: timeout }),
  z.object({ ...base, kind: z.literal('notify'), message: z.string().max(200) }),
  z.object({ ...base, kind: z.literal('pause'), message: z.string().max(200).default('') }),
  z.object({ ...base, kind: z.literal('end') }),
] as const;

export type LeafStep = z.infer<(typeof leafSchemas)[number]>;
export type IfStep = { id: string; label?: string; kind: 'if'; cond: Condition; then: Step[]; else: Step[] };
export type LoopStep = {
  id: string;
  label?: string;
  kind: 'loop';
  mode: 'count' | 'while' | 'forever';
  count: number;
  cond?: Condition;
  /** Hard upper bound for fixed and conditional loops. */
  maxIterations: number;
  body: Step[];
};
export type Step = LeafStep | IfStep | LoopStep;
export type StepKind = Step['kind'];

export const stepSchema: z.ZodType<Step> = z.lazy(() =>
  z.union([
    ...leafSchemas,
    z.object({ ...base, kind: z.literal('if'), cond: conditionSchema, then: z.array(stepSchema).max(200), else: z.array(stepSchema).max(200) }),
    z.object({
      ...base,
      kind: z.literal('loop'),
      mode: z.enum(['count', 'while', 'forever']),
      count: z.number().int().min(1).max(100000),
      cond: conditionSchema.optional(),
      maxIterations: z.number().int().min(1).max(100000),
      body: z.array(stepSchema).max(200),
    }),
  ]),
) as z.ZodType<Step>;

export const eventHandlerSchema = z.object({
  id: z.string().min(1).max(40),
  name: z.string().max(80),
  enabled: z.boolean(),
  trigger: conditionSchema, // evaluated between steps / at safe points
  priority: z.number().int().min(0).max(100),
  cooldownSec: z.number().min(0).max(3600),
  /** restricted step list (no loops/ifs/produce): keeps handlers bounded */
  steps: z.array(stepSchema).max(30),
  /** condition that must be false again (trigger cleared) before main task resumes */
  maxRunsPerTask: z.number().int().min(1).max(1000),
});
export type EventHandler = z.infer<typeof eventHandlerSchema>;

export const authSchema = z.object({
  /** allowed area targets for mining / combat; empty = none */
  areas: z.array(z.string()).max(32),
  allowMine: z.boolean(),
  allowPlace: z.boolean(),
  allowAttack: z.boolean(),
  /** player attacks are always refused in this version, the flag is only documentation */
  allowAttackPlayers: z.literal(false),
});
export type TaskAuth = z.infer<typeof authSchema>;

export const taskSchema = z.object({
  id: z.string().min(1).max(40),
  instanceId: z.string(),
  name: z.string().min(1).max(80),
  steps: z.array(stepSchema).max(500),
  events: z.array(eventHandlerSchema).max(16),
  auth: authSchema,
  /** graph view node positions only (pure presentation, keyed by step id) */
  layout: z.record(z.string(), z.object({ x: z.number(), y: z.number() })).default({}),
  updatedAt: z.number(),
});
export type Task = z.infer<typeof taskSchema>;

// ---------- tree helpers (shared by list view, graph view, executor) ----------

export function isContainer(s: Step): s is IfStep | LoopStep {
  return s.kind === 'if' || s.kind === 'loop';
}

export interface FlatRow {
  step: Step;
  depth: number;
  parentId: string | null;
  branch: 'root' | 'then' | 'else' | 'body';
  index: number;
}

/** Linearised list projection (step list view). */
export function flatten(steps: Step[], depth = 0, parentId: string | null = null, branch: FlatRow['branch'] = 'root'): FlatRow[] {
  const out: FlatRow[] = [];
  steps.forEach((s, index) => {
    out.push({ step: s, depth, parentId, branch, index });
    if (s.kind === 'if') {
      out.push(...flatten(s.then, depth + 1, s.id, 'then'));
      out.push(...flatten(s.else, depth + 1, s.id, 'else'));
    } else if (s.kind === 'loop') {
      out.push(...flatten(s.body, depth + 1, s.id, 'body'));
    }
  });
  return out;
}

export interface GraphNode {
  id: string;
  step: Step;
  x: number;
  y: number;
}
export interface GraphEdge {
  from: string;
  to: string;
  label?: 'then' | 'else' | 'body' | 'next' | 'loop' | 'exit';
}

/** Node-graph projection. Edges are derived from structure; positions from layout or auto. */
export function toGraph(task: Pick<Task, 'steps' | 'layout'>): { nodes: GraphNode[]; edges: GraphEdge[] } {
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const START = '__start';
  nodes.push({ id: START, step: { id: START, kind: 'notify', message: 'START' } as Step, x: 40, y: 20 });
  let row = 1;
  function walk(steps: Step[], col: number, prev: string[], prevLabel: GraphEdge['label']): string[] {
    let tails = prev;
    let label = prevLabel;
    for (const s of steps) {
      const pos = task.layout[s.id] ?? { x: 40 + col * 240, y: 20 + row * 90 };
      row++;
      nodes.push({ id: s.id, step: s, x: pos.x, y: pos.y });
      for (const t of tails) edges.push({ from: t, to: s.id, label });
      label = 'next';
      if (s.kind === 'if') {
        const a = walk(s.then, col + 1, [s.id], 'then');
        const b = s.else.length ? walk(s.else, col + 1, [s.id], 'else') : [s.id];
        tails = [...new Set([...a, ...b])];
      } else if (s.kind === 'loop') {
        const tailsBody = walk(s.body, col + 1, [s.id], 'body');
        for (const t of tailsBody) if (t !== s.id) edges.push({ from: t, to: s.id, label: 'loop' });
        tails = [s.id];
        label = 'exit';
      } else {
        tails = [s.id];
      }
    }
    return tails;
  }
  walk(task.steps, 0, [START], 'next');
  return { nodes, edges };
}

export function findStep(steps: Step[], id: string): Step | null {
  for (const s of steps) {
    if (s.id === id) return s;
    if (s.kind === 'if') {
      const r = findStep(s.then, id) ?? findStep(s.else, id);
      if (r) return r;
    } else if (s.kind === 'loop') {
      const r = findStep(s.body, id);
      if (r) return r;
    }
  }
  return null;
}

/** Immutable update helpers so both views apply identical edits. */
export function mapSteps(steps: Step[], fn: (s: Step) => Step | null): Step[] {
  const out: Step[] = [];
  for (const s of steps) {
    const r = fn(s);
    if (!r) continue;
    if (r.kind === 'if') out.push({ ...r, then: mapSteps(r.then, fn), else: mapSteps(r.else, fn) });
    else if (r.kind === 'loop') out.push({ ...r, body: mapSteps(r.body, fn) });
    else out.push(r);
  }
  return out;
}

export function replaceStep(steps: Step[], next: Step): Step[] {
  return mapSteps(steps, (s) => (s.id === next.id ? next : s));
}
export function removeStep(steps: Step[], id: string): Step[] {
  return mapSteps(steps, (s) => (s.id === id ? null : s));
}

/** Insert `step` after sibling `afterId` (or into container branch when `into` given). */
export function insertStep(
  steps: Step[],
  step: Step,
  where: { afterId?: string | null; into?: { id: string; branch: 'then' | 'else' | 'body' } },
): Step[] {
  if (where.into) {
    const { id, branch } = where.into;
    return mapSteps(steps, (s) => {
      if (s.id !== id) return s;
      if (s.kind === 'if' && (branch === 'then' || branch === 'else')) return { ...s, [branch]: [...s[branch], step] };
      if (s.kind === 'loop' && branch === 'body') return { ...s, body: [...s.body, step] };
      return s;
    });
  }
  if (!where.afterId) return [...steps, step];
  const rec = (list: Step[]): [Step[], boolean] => {
    const i = list.findIndex((s) => s.id === where.afterId);
    if (i >= 0) return [[...list.slice(0, i + 1), step, ...list.slice(i + 1)], true];
    let done = false;
    const mapped = list.map((s) => {
      if (done) return s;
      if (s.kind === 'if') {
        const [t, a] = rec(s.then);
        if (a) { done = true; return { ...s, then: t }; }
        const [e, b] = rec(s.else);
        if (b) { done = true; return { ...s, else: e }; }
      } else if (s.kind === 'loop') {
        const [b, c] = rec(s.body);
        if (c) { done = true; return { ...s, body: b }; }
      }
      return s;
    });
    return [mapped, done];
  };
  const [r, ok] = rec(steps);
  return ok ? r : [...steps, step];
}

export function moveStep(steps: Step[], id: string, dir: -1 | 1): Step[] {
  const rec = (list: Step[]): Step[] => {
    const i = list.findIndex((s) => s.id === id);
    if (i >= 0) {
      const j = i + dir;
      if (j < 0 || j >= list.length) return list;
      const copy = list.slice();
      [copy[i], copy[j]] = [copy[j]!, copy[i]!];
      return copy;
    }
    return list.map((s) =>
      s.kind === 'if' ? { ...s, then: rec(s.then), else: rec(s.else) } : s.kind === 'loop' ? { ...s, body: rec(s.body) } : s,
    );
  };
  return rec(steps);
}

/** All target ids referenced by a task (for rebinding when copying a template). */
export function referencedTargets(task: Pick<Task, 'steps' | 'events' | 'auth'>): string[] {
  const set = new Set<string>();
  const visitCond = (c?: Condition) => { if (c && c.kind === 'slot_count') set.add(c.target); };
  const visit = (steps: Step[]) => {
    for (const s of steps) {
      const anyS = s as Record<string, unknown>;
      for (const k of ['target', 'source', 'machine'] as const) if (typeof anyS[k] === 'string') set.add(anyS[k] as string);
      if (s.kind === 'if') { visitCond(s.cond); visit(s.then); visit(s.else); }
      else if (s.kind === 'loop') { visitCond(s.cond); visit(s.body); }
      else if (s.kind === 'wait_until') visitCond(s.cond);
    }
  };
  visit(task.steps);
  task.events.forEach((e) => { visitCond(e.trigger); visit(e.steps); });
  task.auth.areas.forEach((a) => set.add(a));
  return [...set];
}

export function remapTargets<T extends Pick<Task, 'steps' | 'events' | 'auth'>>(task: T, map: Record<string, string>): T {
  const m = (id: string) => {
    const r = map[id];
    if (!r) throw new Error(`目标 ${id} 未映射`);
    return r;
  };
  const mc = (c: Condition): Condition => (c.kind === 'slot_count' ? { ...c, target: m(c.target) } : c);
  const fn = (s: Step): Step => {
    const c: Record<string, unknown> = { ...s };
    for (const k of ['target', 'source', 'machine']) if (typeof c[k] === 'string') c[k] = m(c[k] as string);
    if ('cond' in c && c.cond) c.cond = mc(c.cond as Condition);
    return c as Step;
  };
  return {
    ...task,
    steps: mapSteps(task.steps, fn),
    events: task.events.map((e) => ({ ...e, trigger: mc(e.trigger), steps: mapSteps(e.steps, fn) })),
    auth: { ...task.auth, areas: task.auth.areas.map(m) },
  };
}

export const STEP_LABELS: Record<StepKind, string> = {
  goto: '前往目标',
  follow_route: '按路线移动',
  open_container: '打开容器',
  close_container: '关闭容器',
  withdraw: '取物品',
  deposit: '放入槽位',
  wait_slot: '等待槽位物品',
  collect: '收取产物',
  produce: '机器生产（配方）',
  mine_area: '区域采集',
  place_block: '放置方块',
  combat_area: '区域战斗',
  wait: '等待秒数',
  wait_until: '等待条件',
  notify: '通知',
  pause: '暂停',
  end: '结束',
  if: '条件判断',
  loop: '循环',
};
