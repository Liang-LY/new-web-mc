import { expect, test } from '@playwright/test';
import { E2E_PORTS } from '../../playwright.config';
import { openTool, freeInstanceSlot, simState } from './helpers';

test('missing client Mods directory reports an error before login and can be corrected', async ({ page }, testInfo) => {
  const user = 'MissingModsProbe';
  await page.goto('/');
  await freeInstanceSlot(page);
  await page.getByTestId('new-instance').click();
  await page.getByTestId('inst-name').fill('目录错误回归');
  await page.getByTestId('inst-host').fill('127.0.0.1');
  await page.getByTestId('inst-port').fill(String(E2E_PORTS.SIM));
  await page.getByTestId('inst-user').fill(user);
  await page.getByTestId('inst-adapter').selectOption('forge');
  await page.getByTestId('inst-sim').check();
  await page.getByTestId('inst-forge-mods-path').fill(testInfo.outputPath('missing-client-directory'));
  await page.getByTestId('inst-save').click();
  await page.getByTestId('connect').click();
  await expect(page.getByTestId('conn-state')).toHaveText('错误');
  await expect(page.getByText(/读取客户端 Mods 失败/)).toBeVisible();
  expect((await simState()).players[user]).toBeUndefined();

  await openTool(page, 'settings');
  await page.getByRole('button', { name: '修改', exact: true }).click();
  await page.getByTestId('inst-forge-mods-path').fill('');
  await page.getByTestId('inst-save').click();
  await page.getByTestId('connect').click();
  await expect(page.getByTestId('conn-state')).toHaveText('可操作', { timeout: 30_000 });
  expect((await simState()).players[user]).toBeDefined();

  await page.getByTestId('disconnect').click();
  await expect(page.getByTestId('conn-state')).toHaveText('未连接');
  // freeInstanceSlot already installs the dialog handler for this page.
  await page.getByRole('button', { name: '删除实例', exact: true }).click();
  await expect(page.getByTestId('inst-tab-目录错误回归')).toHaveCount(0);
});
