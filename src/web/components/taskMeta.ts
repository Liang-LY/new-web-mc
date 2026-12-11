// Pure task visualization metadata, readable summaries, and hierarchical flow auto-layout.
// Keeps zero DOM/React dependencies so layout invariants can be unit-tested directly.
import type { Condition, Step, StepKind, Task } from '../../shared/task';

export type StepCategory = 'move' | 'item' | 'world' | 'action' | 'flow';

export const STEP_CATEGORY: Record<StepKind, StepCategory> = {
  goto: 'move',
  follow_route: 'move',
  open_container: 'item',
  close_container: 'item',
  withdraw: 'item',
  deposit: 'item',
  wait_slot: 'item',
  collect: 'item',
  produce: 'item',
  mine_area: 'world',
  place_block: 'world',
  combat_area: 'action',
  notify: 'action',
  pause: 'action',
  end: 'action',
  wait: 'flow',
  wait_until: 'flow',
  if: 'flow',
  loop: 'flow',
};

export const CATEGORY_COLOR: Record<StepCategory, string> = {
  move: 'var(--cat-move)',
  item: 'var(--cat-item)',
  world: 'var(--cat-world)',
  action: 'var(--cat-action)',
  flow: 'var(--cat-flow)',
};

export const STEP_GROUPS: readonly { id: StepCategory; label: string; kinds: readonly StepKind[] }[] = [
  { id: 'item', label: '容器与生产', kinds: ['produce', 'open_container', 'close_container', 'withdraw', 'deposit', 'wait_slot', 'collect'] },
  { id: 'move', label: '移动与路线', kinds: ['goto', 'follow_route'] },
  { id: 'world', label: '采集与建造', kinds: ['mine_area', 'place_block'] },
  { id: 'flow', label: '流程与等待', kinds: ['loop', 'if', 'wait', 'wait_until'] },
  { id: 'action', label: '战斗与控制', kinds: ['combat_area', 'notify', 'pause', 'end'] },
];

export function slotSummary(slots: number[]): string {
  const ranges: { first: number; last: number }[] = [];
  for (const slot of slots) {
    const range = ranges.at(-1);
    if (range && slot === range.last + 1) range.last = slot;
    else ranges.push({ first: slot, last: slot });
  }
  if (ranges.length > 6) return `${slots.length} 个槽位`;
  return `槽 ${ranges.map(({ first, last }) => (first === last ? first : `${first}–${last}`)).join('、')}`;
}

export function condText(c: Condition): string {
  switch (c.kind) {
    case 'inv_count': return `背包 ${c.item.label ?? c.item.id} 数量 ${c.cmp} ${c.value}`;
    case 'item_space': return `背包还能放 ${c.item.label ?? c.item.id} ${c.cmp} ${c.value}`;
    case 'free_slots': return `空格数 ${c.cmp} ${c.value}`;
    case 'health': return `生命 ${c.cmp} ${c.value}`;
    case 'food': return `饥饿值 ${c.cmp} ${c.value}`;
    case 'slot_count': return `槽位数量 ${c.cmp} ${c.value}`;
    case 'loop_index': return `循环序号 ${c.cmp} ${c.value}`;
    case 'damaged': return c.cmp === '>' && c.value === 0 ? `${c.withinSec}s 内受到攻击` : `${c.withinSec}s 内伤害 ${c.cmp} ${c.value}`;
    case 'chat': return `聊天含“${c.text}”`;
    case 'time_between': return `现实时间 ${c.from}–${c.to}`;
    case 'game_time': return `游戏时间 ${c.from}–${c.to} 刻`;
    case 'mob_near': return `${c.radius} 格内${c.mobs.length ? c.mobs.join('/') : '敌对生物'} ${c.cmp} ${c.value}`;
    case 'player_near': return `${c.radius} 格内玩家 ${c.cmp} ${c.value}`;
    case 'dimension': return `在${c.dim === -1 ? '下界' : c.dim === 1 ? '末地' : '主世界'}`;
    case 'te_nbt': return `TE.${c.path} ${c.equals !== undefined ? `== ${String(c.equals)}` : `${c.cmp ?? '=='} ${c.value ?? ''}`}`;
    case 'ground_item': return `掉落物 ${c.item?.label ?? c.item?.id ?? '任意'} ${c.cmp} ${c.value}`;
  }
}

