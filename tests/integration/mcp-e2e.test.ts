import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Gateway } from '../../src/server/gateway';
import type { AppConfig } from '../../src/server/config';
import { Manager } from '../../src/server/instance/manager';
import { SimServer, IDS } from '../../src/sim/server';
import { freePort, sleep, until } from './harness';

interface TestEnv {
  sim: SimServer;
  mgr: Manager;
  gw: Gateway;
  server: http.Server;
  dir: string;
  port: number;
  instanceId: string;
  close(): Promise<void>;
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()!();
  }
});

async function startMcpEnv(opts?: { token?: string; forge?: boolean }): Promise<TestEnv> {
  const simPort = await freePort(), ctlPort = await freePort(), httpPort = await freePort();
  const sim = new SimServer({ port: simPort, controlPort: ctlPort, forge: opts?.forge ?? false, windowIdCycle: 3, smeltMs: 120 });
  await sim.start();

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpe2e-'));
  const dist = path.join(dir, 'dist');
  fs.mkdirSync(dist, { recursive: true });
  fs.writeFileSync(path.join(dist, 'index.html'), '<html>ok</html>');

  const token = opts?.token ?? '';
  const cfg: AppConfig = {
    bind: '127.0.0.1',
    port: httpPort,
    token,
    allowedOrigins: [],
    dataDir: dir,
    builtinDir: null,
    logDir: dir,
    timezone: 'Asia/Shanghai',
    resourceRoots: [],
    mode: 'normal',
    root: dir,
    sessionSecret: token ? crypto.createHash('sha256').update('mcsess:' + token).digest('hex') : '',
  };

  const mgr = new Manager(dir, cfg.timezone);
  let gw!: Gateway;
  const server = http.createServer((q, s) => gw.handleHttp(q, s, dist));
  gw = new Gateway(cfg, mgr, server);
  await new Promise<void>((r) => server.listen(httpPort, '127.0.0.1', r));
  fs.writeFileSync(path.join(dir, 'backend.pid'), JSON.stringify({ pid: process.pid, port: httpPort, bind: '127.0.0.1' }));

  const instCfg = mgr.create({
    mcVersion: '1.12.2',
    name: 'McpBot',
    host: '127.0.0.1',
    port: simPort,
    username: 'McpBot',
    auth: 'offline',
    adapter: opts?.forge ? 'forge' : 'vanilla',
    autoReconnect: false,
    reconnectMaxAttempts: 0,
    reconnectBaseDelaySec: 2,
    viewDistance: 4,
    simulator: true,
  });
  const { inst } = mgr.get(instCfg.id);
  await inst.connect();
  await until(() => inst.conn === 'ready' && inst.inv.isReady().ok, 'McpBot ready');

  const clients: Client[] = [];
  const close = async () => {
    for (const c of clients) {
      await Promise.race([c.close().catch(() => {}), sleep(500)]);
    }
    for (const e of mgr.entries.values()) { e.runner.cancel(); e.inst.disconnect(true); }
    mgr.scheduler.stop();
    await sleep(60);
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
    sim.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  cleanups.push(close);
  return { sim, mgr, gw, server, dir, port: httpPort, instanceId: instCfg.id, close };
}

function parseTextResult(res: { content: Array<{ type: string; text?: string }> }) {
  const first = res.content.find((c) => c.type === 'text');
  return first?.text ? JSON.parse(first.text) : null;
}

describe('Phase 1 MCP Server E2E (Streamable HTTP + stdio bridge + SimServer)', () => {
  it('enforces Bearer token auth when MC_ACCESS_TOKEN is configured', async () => {
    const env = await startMcpEnv({ token: 'super-secret-mcp-token-01' });
    const url = `http://127.0.0.1:${env.port}/api/mcp`;

    const badClient = new Client({ name: 'test', version: '1.0' });
    const badTransport = new StreamableHTTPClientTransport(new URL(url));
    await expect(badClient.connect(badTransport)).rejects.toThrow();

    const okClient = new Client({ name: 'test', version: '1.0' });
    const okTransport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: 'Bearer super-secret-mcp-token-01' } },
    });
    await okClient.connect(okTransport);
    const tools = await okClient.listTools();
    expect(tools.tools.map((t) => t.name)).toContain('observe_snapshot');
    expect(tools.tools.map((t) => t.name)).not.toContain('send_raw_packet');
    await okClient.close();
  });

  it('connects via Streamable HTTP, reads resources & snapshot, moves, inspects window, runs ephemeral TaskRunner plan, and enforces guards', async () => {
    const env = await startMcpEnv();
    const client = new Client({ name: 'test-http', version: '1.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${env.port}/api/mcp`));
    await client.connect(transport);

    const res = await client.readResource({ uri: 'mc://instances' });
    const instances = JSON.parse((res.contents[0] as { text: string }).text);
    expect(instances).toHaveLength(1);
    expect(instances[0].capabilities.hasOffhand).toBe(true);

    // Put enchanted/NBT sword in hotbar slot 36 and plain cobble in slot 37
    const simPlayer = [...env.sim.players.values()][0]!;
    simPlayer.inv[36] = {
      id: 276, count: 1, damage: 0,
      nbt: { type: 'compound', name: '', value: { ench: { type: 'list', value: { type: 'compound', value: [{ id: { type: 'short', value: 16 }, lvl: { type: 'short', value: 5 } }] } } } },
    };
    simPlayer.inv[37] = { id: IDS.cobble, count: 8, damage: 0 };
    (env.sim as any).sendWindow(simPlayer);
    await sleep(100);

    const snap = parseTextResult(await client.callTool({ name: 'observe_snapshot', arguments: { instanceId: env.instanceId } }) as any);
    expect(snap.player.health).toBe(20);
    expect(snap.control.recentActions).toBeUndefined();
    expect(snap.control.recentActionsCount).toBeGreaterThan(0);
    expect(snap.inventory.hotbar[0].item.nbt.ench[0].lvl).toBe(5);

    // Safety guard 1: dropping NBT item without confirmNbtHash MUST fail!
    const badDrop = await client.callTool({
      name: 'drop_items',
      arguments: { instanceId: env.instanceId, slot: 36, count: 'one' },
    }) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
    expect(badDrop.isError).toBe(true);
    expect(badDrop.content[0]?.text).toMatch(/confirmNbtHash/);

    // Safety guard 2: armor slot drop refused
    simPlayer.inv[5] = { id: 310, count: 1, damage: 0 };
    (env.sim as any).sendWindow(simPlayer);
    await sleep(50);
    const badArmorDrop = await client.callTool({
      name: 'drop_items',
      arguments: { instanceId: env.instanceId, slot: 5, count: 'one' },
    });
    expect(badArmorDrop.isError).toBe(true);

    // Move near raw chest (3, 6, 0) and inspect block + open window
    const moved = parseTextResult(await client.callTool({
      name: 'move_to',
      arguments: { instanceId: env.instanceId, pos: { x: 2, y: 6, z: 0 }, range: 1.5 },
    }) as any);
    expect(moved.arrived).toBe(true);

    const opened = parseTextResult(await client.callTool({
      name: 'operate_window',
      arguments: { instanceId: env.instanceId, action: 'open', pos: { x: 3, y: 6, z: 0 } },
    }) as any);
    expect(opened.window.type).toBe('minecraft:chest');

    const win = parseTextResult(await client.callTool({
      name: 'inspect_window',
      arguments: { instanceId: env.instanceId },
    }) as any);
    expect(win.open.containerSlots).toBe(27);

    // Close window before TaskRunner runs
    await client.callTool({ name: 'operate_window', arguments: { instanceId: env.instanceId, action: 'close' } });

    // Submit ephemeral mining TaskRunner plan (cerebellum!)
    const mineTarget = env.mgr.upsertTarget(env.instanceId, {
      name: 'mine', group: 'g', kind: 'area', min: { x: -6, y: 6, z: -2 }, max: { x: -4, y: 6, z: 0 },
    } as any);
    const runRes = parseTextResult(await client.callTool({
      name: 'run_task_plan',
      arguments: {
        instanceId: env.instanceId,
        save: false,
        waitMs: 15000,
        task: {
          name: 'ephemeral_mine',
          auth: { areas: [mineTarget.id], allowMine: true, allowPlace: false, allowAttack: false, allowAttackPlayers: false },
          steps: [{ id: 's1', kind: 'mine_area', target: mineTarget.id, blocks: ['*'], maxBlocks: 1 }],
        },
      },
    }) as any);
    expect(runRes.runtime.status).toBe('completed');
    expect(env.sim.stats.digs).toBe(1);

    // Test human claim abort + estop latch via MCP
    env.mgr.get(env.instanceId).inst.claimControl('human_ws');
    env.mgr.mcp.onHumanClaim(env.instanceId);
    const blockedMove = await client.callTool({
      name: 'move_to',
      arguments: { instanceId: env.instanceId, pos: { x: 0, y: 6, z: 0 } },
    });
    expect(blockedMove.isError).toBe(true);

    // Read-only observe still works even while locked!
    const snapWhileLocked = await client.callTool({
      name: 'observe_snapshot',
      arguments: { instanceId: env.instanceId },
    });
    expect(snapWhileLocked.isError).toBeFalsy();

    await client.close();
  }, 60_000);

  it('connects cleanly via thin stateless scripts/mcp-stdio.mjs discovering port from backend.pid', async () => {
    const env = await startMcpEnv();
    const client = new Client({ name: 'test-stdio', version: '1.0' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.resolve('scripts/mcp-stdio.mjs')],
      env: { ...process.env, MC_LOG_DIR: env.dir },
    });
    await client.connect(transport);
    expect(client.getInstructions()).toContain('batch_blocks');
    const tools = await client.listTools();
    expect(tools.tools.length).toBe(17);
    expect(tools.tools.some((t) => t.name === 'batch_blocks')).toBe(true);
    expect(tools.tools.some((t) => t.name === 'mod_control')).toBe(true);
    expect(tools.tools.some((t) => t.name === 'send_plugin_message')).toBe(true);
    expect(tools.tools.some((t) => t.name === 'manage_target')).toBe(true);

    const scan = parseTextResult(await client.callTool({
      name: 'inspect_world',
      arguments: { instanceId: env.instanceId, mode: 'scan', radius: 4, blocks: ['minecraft:chest'] },
    }) as any);
    expect(scan.matches.length).toBeGreaterThan(0);
    expect(scan.summary).toBeUndefined();

    const fullSnap = parseTextResult(await client.callTool({
      name: 'observe_snapshot',
      arguments: { instanceId: env.instanceId, includeRecentActions: true },
    }) as any);
    expect(Array.isArray(fullSnap.control.recentActions)).toBe(true);

    await client.close();
  }, 30_000);

  it('Phase 2 primitives: FML EntitySpawn, TE NBT, drop_items fate tracking, eat, mode:1 + splitCount + reopen fallback, and te_nbt/ground_item conditions', async () => {
    const env = await startMcpEnv({ forge: true });
    const client = new Client({ name: 'test-phase2', version: '1.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${env.port}/api/mcp`));
    await client.connect(transport);
    cleanups.push(async () => { await client.close().catch(() => {}); });

    // 1. Place TE + catalyst pool at (1, 6, 3), 3 blocks away from player (1.5, 6, 0.5)
    env.sim.setState(1, 6, 3, IDS.modBlock << 4);
    env.sim.setTileEntity(1, 6, 3, 'testmod:catalyst_pool', { mana: 1000 });
    env.sim.catalysts.set('1,6,3', { inputId: IDS.ironIngot, outputId: IDS.modDust, teId: 'testmod:catalyst_pool' });

    // Also place a stone block + food + ingots in player inventory
    const simPlayer = [...env.sim.players.values()][0]!;
    simPlayer.food = 10;
    simPlayer.inv[36] = { id: IDS.ironIngot, count: 4, damage: 0 };
    simPlayer.inv[37] = { id: 260, count: 2, damage: 0 }; // apple
    simPlayer.inv[38] = { id: IDS.stone, count: 8, damage: 0 };
    simPlayer.client.write('update_health', { health: 20, food: 10, foodSaturation: 5 });
    (env.sim as any).sendWindow(simPlayer);
    await sleep(80);

    // 2. Spawn Forge Mod Entity + attribute damage -> observed_hostile
    const modEid = env.sim.spawnModEntity('thaumcraft', 12, { x: 2.5, y: 6, z: 2.5 });
    await sleep(60);
    simPlayer.client.write('update_health', { health: 17, food: 10, foodSaturation: 5 });
    await sleep(60);

    const snap = parseTextResult(await client.callTool({ name: 'observe_snapshot', arguments: { instanceId: env.instanceId } }) as any);
    const modEnt = snap.entities.find((e: any) => e.id === modEid);
    expect(modEnt).toBeDefined();
    expect(modEnt.type).toBe('thaumcraft:entity_12');
    expect(modEnt.hostility).toBe('observed_hostile');

    // Inspect TE block directly
    const teBlock = parseTextResult(await client.callTool({
      name: 'inspect_world',
      arguments: { instanceId: env.instanceId, mode: 'block', pos: { x: 1, y: 6, z: 3 } },
    }) as any);
    expect(teBlock.tileEntity.id).toBe('testmod:catalyst_pool');
    expect(teBlock.tileEntity.nbt.mana).toBe(1000);

    // 3. Too-close drop_items (<1.6m) is rejected safely
    const closeDrop = await client.callTool({
      name: 'drop_items',
      arguments: { instanceId: env.instanceId, slot: 36, count: 'one', aimAt: { x: 1, y: 6, z: 1 } },
    }) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
    expect(closeDrop.isError).toBe(true);
    expect(closeDrop.content[0]?.text).toMatch(/1\.6 格/);

    // 4. Valid catalyst drop_items -> absorbed_or_transformed + TE mana decreased + modDust spawned!
    const ritualDrop = parseTextResult(await client.callTool({
      name: 'drop_items',
      arguments: { instanceId: env.instanceId, slot: 36, count: 'one', aimAt: { x: 1, y: 6, z: 3 }, watchCoords: [{ x: 1, y: 6, z: 3 }] },
    }) as any);
    expect(ritualDrop.outcome).toBe('absorbed_or_transformed');
    const afterPool = parseTextResult(await client.callTool({
      name: 'inspect_world',
      arguments: { instanceId: env.instanceId, mode: 'block', pos: { x: 1, y: 6, z: 3 } },
    }) as any);
    expect(afterPool.tileEntity.nbt.mana).toBe(750);

    // 5. te_nbt & ground_item condition check via TaskRunner
    const taskRes = parseTextResult(await client.callTool({
      name: 'run_task_plan',
      arguments: {
        instanceId: env.instanceId,
        waitMs: 5000,
        task: {
          name: 'wait_te_and_ground',
          auth: { areas: [], allowMine: false, allowPlace: false, allowAttack: false, allowAttackPlayers: false },
          steps: [
            { id: 'w1', kind: 'wait_until', cond: { kind: 'te_nbt', pos: { x: 1, y: 6, z: 3 }, path: 'mana', cmp: '<=', value: 750 }, timeoutSec: 5 },
            { id: 'w2', kind: 'wait_until', cond: { kind: 'ground_item', pos: { x: 1, y: 7, z: 3 }, radius: 2, item: { id: IDS.modDust, damage: 0 }, cmp: '>=', value: 1 }, timeoutSec: 5 },
          ],
        },
      },
    }) as any);
    expect(taskRes.runtime.status).toBe('completed');

    // 6. eatHeld & place with directional + sneak options
    await client.callTool({ name: 'operate_window', arguments: { instanceId: env.instanceId, action: 'hold_hotbar', hotbarSlot: 1 } });
    const eatRes = parseTextResult(await client.callTool({
      name: 'interact_world',
      arguments: { instanceId: env.instanceId, action: 'eat' },
    }) as any);
    expect(eatRes.ok).toBe(true);
    const snapAfterEat = parseTextResult(await client.callTool({ name: 'observe_snapshot', arguments: { instanceId: env.instanceId } }) as any);
    expect(snapAfterEat.player.food).toBeGreaterThan(10);

    await client.callTool({ name: 'operate_window', arguments: { instanceId: env.instanceId, action: 'hold_hotbar', hotbarSlot: 2 } });
    const placeRes = parseTextResult(await client.callTool({
      name: 'interact_world',
      arguments: { instanceId: env.instanceId, action: 'place_block', pos: { x: 2, y: 6, z: 0 }, face: 1, yaw: 90, sneak: true },
    }) as any);
    expect(placeRes.ok).toBe(true);
    expect(placeRes.blockNow.reg).toBe('minecraft:stone');

    // 7. mode:1 Shift-click + splitCount + allowResyncClick=false reopen fallback
    await client.callTool({ name: 'move_to', arguments: { instanceId: env.instanceId, pos: { x: 2, y: 6, z: -2 }, range: 1.8 } });
    const openOut = parseTextResult(await client.callTool({
      name: 'operate_window',
      arguments: { instanceId: env.instanceId, action: 'open', pos: { x: 3, y: 6, z: -3 } },
    }) as any);
    // Player still has cobble from start in player slot (say 27 + 9 = wait: hotbar 0 had cobble/ingots; find cobble)
    const winNow = parseTextResult(await client.callTool({ name: 'inspect_window', arguments: { instanceId: env.instanceId } }) as any);
    const stoneEntry = winNow.open.playerNonEmpty.find((s: any) => s.reg === 'minecraft:stone');
    expect(stoneEntry).toBeDefined();

    // Test allowResyncClick=false fallback cleanly!
    env.sim.faults.forbidResyncClick = true;
    env.mgr.get(env.instanceId).inst.inv.allowResyncClick = false;
    const shiftRes = parseTextResult(await client.callTool({
      name: 'operate_window',
      arguments: { instanceId: env.instanceId, action: 'click', windowId: openOut.window.windowId, gen: openOut.window.gen, slot: stoneEntry.slot, mode: 1, splitCount: 2 },
    }) as any);
    expect(shiftRes.result.status).toBe('done');
    expect(shiftRes.window.containerNonEmpty.some((s: any) => s.reg === 'minecraft:stone' && s.count === 2)).toBe(true);

    // 8. MCP v2: batch_blocks (autoHold + place & dig) + creative_set
    await client.callTool({ name: 'operate_window', arguments: { instanceId: env.instanceId, action: 'close' } });
    const batchRes = parseTextResult(await client.callTool({
      name: 'batch_blocks',
      arguments: {
        instanceId: env.instanceId,
        actions: [
          { op: 'place', pos: { x: 1, y: 6, z: -1 }, itemReg: 'minecraft:stone' },
          { op: 'place', pos: { x: 1, y: 7, z: -1 }, itemReg: 'minecraft:stone' },
          { op: 'dig', pos: { x: 1, y: 7, z: -1 } },
        ],
      },
    }) as any);
    expect(batchRes.failures, JSON.stringify(batchRes)).toEqual([]);
    expect(batchRes.ok).toBe(true);
    expect(batchRes.succeeded).toBe(3);

    env.sim.faults.forbidResyncClick = false;
    env.mgr.get(env.instanceId).inst.inv.allowResyncClick = true;
    simPlayer.gameMode = 1;
    simPlayer.client.write('game_state_change', { reason: 3, gameMode: 1 });
    await until(() => env.mgr.get(env.instanceId).inst.gameMode === 1, 'gameMode 1');
    const cSet = parseTextResult(await client.callTool({
      name: 'operate_window',
      arguments: { instanceId: env.instanceId, action: 'creative_set', slot: 40, itemReg: 'minecraft:cobblestone', count: 16 },
    }) as any);
    expect(cSet.result.status).toBe('done');
    expect(cSet.result.item.reg).toBe('minecraft:cobblestone');

    // 9. Round-2 ergonomics: inspect_world center alias, compact limited recentActions, :meta hint, meta-aware skip, and all-fail isError
    const scanCenter = parseTextResult(await client.callTool({
      name: 'inspect_world',
      arguments: { instanceId: env.instanceId, mode: 'scan', center: { x: 1, y: 6, z: -1 }, radius: 2 },
    }) as any);
    expect(scanCenter.center).toEqual({ x: 1, y: 6, z: -1 });

    const limitedSnap = parseTextResult(await client.callTool({
      name: 'observe_snapshot',
      arguments: { instanceId: env.instanceId, includeRecentActions: true, recentActionsLimit: 3 },
    }) as any);
    expect(limitedSnap.control.recentActions.length).toBeLessThanOrEqual(3);
    expect(limitedSnap.control.recentActions.some((a: any) => a.tool === 'observe_snapshot' && a.status === 'running')).toBe(false);

    const badMetaRes = await client.callTool({
      name: 'batch_blocks',
      arguments: {
        instanceId: env.instanceId,
        actions: [{ op: 'place', pos: { x: 1, y: 6, z: -2 }, itemReg: 'minecraft:stone:1' }],
      },
    }) as any;
    expect(badMetaRes.isError).toBe(true);
    const badMetaBody = parseTextResult(badMetaRes);
    expect(badMetaBody.failed).toBe(1);
    expect(badMetaBody.failures[0].error).toMatch(/meta=1/);

    // Place planks@1, then request planks@0 at same pos: MUST fail as occupied rather than wrongly skipping!
    await client.callTool({
      name: 'operate_window',
      arguments: { instanceId: env.instanceId, action: 'creative_set', slot: 41, itemReg: 'minecraft:planks', meta: 1, count: 16 },
    });
    const metaPlace = parseTextResult(await client.callTool({
      name: 'batch_blocks',
      arguments: {
        instanceId: env.instanceId,
        actions: [{ op: 'place', pos: { x: 1, y: 6, z: -2 }, itemReg: 'minecraft:planks', meta: 1 }],
      },
    }) as any);
    expect(metaPlace.ok).toBe(true);

    const wrongMetaRes = await client.callTool({
      name: 'batch_blocks',
      arguments: {
        instanceId: env.instanceId,
        actions: [{ op: 'place', pos: { x: 1, y: 6, z: -2 }, itemReg: 'minecraft:planks', meta: 0 }],
      },
    }) as any;
    expect(wrongMetaRes.isError).toBe(true);
    const wrongMetaBody = parseTextResult(wrongMetaRes);
    expect(wrongMetaBody.skipped).toBe(0);
    expect(wrongMetaBody.failed).toBe(1);
  }, 60_000);

  it('caps idle HTTP MCP sessions at 16 when clients close without DELETE', async () => {
    const env = await startMcpEnv();
    const url = new URL(`http://127.0.0.1:${env.port}/api/mcp`);
    for (let i = 0; i < 18; i++) {
      const c = new Client({ name: `cap-${i}`, version: '1.0' });
      await c.connect(new StreamableHTTPClientTransport(url));
      await c.close();
    }
    const state = env.mgr.mcp.stateView(env.instanceId);
    expect(state.activeSessions).toBeLessThanOrEqual(16);
    expect(state.activeSessions).toBeGreaterThan(0);
  }, 30_000);

  it('MCP v3: autoMove open, batch preview_craft(times), transfer_items, surface/positions inspect, and survival collectDrops', async () => {
    const env = await startMcpEnv();
    const client = new Client({ name: 'test-mcp-v3', version: '1.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${env.port}/api/mcp`)));

    const simPlayer = [...env.sim.players.values()][0]!;
    simPlayer.inv[36] = { id: 17, count: 10, damage: 0 }; // minecraft:log x10
    simPlayer.inv[37] = null;
    (env.sim as any).sendWindow(simPlayer);
    await sleep(100);

    // 1. operate_window open with autoMove=true walks from (0,6,0) to crafting_table at (3,6,-6)
    const openCraft = parseTextResult(await client.callTool({
      name: 'operate_window',
      arguments: { instanceId: env.instanceId, action: 'open', pos: { x: 3, y: 6, z: -6 }, autoMove: true },
    }) as any);
    expect(openCraft.result.opened).toBe(true);
    expect(openCraft.window.type).toBe('minecraft:crafting_table');

    // 2. batch preview_craft(times: 2, take: true): 2 oak logs -> 8 planks in one call
    const craftBatch = parseTextResult(await client.callTool({
      name: 'operate_window',
      arguments: {
        instanceId: env.instanceId,
        action: 'preview_craft',
        take: true,
        times: 2,
        pattern: [{ gridSlot: 1, itemReg: 'minecraft:log' }],
      },
    }) as any);
    expect(craftBatch.result.matched).toBe(true);
    expect(craftBatch.result.taken).toBe(true);
    expect(craftBatch.result.craftedTimes).toBe(2);
    expect(craftBatch.result.totalOutputCount).toBe(8);
    expect(craftBatch.result.output.reg).toBe('minecraft:planks');
    await client.callTool({ name: 'operate_window', arguments: { instanceId: env.instanceId, action: 'close' } });

    // 3. open chest (3,6,0) with autoMove=true, validate mode=0+splitCount error, and bulk transfer_items
    const openChest = parseTextResult(await client.callTool({
      name: 'operate_window',
      arguments: { instanceId: env.instanceId, action: 'open', pos: { x: 3, y: 6, z: 0 }, autoMove: true },
    }) as any);
    expect(openChest.window.type).toBe('minecraft:chest');

    const badSplit = await client.callTool({
      name: 'operate_window',
      arguments: { instanceId: env.instanceId, action: 'click', windowId: openChest.window.windowId, gen: openChest.window.gen, slot: 27, mode: 0, splitCount: 2 },
    });
    expect(badSplit.isError).toBe(true);

    const trRes = parseTextResult(await client.callTool({
      name: 'operate_window',
      arguments: {
        instanceId: env.instanceId,
        action: 'transfer_items',
        direction: 'to_container',
        transfers: [{ itemReg: 'minecraft:planks', count: 5 }],
      },
    }) as any);
    expect(trRes.result.totalMovedCount).toBe(5);
    expect(trRes.window.containerNonEmpty.some((s: any) => s.reg === 'minecraft:planks' && s.count === 5)).toBe(true);
    await client.callTool({ name: 'operate_window', arguments: { instanceId: env.instanceId, action: 'close' } });

    // 4. inspect_world(mode: 'surface') & inspect_world(mode: 'block', positions: [...])
    const surf = parseTextResult(await client.callTool({
      name: 'inspect_world',
      arguments: { instanceId: env.instanceId, mode: 'surface', center: { x: 0, y: 6, z: 0 }, radius: 3 },
    }) as any);
    expect(surf.minGroundY).toBe(5);
    expect(surf.flatSpots.length).toBeGreaterThan(0);

    const batchBlocks = parseTextResult(await client.callTool({
      name: 'inspect_world',
      arguments: {
        instanceId: env.instanceId,
        mode: 'block',
        positions: [{ x: 3, y: 6, z: 0 }, { x: 3, y: 6, z: -6 }],
      },
    }) as any);
    expect(batchBlocks.blocks).toHaveLength(2);
    expect(batchBlocks.blocks[0].reg).toBe('minecraft:chest');
    expect(batchBlocks.blocks[0].tileEntity).not.toBeNull();
    expect(batchBlocks.blocks[1].reg).toBe('minecraft:crafting_table');

    // 5. Survival batch_blocks(dig, collectDrops: true) picks up dropped dirt from (-3, 5, 2)
    const digCollect = parseTextResult(await client.callTool({
      name: 'batch_blocks',
      arguments: {
        instanceId: env.instanceId,
        actions: [{ op: 'dig', pos: { x: -3, y: 5, z: 2 } }],
        collectDrops: true,
      },
    }) as any);
    expect(digCollect.ok).toBe(true);
    expect(digCollect.succeeded).toBe(1);
    expect(digCollect.collectDrops).toBeDefined();
    expect(digCollect.collectDrops.collectedItems.some((c: any) => c.reg === 'minecraft:dirt' && c.count >= 1)).toBe(true);
  }, 60_000);

  it('MCP v4: manage_target, tap_block, preflight TE dig guard, transfer_items truth+Shift, generic 10-slot craft, and >9-block autoCreative', async () => {
    const env = await startMcpEnv({ forge: true });
    const client = new Client({ name: 'test-mcp-v4', version: '1.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${env.port}/api/mcp`)));

    // 1. manage_target upsert -> list -> annotate_knowledge(target_note) -> delete
    const upTarget = parseTextResult(await client.callTool({
      name: 'manage_target',
      arguments: {
        instanceId: env.instanceId,
        action: 'upsert',
        name: 'raw_chest',
        kind: 'container',
        pos: { x: 3, y: 6, z: 0 },
        slotNotes: { '0': 'input' },
      },
    }) as any);
    expect(upTarget.ok).toBe(true);
    expect(upTarget.target.id).toMatch(/^tg_/);

    const listTargets = parseTextResult(await client.callTool({
      name: 'manage_target',
      arguments: { instanceId: env.instanceId, action: 'list' },
    }) as any);
    expect(listTargets.targets).toHaveLength(1);

    const noteRes = parseTextResult(await client.callTool({
      name: 'annotate_knowledge',
      arguments: { instanceId: env.instanceId, kind: 'target_note', targetId: upTarget.target.id, note: 'raw chest note' },
    }) as any);
    expect(noteRes.ok).toBe(true);

    // 2. interact_world(dig_block, autoMove=true) on TE chest fails BEFORE walking to it
    const inst = env.mgr.get(env.instanceId).inst;
    const prePos = { ...inst.phys.pos };
    const digTe = await client.callTool({
      name: 'interact_world',
      arguments: { instanceId: env.instanceId, action: 'dig_block', pos: { x: 3, y: 6, z: 0 }, autoMove: true },
    });
    expect(digTe.isError).toBe(true);
    expect(Math.hypot(inst.phys.pos.x - prePos.x, inst.phys.pos.z - prePos.z)).toBeLessThan(0.2);

    // 3. tap_block flushes look rotation before block_dig and taps chest without breaking it
    const simPlayer = [...env.sim.players.values()][0]!;
    simPlayer.yaw = 180;
    const tapRes = parseTextResult(await client.callTool({
      name: 'interact_world',
      arguments: { instanceId: env.instanceId, action: 'tap_block', pos: { x: 3, y: 6, z: 0 }, face: 3, autoMove: true },
    }) as any);
    expect(tapRes.ok).toBe(true);
    expect(tapRes.blockNow.reg).toBe('minecraft:chest');
    expect(simPlayer.yaw).not.toBe(180);

    // Delete target cleanly now that tap check is done
    const delTarget = parseTextResult(await client.callTool({
      name: 'manage_target',
      arguments: { instanceId: env.instanceId, action: 'delete', id: upTarget.target.id },
    }) as any);
    expect(delTarget.ok).toBe(true);

    // 4. transfer_items server-truth check: custom Mod furnace whose output slot rejects item bounces cleanly with isError & empty cursor
    simPlayer.inv[36] = { id: 17, count: 6, damage: 0 };
    (env.sim as any).sendWindow(simPlayer);
    await sleep(100);

    await client.callTool({ name: 'operate_window', arguments: { instanceId: env.instanceId, action: 'open', pos: { x: 3, y: 6, z: 3 }, autoMove: true } });
    inst.inv.open!.type = 'fml:test_furnace:0'; // bypass vanilla hardcoded slot=2 guard so server rejection & post-sync verification run end-to-end
    const badTr = await client.callTool({
      name: 'operate_window',
      arguments: {
        instanceId: env.instanceId,
        action: 'transfer_items',
        direction: 'to_container',
        transfers: [{ itemReg: 'minecraft:log', toSlot: 2, count: 2 }],
      },
    });
    expect(badTr.isError).toBe(true);
    const badTrBody = parseTextResult(badTr as any);
    expect(badTrBody.result.ok).toBe(false);
    expect(badTrBody.result.totalMovedCount).toBe(0);
    expect(badTrBody.result.failures.length).toBeGreaterThan(0);
    expect(inst.inv.cursor).toBeNull();
    await client.callTool({ name: 'operate_window', arguments: { instanceId: env.instanceId, action: 'close' } });

    // useShiftClick=true works cleanly on chest (3,6,0)
    await client.callTool({ name: 'operate_window', arguments: { instanceId: env.instanceId, action: 'open', pos: { x: 3, y: 6, z: 0 }, autoMove: true } });
    const shiftTr = parseTextResult(await client.callTool({
      name: 'operate_window',
      arguments: {
        instanceId: env.instanceId,
        action: 'transfer_items',
        direction: 'to_container',
        useShiftClick: true,
        transfers: [{ itemReg: 'minecraft:log' }],
      },
    }) as any);
    expect(shiftTr.result.totalMovedCount).toBe(6);
    await client.callTool({ name: 'operate_window', arguments: { instanceId: env.instanceId, action: 'close' } });

    // 5. Generic 10-slot crafting container (non-minecraft windowType) supports preview_craft
    simPlayer.inv[37] = { id: 17, count: 4, damage: 0 };
    (env.sim as any).sendWindow(simPlayer);
    await sleep(80);
    await client.callTool({ name: 'operate_window', arguments: { instanceId: env.instanceId, action: 'open', pos: { x: 3, y: 6, z: -6 }, autoMove: true } });
    inst.inv.open!.type = 'fml:tconstruct:0'; // simulate generic 10-slot mod crafting station
    const modCraft = parseTextResult(await client.callTool({
      name: 'operate_window',
      arguments: {
        instanceId: env.instanceId,
        action: 'preview_craft',
        take: true,
        times: 2,
        pattern: [{ gridSlot: 1, itemReg: 'minecraft:log' }],
      },
    }) as any);
    expect(modCraft.result.matched).toBe(true);
    expect(modCraft.result.craftedTimes).toBe(2);
    expect(modCraft.result.totalOutputCount).toBe(8);
    await client.callTool({ name: 'operate_window', arguments: { instanceId: env.instanceId, action: 'close' } });

    // 6. batch_blocks(autoCreative) succeeds even when all 9 hotbar slots are already full
    simPlayer.gameMode = 1;
    simPlayer.client.write('game_state_change', { reason: 3, gameMode: 1 });
    await until(() => inst.gameMode === 1, 'gameMode 1');
    for (let h = 0; h < 9; h++) simPlayer.inv[36 + h] = { id: 1, count: 16, damage: 0 };
    (env.sim as any).sendWindow(simPlayer);
    await sleep(80);
    const fullHotbarPlace = parseTextResult(await client.callTool({
      name: 'batch_blocks',
      arguments: {
        instanceId: env.instanceId,
        actions: [
          { op: 'place', pos: { x: 1, y: 6, z: -1 }, itemReg: 'minecraft:cobblestone' },
          { op: 'place', pos: { x: 1, y: 6, z: 0 }, itemReg: 'minecraft:planks' },
        ],
      },
    }) as any);
    expect(fullHotbarPlace.ok).toBe(true);
    expect(fullHotbarPlace.succeeded).toBe(2);
  }, 60_000);

  it('MCP v5: player-first wire containerNonEmpty, candidate-slot probing, extended 16-slot craft, knownTeBlock dig guard, and receipt depth-3/item promotion', async () => {
    const env = await startMcpEnv({ forge: true });
    const client = new Client({ name: 'test-mcp-v5', version: '1.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${env.port}/api/mcp`)));

    const inst = env.mgr.get(env.instanceId).inst;
    const simPlayer = [...env.sim.players.values()][0]!;

    // 1. Player-first container ([0..35] player, [36..38] machine): operate_window exposes wire slot 36 & playerSlotRange=[0,35]
    simPlayer.inv[36] = { id: 17, count: 4, damage: 0 };
    (env.sim as any).sendWindow(simPlayer);
    await sleep(80);

    const playerFirstRaw: any[] = [
      ...inst.inv.player.slice(9, 45).map((s) => (s ? { blockId: s.id, itemCount: s.count, itemDamage: s.damage, ...(s.nbt ? { nbtData: s.nbt } : {}) } : { blockId: -1 })),
      { blockId: 4, itemCount: 2, itemDamage: 0 }, // machine slot 36
      { blockId: -1 },
      { blockId: -1 },
    ];
    inst.inv.onOpenWindow(12, 'fml:forestry:4', 'Bee House', 3, { x: 3, y: 6, z: 6 });
    inst.inv.onWindowItems(12, playerFirstRaw);
    const holdInWin = parseTextResult(await client.callTool({
      name: 'operate_window',
      arguments: { instanceId: env.instanceId, action: 'hold_hotbar', hotbarSlot: 1 },
    }) as any);
    expect(holdInWin.window.playerSlotRange).toEqual([0, 35]);
    expect(holdInWin.window.containerSlots).toBe(3);
    expect(holdInWin.window.containerNonEmpty).toEqual([
      expect.objectContaining({ slot: 36, reg: 'minecraft:cobblestone', count: 2 }),
    ]);
    inst.inv.onCloseWindow(12);

    // 2. knownTeBlockRegs: opening testmod:mystery_block once at (3,6,6) guards an unopened duplicate at (5,6,6)
    const mysteryState = 300 << 4;
    env.sim.setState(3, 6, 6, mysteryState);
    env.sim.setState(5, 6, 6, mysteryState);
    env.sim.teleport(simPlayer, { x: 3.5, y: 6, z: 4.5 }, 0, { yaw: 0, pitch: 0 });
    await until(() => Math.abs(inst.phys.pos.z - 4.5) < 0.05, 'teleported near mystery block');

    await client.callTool({
      name: 'operate_window',
      arguments: { instanceId: env.instanceId, action: 'open', pos: { x: 3, y: 6, z: 6 }, autoMove: true },
    });
    await client.callTool({ name: 'operate_window', arguments: { instanceId: env.instanceId, action: 'close' } });

    const inspectDup = parseTextResult(await client.callTool({
      name: 'inspect_world',
      arguments: { instanceId: env.instanceId, mode: 'block', pos: { x: 5, y: 6, z: 6 } },
    }) as any);
    expect(inspectDup.tileEntity).toBeNull();
    expect(inspectDup.suspectedTileEntity).toBe(true);

    const posBeforeDig = { ...inst.phys.pos };
    const digDup = await client.callTool({
      name: 'interact_world',
      arguments: { instanceId: env.instanceId, action: 'dig_block', pos: { x: 5, y: 6, z: 6 }, autoMove: true },
    });
    expect(digDup.isError).toBe(true);
    expect(Math.hypot(inst.phys.pos.x - posBeforeDig.x, inst.phys.pos.z - posBeforeDig.z)).toBeLessThan(0.2);

    // 3. transfer_items candidate slot probing (slot 0 rejected by crafting container -> probes slot 1) + useShiftClick matching count
    simPlayer.inv[36] = { id: 17, count: 4, damage: 0 };
    (env.sim as any).sendWindow(simPlayer);
    await sleep(80);
    await client.callTool({
      name: 'operate_window',
      arguments: { instanceId: env.instanceId, action: 'open', pos: { x: 3, y: 6, z: -6 }, autoMove: true },
    });
    inst.inv.open!.type = 'fml:extended_bench:0';
    inst.inv.open!.containerSlots = 16; // bypass 10-slot output guard so server rejects slot 0 and probes slot 1
    const probeTr = parseTextResult(await client.callTool({
      name: 'operate_window',
      arguments: {
        instanceId: env.instanceId,
        action: 'transfer_items',
        direction: 'to_container',
        transfers: [{ itemReg: 'minecraft:log', count: 1 }],
      },
    }) as any);
    expect(probeTr.result.ok).toBe(true);
    expect(probeTr.result.moved[0].toSlot).toBe(1);
    expect(probeTr.result.totalMovedCount).toBe(1);
    await client.callTool({ name: 'operate_window', arguments: { instanceId: env.instanceId, action: 'close' } });

    // useShiftClick=true falls back to exact mode:0 for partial count (3 of 4 returned to hotbar on close),
    // then executes mode:1 cleanly once remaining >= stack count (remaining 1 of 1)
    await client.callTool({
      name: 'operate_window',
      arguments: { instanceId: env.instanceId, action: 'open', pos: { x: 3, y: 6, z: 0 }, autoMove: true },
    });
    const partialShift = parseTextResult(await client.callTool({
      name: 'operate_window',
      arguments: {
        instanceId: env.instanceId,
        action: 'transfer_items',
        direction: 'to_container',
        useShiftClick: true,
        transfers: [{ itemReg: 'minecraft:log', count: 3 }],
      },
    }) as any);
    expect(partialShift.result.ok).toBe(true);
    expect(partialShift.result.totalMovedCount).toBe(3);
    expect(typeof partialShift.result.moved[0].toSlot).toBe('number');

    const exactShift = parseTextResult(await client.callTool({
      name: 'operate_window',
      arguments: {
        instanceId: env.instanceId,
        action: 'transfer_items',
        direction: 'to_container',
        useShiftClick: true,
        transfers: [{ itemReg: 'minecraft:log', count: 1 }],
      },
    }) as any);
    expect(exactShift.result.ok).toBe(true);
    expect(exactShift.result.totalMovedCount).toBe(1);
    expect(exactShift.result.moved[0].toSlot).toBeUndefined();
    await client.callTool({ name: 'operate_window', arguments: { instanceId: env.instanceId, action: 'close' } });

    // 4. Extended 16-slot crafting container (containerSlots=16, playerStart=16) supports preview_craft
    simPlayer.inv[36] = { id: 17, count: 2, damage: 0 };
    (env.sim as any).sendWindow(simPlayer);
    await sleep(80);
    await client.callTool({
      name: 'operate_window',
      arguments: { instanceId: env.instanceId, action: 'open', pos: { x: 3, y: 6, z: -6 }, autoMove: true },
    });
    const curOpen = inst.inv.open!;
    curOpen.type = 'fml:thaumcraft:13';
    curOpen.containerSlots = 16; // trailing vis/wand slots at 10..15 while 0..9 stay 3x3 bench
    const extCraft = parseTextResult(await client.callTool({
      name: 'operate_window',
      arguments: {
        instanceId: env.instanceId,
        action: 'preview_craft',
        take: true,
        pattern: [{ gridSlot: 1, itemReg: 'minecraft:log' }],
      },
    }) as any);
    expect(extCraft.result.matched).toBe(true);
    expect(extCraft.result.totalOutputCount).toBe(4);
    await client.callTool({ name: 'operate_window', arguments: { instanceId: env.instanceId, action: 'close' } });

    // 5. receipt.teUpdates depth-3 compound arrays + receipt.entitySpawns item promotion during in-flight action
    setTimeout(() => {
      inst.world.setBlockEntity(Math.floor(inst.phys.pos.x), 5, Math.floor(inst.phys.pos.z), {
        type: 'compound',
        name: '',
        value: {
          id: { type: 'string', value: 'testmod:crucible' },
          Aspects: {
            type: 'list',
            value: {
              type: 'compound',
              value: [{ key: { type: 'string', value: 'ignis' }, amount: { type: 'int', value: 10 } }],
            },
          },
        },
      });
      const entId = 987654;
      inst.emit('entities', [{
        id: entId,
        kind: 'mob',
        type: 'testmod:entity_3',
        name: 'testmod:entity_3',
        pos: { ...inst.phys.pos },
        dist: 0.2,
        hostility: 'non_mob',
      }], []);
      inst.emit('entities', [{
        id: entId,
        kind: 'item',
        type: 'item',
        name: 'testmod:entity_3',
        pos: { ...inst.phys.pos },
        dist: 0.2,
        hostility: 'non_mob',
        item: { id: 4, count: 1, damage: 0, name: 'minecraft:cobblestone' },
      }], []);
    }, 50);

    const promoAct = parseTextResult(await client.callTool({
      name: 'interact_world',
      arguments: {
        instanceId: env.instanceId,
        action: 'use_item',
        watchCoords: [{ x: Math.floor(inst.phys.pos.x), y: 5, z: Math.floor(inst.phys.pos.z) }],
      },
    }) as any);
    expect(promoAct.receipt.teUpdates[0].nbt.Aspects[0]).toEqual({ key: 'ignis', amount: 10 });
    const spawned = promoAct.receipt.entitySpawns.find((s: any) => s.id === 987654);
    expect(spawned).toMatchObject({ kind: 'item', type: 'item', item: 'minecraft:cobblestone' });

    await Promise.race([client.close().catch(() => {}), sleep(300)]);
    await env.close();
  }, 60_000);
});
