import net from 'node:net';
import { expect, test } from '@playwright/test';
import { IDS_1201, SimServer1201 } from '../../src/sim/server1201';
import { expectIsolatedBlockUpdate, expectWorldChunk, freeInstanceSlot, observeWorld, openWorld } from './helpers';

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
}

test.describe('1.20.1 web UI, negative-Y HUD, 3D WebGL & Forge FML3', () => {
  test('connects vanilla 1.20.1 at negative Y, verifies HUD/chat/inventory/3D chunks, then connects Forge 1.20.1 FML3', async ({ page }) => {
    const errors: string[] = [];
    const observed = observeWorld(page);
    page.on('pageerror', (e) => errors.push(e.message));

    const vanillaPort = await freePort();
    const forgePort = await freePort();
    const vanillaSim = new SimServer1201({ port: vanillaPort, forge: false });
    const forgeSim = new SimServer1201({ port: forgePort, forge: true });
    await vanillaSim.start();
    await forgeSim.start();

    try {
      await page.goto('/');
      await freeInstanceSlot(page);
      await page.getByTestId('tab-overview').click();

      // 1. Create & connect Vanilla 1.20.1 instance
      await page.getByTestId('new-instance').click();
      await page.getByTestId('inst-name').fill('原版1201验收');
      await page.getByTestId('inst-host').fill('127.0.0.1');
      await page.getByTestId('inst-port').fill(String(vanillaPort));
      await page.getByTestId('inst-user').fill('Bot1201');
      await page.getByTestId('inst-version').selectOption('1.20.1');
      await page.getByTestId('inst-adapter').selectOption('vanilla');
      await page.getByTestId('inst-sim').check();
      await page.getByTestId('inst-save').click();

      await expect(page.getByTestId('conn-state')).toHaveText('未连接');
      await page.getByTestId('connect').click();
      await expect(page.getByTestId('conn-state')).toHaveText('可操作', { timeout: 30_000 });

      // Negative-Y position displayed accurately (-59.00)
      await expect(page.getByTestId('player-pos')).toContainText('-59.00');

      // 1.20.1 slash command chat
      await page.getByTestId('chat-input').fill('/ping');
      await page.getByTestId('chat-send').click();
      await expect(page.getByTestId('chat-line').filter({ hasText: 'pong 1.20.1' })).toBeVisible();

      // Inventory renders hotbar stack synced via 1.20.1 flattened window_items
      await page.getByTestId('inv-toggle').click();
      await expect(page.getByTestId('pslot-36')).toContainText('16');
      await page.getByTestId('inv-toggle').click();

      // Open 3D WebGL view and verify negative-Y chunk meshes build cleanly
      await openWorld(page);
      const instanceId = await expectWorldChunk(page, observed, IDS_1201.bedrockState);
      await expectIsolatedBlockUpdate(page, observed, instanceId, -55, IDS_1201.stoneState,
        (x, y, z, state) => vanillaSim.setState(x, y, z, state));
      await page.getByTestId('close-3d').click();

      // Disconnect vanilla instance
      await page.getByTestId('disconnect').click();
      await expect(page.getByTestId('conn-state')).toHaveText(/^(未连接|断开)$/);

      // 2. Create & connect Forge 1.20.1 (FML3) instance
      await freeInstanceSlot(page);
      await page.getByTestId('tab-overview').click();
      await page.getByTestId('new-instance').click();
      await page.getByTestId('inst-name').fill('Forge1201验收');
      await page.getByTestId('inst-host').fill('127.0.0.1');
      await page.getByTestId('inst-port').fill(String(forgePort));
      await page.getByTestId('inst-user').fill('Fml3Bot');
      await page.getByTestId('inst-version').selectOption('1.20.1');
      await page.getByTestId('inst-adapter').selectOption('forge');
      await page.getByTestId('inst-sim').check();
      await page.getByTestId('inst-save').click();

      await page.getByTestId('connect').click();
      await expect(page.getByTestId('conn-state')).toHaveText('可操作', { timeout: 30_000 });
      await expect(page.locator('.console-server')).toContainText('3 mods');
      await page.getByTestId('disconnect').click();
      await expect(page.getByTestId('conn-state')).toHaveText(/^(未连接|断开)$/);

      expect(errors).toEqual([]);
    } finally {
      forgeSim.stop();
      vanillaSim.stop();
    }
  });
});
