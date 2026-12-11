import fs from 'node:fs';
import { expect, test } from '@playwright/test';
import { openWorld, createAndConnect, freeInstanceSlot, simPost, simState } from './helpers';

/**
 * Machine windows + GUI buttons + event templates through the real UI.
 * Evidence class: PROTOCOL SIMULATOR (server truth from the simulator's test-only control API).
 * The simulator has no Minecraft assets: panels are drawn in the fallback (no texture) style here.
 */
const SHOTS = process.env.E2E_SHOTS_DIR;
/** like the game: the first click only captures the pointer; then face the block (server teleport with a look
 *  direction, no mouse movement afterwards so the server's look applies) and right-click it */
async function openAimed(page: import('@playwright/test').Page, user: string, pos: object, block: { x: number; y: number; z: number }) {
  const box = (await page.locator('canvas').first().boundingBox())!;
  const cx = box.x + box.width / 2, cy = box.y + box.height / 2;
  await page.mouse.move(cx, cy);
  // Edge (new headless) can refuse the first request of a fresh page (focus); like a player, click again
  await page.bringToFront();
  for (let i = 0; i < 5 && !(await page.evaluate(() => !!document.pointerLockElement)); i++) {
    await page.mouse.click(cx, cy);
    await page.waitForTimeout(1200);
  }
  await expect.poll(async () => page.evaluate(() => !!document.pointerLockElement)).toBe(true);
  await simPost('/teleport', { username: user, pos, yaw: 0, pitch: 35 });
  await expect.poll(async () => page.evaluate(() => (window as any).__mcDebug?.hit)).toMatchObject(block);
  await page.mouse.click(cx, cy, { button: 'right' });
}
const shot = async (loc: import('@playwright/test').Locator, name: string) => {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await loc.screenshot({ path: `${SHOTS}/${name}.png` });
};

test('enchanting table: machine layout, button availability from server data, button result confirmed by the server', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/');
  await freeInstanceSlot(page);
  await createAndConnect(page, '机器E', 'Bot_E');
  await openWorld(page);
  await page.getByTestId('claim').click();
  await expect(page.getByTestId('release')).toBeVisible();

  await simPost('/container', { x: 3, y: 6, z: 9, slots: [{ id: 276, count: 1, damage: 0 }, { id: 351, count: 2, damage: 4 }] });
  // stand in front of the table, looking at it (yaw 0 = +Z, pitch 35 = down)
  await openAimed(page, 'Bot_E', { x: 3.5, y: 6, z: 7.5 }, { x: 3, y: 6, z: 9 });

  const panel = page.getByTestId('machine-panel');
  await expect(panel).toBeVisible();
  await expect(panel).toHaveAttribute('data-layout', 'minecraft:enchanting_table');
  // experience level 0: every option disabled with the real reason
  await expect(page.getByTestId('mbutton-0')).toBeDisabled();
  await expect(page.getByTestId('mbutton-0')).toContainText('需要 1 级经验');
  await simPost('/xp', { username: 'Bot_E', level: 5 });
  await expect(page.getByTestId('mbutton-0')).toBeEnabled();
  await expect(page.getByTestId('mbutton-0')).toContainText('锋利 I');
  await expect(page.getByTestId('mbutton-2')).toBeDisabled(); // needs 3 lapis
  await shot(panel, 'enchant-before');

  await page.getByTestId('mbutton-0').click();
  await expect(page.getByTestId('tx-list')).toContainText('手动按钮1:已完成');
  const st = await simState();
  const table = st.containers['3,6,9'];
  expect(table.slots[0].nbt).toBeTruthy();
  expect(table.slots[1].count).toBe(1);
  await expect(page.getByTestId('cslot-1')).toContainText('1'); // UI shows the server's lapis count
  await shot(panel, 'enchant-after');
  expect(errors).toEqual([]);
});

test('vanilla furnace panel shows progress from window properties; event templates in the editor', async ({ page }) => {
  await page.goto('/');
  await freeInstanceSlot(page);
  await createAndConnect(page, '机器F', 'Bot_F');
  await openWorld(page);
  await page.getByTestId('claim').click();
  // 64 ore: the simulator smelts one per 400 ms, so the furnace is still working when the gauge is checked
  await simPost('/container', { x: 3, y: 6, z: 3, slots: [{ id: 15, count: 64, damage: 0 }, null, null] });
  await openAimed(page, 'Bot_F', { x: 3.5, y: 6, z: 1.5 }, { x: 3, y: 6, z: 3 });
  const panel = page.getByTestId('machine-panel');
  await expect(panel).toHaveAttribute('data-layout', 'minecraft:furnace');
  await expect(page.getByTestId('mgauge-text-cook')).toContainText('/200 刻');
  await expect.poll(async () => Number(await page.getByTestId('mgauge-cook').getAttribute('data-px'))).toBeGreaterThan(1);
  await shot(panel, 'furnace');
  await page.getByTestId('inv-toggle').click();

  // event templates: 受到攻击 is created with a readable summary
  await page.getByTestId('tab-tasks').click();
  await page.getByTestId('task-new').click();
  await page.getByTestId('sub-events').click();
  await page.getByTestId('event-add').selectOption('受到攻击');
  await expect(page.getByText('5s 内受到攻击')).toBeVisible();
  await page.getByTestId('cond-kind').selectOption('time_between');
  await expect(page.getByTestId('cond-from')).toHaveValue('22:00');
  await expect(page.getByText('现实时间 22:00–06:00')).toBeVisible();
});

