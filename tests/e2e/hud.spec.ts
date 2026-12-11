import fs from 'node:fs';
import { expect, test, type Locator } from '@playwright/test';
import { openWorld, createAndConnect, freeInstanceSlot, simPost } from './helpers';

/**
 * Vanilla status bars (hearts / food / armor / air / XP) and the crosshair block label at the top centre.
 * Values travel the real path: simulator packets (update_health, experience, entity_update_attributes,
 * entity_metadata of the own entity, entity_effect, game_state_change) -> backend -> WebSocket -> page.
 * Evidence class: PROTOCOL SIMULATOR (no Minecraft assets here: icons are the own stand-in pixel art).
 */
const SHOTS = process.env.E2E_SHOTS_DIR;
const shot = async (loc: Locator, name: string) => {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await loc.screenshot({ path: `${SHOTS}/${name}.png` });
};
const WATER = 9 << 4;

test('vanilla status bars follow server packets; block label sits at the top centre', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/');
  await freeInstanceSlot(page);
  await createAndConnect(page, '状态栏H', 'Bot_H');
  await openWorld(page);
  const user = 'Bot_H';
  const bars = page.getByTestId('statusbars');
  await expect(bars).toBeAttached(); // zero-height anchor; the icons themselves have the size
  await expect(page.locator('.sb-heartbg').first()).toBeVisible();
  await expect(bars).toHaveAttribute('data-icons', 'fallback');
  // join values: 20 health, 20 food, level 0
  await expect(page.locator('.sb-heartbg')).toHaveCount(10);
  await expect(page.locator('.sb-heart')).toHaveCount(10);
  await expect(page.locator('.sb-food')).toHaveCount(10);
  await expect(page.locator('.sb-armor')).toHaveCount(0);
  await expect(page.getByTestId('xp-bar')).toBeVisible();
  await expect(page.getByTestId('xp-level')).toHaveCount(0);

  // hurt + hungry + armor + experience + poison
  await simPost('/stats', {
    username: user, health: { health: 7, food: 7, saturation: 2 }, xp: { bar: 0.5, level: 12, total: 300 },
    attributes: [{ key: 'generic.armor', value: 0, modifiers: [{ amount: 7, operation: 0 }] }], effect: { id: 19 },
  });
  await expect(page.locator('.sb-heart')).toHaveCount(4); // 3 full + 1 half
  await expect(page.locator('.sb-food')).toHaveCount(4);
  await expect(page.locator('.sb-armor')).toHaveCount(10);
  await expect(page.getByTestId('xp-level')).toHaveText('12');
  const xp = (await page.getByTestId('xp-bar').boundingBox())!;
  const fill = (await page.getByTestId('xp-fill').boundingBox())!;
  expect(fill.width / xp.width).toBeCloseTo(91 / 182, 2);

  // geometry like vanilla: everything above the hotbar, hearts from its left edge, food ending at its right edge
  const hot = (await page.locator('.hotbar').boundingBox())!;
  const hearts = await page.locator('.sb-heartbg').evaluateAll((els) => els.map((e) => e.getBoundingClientRect().toJSON()));
  const foods = await page.locator('.sb-foodbg').evaluateAll((els) => els.map((e) => e.getBoundingClientRect().toJSON()));
  const armors = await page.locator('.sb-armor').evaluateAll((els) => els.map((e) => e.getBoundingClientRect().toJSON()));
  expect(Math.min(...hearts.map((b) => b.left))).toBeCloseTo(hot.x, 0);
  expect(Math.max(...foods.map((b) => b.right))).toBeCloseTo(hot.x + hot.width, 0);
  for (const b of [...hearts, ...foods, ...armors]) expect(b.bottom).toBeLessThanOrEqual(hot.y + 1);
  expect(xp.y + xp.height).toBeLessThanOrEqual(hot.y + 1);
  expect(Math.max(...armors.map((b) => b.bottom))).toBeLessThanOrEqual(Math.min(...hearts.map((b) => b.top)) + 1);
  await shot(page.locator('.stage'), 'hud-statusbars');

  // air: bubbles only while the eyes are in water (spawn 1.5,6,0.5 -> eye block y7)
  await simPost('/stats', { username: user, metadata: [{ key: 1, type: 1, value: 150 }] });
  await page.waitForTimeout(300);
  await expect(page.locator('.sb-bubble')).toHaveCount(0);
  await simPost('/setblock', { x: 1, y: 6, z: 0, state: WATER });
  await simPost('/setblock', { x: 1, y: 7, z: 0, state: WATER });
  await expect(page.locator('.sb-bubble')).toHaveCount(5);
  await simPost('/setblock', { x: 1, y: 7, z: 0, state: 0 });
  await simPost('/setblock', { x: 1, y: 6, z: 0, state: 0 });
  await expect(page.locator('.sb-bubble')).toHaveCount(0);

  // creative: no bars (vanilla), survival: back
  await simPost('/stats', { username: user, gameMode: 1 });
  await expect(bars).toHaveCount(0);
  await simPost('/stats', { username: user, gameMode: 0, health: { health: 20, food: 20 }, effect: { id: 19, remove: true } });
  await expect(page.locator('.sb-heart')).toHaveCount(10);

  // block label: at the top of the screen (was under the crosshair), never on the HUD or the controls
  await simPost('/teleport', { username: user, pos: { x: 1.5, y: 6, z: 0.5 }, yaw: 0, pitch: 40 });
  const canvas = (await page.getByTestId('world-canvas').boundingBox())!;
  await page.mouse.move(canvas.x + canvas.width / 2, canvas.y + canvas.height / 2);
  await expect.poll(async () => page.evaluate(() => !!(window as any).__mcDebug?.hit?.name)).toBe(true);
  const label = page.getByTestId('aim-label');
  await expect(label).toBeVisible();
  const lb = (await label.boundingBox())!;
  expect(lb.y).toBeLessThan(canvas.y + 80);
  const ov = (a: { x: number; y: number; width: number; height: number }, b: typeof a) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
  for (const el of await page.locator('.hud > *, .hud-controls > *').all()) {
    const b = await el.boundingBox();
    if (b) expect(ov(lb, b)).toBe(false);
  }
  await shot(page.locator('.stage'), 'hud-aimlabel');

  // narrow stage (small window): too little room between HUD and controls -> the label moves out of the gap instead
  // of being squeezed into a one-character-wide column; still off the HUD and the controls
  await page.setViewportSize({ width: 1200, height: 760 });
  await expect(label).toBeVisible();
  await expect.poll(async () => (await label.boundingBox())?.width ?? 0).toBeGreaterThan(60);
  const nb = (await label.boundingBox())!;
  const nc = (await page.getByTestId('world-canvas').boundingBox())!;
  expect(nb.height).toBeLessThan(100);
  expect(nb.y + nb.height).toBeLessThan(nc.y + nc.height * 0.75);
  for (const el of await page.locator('.hud > *, .hud-controls > *').all()) {
    const b = await el.boundingBox();
    if (b) expect(ov(nb, b)).toBe(false);
  }
  await shot(page.locator('.stage'), 'hud-aimlabel-narrow');
  await page.setViewportSize({ width: 1600, height: 900 });
  expect(errors).toEqual([]);
});
