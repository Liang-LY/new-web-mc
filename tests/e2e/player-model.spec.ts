import fs from 'node:fs';
import { expect, test } from '@playwright/test';
import { openWorld, selectInstance, openTool, createAndConnect, simState } from './helpers';

/**
 * Player models (own character in the free camera, other players) in the real page.
 * Evidence class: PROTOCOL SIMULATOR; no game assets here, so the built-in colour skin is used.
 */
const SHOTS = process.env.E2E_SHOTS_DIR;

test('free camera shows the own character as a player model; another player on the server gets one too', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => void d.accept());
  await page.goto('/');
  // two instances are needed: keep at most one existing instance
  const tabs = page.locator('[data-testid^="inst-tab-"]');
  while ((await tabs.count()) > 1) {
    const before = await tabs.count();
    await selectInstance(page, tabs.first());
    const disc = page.getByTestId('disconnect');
    if (await disc.isVisible()) await disc.click();
    await expect(page.getByTestId('conn-state')).toHaveText('未连接');
    await openTool(page, 'settings');
    await page.getByRole('button', { name: '删除实例' }).click();
    await expect(tabs).toHaveCount(before - 1);
  }
  await createAndConnect(page, '模型A', 'Bot_MA');
  const tabA = await page.locator('.inst-tab.sel').getAttribute('data-testid');
  await createAndConnect(page, '模型B', 'Bot_MB');
  const tabB = await page.locator('.inst-tab.sel').getAttribute('data-testid');
  await expect.poll(async () => Object.keys((await simState()).players).filter((n) => n === 'Bot_MA' || n === 'Bot_MB').length).toBe(2);

  // first person: no own model; the other bot is drawn as a player model
  await openWorld(page);
  await expect.poll(async () => page.evaluate(() => (window as any).__mcDebug?.models)).toMatchObject({ self: false, skin: 'builtin' });
  await expect.poll(async () => page.evaluate(() => (window as any).__mcDebug?.models?.others)).toBeGreaterThanOrEqual(1);
  // free camera: the own character appears
  await page.getByTestId('cam-toggle').click();
  await expect.poll(async () => page.evaluate(() => (window as any).__mcDebug?.models?.self)).toBe(true);
  if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.locator('canvas').first().screenshot({ path: `${SHOTS}/player-models.png` }); }
  await page.getByTestId('cam-toggle').click();
  await expect.poll(async () => page.evaluate(() => (window as any).__mcDebug?.models?.self)).toBe(false);

  // clean up both instances (instance limit 3 for the next specs)
  for (const t of [tabB, tabA]) {
    await selectInstance(page, page.getByTestId(t!));
    const disc = page.getByTestId('disconnect');
    if (await disc.isVisible()) await disc.click();
    await expect(page.getByTestId('conn-state')).toHaveText('未连接');
    await openTool(page, 'settings');
    await page.getByRole('button', { name: '删除实例' }).click();
    await expect(page.getByTestId(t!)).toHaveCount(0);
  }
  expect(errors).toEqual([]);
});
