import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Gateway } from '../../src/server/gateway';
import type { AppConfig } from '../../src/server/config';
import { Manager } from '../../src/server/instance/manager';
import { SimServer1201 } from '../../src/sim/server1201';
import { freePort, sleep, until } from './harness';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function parseText(res: { content: Array<{ type: string; text?: string }> }) {
  return JSON.parse(res.content[0]?.text ?? '{}');
}

describe('1.20.1 built-in MCP HTTP session & architectural red-lines', () => {
  it('enforces zero mcVersion === 1.20.1 leaks in mcp/** and tasks/runner.ts', () => {
    const mcpFiles = fs.readdirSync(path.resolve('src/server/mcp')).map((f) => path.resolve('src/server/mcp', f));
    for (const file of [...mcpFiles, path.resolve('src/server/tasks/runner.ts')]) {
      const txt = fs.readFileSync(file, 'utf8');
      expect(txt, file).not.toMatch(/['"]1\.20\.1['"]/);
      expect(txt, file).not.toMatch(/\bmcVersion\s*[!=]==?\s*['"]/);
    }
  });

  it('executes full MCP observe, scan, move, dig, place, chest/crafting window, and chat workflow on 1.20.1', async () => {
    const simPort = await freePort(), httpPort = await freePort();
    const sim = new SimServer1201({ port: simPort, forge: false });
    await sim.start();

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp1201-'));
    const dist = path.join(dir, 'dist');
    fs.mkdirSync(dist, { recursive: true });
    fs.writeFileSync(path.join(dist, 'index.html'), '<html>ok</html>');

    const cfg: AppConfig = {
      bind: '127.0.0.1', port: httpPort, token: '', allowedOrigins: [],
      dataDir: dir, builtinDir: null, logDir: dir, timezone: 'Asia/Shanghai',
      resourceRoots: [], mode: 'normal', root: dir, sessionSecret: '',
    };
    const mgr = new Manager(dir, cfg.timezone);
    let gw!: Gateway;
    const server = http.createServer((q, s) => gw.handleHttp(q, s, dist));
    gw = new Gateway(cfg, mgr, server);
    await new Promise<void>((r) => server.listen(httpPort, '127.0.0.1', r));

    const instCfg = mgr.create({
      mcVersion: '1.20.1', name: 'Mcp1201Bot', host: '127.0.0.1', port: simPort, username: 'Mcp1201Bot',
      auth: 'offline', adapter: 'vanilla', autoReconnect: false, reconnectMaxAttempts: 0, reconnectBaseDelaySec: 2, viewDistance: 4, simulator: true,
    });
    const { inst } = mgr.get(instCfg.id);
    const client = new Client({ name: 'mcp1201-test', version: '1.0' });

    cleanups.push(async () => {
      await Promise.race([client.close().catch(() => {}), sleep(400)]);
      for (const e of mgr.entries.values()) { e.runner.cancel(); e.inst.disconnect(true); }
      mgr.scheduler.stop();
      await sleep(80);
      await new Promise<void>((r) => server.close(() => r()));
      sim.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    await inst.connect();
    await until(() => inst.conn === 'ready' && inst.inv.isReady().ok, 'Mcp1201Bot ready');

    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${httpPort}/api/mcp`));
    await client.connect(transport);

    const tools = await client.listTools();
    expect(tools.tools.some((t) => t.name === 'observe_snapshot')).toBe(true);
    expect(tools.tools.some((t) => t.name.includes('raw_packet'))).toBe(false);

    const snap = parseText(await client.callTool({ name: 'observe_snapshot', arguments: { instanceId: instCfg.id } }) as any);
    expect(snap.player.pos.y).toBe(-59);

    const scan = parseText(await client.callTool({
      name: 'inspect_world',
      arguments: { instanceId: instCfg.id, mode: 'scan', radius: 6, blocks: ['minecraft:deepslate_iron_ore'] },
    }) as any);
    expect(scan.matches.length).toBeGreaterThan(0);
    expect(scan.matches[0].pos.y).toBe(-59);

    const moved = parseText(await client.callTool({
      name: 'move_to',
      arguments: { instanceId: instCfg.id, pos: { x: 2, y: -59, z: 0 }, range: 1.5 },
    }) as any);
    expect(moved.arrived).toBe(true);

    const opened = parseText(await client.callTool({
      name: 'operate_window',
      arguments: { instanceId: instCfg.id, action: 'open', pos: { x: 3, y: -59, z: 0 } },
    }) as any);
    expect(opened.window.type).toBe('minecraft:chest');

    await client.callTool({ name: 'operate_window', arguments: { instanceId: instCfg.id, action: 'close' } });

    // Craft a crafting_table from 4 oak_planks (slot 38 -> hotbar 2) at 3x3 table (3, -59, -6)
    await client.callTool({ name: 'move_to', arguments: { instanceId: instCfg.id, pos: { x: 2, y: -59, z: -6 }, range: 1.5 } });
    await client.callTool({ name: 'operate_window', arguments: { instanceId: instCfg.id, action: 'open', pos: { x: 3, y: -59, z: -6 } } });
    const crafted = parseText(await client.callTool({
      name: 'operate_window',
      arguments: {
        instanceId: instCfg.id,
        action: 'preview_craft',
        take: true,
        pattern: [
          { gridSlot: 1, itemReg: 'minecraft:oak_planks' },
          { gridSlot: 2, itemReg: 'minecraft:oak_planks' },
          { gridSlot: 4, itemReg: 'minecraft:oak_planks' },
          { gridSlot: 5, itemReg: 'minecraft:oak_planks' },
        ],
      },
    }) as any);
    expect(crafted.result.output.reg).toBe('minecraft:crafting_table');
    await client.callTool({ name: 'operate_window', arguments: { instanceId: instCfg.id, action: 'close' } });

    // Move near deepslate_iron_ore at (-4, -59, -1), equip diamond pickaxe (hotbar 1), dig via interact_world, then place cobblestone at (-2, -59, -1)
    await client.callTool({ name: 'operate_window', arguments: { instanceId: instCfg.id, action: 'hold_hotbar', hotbarSlot: 1 } });
    await client.callTool({ name: 'move_to', arguments: { instanceId: instCfg.id, pos: { x: -3, y: -59, z: -1 }, range: 1.5 } });
    const dug = parseText(await client.callTool({
      name: 'interact_world',
      arguments: { instanceId: instCfg.id, action: 'dig_block', pos: { x: -4, y: -59, z: -1 } },
    }) as any);
    expect(dug.ok).toBe(true);
    expect(dug.action).toBe('dig_block');
    expect(dug.blockNow.reg).toBe('minecraft:air');
    expect(dug.receipt.blockChanges.some((c: any) => c.reg === 'minecraft:air')).toBe(true);
    await client.callTool({ name: 'operate_window', arguments: { instanceId: instCfg.id, action: 'hold_hotbar', hotbarSlot: 0 } });
    await client.callTool({ name: 'move_to', arguments: { instanceId: instCfg.id, pos: { x: -1, y: -59, z: -1 }, range: 2.2 } });
    const placed = parseText(await client.callTool({
      name: 'interact_world',
      arguments: { instanceId: instCfg.id, action: 'place_block', pos: { x: -2, y: -59, z: -1 }, itemReg: 'minecraft:cobblestone', autoMove: true },
    }) as any);
    expect(placed.ok).toBe(true);
    expect(placed.action).toBe('place_block');
    expect(placed.blockNow.reg).toBe('minecraft:cobblestone');
    expect(placed.receipt.blockChanges.some((c: any) => c.reg === 'minecraft:cobblestone')).toBe(true);

    const batchRes = parseText(await client.callTool({
      name: 'batch_blocks',
      arguments: {
        instanceId: instCfg.id,
        actions: [
          { op: 'place', pos: { x: -2, y: -59, z: -2 }, itemReg: 'minecraft:cobblestone' },
          { op: 'place', pos: { x: -2, y: -58, z: -2 }, itemReg: 'minecraft:cobblestone' },
          { op: 'dig', pos: { x: -2, y: -58, z: -2 }, itemReg: 'minecraft:diamond_pickaxe' },
        ],
      },
    }) as any);
    expect(batchRes.ok).toBe(true);
    expect(batchRes.succeeded).toBe(3);

    const chatRes = parseText(await client.callTool({
      name: 'send_chat',
      arguments: { instanceId: instCfg.id, text: '/ping' },
    }) as any);
    expect(chatRes.status).toBe('sent');
    await until(() => inst.chatLog.some((l) => l.text.includes('pong 1.20.1')), 'mcp chat reply');
  }, 60_000);
});
