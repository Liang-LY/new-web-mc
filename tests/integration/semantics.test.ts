import { afterEach, describe, expect, it } from 'vitest';
import { Manager } from '../../src/server/instance/manager';
import type { Task } from '../../src/shared/task';
import { addBaseTargets, containerCount, IDS, produceTask, sleep, startHarness, totalOf, until, waitStatus, type Harness } from './harness';

let h: Harness;
afterEach(async () => { await h?.close(); });
const conserved = () => totalOf(h.sim, IDS.ironOre) + totalOf(h.sim, IDS.ironIngot);

describe('task semantics (simulator)', () => {
  it('pause mid-produce, resume completes ONLY the remainder of this run', async () => {
    h = await startHarness({ smeltMs: 300 });
    const iid = await h.addBot('BotA');
    const tg = addBaseTargets(h, iid);
    const { runner } = h.mgr.get(iid);
    const task = produceTask(iid, tg, 6);
    h.mgr.saveTask(task);
    runner.start(task.id);
    await until(() => (runner.view().stepStates['p']?.confirmed ?? 0) >= 2, 'two products confirmed', 30000);
    runner.pause();
    const v = await waitStatus(h, iid, ['paused', 'failed']);
    const done = v.stepStates['p']!.confirmed!;
    expect(done).toBeGreaterThanOrEqual(2);
    expect(done).toBeLessThan(6);
    const r = await runner.resume(v.needsUserAck ? 'confirm_unknown' : 'normal');
    expect(r.ok).toBe(true);
    const v2 = await waitStatus(h, iid, ['completed', 'paused', 'failed']);
    expect(v2.status, v2.message ?? '').toBe('completed');
    expect(v2.stepStates['p']).toMatchObject({ confirmed: 6, target: 6 });
    expect(containerCount(h.sim, '3,6,-3', IDS.ironIngot)).toBe(6);
    expect(conserved()).toBe(128);
  });

  it('backend restart: progress persisted, task NOT auto-continued, resume finishes the remainder', async () => {
    h = await startHarness({ smeltMs: 300 });
    const iid = await h.addBot('BotA');
    const tg = addBaseTargets(h, iid);
    const task = produceTask(iid, tg, 5);
    h.mgr.saveTask(task);
    h.mgr.get(iid).runner.start(task.id);
    await until(() => (h.mgr.get(iid).runner.view().stepStates['p']?.confirmed ?? 0) >= 2, 'progress', 30000);
    // simulate crash: drop the manager without graceful pause
    const old = h.mgr.get(iid);
    old.runner.pause();
    await waitStatus(h, iid, ['paused', 'failed']);
    (old.runner as any).rec.status = 'running'; old.runner.save(); // as if the process died while running
    old.inst.disconnect(true);
    h.mgr.scheduler.stop();
    await sleep(300);
    const mgr2 = new Manager(h.dataDir, 'Asia/Shanghai');
    h.mgr = mgr2;
    const e2 = mgr2.get(iid);
    const v = e2.runner.view();
    expect(v.status).toBe('paused');
    expect(v.message).toContain('后端重启');
    const done = v.stepStates['p']!.confirmed!;
    expect(done).toBeGreaterThanOrEqual(2);
    await e2.inst.connect();
    await until(() => e2.inst.conn === 'ready' && e2.inst.inv.isReady().ok, 'ready again');
    expect((await e2.runner.resume('normal')).ok).toBe(true);
    const v2 = await waitStatus(h, iid, ['completed', 'paused', 'failed']);
    expect(v2.status, v2.message ?? '').toBe('completed');
    expect(containerCount(h.sim, '3,6,-3', IDS.ironIngot)).toBe(5);
    expect(conserved()).toBe(128);
  });

  it('event handler: pauses main flow, runs bounded handler, resumes main; no recursion', async () => {
    h = await startHarness();
    const iid = await h.addBot('BotA');
    const tg = addBaseTargets(h, iid);
    const task: Task = {
      id: 'ev1', instanceId: iid, name: 'ev', updatedAt: 1, layout: {},
      auth: { areas: [], allowMine: false, allowPlace: false, allowAttack: false, allowAttackPlayers: false },
      steps: [{ id: 'w', kind: 'wait', seconds: 1 }, { id: 'n', kind: 'notify', message: 'main done' }],
      events: [{ id: 'e', name: '清空圆石', enabled: true, trigger: { kind: 'inv_count', item: { id: IDS.cobble, damage: 0 }, cmp: '>=', value: 1 }, priority: 50, cooldownSec: 60, maxRunsPerTask: 2,
        steps: [{ id: 'ed', kind: 'deposit', target: tg.out, slots: [0, 1], item: { id: IDS.cobble, damage: 0 }, count: 16 }] }],
    };
    h.mgr.saveTask(task);
    const notes: string[] = [];
    h.mgr.on('notify', (_i: string, m: string) => notes.push(m));
    h.mgr.get(iid).runner.start(task.id);
    const v = await waitStatus(h, iid, ['completed', 'paused', 'failed']);
    expect(v.status, v.message ?? '').toBe('completed');
    expect(containerCount(h.sim, '3,6,-3', IDS.cobble)).toBe(16);
    expect(h.mgr.get(iid).inst.inv.countPlayer({ id: IDS.cobble, damage: 0 })).toBe(0);
    expect(notes).toContain('main done');
  });

  it('breakpoint pauses before the step; single-step executes exactly one step', async () => {
    h = await startHarness();
    const iid = await h.addBot('BotA');
    const tg = addBaseTargets(h, iid);
    const { runner } = h.mgr.get(iid);
    const task: Task = { ...produceTask(iid, tg, 1), steps: [{ id: 'a', kind: 'wait', seconds: 0.1 }, { id: 'b', kind: 'wait', seconds: 0.1 }, { id: 'c', kind: 'notify', message: 'x' }] };
    h.mgr.saveTask(task);
    runner.setBreakpoints(['b']);
    runner.start(task.id);
    const v = await waitStatus(h, iid, ['paused']);
    expect(v.currentStepId).toBe('b');
    expect(v.stepStates['a']?.status).toBe('done');
    expect(v.stepStates['b']?.status).not.toBe('done');
    expect((await runner.step()).ok).toBe(true);
    const v2 = await waitStatus(h, iid, ['paused', 'completed']);
    expect(v2.stepStates['b']?.status).toBe('done');
    expect(v2.stepStates['c']?.status).not.toBe('done');
    runner.setBreakpoints([]);
    expect((await runner.resume('normal')).ok).toBe(true);
    expect((await waitStatus(h, iid, ['completed'])).status).toBe('completed');
  });

  it('authorization: mining without permission / outside authorised area is refused', async () => {
    h = await startHarness();
    const iid = await h.addBot('BotA');
    const tg = addBaseTargets(h, iid);
    const { runner } = h.mgr.get(iid);
    const task: Task = { ...produceTask(iid, tg, 1), steps: [{ id: 'm', kind: 'mine_area', target: tg.mine, blocks: ['grass'], maxBlocks: 2 }] };
    h.mgr.saveTask(task);
    runner.start(task.id);
    const v = await waitStatus(h, iid, ['failed', 'paused', 'completed']);
    expect(v.status).toBe('failed');
    expect(v.message).toContain('未授权');
    expect(h.sim.stats.digs).toBe(0);
  });

  it('authorised mining inside the area mines only allowed blocks and stays bounded', async () => {
    h = await startHarness();
    const iid = await h.addBot('BotA');
    const tg = addBaseTargets(h, iid);
    const { runner } = h.mgr.get(iid);
    const task: Task = { ...produceTask(iid, tg, 1), auth: { areas: [tg.mine], allowMine: true, allowPlace: false, allowAttack: false, allowAttackPlayers: false },
      steps: [{ id: 'm', kind: 'mine_area', target: tg.mine, blocks: ['stone', 'cobblestone'], maxBlocks: 3 }] };
    h.mgr.saveTask(task);
    const before = new Map(h.sim.blocks);
    runner.start(task.id);
    const v = await waitStatus(h, iid, ['failed', 'paused', 'completed'], 90000);
    expect(v.status, v.message ?? '').toBe('completed');
    expect(h.sim.stats.digs).toBe(3);
    const changed = [...h.sim.blocks].filter(([k, v]) => before.get(k) !== v);
    expect(changed).toHaveLength(3);
    for (const [k, v] of changed) {
      expect(v).toBe(0);
      const [x, y, z] = k.split(',').map(Number) as [number, number, number];
      expect(x >= -6 && x <= -4 && z >= -2 && z <= 0 && y === 6).toBe(true);
    }
  }, 150_000);

  const mineTask = (iid: string, tg: ReturnType<typeof addBaseTargets>, blocks: string[], maxBlocks: number): Task => ({
    ...produceTask(iid, tg, 1), auth: { areas: [tg.mine], allowMine: true, allowPlace: false, allowAttack: false, allowAttackPlayers: false },
    steps: [{ id: 'm', kind: 'mine_area', target: tg.mine, blocks, maxBlocks }],
  });

  it("mine_area '*': mines any diggable block inside the area, still bounded by maxBlocks", async () => {
    h = await startHarness();
    const iid = await h.addBot('BotA');
    const tg = addBaseTargets(h, iid);
    const task = mineTask(iid, tg, ['*'], 2);
    h.mgr.saveTask(task);
    const before = new Map(h.sim.blocks);
    h.mgr.get(iid).runner.start(task.id);
    const v = await waitStatus(h, iid, ['failed', 'paused', 'completed'], 90000);
    expect(v.status, v.message ?? '').toBe('completed');
    expect(h.sim.stats.digs).toBe(2);
    const changed = [...h.sim.blocks].filter(([k, s]) => before.get(k) !== s);
    expect(changed).toHaveLength(2);
    for (const [k, s] of changed) {
      const [x, y, z] = k.split(',').map(Number) as [number, number, number];
      expect(x >= -6 && x <= -4 && z >= -2 && z <= 0 && y === 6).toBe(true);
      expect(before.get(k)).toBeGreaterThan(0); // a real block was dug
      expect(s).toBe(0);
    }
    expect(v.stepStates['m']?.detail).toBe('已采集 2');
  }, 150_000);

  it('mine_area: an unknown block name fails with a reason instead of silently completing', async () => {
    h = await startHarness();
    const iid = await h.addBot('BotA');
    const tg = addBaseTargets(h, iid);
    const task = mineTask(iid, tg, ['stonee'], 2);
    h.mgr.saveTask(task);
    h.mgr.get(iid).runner.start(task.id);
    const v = await waitStatus(h, iid, ['failed', 'paused', 'completed']);
    expect(v.status).toBe('failed');
    expect(v.message).toContain('未知的方块名：stonee');
    expect(h.sim.stats.digs).toBe(0);
  });

  it('mine_area: a valid name with no such block in the area completes and says so', async () => {
    h = await startHarness();
    const iid = await h.addBot('BotA');
    const tg = addBaseTargets(h, iid);
    const task = mineTask(iid, tg, ['diamond_block'], 2);
    h.mgr.saveTask(task);
    h.mgr.get(iid).runner.start(task.id);
    const v = await waitStatus(h, iid, ['failed', 'paused', 'completed']);
    expect(v.status).toBe('completed');
    expect(h.sim.stats.digs).toBe(0);
    expect(v.stepStates['m']?.detail).toBe('区域内没有匹配的方块（允许：diamond_block）');
  });

  it('place_block: only inside an authorised area; outside is refused before anything is sent', async () => {
    h = await startHarness();
    const iid = await h.addBot('BotA');
    const tg = addBaseTargets(h, iid);
    const { runner, inst } = h.mgr.get(iid);
    const build = h.mgr.upsertTarget(iid, { name: 'build', group: 'base', kind: 'area', min: { x: -3, y: 6, z: -3 }, max: { x: -2, y: 6, z: -2 } } as any).id;
    const inside = h.mgr.upsertTarget(iid, { name: 'spot-in', group: 'base', kind: 'position', pos: { x: -2, y: 6, z: -2 } } as any).id;
    const outside = h.mgr.upsertTarget(iid, { name: 'spot-out', group: 'base', kind: 'position', pos: { x: -2, y: 6, z: 3 } } as any).id;
    const base = produceTask(iid, tg, 1);
    const auth = { areas: [build], allowMine: false, allowPlace: true, allowAttack: false, allowAttackPlayers: false as const };
    const cobble = { id: IDS.cobble, damage: 0 };

    const bad: Task = { ...base, id: 'task_place_out', auth, steps: [{ id: 'pl', kind: 'place_block', target: outside, item: cobble }] };
    h.mgr.saveTask(bad);
    runner.start(bad.id);
    const v0 = await waitStatus(h, iid, ['failed', 'paused', 'completed'], 15000);
    expect(v0.status).toBe('failed');
    expect(v0.message).toContain('授权区域');
    expect(h.sim.stats.places).toBe(0);

    const good: Task = { ...base, id: 'task_place_in', auth, steps: [{ id: 'pl', kind: 'place_block', target: inside, item: cobble }] };
    h.mgr.saveTask(good);
    runner.start(good.id);
    const v = await waitStatus(h, iid, ['failed', 'paused', 'completed'], 30000);
    expect(v.status, v.message ?? '').toBe('completed');
    expect(h.sim.stats.places).toBe(1);
    expect(h.sim.blocks.get('-2,6,-2')! >> 4).toBe(IDS.cobble);
    await until(() => (inst.world.getState(-2, 6, -2) ?? 0) >> 4 === IDS.cobble, 'client saw placed block');
    expect(totalOf(h.sim, IDS.cobble)).toBe(16 + 32 - 1); // player 16 + raw chest 32, minus the one placed
  }, 60_000);

  it('fixed-area combat: kills only listed mobs inside the area, never attacks a player standing there', async () => {
    h = await startHarness();
    const a = await h.addBot('BotA');
    const b = await h.addBot('BotB');
    const tg = addBaseTargets(h, a);
    const arena = h.mgr.upsertTarget(a, { name: 'arena', group: 'base', kind: 'area', min: { x: -4, y: 6, z: -8 }, max: { x: -1, y: 7, z: -5 } } as any).id;
    const A = h.mgr.get(a);
    const B = h.mgr.get(b);
    // BotB (a player) stands inside the arena; zombies inside and one outside the area
    h.sim.teleport(h.sim.players.get('BotB')!, { x: -1.5, y: 6, z: -7.5 }, 0);
    await until(() => Math.abs(B.inst.phys.pos.z + 7.5) < 0.01, 'BotB teleported');
    await until(() => [...A.inst.entities.values()].some((e) => e.kind === 'player' && Math.abs(e.pos.z + 7.5) < 0.1), 'BotA sees BotB in arena', 10000);
    h.sim.spawnZombie({ x: -2.5, y: 6, z: -6.5 });
    h.sim.spawnZombie({ x: -3.5, y: 6, z: -5.5 });
    h.sim.spawnZombie({ x: -2.5, y: 6, z: 5.5 }); // outside the authorised area
    await until(() => [...A.inst.entities.values()].filter((e) => e.kind === 'mob').length === 3, 'mobs visible');

    const base = produceTask(a, tg, 1);
    const steps: Task['steps'] = [{ id: 'c', kind: 'combat_area', target: arena, mobs: ['zombie'], durationSec: 60, maxKills: 2, pickup: false, retreatHealth: 8 }];
    // not authorised to attack -> refused, nothing hit
    const denied: Task = { ...base, id: 'task_denied', auth: { areas: [arena], allowMine: false, allowPlace: false, allowAttack: false, allowAttackPlayers: false }, steps };
    h.mgr.saveTask(denied);
    try { A.runner.start(denied.id); } catch { /* refusal at start is also acceptable */ }
    const v0 = await waitStatus(h, a, ['failed', 'paused', 'completed', 'idle' as any], 10000);
    expect(v0.status).not.toBe('completed');
    expect(h.sim.stats.kills).toBe(0);

    const task: Task = { ...base, id: 'task_combat', auth: { areas: [arena], allowMine: false, allowPlace: false, allowAttack: true, allowAttackPlayers: false }, steps };
    h.mgr.saveTask(task);
    A.runner.start(task.id);
    const v = await waitStatus(h, a, ['failed', 'paused', 'completed'], 60000);
    expect(v.status, v.message ?? '').toBe('completed');
    expect(h.sim.stats.kills).toBe(2);
    expect(h.sim.stats.playerAttacks).toBe(0);
    expect([...A.inst.entities.values()].filter((e) => e.kind === 'mob').map((e) => e.pos.z)).toEqual([5.5]); // outside mob untouched
    // the player never left the arena's neighbourhood chasing the outside mob
    expect(A.inst.phys.pos.z).toBeLessThan(0);
  }, 120_000);

  it('combat with pickup: the drop of the last kill is still collected before the step ends', async () => {
    h = await startHarness();
    const a = await h.addBot('BotA');
    const tg = addBaseTargets(h, a);
    const A = h.mgr.get(a);
    const arena = h.mgr.upsertTarget(a, { name: 'arena2', group: 'base', kind: 'area', min: { x: 1, y: 6, z: 2 }, max: { x: 2, y: 7, z: 4 } } as any).id;
    // 2.8 blocks from the spawn point: attacked from where the bot stands, so the drop lies outside pickup range
    h.sim.spawnZombie({ x: 1.5, y: 6, z: 3.3 });
    await until(() => [...A.inst.entities.values()].some((e) => e.kind === 'mob'), 'zombie visible');
    const task: Task = {
      ...produceTask(a, tg, 1), id: 'task_combat_pickup',
      auth: { areas: [arena], allowMine: false, allowPlace: false, allowAttack: true, allowAttackPlayers: false },
      steps: [{ id: 'c', kind: 'combat_area', target: arena, mobs: ['zombie'], durationSec: 30, maxKills: 1, pickup: true, retreatHealth: 8 }],
    };
    h.mgr.saveTask(task);
    A.runner.start(task.id);
    const v = await waitStatus(h, a, ['failed', 'paused', 'completed'], 40000);
    expect(v.status, v.message ?? '').toBe('completed');
    expect(h.sim.stats.kills).toBe(1);
    expect(h.sim.players.get('BotA')!.inv.some((s) => s?.id === IDS.rottenFlesh)).toBe(true);
    expect(h.sim.items.size).toBe(0);
  }, 60_000);

  it('target validation: container removed -> task stops with an explanation, nothing clicked', async () => {
    h = await startHarness();
    const iid = await h.addBot('BotA');
    const tg = addBaseTargets(h, iid);
    const { runner, inst } = h.mgr.get(iid);
    const task = produceTask(iid, tg, 2);
    h.mgr.saveTask(task);
    h.sim.setState(3, 6, 0, 0); // raw chest destroyed
    await until(() => inst.world.getState(3, 6, 0) === 0, 'client saw block change');
    const clicks = h.sim.stats.clicks;
    const r = runner.start(task.id);
    if (r.ok) {
      const v = await waitStatus(h, iid, ['failed', 'paused']);
      expect(v.message).toMatch(/变化|不存在|raw/);
    } else expect(r.error).toMatch(/变化|不存在|raw/);
    expect(h.sim.stats.clicks).toBe(clicks);
  });

  it('emergency stop pauses tasks on all instances', async () => {
    h = await startHarness({ smeltMs: 800 });
    const a = await h.addBot('BotA');
    const b = await h.addBot('BotB');
    const ta = addBaseTargets(h, a), tb = addBaseTargets(h, b);
    const t1 = { ...produceTask(a, ta, 10) }, t2: Task = { ...produceTask(b, tb, 1), steps: [{ id: 'w', kind: 'wait', seconds: 30 }] };
    h.mgr.saveTask(t1); h.mgr.saveTask(t2);
    h.mgr.get(a).runner.start(t1.id); h.mgr.get(b).runner.start(t2.id);
    await sleep(1500);
    h.mgr.estopAll();
    const va = await waitStatus(h, a, ['paused', 'failed']);
    const vb = await waitStatus(h, b, ['paused', 'failed']);
    expect(va.status).toBe('paused');
    expect(vb.status).toBe('paused');
    expect(h.mgr.get(a).inst.autoInput).toBeNull();
    await sleep(1000);
    const clicks = h.sim.stats.clicks;
    await sleep(1500);
    expect(h.sim.stats.clicks).toBe(clicks); // nothing keeps running in the background
  });
});
