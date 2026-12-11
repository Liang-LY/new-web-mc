import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { openTool, openWorld, selectInstance } from './helpers';
import { E2E_PORTS } from '../../playwright.config';
import { frameContainsSecret } from '../helpers/ws-evidence';

/**
 * Skin-site (authlib-injector) accounts in the real page: add accounts in Settings, create instances that log in
 * with them, connect to a simulator in ONLINE mode that verifies each login at the (test-only, local) fake skin site,
 * and show each player's own skin (slim arms for SkinBeta).
 * Evidence class: PROTOCOL SIMULATOR + local fake skin site. No real accounts, no external sites.
 */
const SHOTS = process.env.E2E_SHOTS_DIR;
const SITE = `http://127.0.0.1:${E2E_PORTS.YGG}`;
const models = (page: Page) => page.evaluate(() => (window as any).__mcDebug?.models);

async function keepAtMostOneInstance(page: Page) {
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
}

async function siteLogin(page: Page, login: string, password: string) {
  await page.getByTestId('add-site').click();
  await page.getByTestId('site-custom').click();
  await page.getByTestId('site-url').fill(SITE);
  await page.getByTestId('site-resolve').click();
  await expect(page.getByTestId('site-resolved')).toContainText('本地测试皮肤站');
  await page.getByTestId('site-login-name').fill(login);
  await page.getByTestId('site-password').fill(password);
  await page.getByTestId('site-submit').click();
}

async function createAccountInstance(page: Page, name: string, account: string) {
  await page.getByTestId('new-instance').click();
  await page.getByTestId('inst-name').fill(name);
  await page.getByTestId('inst-host').fill('127.0.0.1');
  await page.getByTestId('inst-port').fill(String(E2E_PORTS.SIM_ONLINE));
  await page.getByTestId('inst-auth').selectOption('account');
  await page.getByTestId('inst-account').selectOption({ label: `本地测试皮肤站：${account}` });
  await expect(page.getByTestId('inst-user')).toBeDisabled();
  await expect(page.getByTestId('inst-user')).toHaveValue(account);
  await page.getByTestId('inst-adapter').selectOption('forge');
  await page.getByTestId('inst-sim').check();
  await page.getByTestId('inst-save').click();
  await expect(page.getByTestId('conn-state')).toHaveText('未连接');
  await page.getByTestId('connect').click();
  await expect(page.getByTestId('conn-state')).toHaveText('可操作', { timeout: 30_000 });
  return page.locator('.inst-tab.sel').getAttribute('data-testid');
}

