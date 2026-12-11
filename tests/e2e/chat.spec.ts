import { expect, test } from '@playwright/test';
import { openTool, CTL, createAndConnect, freeInstanceSlot, simPost, simState } from './helpers';
import { E2E_PORTS } from '../../playwright.config';

/**
 * Chat/commands and the held-item cursor. Real path: page -> backend -> PROTOCOL SIMULATOR (answers like a vanilla
 * 1.12 server: "<name> text", system answers, tab_complete) -> backend -> page. Evidence class: protocol simulator.
 */
/** delete this spec's instance so later specs still have a free instance slot (limit 3) */
test.afterEach(async ({ page }) => {
  // (the dialog handler that accepts the confirm() was registered by freeInstanceSlot)
  const tabId = await page.locator('.inst-tab.sel').getAttribute('data-testid');
  const disc = page.getByTestId('disconnect');
  if (await disc.isVisible()) await disc.click();
  await expect(page.getByTestId('conn-state')).toHaveText('未连接');
  await openTool(page, 'settings');
  await page.getByRole('button', { name: '删除实例' }).click();
  await expect(page.getByTestId(tabId!)).toHaveCount(0);
});

const chatlog = async () => (await (await fetch(`${CTL}/chatlog`)).json()) as { username: string; message: string }[];

test('authentication commands work before inventory sync and are hidden from display and input history', async ({ page }) => {
  const user = 'AuthLoadingProbe';
  await page.goto('/');
  await freeInstanceSlot(page);
  await simPost('/fault', { holdInitialInventoryNext: 1 });
  await page.getByTestId('new-instance').click();
  await page.getByTestId('inst-name').fill('登录等待回归');
  await page.getByTestId('inst-host').fill('127.0.0.1');
  await page.getByTestId('inst-port').fill(String(E2E_PORTS.SIM));
  await page.getByTestId('inst-user').fill(user);
  await page.getByTestId('inst-adapter').selectOption('forge');
  await page.getByTestId('inst-sim').check();
  await page.getByTestId('inst-save').click();
  await page.getByTestId('connect').click();
  await expect(page.getByTestId('conn-state')).toHaveText('加载世界');
  await expect(page.getByTestId('player-pos')).toBeVisible();
  await expect(page.getByTestId('claim')).toBeDisabled();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press('/');
  const input = page.getByTestId('chat-input');
  await expect(input).toBeFocused();
  await input.fill('/login dummy-for-local-test');
  await input.press('Enter');
  await expect(input).not.toBeFocused();
  await expect.poll(async () => (await chatlog()).some((m) => m.username === user && m.message === '/login dummy-for-local-test')).toBe(true);
  await expect(page.locator('.chat-sent')).toContainText('/login [已隐藏]');
  await expect(page.locator('.chat-sent')).not.toContainText('dummy-for-local-test');
  await page.keyboard.press('t');
  await expect(input).toBeFocused();
  await input.press('ArrowUp');
  await expect(input).toHaveValue('');
  await input.press('Escape');
  await simPost('/sync-inventory', { username: user });
  await expect(page.getByTestId('conn-state')).toHaveText('可操作');
});

test('chat: T opens, Enter sends and the server echo appears; "/" + Tab completes a command; Esc closes', async ({ page }) => {
  const user = 'Bot_T';
  await page.goto('/');
  await freeInstanceSlot(page);
  await createAndConnect(page, '聊天T', user);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur()); // keys typed into inputs never reach the game
  await page.keyboard.press('t');
  const input = page.getByTestId('chat-input');
  await expect(input).toBeFocused();
  await expect(input).toHaveValue(''); // the key itself is not typed
  await input.fill('你好 world');
  await input.press('Enter');
  await expect(input).not.toBeFocused(); // the inline composer remains available
  await expect.poll(async () => (await chatlog()).some((c) => c.username === user && c.message === '你好 world')).toBe(true);
  await expect(page.getByTestId('chat-line').filter({ hasText: `<${user}> 你好 world` })).toBeVisible();
  await expect(page.locator('[data-kind="sent"]').filter({ hasText: '已发送' })).toHaveCount(1);

  await page.keyboard.press('/');
  await expect(input).toHaveValue('/');
  await input.pressSequentially('ga');
  await input.press('Tab');
  await expect(input).toHaveValue('/gamemode');
  await input.pressSequentially(' 1');
  await input.press('Enter');
  await expect.poll(async () => (await simState()).players[user]?.gameMode).toBe(1);
  await expect(page.getByTestId('chat-line').filter({ hasText: 'game mode' })).toBeVisible();

  // history + Esc
  await page.keyboard.press('t');
  await input.press('ArrowUp');
  await expect(input).toHaveValue('/gamemode 1');
  await input.press('Escape');
  await expect(input).not.toBeFocused();
  // styled system message and action bar pushed by the server
  await simPost('/chat', { username: user, json: { text: 'red text', color: 'red' }, position: 1 });
  await expect(page.getByTestId('chat-line').filter({ hasText: 'red text' }).locator('span').first()).toHaveCSS('color', 'rgb(255, 85, 85)');
  await simPost('/chat', { username: user, json: { text: '能量 50%', color: 'gold' }, position: 2 });
  await expect(page.getByTestId('actionbar')).toHaveText('能量 50%');
  await expect(page.getByTestId('chat-line').filter({ hasText: '能量 50%' })).toHaveCount(0);
});

test('holding an item: the icon follows the mouse on the page, the backpack window gets no scrollbars', async ({ page }) => {
  const user = 'Bot_H';
  await page.goto('/');
  await freeInstanceSlot(page);
  await createAndConnect(page, '光标H', user);
  await page.getByTestId('claim').click();
  await expect(page.getByTestId('release')).toBeVisible(); // control confirmed by the backend before clicking slots
  await page.getByTestId('inv-toggle').click();
  const win = page.getByTestId('inv-window');
  await expect(win).toBeVisible();
  const cobble = (await simState()).players[user].inv.findIndex((s: any, i: number) => i >= 9 && s?.id === 4);
  expect(cobble).toBeGreaterThan(8);
  const slot = page.getByTestId(`pslot-${cobble}`);
  await slot.click();
  await expect.poll(async () => (await simState()).players[user].cursor).toMatchObject({ id: 4 });
  const box = (await slot.boundingBox())!;
  await page.mouse.move(box.x + 300, box.y - 120); // outside the window area on purpose
  const cur = page.getByTestId('cursor-item');
  await expect(cur).toBeVisible();
  const cb = (await cur.boundingBox())!;
  expect(Math.abs(cb.x + cb.width / 2 - (box.x + 300))).toBeLessThan(4); // centred on the mouse (screen coordinates)
  expect(Math.abs(cb.y + cb.height / 2 - (box.y - 120))).toBeLessThan(4);
  const scroll = await win.evaluate((el) => ({ w: el.scrollWidth - el.clientWidth, h: el.scrollHeight - el.clientHeight }));
  expect(scroll).toEqual({ w: 0, h: 0 });
  expect(await cur.evaluate((el) => el.parentElement === document.body)).toBe(true);
  await slot.click(); // put it back
  await expect(cur).toHaveCount(0);
});
