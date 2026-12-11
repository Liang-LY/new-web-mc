import { expect, test, type Locator, type Page } from '@playwright/test';
import { openWorld, selectInstance, openTool, createAndConnect } from './helpers';

/**
 * Layout regressions found in the screenshot review, checked with real bounding boxes in the browser:
 * - the side panel (even "expanded" or dragged) never squeezes the 3D view below 720px
 * - HUD info and the top-right controls never overlap (also on narrow windows)
 * - item label and stack count inside a slot never overlap
 * - log timestamps are 24h
 * Evidence class: PROTOCOL SIMULATOR + real frontend.
 */
type Box = { x: number; y: number; width: number; height: number };
const overlap = (a: Box, b: Box) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
async function boxes(l: Locator) {
  const out: Box[] = [];
  for (const el of await l.all()) { const b = await el.boundingBox(); if (b && b.width && b.height) out.push(b); }
  return out;
}
async function expectHudClear(page: Page) {
  const hud = await boxes(page.locator('.hud > *'));
  const ctl = await boxes(page.locator('.hud-controls > *'));
  expect(hud.length).toBeGreaterThan(0);
  expect(ctl.length).toBeGreaterThan(0);
  for (const a of hud) for (const b of ctl) expect(overlap(a, b), `HUD ${JSON.stringify(a)} overlaps control ${JSON.stringify(b)}`).toBe(false);
}
/** own instance if there is room; otherwise (other specs already created the max. of 3) reuse one */
async function readyInstance(page: Page) {
  await expect(page.getByText('后端 已连接')).toBeVisible();
  await page.waitForTimeout(500); // instance list arrives right after hello
  if (await page.getByTestId('new-instance').isEnabled()) return createAndConnect(page, '布局A', 'Bot_L');
  await selectInstance(page, page.locator('.inst-tab').first());
  if ((await page.getByTestId('conn-state').textContent()) !== '可操作') await page.getByTestId('connect').click();
  await expect(page.getByTestId('conn-state')).toHaveText('可操作', { timeout: 30_000 });
}
const canvasWidth = async (page: Page) => (await page.getByTestId('world-canvas').boundingBox())!.width;

test('layout: 3D view keeps >= 720px, HUD/controls and slot label/count never overlap, 24h log times', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/');
  await readyInstance(page);
  await openWorld(page);
  await expectHudClear(page);

  await expect.poll(() => canvasWidth(page)).toBeGreaterThan(1500);
  await openTool(page, 'settings');
  await expect(page.getByTestId('res-section')).toBeVisible();
  await page.getByRole('button', { name: '收起侧栏' }).click();
  await expect(page.getByTestId('res-section')).toBeHidden();
  await expect.poll(() => canvasWidth(page)).toBeGreaterThan(1500);

  // expanded editor: previously 70vw -> 3D view ~670px at 1600
  await page.getByTestId('tab-tasks').click();
  await page.getByTitle('展开/收起大窗口').click();
  await expect.poll(() => canvasWidth(page)).toBeGreaterThanOrEqual(719);
  expect(await canvasWidth(page)).toBeLessThan(760); // it did expand (to the limit)
  await expectHudClear(page);

  // dragging the splitter far to the left is clamped the same way; double-click resets
  const sp = (await page.getByTestId('splitter').boundingBox())!;
  await page.mouse.move(sp.x + 3, sp.y + sp.height / 2);
  await page.mouse.down();
  await page.mouse.move(100, sp.y + sp.height / 2, { steps: 5 });
  await page.mouse.up();
  await expect.poll(() => canvasWidth(page)).toBeGreaterThanOrEqual(719);
  await page.getByTestId('splitter').dblclick();
  await expect.poll(() => canvasWidth(page)).toBeGreaterThan(1100);

  // narrow window: controls wrap instead of covering the HUD
  await page.setViewportSize({ width: 1100, height: 800 });
  await expect.poll(() => canvasWidth(page)).toBeGreaterThanOrEqual(549);
  await expectHudClear(page);
  await page.setViewportSize({ width: 1600, height: 900 });

  // slot label vs count (hotbar and inventory window)
  await page.getByTestId('inv-toggle').click();
  const slots = page.locator('.slot:has(.cnt)');
  await expect(slots.first()).toBeVisible();
  for (const s of await slots.all()) {
    const [l] = await boxes(s.locator('.lbl'));
    const [c] = await boxes(s.locator('.cnt'));
    expect(l && c).toBeTruthy();
    expect(overlap(l!, c!), `label ${JSON.stringify(l)} overlaps count ${JSON.stringify(c)}`).toBe(false);
  }
  await page.getByTestId('inv-toggle').click();

  // 24h timestamps in the log
  await openTool(page, 'debug');
  const first = page.getByTestId('logs').locator('div > span.muted').first();
  await expect(first).toHaveText(/^\d{2}:\d{2}:\d{2}$/);
  expect(errors).toEqual([]);
});
