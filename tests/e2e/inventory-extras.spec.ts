import fs from 'node:fs';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { openWorld, openTool, createAndConnect, freeInstanceSlot, simPost, simState } from './helpers';

/**
 * Round 12: 2x2 crafting in the backpack, creative inventory, mod block collision marks, Chinese names from an
 * imported zh_cn.lang. Real path: page -> backend -> PROTOCOL SIMULATOR (vanilla-equivalent ContainerPlayer and
 * creative action handling written for the simulator) -> backend -> page. Evidence class: protocol simulator.
 */
const LOG = 17, PLANKS = 5;
const SHOTS = process.env.E2E_SHOTS_DIR;
const shot = async (loc: Locator, name: string) => {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await loc.screenshot({ path: `${SHOTS}/${name}.png` });
};
const inv = async (user: string) => (await simState()).players[user];
const slotOf = async (user: string, id: number) => (await inv(user)).inv.findIndex((s: any, i: number) => i >= 9 && s?.id === id);

async function connectAndClaim(page: Page, name: string, user: string) {
  await page.goto('/');
  await freeInstanceSlot(page);
  await createAndConnect(page, name, user);
  await page.getByTestId('claim').click();
  await expect(page.getByTestId('release')).toBeVisible(); // control confirmed by the backend before clicking slots
}

test('backpack 2x2 crafting: server result, take it, closing returns the grid', async ({ page }) => {
  const user = 'Bot_C';
  await connectAndClaim(page, '合成C', user);
  await simPost('/give', { username: user, item: { id: LOG, count: 2, damage: 0 } });
  await expect.poll(() => slotOf(user, LOG)).toBeGreaterThan(8);
  const logSlot = await slotOf(user, LOG);
  const rejectedBefore = (await simState()).stats.rejected; // the simulator counts for all players / earlier specs
  await page.getByTestId('inv-toggle').click();
  await expect(page.getByTestId('craft2')).toBeVisible();
  await expect(page.getByTestId('pslot-5')).not.toHaveClass(/locked/); // equipment slots now support putting on/taking off armor

  const slot = (n: number) => page.getByTestId(`pslot-${n}`);
  await slot(logSlot).click(); // pick up both logs
  await slot(1).click({ button: 'right' }); // one into the grid
  await expect(slot(0).locator('.item')).toBeVisible(); // result computed by the server
  await expect(slot(0).locator('.cnt')).toHaveText('4');
  await shot(page.getByTestId('inv-window'), 'backpack-crafting');
  await slot(logSlot).click(); // the other log back
  await expect.poll(async () => (await inv(user)).cursor).toBeNull();
  await slot(0).click(); // take the planks
  await expect.poll(async () => (await inv(user)).cursor).toMatchObject({ id: PLANKS, count: 4 });
  await expect(slot(1).locator('.item')).toHaveCount(0);
  await expect(slot(0).locator('.item')).toHaveCount(0);
  const st = await inv(user);
  const free = st.inv.findIndex((s: any, i: number) => i >= 9 && i < 45 && !s);
  await slot(free).click();
  await expect.poll(async () => (await inv(user)).inv[free]).toMatchObject({ id: PLANKS, count: 4 });

  // leave a log in the grid and close the backpack: it goes back into the inventory, nothing is dropped
  await slot(logSlot).click();
  await slot(2).click({ button: 'right' });
  await slot(logSlot).click();
  await expect.poll(async () => (await inv(user)).inv[2]).toMatchObject({ id: LOG, count: 1 });
  await page.getByTestId('inv-window').getByRole('button', { name: '×' }).click();
  await expect.poll(async () => (await inv(user)).inv[2]).toBeNull();
  const after = await simState();
  const logs = after.players[user].inv.filter((s: any) => s?.id === LOG).reduce((n: number, s: any) => n + s.count, 0);
  expect(logs).toBe(1);
  expect(after.items.filter((i: any) => i.item.id === LOG)).toHaveLength(0);
  expect(after.stats.rejected - rejectedBefore).toBe(0);
});

test('creative inventory like the client: tabs, take a stack, click a slot puts it, destroy slot clears; hidden in survival', async ({ page }) => {
  const user = 'Bot_K';
  await connectAndClaim(page, '创造K', user);
  await page.getByTestId('inv-toggle').click();
  await expect(page.getByTestId('craft2')).toBeVisible();
  await expect(page.getByTestId('creative-palette')).toHaveCount(0); // survival
  await simPost('/stats', { username: user, gameMode: 1 });
  await expect(page.getByTestId('creative-palette')).toBeVisible();
  await expect(page.getByTestId('craft2')).toHaveCount(0); // the client's creative inventory has no crafting grid
  // building blocks tab (first tab) starts with stone, like the client (item id order)
  await expect(page.getByTestId('creative-item-0').locator('[title="Stone"]')).toHaveCount(1);
  await page.getByTestId('creative-tab-search').click();
  await page.getByTestId('creative-q').fill('stone');
  await page.locator('[data-testid^="creative-item-"]').filter({ has: page.locator('[title="Stone"]') }).first().click({ button: 'middle' }); // full stack
  await expect(page.getByTestId('creative-status')).toContainText('Stone');
  await expect(page.getByTestId('creative-status')).toContainText('×64');
  const st = await inv(user);
  const free = st.inv.findIndex((s: any, i: number) => i >= 9 && i < 45 && !s);
  await page.getByTestId('creative-tab-inventory').click();
  await page.getByTestId(`pslot-${free}`).click();
  await expect.poll(async () => (await inv(user)).inv[free]).toMatchObject({ id: 1, count: 64 });
  await expect(page.getByTestId(`pslot-${free}`).locator('.cnt')).toHaveText('64');
  await expect(page.getByTestId('tx-list')).toContainText(`创造#${free}:已完成`);
  await expect(page.getByTestId('creative-cursor')).toHaveCount(0); // the whole held stack went into the slot
  await shot(page.getByTestId('inv-window'), 'creative');
  // occupied by another item: refused in the page, server untouched
  await page.getByTestId('creative-tab-buildingBlocks').click();
  await page.getByTestId('creative-item-0').click({ button: 'middle' });
  await page.getByTestId(`pslot-36`).click(); // hotbar 0 holds cobblestone
  await expect.poll(async () => (await inv(user)).inv[36]).toMatchObject({ id: 4 });
  await page.getByTestId('creative-delete').click(); // holding a stack: dropped
  await expect(page.getByTestId('creative-cursor')).toHaveCount(0);
  await page.getByTestId('creative-delete').click(); // empty hand: delete mode
  await page.getByTestId('creative-tab-inventory').click();
  await page.getByTestId(`pslot-${free}`).click();
  await expect.poll(async () => (await inv(user)).inv[free]).toBeNull();
  await page.getByTestId('creative-cancel').click();
  await simPost('/stats', { username: user, gameMode: 0 });
  await expect(page.getByTestId('creative-palette')).toHaveCount(0);
  await expect(page.getByTestId('craft2')).toBeVisible();
});

