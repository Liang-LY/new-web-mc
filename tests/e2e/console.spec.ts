import { expect, test } from '@playwright/test';
import { createAndConnect, expectIsolatedBlockUpdate, expectWorldChunk, freeInstanceSlot, observeWorld, openTool, openWorld, simPost } from './helpers';

const bedrock1122 = 7 << 4;

test('long deposit steps remain readable on narrow task panels', async ({ page }) => {
  await page.goto('/');
  await freeInstanceSlot(page);
  await createAndConnect(page, '任务布局验收', 'TaskLayoutBot');
  await page.getByTestId('tab-tasks').click();
  await page.getByTestId('task-new').click();
  await page.getByTestId('add-step').selectOption('deposit');
  const inspector = page.getByTestId('inspector');
  const title = '把背包里的圆石全部存入成品双箱';
  await inspector.getByText('备注名', { exact: true }).locator('..').getByRole('textbox').fill(title);
  await page.getByTestId('insp-slots').fill(Array.from({ length: 54 }, (_, i) => i).join(','));
  await inspector.getByText('入库数量', { exact: true }).locator('..').getByRole('combobox').selectOption('all');
  await page.setViewportSize({ width: 390, height: 844 });
  // Flow canvas (default) shows the compressed slot summary without ×all
  const graph = page.getByTestId('task-graph');
  await expect(graph).toContainText('槽 0–53');
  await expect(graph).not.toContainText('×all');
  // Switch to structured step tree and confirm readable width without horizontal overflow
  await page.getByTestId('view-list').click();
  const list = page.getByTestId('step-list');
  await expect(list).toContainText('槽 0–53');
  await expect(list).not.toContainText('×all');
  await expect.poll(() => list.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  const heading = await list.getByText(title, { exact: true }).boundingBox();
  expect(heading?.width).toBeGreaterThan(120);
  await page.getByTestId('view-graph').click();
  await expect(graph).toBeVisible();
});

test('console is the default, and 3D streams only to the page that opens it', async ({ page, context }, testInfo) => {
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  const main = observeWorld(page);
  await page.goto('/');
  await freeInstanceSlot(page);
  await createAndConnect(page, '轻量控制台', 'ConsoleBot');
  await expect(page.getByTestId('chat-input')).toBeEnabled();
  await page.getByTestId('chat-input').fill('控制台聊天测试');
  await page.getByTestId('chat-send').click();
  await expect(page.getByTestId('chat-line').filter({ hasText: '<ConsoleBot> 控制台聊天测试' })).toBeVisible();
  await page.getByTestId('inv-toggle').click();
  await expect(page.getByTestId('pslot-36')).toContainText('16');
  await expect(page.getByTestId('inv-window')).toContainText('只读查看');
  await expect(page.getByTestId('world-canvas')).toHaveCount(0);
  expect(main.requests).toEqual([]);
  expect(main.frames).toEqual([]);
  await page.getByTestId('inv-toggle').click();
  await page.screenshot({ path: testInfo.outputPath('console-desktop.png') });

  await page.setViewportSize({ width: 390, height: 844 });
  for (const id of ['instance-switcher', 'disconnect', 'estop', 'inv-toggle', 'open-3d', 'tab-tasks', 'chat-input']) {
    await expect(page.getByTestId(id)).toBeInViewport();
  }
  await page.screenshot({ path: testInfo.outputPath('console-narrow.png') });
  await page.setViewportSize({ width: 1600, height: 900 });

  const spectator = await context.newPage();
  const other = observeWorld(spectator);
  await spectator.goto('/');
  await expect(spectator.getByTestId('conn-state')).toHaveText('可操作');
  // Selecting a block opens 3D without discarding the form or taking manual control.
  await openTool(page, 'targets');
  await page.getByTestId('tg-name').fill('作业区草稿');
  await page.getByTestId('tg-pick').click();
  await expect(page.getByTestId('pickbar')).toBeVisible();
  const instanceId = await expectWorldChunk(page, main, bedrock1122);
  expect(main.requests.some(url => /\/assets\/WorldView-/i.test(url))).toBe(true);
  expect(other.frames).toEqual([]);
  expect(other.requests).toEqual([]);
  await page.getByTestId('close-3d').click();
  await expect(page.getByTestId('world-canvas')).toHaveCount(0);
  await expect(page.getByTestId('pickbar')).toHaveCount(0);
  await expect(page.getByTestId('tg-name')).toHaveValue('作业区草稿');

  await page.getByTestId('inv-toggle').click();
  const inventory = await page.getByTestId('inv-window').elementHandle();
  await openWorld(page);
  await expectWorldChunk(page, main, bedrock1122);
  await page.getByTestId('close-3d').click();
  expect(await inventory?.evaluate(el => el.isConnected)).toBe(true);
  await page.getByTestId('inv-toggle').click();

  await openWorld(spectator);
  expect(await expectWorldChunk(spectator, other, bedrock1122)).toBe(instanceId);
  const before = main.frames.length;
  await expectIsolatedBlockUpdate(spectator, other, instanceId, 12, 16,
    (x, y, z, state) => simPost('/setblock', { x, y, z, state }));
  expect(main.frames.length).toBe(before);
  await spectator.close();

  await openWorld(page);
  await expectWorldChunk(page, main, bedrock1122);
  await page.getByTestId('disconnect').click();
  await expect(page.getByTestId('conn-state')).toHaveText('未连接');
  await expect.poll(() => page.evaluate(() => window.__perf?.chunkMeshes ?? 0)).toBe(0);
  await page.getByTestId('connect').click();
  await expect(page.getByTestId('conn-state')).toHaveText('可操作');
  await expectWorldChunk(page, main, bedrock1122);
  const socketsBeforeReload = main.framesBySocket.length;
  main.requests.length = 0;
  await page.reload();
  await expect(page.getByTestId('conn-state')).toHaveText('可操作');
  await expect(page.getByTestId('world-canvas')).toHaveCount(0);
  // The socket of the outgoing 3D page can deliver its final frames during navigation.
  const newSockets = main.framesBySocket.slice(socketsBeforeReload);
  expect(newSockets.length).toBeGreaterThan(0);
  expect(newSockets.flat()).toEqual([]);
  expect(main.requests).toEqual([]);
  expect(errors).toEqual([]);
});

test('a failed 3D download returns to the console', async ({ page }) => {
  await page.route('**/assets/WorldView-*.js', route => route.abort());
  await page.goto('/');
  await expect(page.getByTestId('open-3d')).toBeVisible();
  await page.getByTestId('open-3d').click();
  await expect(page.getByText(/3D 无法打开.*已返回控制台/)).toBeVisible();
  await expect(page.getByTestId('chat-input')).toBeEnabled();
  await expect(page.getByTestId('world-canvas')).toHaveCount(0);
});