test('container + backpack side by side (laptop viewport): move items from the backpack into a chest with clicks', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto('/');
  await freeInstanceSlot(page);
  await createAndConnect(page, '背包B', 'Bot_B');
  await openWorld(page);
  await page.getByTestId('claim').click();
  await simPost('/container', { x: 3, y: 6, z: -3, slots: new Array(27).fill(null) });
  await simPost('/give', { username: 'Bot_B', item: { id: 265, count: 20, damage: 0 } });
  await openAimed(page, 'Bot_B', { x: 3.5, y: 6, z: -4.5 }, { x: 3, y: 6, z: -3 });

  const panel = page.getByTestId('machine-panel');
  await expect(panel).toHaveAttribute('data-layout', 'minecraft:chest');
  const backpack = page.getByTestId('backpack-panel');
  await expect(backpack).toBeVisible();
  // both parts completely on screen at the same time, next to each other (no scrolling / closing needed)
  const vp = page.viewportSize()!;
  const inView = async (loc: import('@playwright/test').Locator) => {
    const b = (await loc.boundingBox())!;
    expect(b.x >= 0 && b.y >= 0 && b.x + b.width <= vp.width && b.y + b.height <= vp.height, JSON.stringify(b)).toBe(true);
    return b;
  };
  const cb = await inView(page.getByTestId('container-part'));
  const bb = await inView(backpack);
  expect(bb.x).toBeGreaterThanOrEqual(cb.x + cb.width); // side by side, not stacked
  await shot(page.getByTestId('inv-window'), 'chest-with-backpack');

  // chest window: 27 container slots, backpack = window slots 27..62; find the 20 iron ingots there
  const srcId = (await backpack.locator('[data-testid^="pslot-"]', { hasText: /^\d+.*20$/ }).first().getAttribute('data-testid'))!;
  const srcSlot = Number(srcId.slice('pslot-'.length));
  expect(srcSlot).toBeGreaterThanOrEqual(27);
  expect(srcSlot).toBeLessThanOrEqual(62);
  const src = backpack.getByTestId(srcId);
  await src.click();
  await expect(page.getByTestId('tx-list')).toContainText(`手动#${srcSlot}:已完成`);
  await page.getByTestId('cslot-0').click();
  await expect(page.getByTestId('tx-list')).toContainText('手动#0:已完成');
  await expect(page.getByTestId('cslot-0')).toContainText('20');
  await expect(src).not.toContainText('20');
  await expect.poll(async () => (await simState()).containers['3,6,-3'].slots[0]?.count ?? 0).toBe(20);
  await page.getByRole('button', { name: '关闭容器' }).click();
  await expect(page.getByTestId('inv-window')).toContainText('玩家背包'); // the window stays open with the plain backpack
  await page.getByTestId('inv-window').getByRole('button', { name: '×' }).click();

  // a mod window (generic slots) gets the same backpack panel next to it
  await openAimed(page, 'Bot_B', { x: 3.5, y: 6, z: 4.5 }, { x: 3, y: 6, z: 6 });
  await expect(page.getByTestId('machine-raw')).toContainText('不做专门适配');
  await inView(page.getByTestId('container-part'));
  await inView(page.getByTestId('backpack-panel'));
  await shot(page.getByTestId('inv-window'), 'mod-with-backpack');
  await page.getByRole('button', { name: '关闭容器' }).click();
  await simPost('/container', { x: 3, y: 6, z: -3, slots: new Array(27).fill(null) });
  expect(errors).toEqual([]);
});

test('right-click opens whatever window the server opens: a mod machine block with an unremarkable name, no E needed', async ({ page }) => {
  // the page used to guess from block names ("chest|furnace|machine|...") whether a right-click opens a GUI; other
  // mod machines were sent as "place" and their window only appeared after pressing E. Now: one use-block packet,
  // the server decides, and the window it opens is shown at once.
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/');
  await freeInstanceSlot(page);
  await createAndConnect(page, '右键M', 'Bot_M');
  await openWorld(page);
  await page.getByTestId('claim').click();
  await expect(page.getByTestId('release')).toBeVisible();
  // the simulator's mod machine (FML OpenGui) sits at (3,6,6); give that position a block whose name says nothing
  await simPost('/setblock', { x: 3, y: 6, z: 6, state: 300 << 4 }); // testmod:mystery_block
  await expect(page.getByTestId('inv-window')).toHaveCount(0);
  const placesBefore = (await simState()).stats.places;
  await openAimed(page, 'Bot_M', { x: 3.5, y: 6, z: 4.5 }, { x: 3, y: 6, z: 6 });
  await expect(page.getByTestId('inv-window')).toBeVisible(); // shown without pressing E
  await expect(page.getByTestId('cslot-0')).toBeVisible(); // the machine's own slots
  await expect.poll(async () => (await simState()).players.Bot_M.window).not.toBeNull();
  expect(await page.evaluate(() => !!document.pointerLockElement)).toBe(false); // mouse released for the GUI
  expect((await simState()).stats.places).toBe(placesBefore); // nothing was placed
  // close: back to the game, the window closes on the server too
  await page.getByRole('button', { name: '关闭容器' }).click();
  await expect.poll(async () => (await simState()).players.Bot_M.window).toBeNull();
  await page.getByTestId('inv-window').getByRole('button', { name: '×' }).click();
  await simPost('/setblock', { x: 3, y: 6, z: 6, state: 301 << 4 }); // restore testmod:grinder
  expect(errors).toEqual([]);
});