test('skin-site accounts: login, choose a role, online-mode connect, own skins on the models; tokens never reach the page', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => void d.accept());
  const frames: Buffer[] = [];
  const secrets = ['pass-5678', 'pass-1234', 'wrong-password'].map(s => Buffer.from(s));
  let leaked = false, binaryFrames = 0;
  page.on('websocket', ws => ws.on('framereceived', ({ payload }) => {
    const bytes = typeof payload === 'string' ? Buffer.from(payload) : payload;
    if (typeof payload !== 'string') binaryFrames++;
    if (frameContainsSecret(bytes, secrets)) leaked = true;
    frames.push(bytes);
  }));
  function checkAccountTokens() {
    const stored = JSON.parse(fs.readFileSync(path.resolve('test-results/e2e-data/accounts.json'), 'utf8')).accounts as { accessToken: string; clientToken: string }[];
    expect(stored.length).toBe(2);
    for (const a of stored) for (const value of [a.accessToken, a.clientToken]) {
      expect(typeof value === 'string' && value.length > 0).toBe(true);
      const token = Buffer.from(value);
      if (!secrets.some(s => s.equals(token))) secrets.push(token);
    }
    // Include frames received before the backend published these tokens, including credentials rotated at login.
    expect(frames.some(frame => frameContainsSecret(frame, secrets))).toBe(false);
  }
  await page.goto('/');
  await keepAtMostOneInstance(page);
  await openTool(page, 'settings');

  // wrong password: clear error, nothing added
  await siteLogin(page, 'solo@example.test', 'wrong-password');
  await expect(page.getByTestId('site-error')).toContainText('用户名或密码错误');
  await expect(page.getByTestId('site-password')).toHaveValue(''); // not kept in the page
  await page.getByTestId('site-login').getByRole('button', { name: '取消' }).click();

  // one role: added directly
  await siteLogin(page, 'solo@example.test', 'pass-5678');
  await expect(page.getByTestId('account-SkinSolo')).toContainText('可用');
  await expect(page.getByTestId('account-SkinSolo')).toContainText('so***@example.test');
  // several roles: choose one
  await siteLogin(page, 'multi@example.test', 'pass-1234');
  await expect(page.getByTestId('acct-job-choose')).toBeVisible();
  await page.getByTestId('acct-profile-SkinBeta').click();
  await expect(page.getByTestId('account-SkinBeta')).toContainText('可用');
  await page.getByTestId('acct-job-done').getByRole('button', { name: '关闭' }).click();
  await expect(page.getByTestId('acct-job-done')).toHaveCount(0);
  checkAccountTokens();

  // two instances logging in with the accounts (the online simulator refuses offline logins)
  const tabA = await createAccountInstance(page, '皮肤A', 'SkinSolo');
  await openTool(page, 'settings');
  await expect(page.getByTestId('inst-login')).toHaveText('本地测试皮肤站：SkinSolo');
  const tabB = await createAccountInstance(page, '皮肤B', 'SkinBeta');

  // B is selected: own skin is slim; A (SkinSolo) is seen with its own classic skin
  await openWorld(page);
  await expect.poll(async () => (await models(page))?.selfSlim).toBe(true);
  await expect.poll(async () => (await models(page))?.otherSkins?.find((o: any) => o.name === 'SkinSolo')?.skin ?? null).toMatch(/^[0-9a-f]{24}$/);
  const m = await models(page);
  const solo = m.otherSkins.find((o: any) => o.name === 'SkinSolo');
  expect(solo.slim).toBe(false);
  expect(m.selfSkin).toMatch(/^[0-9a-f]{24}$/);
  expect(m.selfSkin).not.toBe(solo.skin);
  await expect.poll(async () => ((await models(page))?.loadedSkins ?? []).length).toBeGreaterThanOrEqual(2); // images really loaded
  const png = await page.request.get(`/api/skins/${solo.skin}.png`);
  expect(png.status()).toBe(200);
  expect(png.headers()['content-type']).toBe('image/png');
  await page.getByTestId('cam-toggle').click();
  await expect.poll(async () => (await models(page))?.self).toBe(true);
  if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.locator('canvas').first().screenshot({ path: `${SHOTS}/skin-site-models.png` }); }
  await page.getByTestId('cam-toggle').click();

  // clean up: instances, then the accounts (removal invalidates the tokens at the site)
  for (const t of [tabB, tabA]) {
    await selectInstance(page, page.getByTestId(t!));
    const disc = page.getByTestId('disconnect');
    if (await disc.isVisible()) await disc.click();
    await expect(page.getByTestId('conn-state')).toHaveText('未连接');
    await openTool(page, 'settings');
    await page.getByRole('button', { name: '删除实例' }).click();
    await expect(page.getByTestId(t!)).toHaveCount(0);
  }
  // tokens are in the backend data dir only: none of them (nor the passwords) was ever sent to the page
  checkAccountTokens();
  expect(binaryFrames).toBeGreaterThan(0);

  await openTool(page, 'settings');
  await page.getByTestId('account-remove-SkinSolo').click();
  await page.getByTestId('account-remove-SkinBeta').click();
  await expect(page.locator('[data-testid^="account-Skin"]')).toHaveCount(0);
  expect(leaked).toBe(false);
  expect(errors).toEqual([]);
});