export function stepSummary(s: Step, targetName: (id: string) => string): string {
  switch (s.kind) {
    case 'goto': return `${targetName(s.target)}（半径 ${s.range}）`;
    case 'follow_route': return targetName(s.target);
    case 'open_container': return targetName(s.target);
    case 'close_container': return '关闭当前容器窗口';
    case 'withdraw': return `${targetName(s.target)} 取 ${s.item.label ?? s.item.id} ×${s.count}`;
    case 'deposit': return `${targetName(s.target)} ${slotSummary(s.slots)} · 放入${s.count === 'all' ? '全部 ' + (s.item.label ?? s.item.id) : ` ${s.item.label ?? s.item.id} ×${s.count}`}`;
    case 'wait_slot': return `${targetName(s.target)} ${slotSummary(s.slots)} · 等 ${s.item.label ?? s.item.id} ×${s.count}`;
    case 'collect': return `${targetName(s.target)} ${slotSummary(s.slots)} · 收取 ${s.item.label ?? s.item.id} ×${s.count}`;
    case 'produce': return `${targetName(s.source)} → ${targetName(s.machine)}：新增 ${s.product.label ?? s.product.id} ×${s.count}`;
    case 'mine_area': return `${targetName(s.target)} · ${s.blocks.join(',')} ×${s.maxBlocks}`;
    case 'place_block': return `${targetName(s.target)} · ${s.item.label ?? s.item.id}`;
    case 'combat_area': return `${targetName(s.target)} · ${s.mobs.join(',')}（最多 ${s.maxKills}）`;
    case 'loop': return s.mode === 'forever' ? '持续循环' : s.mode === 'count' ? `固定 ${s.count} 次` : `条件：${s.cond ? condText(s.cond) : '—'}（上限 ${s.maxIterations}）`;
    case 'if': return condText(s.cond);
    case 'wait': return `等待 ${s.seconds}s`;
    case 'wait_until': return `${condText(s.cond)}，超时 ${s.timeoutSec}s`;
    case 'notify': case 'pause': return s.message || '（无消息）';
    case 'end': return '结束本次任务';
  }
}

// --------------------------------------------------------------------------
// Hierarchical Flow Auto-Layout Engine
// Produces structured, non-overlapping node coordinates, loop/if group frames,
// and clean edge routing hints (loop back-rails, empty-else bypass rails).
// --------------------------------------------------------------------------
export const FLOW_NODE_W = 248;
export const FLOW_NODE_H = 74;
export const FLOW_START_W = 112;
export const FLOW_START_H = 34;

const GAP_Y = 44;
const GAP_X = 48;
const GROUP_PAD_X = 24;
const GROUP_PAD_TOP = 32;
const GROUP_PAD_BOT = 24;
const LOOP_RAIL_EXTRA = 52;
const LOOP_RAIL_STEP = 44;
const BYPASS_LANE_W = 76;

export interface FlowNode {
  id: string;
  step: Step;
  x: number;
  y: number;
  w: number;
  h: number;
  isStart?: boolean;
}

export interface FlowGroup {
  id: string;
  stepId: string;
  kind: 'loop' | 'if';
  label: string;
  x: number;
  y: number;
  w: number;
  h: number;
  memberIds: string[];
}

export interface FlowEdge {
  from: string;
  to: string;
  label?: 'then' | 'else' | 'body' | 'next' | 'loop' | 'exit';
  /** Optional custom pill caption (e.g. '否 → 下一轮' when an empty-else bypass returns directly to a loop) */
  caption?: string;
  /** Optional explicit X coordinate for clean loop-return or empty-else bypass routing */
  railX?: number;
}

export interface FlowLayout {
  nodes: FlowNode[];
  groups: FlowGroup[];
  edges: FlowEdge[];
  bounds: { minX: number; minY: number; maxX: number; maxY: number; width: number; height: number };
}

interface SubBox {
  w: number;
  h: number;
  /** Center X of the entry node inside this box (local coords, 0..w) */
  entryX: number;
  entryId: string | null;
  tails: { id: string; label?: FlowEdge['label']; railX?: number }[];
  nodes: FlowNode[];
  groups: FlowGroup[];
  edges: FlowEdge[];
  memberIds: string[];
}

