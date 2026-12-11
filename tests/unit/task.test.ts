import { describe, expect, it } from 'vitest';
import { flatten, insertStep, moveStep, remapTargets, referencedTargets, removeStep, taskSchema, toGraph, findStep, type Task } from '../../src/shared/task';

const task = (): Task => ({
  id: 't1', instanceId: 'i1', name: 'T', updatedAt: 1, layout: {},
  auth: { areas: ['area1'], allowMine: true, allowPlace: false, allowAttack: false, allowAttackPlayers: false },
  events: [{ id: 'e1', name: 'full', enabled: true, trigger: { kind: 'free_slots', cmp: '<=', value: 0 }, priority: 10, cooldownSec: 5, maxRunsPerTask: 3, steps: [{ id: 'es1', kind: 'deposit', target: 'chestB', slots: [0], item: { id: 4, damage: 0 }, count: 64 }] }],
  steps: [
    { id: 'a', kind: 'goto', target: 'posA', range: 2 },
    { id: 'L', kind: 'loop', mode: 'count', count: 2, maxIterations: 10, body: [
      { id: 'b', kind: 'withdraw', target: 'chestA', item: { id: 15, damage: 0 }, count: 8 },
      { id: 'I', kind: 'if', cond: { kind: 'free_slots', cmp: '<', value: 3 }, then: [{ id: 'c', kind: 'notify', message: 'x' }], else: [] },
    ] },
    { id: 'd', kind: 'end' },
  ],
});

describe('task model (shared by list view, graph view and executor)', () => {
  it('schema accepts a valid task and rejects player attacks / unbounded values', () => {
    expect(taskSchema.safeParse(task()).success).toBe(true);
    const bad = task() as any; bad.auth.allowAttackPlayers = true;
    expect(taskSchema.safeParse(bad).success).toBe(false);
    const bad2 = task() as any; bad2.steps[1].maxIterations = 1e9;
    expect(taskSchema.safeParse(bad2).success).toBe(false);
  });
  it('list and graph projections contain exactly the same steps', () => {
    const t = task();
    const listIds = flatten(t.steps).map((r) => r.step.id).sort();
    const graphIds = toGraph(t).nodes.map((n) => n.id).filter((id) => id !== '__start').sort();
    expect(listIds).toEqual(graphIds);
    expect(flatten(t.steps).find((r) => r.step.id === 'c')).toMatchObject({ depth: 2, branch: 'then', parentId: 'I' });
  });
  it('graph edges model branches and loops', () => {
    const { edges } = toGraph(task());
    expect(edges).toEqual(expect.arrayContaining([expect.objectContaining({ from: 'I', to: 'c', label: 'then' }), expect.objectContaining({ from: 'L', to: 'b', label: 'body' })]));
  });
  it('insert / move / remove keep the tree consistent', () => {
    let s = task().steps;
    s = insertStep(s, { id: 'n', kind: 'wait', seconds: 1 }, { afterId: 'b' });
    expect(flatten(s).map((r) => r.step.id)).toEqual(['a', 'L', 'b', 'n', 'I', 'c', 'd']);
    s = insertStep(s, { id: 'm', kind: 'wait', seconds: 1 }, { into: { id: 'I', branch: 'else' } });
    expect(findStep(s, 'm')).toBeTruthy();
    s = moveStep(s, 'n', -1);
    expect(flatten(s).map((r) => r.step.id).slice(2, 4)).toEqual(['n', 'b']);
    s = removeStep(s, 'L');
    expect(flatten(s).map((r) => r.step.id)).toEqual(['a', 'd']);
  });
  it('copying to another instance remaps every target reference', () => {
    const t = task();
    expect(referencedTargets(t).sort()).toEqual(['area1', 'chestA', 'chestB', 'posA']);
    const m = remapTargets(t, { area1: 'X1', chestA: 'X2', chestB: 'X3', posA: 'X4' });
    expect(referencedTargets(m).sort()).toEqual(['X1', 'X2', 'X3', 'X4']);
    expect(referencedTargets(t).sort()).toEqual(['area1', 'chestA', 'chestB', 'posA']); // original untouched
  });
});
