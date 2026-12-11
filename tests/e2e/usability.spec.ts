import { expect, test, type WebSocketRoute } from '@playwright/test';
import { openTool, createAndConnect, freeInstanceSlot, simPost, simState } from './helpers';

test('usability walkthrough: dialogs, chat and compact layout', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto('/');
  await expect(page.getByText('后端 已连接')).toBeVisible();
  await page.setViewportSize({ width: 1366, height: 768 });
  await freeInstanceSlot(page);
  // Ensure room for 2 new instances created in this walkthrough without leaving Targets mid-test
  if ((await page.locator('[data-testid^="inst-tab-"]').count()) >= 2) {
    await page.getByTestId('tab-settings').click();
    const tabs = page.locator('[data-testid^="inst-tab-"]');
    while ((await tabs.count()) >= 2) {
      const before = await tabs.count();
      await page.getByTestId('instance-switcher').click();
      await tabs.first().click();
      const disc = page.getByTestId('disconnect');
      if (await disc.isVisible()) await disc.click();
      await expect(page.getByTestId('conn-state')).toHaveText(/^(未连接|错误|断开)$/);
      await page.getByRole('button', { name: '删除实例' }).click();
      await expect(tabs).toHaveCount(before - 1);
    }
  }
  await createAndConnect(page, '体验检查', 'UX_Probe');
  for (const panel of ['tasks', 'targets', 'debug', 'settings', 'diag']) {
    await openTool(page, panel);
    await page.screenshot({ path: `test-results/usability-${panel}.png` });
  }
  await page.getByTestId('new-instance').click();
  await expect(page.getByTestId('inst-name')).toBeFocused();
  await page.getByTestId('inst-adapter').selectOption('forge');
  await page.screenshot({ path: 'test-results/usability-dialog.png' });
  expect(await page.getByTestId('instance-dialog').evaluate(e => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(1);
  await page.getByTestId('inst-name').press('Escape');
  await expect(page.getByTestId('instance-dialog')).toHaveCount(0);
  await page.getByTestId('tab-overview').click();
  await page.getByTestId('chat-toggle').click();
  const input = page.getByTestId('chat-input');
  await expect(input).toBeFocused();
  await input.fill('中文候选');
  await input.dispatchEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true });
  await expect(input).toHaveValue('中文候选');
  await page.getByTestId('chat-send').click();
  await expect(input).toHaveValue('');
  await page.getByTestId('chat-toggle').click();
  await input.fill('尚未发送的草稿');
  await input.press('ArrowUp');
  await expect(input).toHaveValue('中文候选');
  await input.press('ArrowDown');
  await expect(input).toHaveValue('尚未发送的草稿');
  for (let i = 0; i < 40; i++) await simPost('/chat', { username: 'UX_Probe', json: { text: `历史消息 ${i}` }, position: 1 });
  const log = page.getByTestId('chat-log');
  await expect(log).toContainText('历史消息 39');
  await log.evaluate(e => { e.scrollTop = 0; e.dispatchEvent(new Event('scroll')); });
  await simPost('/chat', { username: 'UX_Probe', json: { text: '新到达的消息' }, position: 1 });
  await expect(page.getByTestId('chat-latest')).toBeVisible();
  expect(await log.evaluate(e => e.scrollTop)).toBeLessThan(5);
  await page.getByTestId('chat-latest').click();
  await expect.poll(() => log.evaluate(e => e.scrollHeight - e.scrollTop - e.clientHeight)).toBeLessThan(5);
  await page.screenshot({ path: 'test-results/usability-chat.png' });
  await input.press('Escape');
  await openTool(page, 'targets');
  await page.getByTestId('tg-name').fill('旧实例草稿');
  await page.getByTestId('tg-kind').selectOption('route');
  await page.getByTestId('tg-pick').click();
  await expect(page.getByTestId('pickbar')).toBeVisible();
  await createAndConnect(page, '体验检查2', 'UX_Probe2');
  await expect(page.getByTestId('tg-name')).toHaveValue('');
  await expect(page.getByTestId('pickbar')).toHaveCount(0);
  await expect(page.getByTestId('tg-save')).toBeDisabled();
  await page.setViewportSize({ width: 1100, height: 700 });
  await openTool(page, 'settings');
  await page.screenshot({ path: 'test-results/usability-compact.png' });
  expect(errors).toEqual([]);
});

test('creative placement keeps the held stack until confirmation and uses only available capacity', async ({ page }) => {
  // Inject one delayed rejection at the WebSocket boundary without sending a game action.
  let held: { route: WebSocketRoute; rid: string } | null = null;
  let rejectNext = true;
  let requests = 0;
  let initialCount: number | null = null;
  await page.routeWebSocket('**/ws', route => {
    const server = route.connectToServer();
    server.onMessage(message => {
      const wire = JSON.parse(String(message));
      if (wire.type === 'instances' && initialCount === null) initialCount = wire.list.length;
      route.send(message);
    });
    route.onMessage(message => {
      const wire = JSON.parse(String(message));
      if (wire.msg?.type === 'inv.creative') {
        requests++;
        if (rejectNext) { held = { route, rid: wire.rid }; return; }
      }
      server.send(message);
    });
  });
  await page.goto('/');
  await expect.poll(() => initialCount).not.toBeNull();
  await expect(page.locator('.inst-tab')).toHaveCount(initialCount!);
  await freeInstanceSlot(page);
  await createAndConnect(page, '创造体验', 'UX_Creative');
  await page.getByTestId('claim').click();
  await expect(page.getByTestId('release')).toBeVisible();
  await simPost('/stats', { username: 'UX_Creative', gameMode: 1 });
  await page.getByTestId('inv-toggle').click();
  await page.getByTestId('creative-item-0').click({ button: 'middle' });
  const player = (await simState()).players.UX_Creative;
  const free = player.inv.findIndex((s: unknown, i: number) => i >= 9 && i < 36 && !s);
  await page.getByTestId('creative-tab-inventory').click();
  const slot = page.getByTestId(`pslot-${free}`);
  await slot.dblclick();
  await expect.poll(() => requests).toBe(1);
  await expect(page.getByTestId('creative-status')).toContainText('等待服务器确认');
  await expect(page.getByTestId('creative-cursor').locator('.cnt')).toHaveText('64');
  await expect.poll(() => !!held).toBe(true);
  const blocked = held as unknown as { route: WebSocketRoute; rid: string };
  rejectNext = false;
  blocked.route.send(JSON.stringify({ type: 'ack', rid: blocked.rid, ok: false, error: '测试拒绝：未执行操作' }));
  await expect(page.getByTestId('creative-status')).toContainText('×64');
  await slot.click({ button: 'right' });
  await expect.poll(async () => (await simState()).players.UX_Creative.inv[free]?.count).toBe(1);
  await expect(page.getByTestId('creative-status')).toContainText('×63');
  await slot.click();
  await expect.poll(async () => (await simState()).players.UX_Creative.inv[free]?.count).toBe(64);
  await expect(page.getByTestId('creative-cursor')).toHaveCount(0);
  await page.getByTestId('creative-tab-buildingBlocks').click();
  await page.getByTestId('creative-item-0').click({ button: 'middle' });
  await page.getByTestId('creative-tab-inventory').click();
  const before = requests;
  await slot.click();
  await expect(page.getByTestId('creative-status')).toContainText('×64');
  expect(requests).toBe(before);
});
