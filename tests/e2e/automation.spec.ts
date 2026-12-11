import { expect, test } from '@playwright/test';
import { openWorld, openTool, addTarget, createAndConnect, simState } from './helpers';

/**
 * Full chain: browser UI -> WS -> gateway -> task runner -> inventory transactions ->
 * minecraft-protocol client (1.12.2 + FML handshake) -> PROTOCOL SIMULATOR -> server
 * confirmations -> backend state -> WS -> UI. Evidence class: simulator (not a real server).
 */
test('from the console: produce and deposit even when 3D and the browser are closed', async ({ page, context }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/');
  await createAndConnect(page, '模拟A', 'Bot_A');
  await openWorld(page);

  // real synced inventory from the (simulated) server: 16 cobblestone in hotbar slot 0
  await expect(page.getByTestId('hotbar').locator('.slot').first()).toContainText('16');
  await expect(page.getByTestId('player-pos')).toContainText('1.50, 6.00, 0.50（着地）');

  // representative 3D scene is actually rendered (meshes built by the worker)
  await expect.poll(async () => page.evaluate(() => (window as any).__perf?.chunkMeshes ?? 0)).toBeGreaterThan(10);
  await expect.poll(async () => page.evaluate(() => (window as any).__perf?.triangles ?? 0)).toBeGreaterThan(1000);

  // inventory window: real mounted slots, cobble shown with count
  await page.getByTestId('inv-toggle').click();
  await expect(page.getByTestId('pslot-36')).toContainText('16');
  await expect(page.getByTestId('inv-unsynced')).toHaveCount(0);
  await page.getByTestId('inv-toggle').click();

  // select targets in 3D (free camera never moves the player)
  await page.getByTestId('cam-toggle').click();
  await openTool(page, 'targets');
  await addTarget(page, '原料箱', 'container', [3, 6, 0]);
  await addTarget(page, '熔炉', 'machine', [3, 6, 3]);
  await addTarget(page, '输出箱', 'container', [3, 6, -3]);
  await expect(page.getByTestId('player-pos')).toContainText('1.50, 6.00, 0.50');
  await page.getByTestId('cam-toggle').click();

  // build the task in the editor
  await page.getByTestId('tab-tasks').click();
  await page.getByTestId('task-new').click();
  await page.getByTestId('task-name').fill('炼铁并入库');
  await page.getByTestId('add-step').selectOption('produce');
  await page.getByTestId('insp-source').selectOption({ label: '基地 / 原料箱（容器）' });
  await page.getByTestId('insp-machine').selectOption({ label: '基地 / 熔炉（机器）' });
  await page.getByTestId('insp-count').fill('3');
  await page.getByTestId('add-step').selectOption('deposit');
  await page.getByTestId('insp-target').selectOption({ label: '基地 / 输出箱（容器）' });
  await page.getByTestId('insp-item').click();
  await page.getByTestId('insp-item-q').fill('iron ingot');
  await page.locator('.picklist > div', { hasText: 'Iron Ingot' }).first().click();
  await expect(page.getByTestId('insp-item-value')).toContainText('265:0');
  await page.getByTestId('insp-count').fill('3');
  await page.getByTestId('task-save').click();
  await expect(page.getByTestId('task-save')).toBeDisabled();

  // graph view shows the SAME model
  await page.getByTestId('view-graph').click();
  await expect(page.locator('[data-testid^="gnode-"]')).toHaveCount(2);
  await page.getByTestId('view-list').click();

  // start with authorization confirmation
  await page.getByTestId('close-3d').click();
  await expect(page.getByTestId('world-canvas')).toHaveCount(0);
  await page.getByTestId('task-start').click();
  await expect(page.getByTestId('start-confirm')).toContainText('攻击玩家 禁止');
  await page.getByTestId('start-confirm-ok').click();

  // current step highlighted while running (list view), and graph view in sync
  await expect(page.locator('[data-testid^="step-"][data-current="1"]')).toHaveCount(1, { timeout: 30_000 });
  await page.getByTestId('view-graph').click();
  await expect(page.locator('[data-testid^="gnode-"][data-current="1"]')).toHaveCount(1);
  await page.getByTestId('view-list').click();

  // Opening the observer does not take control or pause the task, and leaving sends no task command.
  await openWorld(page);
  await page.getByTestId('close-3d').click();
  await expect(page.getByTestId('rt-status')).toHaveText(/运行|等待/);
  expect((await simState()).containers['3,6,-3'].slots.filter(Boolean).length).toBe(0);
  await page.close();
  await expect.poll(async () => (await simState()).containers['3,6,-3'].slots.filter(Boolean).reduce((n: number, s: any) => n + (s.id === 265 ? s.count : 0), 0), { timeout: 150_000 }).toBe(3);
  const reopened = await context.newPage();
  await reopened.goto('/');
  await expect(reopened.getByTestId('world-canvas')).toHaveCount(0);
  await reopened.getByTestId('tab-tasks').click();
  await expect(reopened.getByTestId('rt-status')).toHaveText('完成');

  // server truth: exactly 3 ingots in the output chest, 3 ore consumed from the raw chest
  const st = await simState();
  const out = st.containers['3,6,-3'].slots.filter(Boolean);
  expect(out.reduce((a: number, s: any) => a + (s.id === 265 ? s.count : 0), 0)).toBe(3);
  const raw = st.containers['3,6,0'].slots.filter(Boolean);
  expect(raw.reduce((a: number, s: any) => a + (s.id === 15 ? s.count : 0), 0)).toBe(125);
  // player back to holding no ingots (no duplication)
  const inv = st.players.Bot_A.inv as any[];
  expect(inv.filter(Boolean).reduce((a: number, s: any) => a + (s.id === 265 ? s.count : 0), 0)).toBe(0);
  expect(errors).toEqual([]);
});
