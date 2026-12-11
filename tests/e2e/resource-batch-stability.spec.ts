import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { modJar } from '../helpers/archive';
import { openTool, openWorld, createAndConnect, freeInstanceSlot } from './helpers';

test('many Mod uploads preserve the live atlas until the batch is applied once', async ({ page }, testInfo) => {
  const errors: string[] = [];
  const atlasViews: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('websocket', (socket) => socket.on('framereceived', ({ payload }) => {
    try { const m = JSON.parse(String(payload)); if (m.type === 'resources' && m.view.atlas?.url) atlasViews.push(m.view.atlas.url); } catch { /* ignore non-JSON */ }
  }));
  await page.goto('/');
  await freeInstanceSlot(page);
  await createAndConnect(page, '批量稳定性', 'BatchAtlasProbe');
  await openWorld(page);
  await openTool(page, 'settings');
  await page.getByTestId('res-upload').setInputFiles({ name: 'seed.jar', mimeType: 'application/java-archive', buffer: modJar('testmod', 'mystery_block', [120, 150, 180], 'Seed') });
  await page.getByTestId('res-start-upload').click();
  await expect(page.getByTestId('res-stop-upload')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => (window as any).__mcDebug?.atlas?.url)).toBeTruthy();
  const original = await page.evaluate(() => (window as any).__mcDebug.atlas.url as string);
  const viewStart = atlasViews.length;

  const folder = testInfo.outputPath('many-mods');
  fs.mkdirSync(folder, { recursive: true });
  for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(folder, `mod-${String(i).padStart(2, '0')}.jar`), modJar(`batch${i}`, 'block', [i * 10, 120, 160], `Mod ${i}`));
  await page.getByTestId('res-folder-upload').setInputFiles(folder);
  let lastReached = false;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/api/resources/upload?*', async (route) => {
    const response = await route.fetch();
    if (decodeURIComponent(route.request().headers()['x-file-name'] ?? '') === 'mod-19.jar') { lastReached = true; await held; }
    await route.fulfill({ response });
  });
  await page.getByTestId('res-start-upload').click();
  try {
    await expect.poll(() => lastReached, { timeout: 90000 }).toBe(true);
    expect(atlasViews.slice(viewStart).every((url) => url === original)).toBe(true);
    expect(await page.evaluate(() => (window as any).__mcDebug.atlas.url)).toBe(original);
    await expect(page.getByTestId('res-stop-upload')).toBeEnabled();
    await page.screenshot({ path: testInfo.outputPath('batch-in-progress.png') });
  } finally { release(); }
  await expect(page.getByTestId('res-upload-summary')).toContainText('已导入 20');
  await expect(page.getByTestId('res-stop-upload')).toHaveCount(0, { timeout: 60000 });
  await expect.poll(() => page.evaluate(() => (window as any).__mcDebug.atlas.url)).not.toBe(original);
  expect(new Set(atlasViews.slice(viewStart).filter((url) => url !== original)).size).toBe(1);
  await expect(page.getByTestId('conn-state')).toHaveText('可操作');
  await expect(page.getByRole('button', { name: '有问题（0）', exact: true })).toBeVisible();
  expect(errors).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath('batch-complete.png') });
});