test('mod block collision: settings control collision while the aim label stays compact', async ({ page }) => {
  const user = 'Bot_M';
  await connectAndClaim(page, '碰撞M', user);
  await openWorld(page);
  // look at the mod block pillar (-2,6..7,6) from 3 blocks away
  await simPost('/teleport', { username: user, pos: { x: -1.5, y: 6, z: 3.5 }, yaw: 0, pitch: 10 });
  const canvas = (await page.getByTestId('world-canvas').boundingBox())!;
  await page.mouse.move(canvas.x + canvas.width / 2, canvas.y + canvas.height / 2);
  await expect.poll(async () => page.evaluate(() => (window as any).__mcDebug?.hit?.reg)).toBe('testmod:mystery_block');
  const label = page.getByTestId('aim-label');
  await expect(label).toContainText('testmod:mystery_block');
  await expect(label).not.toContainText(/碰撞|近似/);

  await openTool(page, 'settings');
  const row = page.locator('[data-testid="collision-row"][data-reg="testmod:mystery_block"]');
  await expect(row.getByTestId('collision-state')).toHaveText('实心（默认）');
  await row.getByTestId('collision-none').click();
  await expect(row.getByTestId('collision-state')).toHaveText('可穿过（已标记）');
  await shot(page.getByTestId('collision-section'), 'collision-settings');
  await expect.poll(async () => page.evaluate(() => (window as any).__mcDebug?.hit?.csrc)).toBe('user');
  await shot(label, 'aim-passable');
  await expect(label).not.toContainText('已标记为可穿过');
  await row.getByTestId('collision-auto').click();
  await expect(row.getByTestId('collision-state')).toHaveText('实心（默认）');
  await expect.poll(async () => page.evaluate(() => (window as any).__mcDebug?.hit?.csrc)).toBe('assumed');
});

test('tool durability appears in the backpack and hotbar', async ({ page }) => {
  const user = 'Bot_D';
  await page.goto('/');
  await freeInstanceSlot(page);
  await createAndConnect(page, '耐久D', user);
  await simPost('/give', { username: user, item: { id: 257, count: 1, damage: 175 } });
  const idx = await slotOf(user, 257);
  await page.getByTestId('inv-toggle').click();
  const slot = page.getByTestId(`pslot-${idx}`);
  await expect(slot.getByRole('meter', { name: '耐久' })).toHaveAttribute('aria-valuenow', '75');
  await expect(page.getByTestId('pslot-36').getByRole('meter')).toHaveCount(0);
  await slot.hover();
  await expect(page.getByTestId('item-tooltip')).toContainText('耐久 75 / 250');

  await page.getByTestId('inv-toggle').click();
  await openWorld(page);
  const hotbarSlot = page.getByTestId('hotbar').locator('.slot').nth(idx - 36);
  await expect(hotbarSlot).toHaveAttribute('title', '耐久 75 / 250');
  await expect(hotbarSlot.getByRole('meter', { name: '耐久' })).toHaveAttribute('aria-valuemax', '250');
});

test('importing a zh_cn.lang shows Chinese names; removing it restores the English names', async ({ page }) => {
  const user = 'Bot_L';
  await connectAndClaim(page, '中文L', user);
  await openWorld(page);
  const hotbar = page.getByTestId('hotbar');
  await expect(hotbar.locator('[title^="Cobblestone"]')).toBeVisible();
  await openTool(page, 'settings');
  await expect(page.getByTestId('res-zh')).toContainText('未导入');
  await page.getByTestId('res-upload').setInputFiles({
    name: 'zh_cn.lang', mimeType: 'text/plain',
    buffer: Buffer.from('# test\nitem.ingotIron.name=铁锭\ntile.stonebrick.name=圆石\ntile.stone.stone.name=石头\n'),
  });
  await page.getByTestId('res-start-upload').click();
  await expect(page.getByTestId('res-zh')).toContainText('已导入');
  await expect(hotbar.locator('[title^="圆石"]')).toBeVisible();
  const pack = page.getByTestId('res-packs').locator('.row', { hasText: 'zh_cn.lang' });
  await expect(pack).toContainText('3 语言条目');
  await pack.getByTestId('res-remove').click();
  await expect(hotbar.locator('[title^="Cobblestone"]')).toBeVisible();
  await expect(page.getByTestId('res-zh')).toContainText('未导入');
});
