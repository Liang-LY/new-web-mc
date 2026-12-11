import { expect, test } from '@playwright/test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { E2E_PORTS } from '../../playwright.config';
import { createAndConnect, freeInstanceSlot } from './helpers';

test('MCP collaboration in Web Console: status badge, help card approve, and estop lock/unlock', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));

  await page.goto('/');
  await freeInstanceSlot(page);
  await page.getByTestId('tab-overview').click();
  await createAndConnect(page, 'MCP 协同验收', 'McpCollabBot');

  await expect(page.getByTestId('mcp-status')).toBeVisible();
  await expect(page.getByTestId('mcp-status')).toHaveText('MCP 待命');

  const client = new Client({ name: 'pw-mcp-collab', version: '1.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${E2E_PORTS.BACKEND}/api/mcp`));
  await client.connect(transport);

  try {
    const instRes = await client.readResource({ uri: 'mc://instances' });
    const instances = JSON.parse((instRes.contents[0] as any).text) as Array<{ id: string; config: { name: string } }>;
    const target = instances.find((i) => i.config.name === 'MCP 协同验收');
    expect(target).toBeDefined();
    const instanceId = target!.id;

    // 1. AI requests human help -> UI shows help card -> user approves -> MCP resolves cleanly
    const helpPromise = client.callTool({
      name: 'request_human_help',
      arguments: {
        instanceId,
        kind: 'private_gui',
        title: '请操作私有研究台 GUI',
        detail: '需要人类完成一次要素连接后点击批准',
        waitMs: 15_000,
      },
    }) as Promise<{ isError?: boolean; content: Array<{ type: string; text?: string }> }>;

    const card = page.getByTestId('mcp-help-card');
    await expect(card).toBeVisible();
    await expect(card).toContainText('请操作私有研究台 GUI');
    await page.getByTestId('mcp-help-approve').click();

    const helpResult = JSON.parse((await helpPromise).content[0]!.text!);
    expect(helpResult.resolution?.decision).toBe('approve');
    await expect(card).toHaveCount(0);

    // 2. Human triggers global estop -> UI shows MCP lock -> MCP writes rejected, reads allowed -> unlock restores writes
    await page.getByTestId('estop').click();
    await expect(page.getByTestId('mcp-status')).toHaveText('MCP 锁定');
    await expect(page.getByTestId('mcp-unlock')).toBeVisible();

    const blockedWrite = await client.callTool({
      name: 'send_chat',
      arguments: { instanceId, text: 'should be blocked by estop' },
    }) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
    expect(blockedWrite.isError).toBe(true);
    expect(blockedWrite.content[0]?.text).toMatch(/急停|锁定/);

    const readSnap = await client.callTool({
      name: 'observe_snapshot',
      arguments: { instanceId },
    }) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
    expect(readSnap.isError).toBeUndefined();
    expect(JSON.parse(readSnap.content[0]!.text!).control.locked).toBe(true);

    // 3. Human unlocks MCP -> status resets and writes succeed again
    await page.getByTestId('mcp-unlock').click();
    await expect(page.getByTestId('mcp-status')).toHaveText('MCP 待命');
    await expect(page.getByTestId('mcp-unlock')).toHaveCount(0);

    const resumedWrite = await client.callTool({
      name: 'send_chat',
      arguments: { instanceId, text: 'mcp unlocked cleanly' },
    }) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
    expect(resumedWrite.isError).toBeUndefined();
    expect(JSON.parse(resumedWrite.content[0]!.text!).status).toBe('sent');
    await expect(page.getByTestId('chat-line').filter({ hasText: '<McpCollabBot> mcp unlocked cleanly' })).toBeVisible();

    // 4. Overview preview + dedicated AI / MCP panel: config copy, activity timeline, manual lock/unlock & clear
    await expect(page.getByTestId('mcp-overview-actions')).toContainText('send_chat');
    await page.getByTestId('tab-mcp').click();
    await expect(page.getByTestId('mcp-panel')).toBeVisible();
    await expect(page.getByTestId('mcp-session-count')).toContainText('1');
    await expect(page.getByTestId('mcp-config-preview')).toContainText('/api/mcp');
    await page.getByTestId('mcp-tab-stdio').click();
    await expect(page.getByTestId('mcp-config-preview')).toContainText('mcp-stdio.mjs');
    await page.getByTestId('mcp-tab-prompt').click();
    await expect(page.getByTestId('mcp-config-preview')).toContainText(instanceId);

    const rows = page.getByTestId('mcp-activity-row');
    await expect(rows.filter({ hasText: 'observe_snapshot' }).first()).toBeVisible();
    await expect(rows.filter({ hasText: 'send_chat' }).first()).toBeVisible();

    // Manual pause AI writes from MCP panel
    await page.getByTestId('mcp-lock').click();
    await expect(page.getByTestId('mcp-panel-status')).toContainText('AI 已锁定');
    await page.getByTestId('mcp-panel-unlock').click();
    await expect(page.getByTestId('mcp-panel-status')).toContainText('AI 待命就绪');

    // Toggle allowResyncClick
    const resyncCheckbox = page.getByTestId('mcp-allow-resync');
    await expect(resyncCheckbox).toBeChecked();
    await resyncCheckbox.uncheck();
    await expect(resyncCheckbox).not.toBeChecked();
    await resyncCheckbox.check();

    // Clear activity log
    await page.getByTestId('mcp-activity-clear').click();
    await expect(page.getByTestId('mcp-activity-row')).toHaveCount(0);
    await page.getByTestId('tab-overview').click();
  } finally {
    await Promise.race([
      (async () => {
        await transport.terminateSession().catch(() => {});
        await client.close().catch(() => {});
      })(),
      new Promise((r) => setTimeout(r, 800)),
    ]);
  }

  expect(errors).toEqual([]);
});
