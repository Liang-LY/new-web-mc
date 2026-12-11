import { expect, test, type Page } from '@playwright/test';
import { openWorld, selectInstance, openTool, addTarget, buildProduceTask, countIn, createAndConnect, freeInstanceSlot, simPost, simState, startTask, totalOf } from './helpers';

/**
 * Manual control / takeover / emergency stop through the real UI.
 * Evidence class: PROTOCOL SIMULATOR (server truth read from the simulator's test-only control API).
 */
const IRON_ORE = 15, IRON_INGOT = 265;
type P = { x: number; y: number; z: number };
const posOf = async (user: string): Promise<P> => (await simState()).players[user].pos;
const dist = (a: P, b: P) => Math.hypot(a.x - b.x, a.z - b.z);

/** server-side position must stop changing (allowing a few ticks for momentum to decay) */
async function expectStopped(user: string) {
  await new Promise((r) => setTimeout(r, 600));
  const a = await posOf(user);
  await new Promise((r) => setTimeout(r, 1200));
  const b = await posOf(user);
  expect(dist(a, b), `${user} kept moving after release`).toBeLessThan(0.01);
}

async function holdW(page: Page, user: string) {
  // make sure no form control has focus: keys typed into inputs never reach the game
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  const p0 = await posOf(user);
  await page.keyboard.down('KeyW');
  await expect.poll(async () => dist(await posOf(user), p0), { timeout: 10_000 }).toBeGreaterThan(1);
}