function shiftSub(sub: SubBox, dx: number, dy: number): void {
  for (const n of sub.nodes) { n.x += dx; n.y += dy; }
  for (const g of sub.groups) { g.x += dx; g.y += dy; }
  for (const e of sub.edges) { if (e.railX !== undefined) e.railX += dx; }
  for (const t of sub.tails) { if (t.railX !== undefined) t.railX += dx; }
}

function layoutStep(s: Step): SubBox {
  if (s.kind === 'loop') {
    const body = layoutSeq(s.body);
    const innerW = Math.max(FLOW_NODE_W, body.w);
    const totalW = GROUP_PAD_X + innerW + GROUP_PAD_X + LOOP_RAIL_EXTRA;
    const contentCx = GROUP_PAD_X + innerW / 2;
    const headX = contentCx - FLOW_NODE_W / 2;
    const headY = GROUP_PAD_TOP;
    const headNode: FlowNode = { id: s.id, step: s, x: headX, y: headY, w: FLOW_NODE_W, h: FLOW_NODE_H };

    const nodes: FlowNode[] = [headNode];
    const groups: FlowGroup[] = [];
    const edges: FlowEdge[] = [];
    const memberIds: string[] = [s.id];

    let innerBottom = headY + FLOW_NODE_H;
    const railX = totalW - 14;
    if (body.nodes.length > 0) {
      const bodyDx = contentCx - body.entryX;
      // Keep body inside left margin if asymmetrical
      const minLeft = Math.min(...body.nodes.map((n) => n.x + bodyDx), ...body.groups.map((g) => g.x + bodyDx));
      const fixDx = minLeft < GROUP_PAD_X ? GROUP_PAD_X - minLeft : 0;
      shiftSub(body, bodyDx + fixDx, headY + FLOW_NODE_H + GAP_Y);
      nodes.push(...body.nodes);
      groups.push(...body.groups);
      edges.push(...body.edges);
      memberIds.push(...body.memberIds);
      if (body.entryId) edges.push({ from: s.id, to: body.entryId, label: 'body' });
      const actualRight = Math.max(
        headX + FLOW_NODE_W + GROUP_PAD_X,
        ...body.nodes.map((n) => n.x + n.w + GROUP_PAD_X),
        ...body.groups.map((g) => g.x + g.w + GROUP_PAD_X),
      );
      const railCount = Math.max(1, body.tails.length);
      const baseRail = Math.max(railX, actualRight + 24);
      body.tails.forEach((t, idx) => {
        const rx = baseRail + idx * LOOP_RAIL_STEP;
        edges.push({
          from: t.id,
          to: s.id,
          label: 'loop',
          railX: rx,
          ...(t.label === 'else' ? { caption: '否 → 下一轮' } : {}),
        });
      });
      innerBottom = Math.max(
        ...body.nodes.map((n) => n.y + n.h),
        ...body.groups.map((g) => g.y + g.h),
      );
      const finalW = baseRail + (railCount - 1) * LOOP_RAIL_STEP + 44;
      const totalH = innerBottom + GROUP_PAD_BOT;
      const loopTag = s.mode === 'forever' ? '持续循环' : s.mode === 'count' ? `循环 ${s.count} 次` : '条件循环';
      groups.unshift({ id: `grp_${s.id}`, stepId: s.id, kind: 'loop', label: loopTag, x: 0, y: 0, w: finalW, h: totalH, memberIds });
      return {
        w: finalW,
        h: totalH,
        entryX: headX + FLOW_NODE_W / 2,
        entryId: s.id,
        tails: [{ id: s.id, label: 'exit' }],
        nodes,
        groups,
        edges,
        memberIds,
      };
    }

    const totalH = innerBottom + GROUP_PAD_BOT;
    const loopTag = s.mode === 'forever' ? '持续循环（空）' : s.mode === 'count' ? `循环 ${s.count} 次（空）` : '条件循环（空）';
    groups.unshift({ id: `grp_${s.id}`, stepId: s.id, kind: 'loop', label: loopTag, x: 0, y: 0, w: totalW, h: totalH, memberIds });
    return {
      w: totalW,
      h: totalH,
      entryX: headX + FLOW_NODE_W / 2,
      entryId: s.id,
      tails: [{ id: s.id, label: 'exit' }],
      nodes,
      groups,
      edges,
      memberIds,
    };
  }

  if (s.kind === 'if') {
    const thenSub = layoutSeq(s.then);
    const elseSub = layoutSeq(s.else);
    const hasThen = thenSub.nodes.length > 0;
    const hasElse = elseSub.nodes.length > 0;
    const leftW = hasThen ? thenSub.w : FLOW_NODE_W;
    const rightW = hasElse ? elseSub.w : BYPASS_LANE_W;
    const lanesW = hasThen || hasElse ? leftW + GAP_X + rightW : FLOW_NODE_W;
    const innerW = Math.max(FLOW_NODE_W, lanesW);
    const totalW = GROUP_PAD_X * 2 + innerW;
    const headX = (totalW - FLOW_NODE_W) / 2;
    const headY = GROUP_PAD_TOP;
    const headNode: FlowNode = { id: s.id, step: s, x: headX, y: headY, w: FLOW_NODE_W, h: FLOW_NODE_H };

    const nodes: FlowNode[] = [headNode];
    const groups: FlowGroup[] = [];
    const edges: FlowEdge[] = [];
    const memberIds: string[] = [s.id];
    const tails: SubBox['tails'] = [];
    const branchTop = headY + FLOW_NODE_H + GAP_Y;
    const lanesStart = (totalW - lanesW) / 2;

    if (hasThen) {
      shiftSub(thenSub, lanesStart, branchTop);
      nodes.push(...thenSub.nodes);
      groups.push(...thenSub.groups);
      edges.push(...thenSub.edges);
      memberIds.push(...thenSub.memberIds);
      if (thenSub.entryId) edges.push({ from: s.id, to: thenSub.entryId, label: 'then' });
      tails.push(...thenSub.tails);
    } else {
      tails.push({ id: s.id, label: 'then' });
    }

    if (hasElse) {
      shiftSub(elseSub, lanesStart + leftW + GAP_X, branchTop);
      nodes.push(...elseSub.nodes);
      groups.push(...elseSub.groups);
      edges.push(...elseSub.edges);
      memberIds.push(...elseSub.memberIds);
      if (elseSub.entryId) edges.push({ from: s.id, to: elseSub.entryId, label: 'else' });
      tails.push(...elseSub.tails);
    } else {
      tails.push({ id: s.id, label: 'else', railX: totalW - 18 });
    }

    const innerBottom = Math.max(
      headY + FLOW_NODE_H,
      ...nodes.map((n) => n.y + n.h),
      ...groups.map((g) => g.y + g.h),
    );
    const totalH = innerBottom + GROUP_PAD_BOT;
    groups.unshift({ id: `grp_${s.id}`, stepId: s.id, kind: 'if', label: '条件分支', x: 0, y: 0, w: totalW, h: totalH, memberIds });
    return {
      w: totalW,
      h: totalH,
      entryX: headX + FLOW_NODE_W / 2,
      entryId: s.id,
      tails,
      nodes,
      groups,
      edges,
      memberIds,
    };
  }

  return {
    w: FLOW_NODE_W,
    h: FLOW_NODE_H,
    entryX: FLOW_NODE_W / 2,
    entryId: s.id,
    tails: [{ id: s.id, label: 'next' }],
    nodes: [{ id: s.id, step: s, x: 0, y: 0, w: FLOW_NODE_W, h: FLOW_NODE_H }],
    groups: [],
    edges: [],
    memberIds: [s.id],
  };
}

