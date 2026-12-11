import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { openTool } from './helpers';
import { modJar, zip } from '../helpers/archive';
import { THEMES } from '../../src/web/theme';

test('folder import filters unrelated files, survives panel switches and shows actionable results', async ({ page }, testInfo) => {
  const folder = testInfo.outputPath('mod-resources');
  fs.mkdirSync(path.join(folder, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'folder-demo.jar'), modJar('folderdemo', 'stone', [60, 100, 150], '文件夹方块'));
  fs.writeFileSync(path.join(folder, 'nested', 'en_us.lang'), 'item.folderdemo.name=Folder Demo\n');
  fs.writeFileSync(path.join(folder, 'do-not-upload.txt'), 'unrelated text must never leave the browser');
  const uploads: string[] = [];
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (request) => { if (request.url().includes('/api/resources/upload')) uploads.push(decodeURIComponent(request.headers()['x-file-name'] ?? '')); });
  await page.goto('/');
  await openTool(page, 'settings');
  await page.getByTestId('res-folder-upload').setInputFiles(folder);
  await expect(page.getByTestId('res-upload-entry')).toHaveCount(2);
  await expect(page.getByTestId('res-upload-summary')).toContainText('忽略 1 个其他文件');
  await expect(page.getByTestId('res-upload-entry').last()).toContainText('nested/en_us.lang');
  await page.screenshot({ path: testInfo.outputPath('folder-preview.png') });
  await page.getByTestId('res-start-upload').click();
  await page.getByTestId('tab-tasks').click();
  await openTool(page, 'settings');
  await expect(page.getByTestId('res-upload-summary')).toContainText('已导入 2', { timeout: 60000 });
  await expect(page.getByTestId('res-packs')).toContainText('folder-demo.jar');
  await expect(page.getByTestId('res-block-match-rate')).toHaveText(/\d+\.\d%（\d+ \/ \d+）/);
  await expect(page.getByTestId('res-item-match-rate')).toHaveText(/(?:\d+\.\d%（\d+ \/ \d+）|暂无 Mod 条目)/);
  expect(uploads).toEqual(['folder-demo.jar', 'en_us.lang']);

  // File multi-select is a separate picker; a bad archive must not hide a later successful file.
  await page.getByTestId('res-upload').setInputFiles([
    { name: 'a-broken.zip', mimeType: 'application/zip', buffer: Buffer.from('not a zip') },
    { name: 'zh_cn.lang', mimeType: 'text/plain', buffer: Buffer.from('item.folderdemo.name=文件夹演示\n') },
  ]);
  await page.getByTestId('res-start-upload').click();
  await expect(page.getByTestId('res-upload-summary')).toContainText('已导入 1');
  await expect(page.getByTestId('res-upload-summary')).toContainText('失败 1');
  await expect(page.getByTestId('res-upload-entry').first()).toContainText('不是 zip/jar');
  await expect(page.getByTestId('res-start-upload')).toContainText('重试失败');
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.getByRole('link', { name: '显示', exact: true }).click();
  for (const theme of THEMES) {
    await page.getByTestId(`theme-${theme.id}`).click();
    await expect(page.getByTestId(`theme-${theme.id}`)).toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('link', { name: '资源', exact: true }).click();
    const bounds = await page.getByTestId('res-section').boundingBox();
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(1366);
    await page.getByTestId('res-section').screenshot({ path: testInfo.outputPath(`resources-${theme.id}.png`) });
    await page.getByRole('link', { name: '显示', exact: true }).click();
  }
  await page.getByTestId(`theme-${THEMES[0]!.id}`).click();
  expect(errors).toEqual([]);
  await page.getByRole('link', { name: '资源', exact: true }).click();
  page.once('dialog', (dialog) => void dialog.dismiss());
  await page.getByTestId('res-upload').setInputFiles({ name: 'replacement.lang', mimeType: 'text/plain', buffer: Buffer.from('a=b') });
  await expect(page.getByTestId('res-upload-entry').first()).toContainText('a-broken.zip');
  await page.getByTestId('res-clear-upload').click();
  await expect(page.getByTestId('res-upload-queue')).toHaveCount(0);

  // Mods without textures or lang files are automatically discarded with a clear user notice.
  const emptyLib = zip([{ name: 'mcmod.info', data: Buffer.from(JSON.stringify([{ modid: 'emptyapi', name: 'Empty API' }])) }]);
  await page.getByTestId('res-upload').setInputFiles([
    { name: 'empty-api.jar', mimeType: 'application/java-archive', buffer: emptyLib },
  ]);
  await page.getByTestId('res-start-upload').click();
  await expect(page.getByTestId('res-upload-summary')).toContainText('自动丢弃 1', { timeout: 60000 });
  await expect(page.getByTestId('res-discard-notice')).toContainText('不含贴图和语言文件');
  await expect(page.getByTestId('res-upload-entry').first()).toContainText('已自动丢弃');
  await expect(page.getByTestId('res-packs')).not.toContainText('empty-api.jar');
});
