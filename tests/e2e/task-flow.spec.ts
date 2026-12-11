import { expect, test } from '@playwright/test';
import { addTarget, createAndConnect, freeInstanceSlot, openTool, openWorld } from './helpers';

/**
 * Interactive Task Flow Visualization E2E (PROTOCOL SIMULATOR + real built frontend):
 * Verifies nested forever-loop + conditional deposit-all rendering with group frames,
 * in-canvas breakpoint toggle, step tree sync, and light/dark visual snapshots.
 */
test('task flow canvas renders nested loop/if group frames, syncs with step tree, and supports breakpoints & fit', async ({ page }, testInfo) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/');
  await freeInstanceSlot(page);
  await createAndConnect(page, '流程可视验收', 'FlowVisBot');

  // Create a real container target in 3D so the saved task references a valid target
  await openWorld(page);
  await page.getByTestId('cam-toggle').click();
  await openTool(page, 'targets');
  await addTarget(page, '成品双箱', 'container', [3, 6, -3]);
  await page.getByTestId('cam-toggle').click();
  await page.getByTestId('close-3d').click();

  await page.getByTestId('tab-tasks').click();
  await page.getByTestId('task-new').click();
  await page.getByTestId('task-name').fill('持续刷石入库演示');

  // 1) Forever loop
  await page.getByTestId('add-step').selectOption('loop');
  const inspector = page.getByTestId('inspector');
  await inspector.getByText('备注名', { exact: true }).locator('..').getByRole('textbox').fill('持续刷石循环');
  await inspector.getByText('方式', { exact: true }).locator('..').getByRole('combobox').selectOption('forever');

  // 2) Conditional branch inside the loop body (when selected step is loop, add-step inserts into body)
  await page.getByTestId('add-step').selectOption('if');
  await inspector.getByText('备注名', { exact: true }).locator('..').getByRole('textbox').fill('背包放不下圆石时入库');
  await page.getByTestId('cond-kind').selectOption('item_space');

  // 3) Deposit all inside the "then" branch
  await page.getByTestId('add-step').selectOption('deposit');
  await inspector.getByText('备注名', { exact: true }).locator('..').getByRole('textbox').fill('圆石全部存入双箱');
  await page.getByTestId('insp-target').selectOption({ label: '基地 / 成品双箱（容器）' });
  await page.getByTestId('insp-slots').fill(Array.from({ length: 54 }, (_, i) => i).join(','));
  await inspector.getByText('入库数量', { exact: true }).locator('..').getByRole('combobox').selectOption('all');

  // 4) Add wait step after deposit
  await page.getByTestId('add-step').selectOption('wait');
  await page.getByTestId('insp-seconds').fill('2');

  await page.getByTestId('task-save').click();
  await expect(page.getByTestId('task-save')).toBeDisabled();

  // Verify interactive flow canvas (default view)
  const graph = page.getByTestId('task-graph');
  await expect(graph).toBeVisible();
  await expect(graph.locator('[data-testid^="gnode-"]')).toHaveCount(4);
  await expect(graph.locator('[data-testid^="flow-group-"]')).toHaveCount(2);
  await expect(graph).toContainText('持续循环');
  await expect(graph).toContainText('条件分支');
  await expect(graph).toContainText('成品双箱');
  await expect(graph).toContainText('槽 0–53');
  await expect(graph).toContainText('放入全部');

  // Toggle breakpoint directly inside flow canvas and verify fit button
  const firstBp = graph.locator('[data-testid^="gbp-"]').first();
  await firstBp.click();
  await expect(firstBp).toHaveClass(/\bon\b/);
  await page.getByTestId('flow-fit').click();
  await page.screenshot({ path: testInfo.outputPath('task-flow-dark.png') });

  // Switch to structured step tree and verify exact same model & breakpoint state
  await page.getByTestId('view-list').click();
  const list = page.getByTestId('step-list');
  await expect(list.locator('[data-testid^="step-"]')).toHaveCount(4);
  await expect(list.locator('[data-testid^="bp-"]').first()).toHaveClass(/\bon\b/);
  await page.screenshot({ path: testInfo.outputPath('task-tree-dark.png') });

  // Verify flagship obsidian skin & extensible Skin API card in Settings -> Display, then capture flow & overview
  await page.getByTestId('tab-settings').click();
  await expect(page.getByTestId('theme-now')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('skin-api-card')).toBeVisible();
  await page.getByTestId('tab-tasks').click();
  await page.getByTestId('view-graph').click();
  await page.getByTestId('flow-fit').click();
  await page.screenshot({ path: testInfo.outputPath('task-flow-obsidian.png') });
  await page.getByTestId('tab-overview').click();
  await page.screenshot({ path: testInfo.outputPath('overview-obsidian.png') });

  expect(errors).toEqual([]);
});