function layoutSeq(steps: Step[]): SubBox {
  if (!steps.length) return { w: 0, h: 0, entryX: 0, entryId: null, tails: [], nodes: [], groups: [], edges: [], memberIds: [] };
  const parts = steps.map(layoutStep);
  const maxW = Math.max(...parts.map((p) => p.w));
  const nodes: FlowNode[] = [];
  const groups: FlowGroup[] = [];
  const edges: FlowEdge[] = [];
  const memberIds: string[] = [];

  let y = 0;
  let prevTails: SubBox['tails'] = [];
  let entryX = maxW / 2;

  parts.forEach((p, idx) => {
    const dx = Math.round((maxW - p.w) / 2);
    shiftSub(p, dx, y);
    if (idx === 0) entryX = p.entryX + dx;
    if (p.entryId) {
      for (const t of prevTails) {
        edges.push({ from: t.id, to: p.entryId, label: t.label ?? 'next', ...(t.railX !== undefined ? { railX: t.railX } : {}) });
      }
    }
    nodes.push(...p.nodes);
    groups.push(...p.groups);
    edges.push(...p.edges);
    memberIds.push(...p.memberIds);
    prevTails = p.tails;
    y += p.h + GAP_Y;
  });

  return {
    w: maxW,
    h: Math.max(0, y - GAP_Y),
    entryX,
    entryId: parts[0]!.entryId,
    tails: prevTails,
    nodes,
    groups,
    edges,
    memberIds,
  };
}

