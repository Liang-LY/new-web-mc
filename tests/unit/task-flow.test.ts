// Unit tests for the hierarchical task flow auto-layout engine & summaries.
import { describe, expect, it } from 'vitest';
import type { Task } from '../../src/shared/task';
import { FLOW_NODE_W, layoutTaskFlow, slotSummary, stepSummary } from '../../src/web/components/taskMeta';

const baseTask = (steps: Task['steps'], layout: Task['layout'] = {}): Pick<Task, 'steps' | 'layout'> => ({ steps, layout });

function overlap(a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

describe('task flow hierarchical layout', () => {
  it('lays out nested forever-loop + if-branch + deposit-all without node overlap', () => {
    const task = baseTask([
      {
        id: 'loop1',
        label: '持续刷石循环',
        kind: 'loop',
        mode: 'forever',
        count: 1,
        maxIterations: 1,
        body: [
          {
            id: 'if1',
            label: '背包放不下圆石时入库',
            kind: 'if',
            cond: { kind: 'item_space', item: { id: 4, damage: 0, label: '圆石' }, cmp: '==', value: 0 },
            then: [
              { id: 'dep1', kind: 'deposit', target: 'chest', slots: Array.from({ length: 54 }, (_, i) => i), item: { id: 4, damage: 0, label: '圆石' }, count: 'all' },
              { id: 'close1', kind: 'close_container' },
            ],
            else: [],
          },
          { id: 'mine1', kind: 'mine_area', target: 'area1', blocks: ['minecraft:cobblestone'], maxBlocks: 1 },
          { id: 'wait1', kind: 'wait', seconds: 2.25 },
        ],
      },
    ]);

    const res = layoutTaskFlow(task);
    // Start + 6 step nodes
    expect(res.nodes).toHaveLength(7);
    // Loop frame + If frame
    expect(res.groups.map((g) => `${g.kind}:${g.stepId}`)).toEqual(['loop:loop1', 'if:if1']);

    // No two nodes ever overlap
    for (let i = 0; i < res.nodes.length; i++) {
      for (let j = i + 1; j < res.nodes.length; j++) {
        expect(overlap(res.nodes[i]!, res.nodes[j]!), `${res.nodes[i]!.id} overlaps ${res.nodes[j]!.id}`).toBe(false);
      }
    }

    // Loop group strictly encloses all its member nodes and keeps a clear right return rail
    const loopGrp = res.groups.find((g) => g.stepId === 'loop1')!;
    const loopEdge = res.edges.find((e) => e.label === 'loop')!;
    expect(loopEdge).toBeDefined();
    expect(loopEdge.from).toBe('wait1');
    expect(loopEdge.to).toBe('loop1');
    for (const n of res.nodes.filter((x) => !x.isStart)) {
      expect(n.x).toBeGreaterThanOrEqual(loopGrp.x);
      expect(n.x + n.w).toBeLessThan(loopEdge.railX!);
      expect(n.y).toBeGreaterThanOrEqual(loopGrp.y);
      expect(n.y + n.h).toBeLessThanOrEqual(loopGrp.y + loopGrp.h);
    }
  });

  it('staggers multiple loop return rails so empty-else return never collides with main tail', () => {
    const task = baseTask([
      {
        id: 'loop2',
        kind: 'loop',
        mode: 'forever',
        count: 1,
        maxIterations: 1,
        body: [
          {
            id: 'if2',
            kind: 'if',
            cond: { kind: 'free_slots', cmp: '<=', value: 0 },
            then: [{ id: 'w1', kind: 'wait', seconds: 1 }],
            else: [],
          },
        ],
      },
    ]);
    const res = layoutTaskFlow(task);
    const loopEdges = res.edges.filter((e) => e.label === 'loop');
    expect(loopEdges).toHaveLength(2);
    expect(loopEdges[0]!.railX).not.toBe(loopEdges[1]!.railX);
    expect(loopEdges.some((e) => e.caption === '否 → 下一轮')).toBe(true);
  });

  it('places if then/else branches into separate horizontal lanes without overlap', () => {
    const task = baseTask([
      {
        id: 'branch',
        kind: 'if',
        cond: { kind: 'health', cmp: '<=', value: 8 },
        then: [{ id: 't1', kind: 'notify', message: '低血量' }],
        else: [{ id: 'e1', kind: 'wait', seconds: 3 }],
      },
      { id: 'after', kind: 'end' },
    ]);

    const res = layoutTaskFlow(task);
    const t1 = res.nodes.find((n) => n.id === 't1')!;
    const e1 = res.nodes.find((n) => n.id === 'e1')!;
    const after = res.nodes.find((n) => n.id === 'after')!;
    expect(t1.x + FLOW_NODE_W).toBeLessThan(e1.x);
    expect(after.y).toBeGreaterThan(t1.y + t1.h);
    expect(res.edges.filter((e) => e.to === 'after')).toHaveLength(2);
  });

  it('compresses contiguous slot ranges and formats deposit all cleanly', () => {
    expect(slotSummary(Array.from({ length: 54 }, (_, i) => i))).toBe('槽 0–53');
    const summary = stepSummary(
      { id: 'd', kind: 'deposit', target: 'c1', slots: [0, 1, 2, 3], item: { id: 4, damage: 0, label: '圆石' }, count: 'all' },
      () => '成品双箱',
    );
    expect(summary).toContain('槽 0–3');
    expect(summary).toContain('放入全部 圆石');
    expect(summary).not.toContain('×all');
  });
});