test.describe.serial('manual control & safety (simulator)', () => {
  test('keys are released on free-camera switch and instance switch; control is per-instance', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto('/');
    await freeInstanceSlot(page);
    await createAndConnect(page, '手动D', 'Bot_D');
    await freeInstanceSlot(page);
    await createAndConnect(page, '手动C', 'Bot_C');

    await selectInstance(page, page.getByTestId('inst-tab-手动C'));
    await expect(page.getByTestId('conn-state')).toHaveText('可操作');
    await openWorld(page);
    await page.getByTestId('claim').click();
    await expect(page.getByTestId('release')).toBeVisible();

    // 1) walking, then switch to free camera while W is still physically held -> player stops
    await holdW(page, 'Bot_C');
    await page.getByTestId('cam-toggle').click();
    await expect(page.getByTestId('cam-toggle')).toHaveText('自由相机');
    await expectStopped('Bot_C');
    // free camera flying with WASD never moves the player
    const pFree = await posOf('Bot_C');
    await page.keyboard.up('KeyW');
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.down('KeyW');
    await new Promise((r) => setTimeout(r, 1000));
    await page.keyboard.up('KeyW');
    expect(dist(await posOf('Bot_C'), pFree)).toBeLessThan(0.01);
    await page.getByTestId('cam-toggle').click();
    await expect(page.getByTestId('cam-toggle')).toHaveText('第一人称');

    // 2) walking again, then switch the viewed instance -> old instance stops and its control is released
    await holdW(page, 'Bot_C');
    const dBefore = await posOf('Bot_D');
    await selectInstance(page, page.getByTestId('inst-tab-手动D'));
    await expectStopped('Bot_C');
    await page.keyboard.up('KeyW');
    // the held key did not leak into the other instance either
    expect(dist(await posOf('Bot_D'), dBefore)).toBeLessThan(0.01);
    await selectInstance(page, page.getByTestId('inst-tab-手动C'));
    await expect(page.getByTestId('claim')).toBeVisible();
    await page.getByTestId('claim').click();
    await expect(page.getByTestId('release')).toBeVisible();
    await holdW(page, 'Bot_C');
    await page.getByTestId('close-3d').click();
    await expectStopped('Bot_C');
    await page.keyboard.up('KeyW');
    await expect(page.getByTestId('release')).toBeVisible();
    await page.getByTestId('release').click();
    expect(errors).toEqual([]);
  });

  test('takeover pauses the task (no automatic clicks), resume re-validates and completes only the remainder; unknown result needs confirmation; estop', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await simPost('/reset'); // fresh containers: 128 ore in the raw chest
    await page.goto('/');
    await selectInstance(page, page.getByTestId('inst-tab-手动D'));
    await expect(page.getByTestId('conn-state')).toHaveText('可操作', { timeout: 30_000 });
    const conserved = async () => { const st = await simState(); return totalOf(st, IRON_ORE) + totalOf(st, IRON_INGOT); };
    expect(await conserved()).toBe(128);

    await openWorld(page);
    await page.getByTestId('cam-toggle').click();
    await openTool(page, 'targets');
    await addTarget(page, '原料箱', 'container', [3, 6, 0]);
    await addTarget(page, '熔炉', 'machine', [3, 6, 3]);
    await addTarget(page, '输出箱', 'container', [3, 6, -3]);
    await page.getByTestId('cam-toggle').click();
    await buildProduceTask(page, '接管测试', 6);
    const acc0 = (await simState()).stats.accepted;
    await startTask(page);

    // ---- takeover mid-run (after the executor has had at least one click confirmed)
    await expect.poll(async () => (await simState()).stats.accepted, { timeout: 30_000 }).toBeGreaterThan(acc0);
    await expect(page.getByTestId('rt-status')).toHaveText('运行');
    await openWorld(page);
    await page.getByTestId('claim').click();
    await expect(page.getByTestId('rt-status')).toHaveText('人工暂停', { timeout: 20_000 });
    await expect(page.getByTestId('rt-message')).toContainText('接管');
    const cTake = (await simState()).stats.clicks;
    await new Promise((r) => setTimeout(r, 2000));
    expect((await simState()).stats.clicks, 'no automatic clicks while taken over').toBe(cTake);
    expect(await conserved()).toBe(128);

    // resume only by explicit user action (after releasing control); run finishes exactly 6
    await page.getByTestId('release').click();
    await page.getByTestId('rt-resume').click();
    await expect(page.getByTestId('rt-status')).toHaveText('完成', { timeout: 150_000 });
    let st = await simState();
    expect(countIn(st.containers['3,6,-3'].slots, IRON_INGOT)).toBe(6);
    expect(await conserved()).toBe(128);

    // ---- server applies a click but its confirmation is lost -> result unknown -> user must confirm
    await simPost('/fault', { dropConfirmNext: true });
    await startTask(page);
    await expect(page.getByTestId('rt-confirm-unknown')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('rt-status')).toHaveText('失败暂停');
    await expect(page.getByTestId('rt-resume')).toHaveCount(0); // plain resume is not offered
    await page.getByTestId('rt-confirm-unknown').click();
    await expect(page.getByTestId('rt-status')).toHaveText('完成', { timeout: 150_000 });
    st = await simState();
    expect(countIn(st.containers['3,6,-3'].slots, IRON_INGOT)).toBe(12);
    expect(await conserved()).toBe(128);

    // ---- emergency stop: task paused, no further clicks, nothing lost or duplicated
    await startTask(page);
    const a0 = (await simState()).stats.accepted;
    await expect.poll(async () => (await simState()).stats.accepted, { timeout: 30_000 }).toBeGreaterThan(a0);
    await page.getByTestId('estop').click();
    await expect(page.getByTestId('rt-status')).toHaveText('人工暂停', { timeout: 20_000 });
    await expect(page.getByTestId('rt-message')).toContainText('紧急停止');
    const cStop = (await simState()).stats.clicks;
    await new Promise((r) => setTimeout(r, 2000));
    expect((await simState()).stats.clicks).toBe(cStop);
    expect(await conserved()).toBe(128);
    await page.getByTestId('rt-cancel').click();
    await expect(page.getByTestId('rt-status')).toHaveText('取消');
    expect(errors).toEqual([]);
  });
});