export function layoutTaskFlow(task: Pick<Task, 'steps' | 'layout'>): FlowLayout {
  const padX = 56;
  const padTop = 52;
  const seq = layoutSeq(task.steps);
  const centerX = padX + Math.max(FLOW_NODE_W, seq.w) / 2;
  const startNode: FlowNode = {
    id: '__start',
    step: { id: '__start', kind: 'notify', message: 'START' } as Step,
    x: Math.round(centerX - FLOW_START_W / 2),
    y: padTop,
    w: FLOW_START_W,
    h: FLOW_START_H,
    isStart: true,
  };

  const nodes: FlowNode[] = [startNode];
  const groups: FlowGroup[] = [];
  const edges: FlowEdge[] = [];

  if (seq.nodes.length > 0) {
    shiftSub(seq, Math.round(centerX - seq.entryX), padTop + FLOW_START_H + GAP_Y);
    nodes.push(...seq.nodes);
    groups.push(...seq.groups);
    edges.push(...seq.edges);
    if (seq.entryId) edges.unshift({ from: '__start', to: seq.entryId, label: 'next' });
  }

  // Apply saved manual drag positions (task.layout) while keeping auto-layout as clean baseline
  const custom = task.layout ?? {};
  const hasCustom = Object.keys(custom).length > 0;
  if (hasCustom) {
    const byId = new Map(nodes.map((n) => [n.id, n]));
    for (const [id, pos] of Object.entries(custom)) {
      const n = byId.get(id);
      if (n && !n.isStart) { n.x = pos.x; n.y = pos.y; }
    }
    // Recompute group container bounds from actual member positions so frames stay wrapped cleanly
    for (let i = groups.length - 1; i >= 0; i--) {
      const g = groups[i]!;
      const members = g.memberIds.map((id) => byId.get(id)).filter((n): n is FlowNode => !!n);
      if (!members.length) continue;
      const minX = Math.min(...members.map((m) => m.x));
      const minY = Math.min(...members.map((m) => m.y));
      const maxX = Math.max(...members.map((m) => m.x + m.w));
      const maxY = Math.max(...members.map((m) => m.y + m.h));
      g.x = minX - GROUP_PAD_X;
      g.y = minY - GROUP_PAD_TOP;
      g.w = maxX - minX + GROUP_PAD_X * 2 + (g.kind === 'loop' ? LOOP_RAIL_EXTRA : 0);
      g.h = maxY - minY + GROUP_PAD_TOP + GROUP_PAD_BOT;
    }
    // Update loop/bypass railX to stay outside recomputed group frames
    const groupByStep = new Map(groups.map((g) => [g.stepId, g]));
    for (const e of edges) {
      if (e.label === 'loop') {
        const g = groupByStep.get(e.to);
        if (g) e.railX = g.x + g.w - 14;
      } else if (e.label === 'else' && e.railX !== undefined) {
        const g = groupByStep.get(e.from);
        if (g) e.railX = g.x + g.w - 18;
      }
    }
  }

  const allX1 = [...nodes.map((n) => n.x), ...groups.map((g) => g.x)];
  const allY1 = [...nodes.map((n) => n.y), ...groups.map((g) => g.y)];
  const allX2 = [...nodes.map((n) => n.x + n.w), ...groups.map((g) => g.x + g.w)];
  const allY2 = [...nodes.map((n) => n.y + n.h), ...groups.map((g) => g.y + g.h)];
  const minX = Math.min(...allX1, 0);
  const minY = Math.min(...allY1, 0);
  const maxX = Math.max(...allX2, 400);
  const maxY = Math.max(...allY2, 240);

  return {
    nodes,
    groups,
    edges,
    bounds: { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY },
  };
}
